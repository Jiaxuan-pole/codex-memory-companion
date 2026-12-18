import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fixture, local } from "../qa/fixture.mjs";
import { sourceEvent } from "../plugins/memory-companion/dist/agreements.js";
import { projectId } from "../plugins/memory-companion/dist/project.js";
import { bindSession } from "../plugins/memory-companion/dist/sessions.js";
import { Store } from "../plugins/memory-companion/dist/store.js";
import { advisorGuidance, recallGuidance } from "../plugins/memory-companion/dist/delivery.js";

const statement = "记个东西 当前视频的并发量是10";
const question = "当前视频并发量是多少";
const text = "2026-12-16，用户告知，当前视频并发量为 10。\n";

function setup(t) {
  const f = fixture();
  const home = join(f.codexHome, "memory-companion");
  const project = projectId(f.cwd);
  const store = new Store(home, project);
  t.after(() => {
    store.close();
    f.close();
  });
  const notes = join(f.codexHome, "memories", "extensions", "ad_hoc", "notes");
  const dir = join(f.codexHome, "sessions", "2026", "12", "16");
  mkdirSync(dir, { recursive: true });
  mkdirSync(notes, { recursive: true });
  const session = randomUUID(), turn = randomUUID();
  const rollout = join(dir, `rollout-2026-12-16T11-58-55-${session}.jsonl`);
  const file = join(notes, "2026-12-16T12-00-15-video-concurrency.md");
  const event = sourceEvent({ turn_id: turn }, statement);
  function ask(prompt, cwd = f.cwd, id = randomUUID(), turn_id = randomUUID()) {
    const input = JSON.stringify({ cwd, session_id: id, hook_event_name: "UserPromptSubmit", turn_id, prompt });
    const stdout = execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(local, "dist/hook.js")],
      { cwd, env: f.env, input, encoding: "utf8", timeout: 5000 });
    return stdout ? JSON.parse(stdout) : {};
  }
  function writeReceipt(cwd = f.cwd, id = session, token = turn, target = file) {
    const at = new Date(2026, 11, 16, 12, 0, id === session ? 15 : 30, 353);
    const script = `notes_dir=${notes}\nmkdir -p "$notes_dir" && note_path="$notes_dir/$(date '+%Y-%m-%dT%H-%M-%S')-video-concurrency.md" && (set -C; printf '%s\\n' '${text.trim()}' > "$note_path") && cat "$note_path"`;
    const row = item => ({ type: "event_msg", timestamp: at.toISOString(), payload: {
      type: "item_completed", thread_id: id, turn_id: token, completed_at_ms: at.valueOf(), item,
    } });
    const items = [
      { type: "session_meta", payload: { id, cwd } },
      row({ type: "UserMessage", content: [{ type: "text", text: statement + "\n" }] }),
      row({ type: "CommandExecution", command: ["/bin/zsh", "-lc", script],
        status: "completed", exit_code: 0, aggregated_output: text }),
    ];
    writeFileSync(rollout.replace(session, id), items.map(x => JSON.stringify(x) + "\n").join(""));
    writeFileSync(target, text);
  }
  bindSession(home, session, project);
  return { store, ask, writeReceipt, f, file, session, turn, event };
}

test("a bound 0.3 missed turn can be recovered from a native write, never in another project or after forget", t => {
  const { store, ask, writeReceipt, f, file, session, event } = setup(t);
  writeReceipt();
  assert.deepEqual(ask(question), {}, "a binding without a matching project turn is insufficient");
  store.beginTurn(session, event);
  assert.deepEqual(ask(question, f.other), {});
  const recalled = ask(question);
  const [note] = store.list();
  assert.equal(note.source, "native");
  assert.equal(note.scope, "project");
  assert.match(recalled.systemMessage, /已同步.*原生便签.*视频.*并发量.*10/);
  assert.ok(recalled.hookSpecificOutput.additionalContext.includes(note.id));
  assert.ok(recalled.hookSpecificOutput.additionalContext.includes(recallGuidance));
  assert.ok(!recalled.hookSpecificOutput.additionalContext.includes(advisorGuidance));
  assert.equal(recalled.systemMessage.split("已同步").length - 1, 1);
  assert.equal(store.traces().filter(x => x.action === "saved" && x.event === event).length, 1);
  assert.equal(store.forget(note.id), true);
  assert.deepEqual(ask(question), {});
  assert.deepEqual(store.list(), []);
  assert.equal(readFileSync(file, "utf8"), text);
});

test("the same saved turn cannot be re-imported from a later native write, even after deletion", t => {
  const { store, ask, writeReceipt, f, session, turn } = setup(t);
  const saved = ask(statement, f.cwd, session, turn);
  assert.match(saved.systemMessage, /已保存.*本项目.*当前视频的并发量是10/);
  const [note] = store.list();
  assert.ok(saved.hookSpecificOutput.additionalContext.includes(note.id));
  assert.deepEqual(ask(statement, f.cwd, session, turn), {});
  assert.equal(store.forget(note.id), true);
  writeReceipt();
  assert.deepEqual(ask(question), {});
  assert.deepEqual(store.list(), []);
});

test("a local note is not a second chance to override a rejected decision", t => {
  const { store, writeReceipt, session, event, ask } = setup(t);
  store.beginTurn(session, event);
  store.finishCapture(session, event);
  writeReceipt();
  assert.deepEqual(ask(question), {});
  assert.deepEqual(store.list(), []);
});

test("a previously consumed turn cannot claim another project's later file with identical text and suffix", t => {
  const { store, writeReceipt, session, event, f, file } = setup(t);
  store.beginTurn(session, event);
  writeReceipt();
  assert.equal(store.syncNative().length, 1);
  const home = join(f.codexHome, "memory-companion");
  const other = new Store(home, projectId(f.other));
  try {
    const id = randomUUID(), turn = randomUUID();
    bindSession(home, id, projectId(f.other));
    other.beginTurn(id, sourceEvent({ turn_id: turn }, statement));
    writeReceipt(f.other, id, turn, join(dirname(file), "2026-12-16T12-00-30-video-concurrency.md"));
    assert.deepEqual(store.syncNative(), []);
    const [imported] = other.syncNative();
    assert.equal(imported.text, store.list()[0].text);
    assert.notEqual(imported.id, store.list()[0].id);
  } finally {
    other.close();
  }
});

test("a stale native discovery from a second window cannot duplicate a save or undo deletion", async t => {
  const { store, f, session, event, writeReceipt } = setup(t);
  const { nativeFacts } = await import("../plugins/memory-companion/dist/native.js");
  const { importFacts } = await import("../plugins/memory-companion/dist/notes.js");
  const { openDatabase } = await import("../plugins/memory-companion/dist/database.js");
  const home = join(f.codexHome, "memory-companion");
  const project = projectId(f.cwd);
  store.beginTurn(session, event);
  writeReceipt();
  const stale = nativeFacts(home, project, new Set());
  assert.equal(stale.length, 1);
  const [note] = store.syncNative();
  const second = openDatabase(home);
  try {
    assert.deepEqual(importFacts(second, project, stale), []);
    assert.equal(store.traces().length, 1);
    assert.equal(store.forget(note.id), true);
    assert.deepEqual(importFacts(second, project, stale), []);
    assert.deepEqual(store.list(), []);
  } finally {
    second.close();
  }
});
