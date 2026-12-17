import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";
import { eventSessionKey, observe, recentByKey, recentEvents } from "../plugins/memory-companion/dist/events.js";
import { dataHome } from "../plugins/memory-companion/dist/home.js";
import { projectId } from "../plugins/memory-companion/dist/project.js";
import { bindSession } from "../plugins/memory-companion/dist/sessions.js";

const session = "private-thread-id";
const line = (type, payload) => JSON.stringify({ type, payload }) + "\n";
const event = payload => line("event_msg", payload);
const response = payload => line("response_item", payload);
const prompt = message => event({ type: "user_message", message });

function fixture(t) {
  const prior = process.env.CODEX_HOME;
  const root = mkdtempSync(join(tmpdir(), "rollout-"));
  process.env.CODEX_HOME = root;
  const path = join(root, "window.sqlite");
  const db = new DatabaseSync(path);
  t.after(() => {
    db.close();
    if (prior === undefined) delete process.env.CODEX_HOME;
    if (prior !== undefined) process.env.CODEX_HOME = prior;
    rmSync(root, { recursive: true, force: true });
  });
  const dir = join(root, "sessions", "2026", "12", "16");
  mkdirSync(dir, { recursive: true });
  const cwd = join(root, "project");
  mkdirSync(cwd);
  const project = projectId(cwd);
  bindSession(dataHome(), session, project);
  const file = join(dir, "rollout-test.jsonl");
  const meta = line("session_meta", { id: session, cwd });
  const raw = { hook_event_name: "Stop", session_id: session, cwd, transcript_path: file };
  const ingest = overrides => observe(db, project, session, { ...raw, ...overrides });
  const recent = () => recentEvents(db, project, session);
  return { db, path, root, file, project, raw, meta, ingest, recent };
}

test("opposite message mirrors collapse across hooks, not repeated user turns or separate tool outcomes", t => {
  const { file, meta, ingest, recent } = fixture(t);
  const text = "更正：private value";
  writeFileSync(file, meta + prompt(text));
  ingest();
  appendFileSync(file, response({ type: "message", role: "user", content: [{ type: "input_text", text }] }) +
    prompt(text) + response({ type: "function_call", call_id: "a", name: "exec_command" }) +
    response({ type: "function_call_output", call_id: "a", output: "Chunk ID: 123\nWall time: 1s\nProcess exited with code 1\nOutput:\n" }) +
    event({ type: "exec_command_end", call_id: "a", exit_code: 1 }) +
    event({ type: "item_completed", item: { type: "CommandExecution", id: "b", exit_code: 0 } }) +
    response({ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }) +
    event({ type: "agent_message", message: "done" }) +
    line("compacted", { message: "history" }) + event({ type: "context_compacted" }));
  ingest();
  const entries = recent();
  assert.deepEqual(entries.map(e => e.kind), ["user", "user", "tool_call", "tool_result", "tool_result", "assistant", "compact"]);
  assert.notEqual(entries[0].id, entries[1].id);
  assert.match(entries[0].summary, /correction/);
  assert.match(entries[3].summary, /exec_command.*failed/);
  assert.match(entries[4].summary, /exec_command.*succeeded/);
});

test("a split UTF-8 record waits for LF; a same-size rewrite invalidates the cursor", t => {
  const { file, meta, ingest, recent } = fixture(t);
  const bytes = Buffer.from(prompt("更正：another value"));
  const cut = bytes.indexOf("正") + 1;
  writeFileSync(file, meta + "{malformed}\n");
  appendFileSync(file, bytes.subarray(0, cut));
  ingest();
  assert.deepEqual(recent(), []);
  appendFileSync(file, bytes.subarray(cut, -1));
  ingest();
  assert.deepEqual(recent(), []);
  appendFileSync(file, "\n");
  ingest();
  assert.match(recent()[0].summary, /correction/);
  const size = readFileSync(file).length;
  const replacement = meta + event({ type: "agent_message", message: "new" });
  writeFileSync(file, replacement + "\n".repeat(size - Buffer.byteLength(replacement)));
  ingest();
  assert.deepEqual(recent().map(e => e.kind), ["assistant"]);
});

test("an oversized backlog starts on a complete line and retains the newest 24 in order", t => {
  const { file, meta, ingest, recent } = fixture(t);
  writeFileSync(file, meta + prompt("stale") + response({ type: "reasoning", data: "x".repeat(600_000) }) +
    event({ type: "agent_message", message: "end" }));
  ingest();
  assert.deepEqual(recent().map(e => e.kind), ["assistant"]);
  appendFileSync(file, prompt("first") + prompt("second") +
    Array.from({ length: 22 }, (_, i) => event({ type: "agent_message", message: `${i}` })).join("") +
    line("compacted", {}));
  ingest();
  assert.deepEqual(recent().map(e => e.kind), ["user", ...Array(22).fill("assistant"), "compact"]);
});

test("only a regular rollout under sessions with matching hook, binding and thread metadata is accepted", t => {
  const { root, file, meta, raw, ingest, recent } = fixture(t);
  const outside = join(root, "sessions-other");
  mkdirSync(outside);
  writeFileSync(join(outside, "other.jsonl"), meta + prompt("outside"));
  const link = join(root, "sessions", "via-link");
  symlinkSync(outside, link, "junction");
  ingest({ transcript_path: join(outside, "other.jsonl") });
  ingest({ transcript_path: join(link, "other.jsonl") });
  if (process.platform !== "win32") {
    symlinkSync(join(outside, "other.jsonl"), join(dirname(file), "link.jsonl"));
    ingest({ transcript_path: join(dirname(file), "link.jsonl") });
  }
  writeFileSync(file, line("session_meta", { id: "child", session_id: session, cwd: raw.cwd }) + prompt("child"));
  ingest();
  writeFileSync(file, line("session_meta", { id: session, cwd: outside }) + prompt("different project"));
  ingest();
  writeFileSync(file, meta + prompt("local"));
  ingest({ session_id: "different hook" });
  ingest({ cwd: outside });
  bindSession(dataHome(), session, projectId(outside));
  ingest();
  assert.deepEqual(recent(), []);
});

test("raw conversation, arguments, output, identifiers and arbitrary tool names never enter SQLite or the public projection", t => {
  const { file, meta, path, ingest, recent } = fixture(t);
  const secret = "SECRET_CANARY_438";
  writeFileSync(file, meta + prompt(secret) +
    response({ type: "custom_tool_call", name: secret, call_id: secret, input: secret }) +
    response({ type: "custom_tool_call_output", call_id: secret, output: `Output:\nExit code: 1\n${secret}` }) +
    event({ type: "agent_message", message: secret }));
  ingest();
  const entries = recent();
  assert.deepEqual(entries.map(e => e.kind), ["user", "tool_call", "tool_result", "assistant"]);
  assert.doesNotMatch(entries[2].summary, /failed|succeeded/);
  for (const data of [readFileSync(path, "utf8"), JSON.stringify(entries)]) {
    for (const raw of [session, secret, "Exit code: 1"]) assert.equal(data.includes(raw), false);
  }
});

test("tool-authored JSON is unknown until a host result upgrades the same ID in place", t => {
  const { file, meta, ingest, recent } = fixture(t);
  const untrusted = response({ type: "function_call_output", call_id: "x", output: '{"ok":true}' });
  writeFileSync(file, meta + untrusted +
    response({ type: "custom_tool_call_output", call_id: "y", output: '{"success":false,"exit_code":1}' }));
  ingest();
  const pending = recent();
  assert.deepEqual(pending.map(e => e.summary), ["tool unknown", "tool unknown"]);
  appendFileSync(file, event({ type: "exec_command_end", call_id: "x", exit_code: 1 }) +
    event({ type: "patch_apply_end", call_id: "y", success: true }) + untrusted);
  ingest();
  const settled = recent();
  assert.deepEqual(settled.map(e => e.id), pending.map(e => e.id));
  assert.deepEqual(settled.map(e => e.summary), ["exec_command failed", "apply_patch succeeded"]);
});

test("a structured host failure outranks a conflicting command envelope in either delivery order", t => {
  const { file, meta, ingest, recent } = fixture(t);
  const envelope = id => response({ type: "function_call_output", name: "exec_command", call_id: id, output: "Exit code: 0\nOutput:\n" });
  const failure = id => event({ type: "exec_command_end", call_id: id, exit_code: 2 });
  writeFileSync(file, meta + envelope("a") + failure("b"));
  ingest();
  assert.deepEqual(recent().map(e => e.summary), ["exec_command succeeded", "exec_command failed"]);
  appendFileSync(file, failure("a") + envelope("b"));
  ingest();
  assert.deepEqual(recent().map(e => e.summary), ["exec_command failed", "exec_command failed"]);
});

test("Store's hashed key reads exactly one project/session; redelivery preserves activity IDs", t => {
  const { db, project, file, meta, ingest, recent } = fixture(t);
  const key = createHash("sha256").update(`${project}\0${session}`).digest("hex");
  assert.equal(eventSessionKey(project, session), key);
  assert.deepEqual(recentByKey(db, project, key), []);
  writeFileSync(file, meta + prompt("question"));
  ingest();
  const before = recent();
  assert.equal(before.length, 1);
  ingest();
  assert.deepEqual(recentByKey(db, project, key), before);
  assert.deepEqual(recentByKey(db, "other", key), []);
  assert.deepEqual(recentEvents(db, project, "other"), []);
});

test("concurrent hooks share a cursor without losing distinct tool results or double-counting retries", async t => {
  const { path, raw, project, file, meta, recent } = fixture(t);
  writeFileSync(file, meta + prompt("question"));
  const events = new URL("../plugins/memory-companion/dist/events.js", import.meta.url);
  const script = `
    import { DatabaseSync } from "node:sqlite";
    import { observe } from ${JSON.stringify(events.href)};
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA busy_timeout=3000");
    const raw = JSON.parse(process.argv[2]);
    try { observe(db, process.argv[3], raw.session_id, raw); } finally { db.close(); }
  `;
  const jobs = [raw, raw, ...["a", "a", "b"].map(id => ({
    ...raw, transcript_path: null, hook_event_name: "PostToolUse", tool_use_id: id,
    tool_name: "Bash", tool_response: { exit_code: id === "a" ? 1 : 0 },
  }))].map(input => promisify(execFile)(process.execPath,
    ["--input-type=module", "-e", script, path, JSON.stringify(input), project], { timeout: 20_000 }));
  for (const result of await Promise.allSettled(jobs)) if (result.status === "rejected") throw result.reason;
  const entries = recent();
  assert.deepEqual(entries.map(e => e.kind).sort(), ["tool_result", "tool_result", "user"]);
  assert.equal(entries.filter(e => e.summary.includes("failed")).length, 1);
  assert.equal(entries.filter(e => e.summary.includes("succeeded")).length, 1);
});
