import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { assertFact, assertNudge, peer } from "./peer.mjs";
import { fixture } from "./fixture.mjs";
import { projectId } from "../plugins/memory-companion/dist/project.js";
import { Store } from "../plugins/memory-companion/dist/store.js";
import { advisorGuidance, recallGuidance } from "../plugins/memory-companion/dist/delivery.js";

const f = fixture();
delete f.env.COMPANION_ADVISOR;
const store = new Store(join(f.codexHome, "memory-companion"), projectId(f.cwd));
const question = "How many parallel operations may run?";
const sources = new Map();
const holds = new Map();
const release = Promise.withResolvers();
const { server, calls: observed, waitForOutput } = peer({
  classify: query => ({ classification: "personal", quote: query }),
  recall: query => {
    if (!holds.has(query)) return sources.get(query);
    holds.get(query).resolve();
    return release.promise;
  },
});
server.listen(0, "127.0.0.1");
await once(server, "listening");

let sourceTurn = 0;
async function invoke(plugin, cwd, session, event, prompt = "", fields = {}) {
  const proc = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", join(plugin, "dist/hook.js")],
    { env: f.env, cwd, stdio: "pipe", timeout: 16000 });
  let stdout = "", stderr = "";
  proc.stdout.setEncoding("utf8").on("data", part => { stdout += part; });
  proc.stderr.setEncoding("utf8").on("data", part => { stderr += part; });
  proc.stdin.end(JSON.stringify({ cwd, session_id: session, hook_event_name: event, turn_id: `turn-${++sourceTurn}`, prompt, ...fields }));
  const [status] = await once(proc, "close");
  assert.equal(status, 0, stderr);
  assert.equal(stderr.trim(), "");
  return stdout.trim() ? JSON.parse(stdout) : {};
}

let mcp;
try {
  appendFileSync(join(f.codexHome, "config.toml"), `
model = "gpt-6.1-terra"
model_provider = "fixture"
[model_providers.fixture]
name = "Secretary QA"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
supports_websockets = false
`);
  await f.install();
  const { stdout } = await f.codex("plugin", "add", "memory-companion@companion", "--json");
  const plugin = JSON.parse(stdout).installedPath;
  mcp = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "dist/mcp.js"],
    { cwd: plugin, env: f.env, stdio: ["pipe", "pipe", "inherit"] });
  const responses = createInterface({ input: mcp.stdout })[Symbol.asyncIterator]();
  let serial = 0;
  const call = async (method, params) => {
    mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++serial, method, params }) + "\n");
    return JSON.parse((await responses.next()).value).result;
  };
  await call("initialize", { protocolVersion: "2025-11-25" });
  assert.equal(observed.length, 0);
  const submit = (prompt, session = "first", cwd = f.cwd) =>
    invoke(plugin, cwd, session, "UserPromptSubmit", prompt);
  const saved = await submit("记住：并发上限为七个");
  assert.match(saved.hookSpecificOutput.additionalContext, /Saved project/);
  assert.match(saved.systemMessage, /记忆秘书 · 已保存 · 本项目｜并发上限为七个/);
  assert.equal(observed.length, 0);
  const [note] = store.list();
  sources.set(question, note);
  const firstOutput = waitForOutput();
  const [a, recalledOutput] = await Promise.all([submit(question, "second"), firstOutput]);
  assert.equal(a.systemMessage, undefined);
  assert.match(a.hookSpecificOutput.additionalContext, /并发上限为七个/);
  assert.ok(advisorGuidance.length > 0);
  assert.equal(a.hookSpecificOutput.additionalContext.split(advisorGuidance).length - 1, 1);
  assert.ok(a.hookSpecificOutput.additionalContext.includes(recallGuidance));
  assert.ok(a.hookSpecificOutput.additionalContext.includes(`project/${note.id}.md`));
  assertNudge([observed[0], recalledOutput], question, note);
  assert.match(observed[0].xml, /^<kibitzer-seed /);
  assert.equal(observed[0].events.at(-1).kind, "prompt");
  assert.doesNotMatch(observed[0].input, /七个/);
  const firstEvents = store.activities("second");
  assert.deepEqual(firstEvents.map(e => e.kind), ["user"]);
  assert.deepEqual(await submit(question, "second"), {});
  assert.equal(observed.length, 2, "already delivered note woke the advisor again");
  const style = "我习惯回答先说结论";
  const preference = await submit(style, "second");
  assert.match(preference.hookSpecificOutput.additionalContext, /Saved global rule/);
  assert.match(preference.systemMessage, /已保存 · 通用偏好｜我习惯回答先说结论/);
  assert.equal(observed.length, 3, "successful classification started another advisor turn");
  const fact = observed.at(-1);
  assertFact(fact, style);
  assert.doesNotMatch(fact.raw, /How many|七个|<kibitzer-/);
  assert.ok(!fact.raw.includes(note.id));
  assert.doesNotMatch(JSON.stringify(fact.job.events), /How many|我习惯/);
  const nextEvents = store.activities("second").slice(firstEvents.length);
  assert.deepEqual(nextEvents.map(e => e.kind), ["user", "user"]);
  assert.ok(!nextEvents.some(e => e.id === firstEvents[0].id));
  assert.doesNotMatch(JSON.stringify([...firstEvents, ...nextEvents]), /How many|我习惯/);
  console.log("PASS installed hooks: cited recall, independent fact extraction and redacted activity");
  const beforeOther = observed.length;
  const b = await invoke(plugin, f.other, "third", "SessionStart");
  assert.equal(b.systemMessage, undefined);
  assert.ok(!b.hookSpecificOutput.additionalContext.includes(advisorGuidance));
  assert.doesNotMatch(JSON.stringify(b), /七个/);
  const other = await submit("记住：导出记录保留两天", "fourth", f.other);
  assert.match(other.systemMessage, /已保存 · 本项目｜导出记录保留两天/);
  assert.deepEqual(await submit(question, "third", f.other), {});
  const short = "我希望你以后回复使用简短段落";
  const result = await submit(short, "third", f.other);
  assert.match(result.systemMessage, /已保存 · 通用偏好｜我希望你以后回复使用简短段落/);
  assert.deepEqual(observed.slice(beforeOther).map(o => o.role), ["advisor", "fact"]);
  assert.equal(observed[beforeOther].query, question);
  assert.equal(observed[beforeOther].paths.length, 1);
  assertFact(observed.at(-1), short);
  for (const call of observed.slice(beforeOther)) {
    assert.doesNotMatch(call.raw, /七个/);
    assert.ok(!call.raw.includes(note.id));
  }
  const review = await call("tools/call", { name: "memory_review", arguments: {}, _meta: { sessionId: "third" } });
  assert.match(JSON.stringify(review), /先说结论/);
  assert.doesNotMatch(JSON.stringify(review), /七个/);
  const count = observed.length;
  assert.deepEqual(await submit("API_KEY=never-share-this", "third", f.other), {});
  assert.equal(observed.length, count);
  assert.ok(!observed.some(o => o.raw.includes("never-share-this")));
  console.log("PASS separate project: global preference only; private notes absent from MCP, hook and model payload");
  const view = async (sessionId, view) => {
    const reply = await call("tools/call", { name: "memory_review", arguments: { view }, _meta: { sessionId } });
    assert.equal(reply.isError, false);
    return reply.content[0].text;
  };
  await submit("记住：小林负责设计", "first");
  await submit("更正：小林负责测试", "first");
  assert.match(await view("second", "people"), /小林负责测试/);
  assert.doesNotMatch(await view("first", "people"), /小林负责设计/);
  assert.doesNotMatch(await view("third", "people"), /小林/);
  await submit("记住：发布前先备份");
  await submit("你又违反了约定：发布前先备份");
  await invoke(plugin, f.cwd, "first", "Stop");
  assert.match(await view("first", "agreements"), /×1/);
  assert.match(await view("second", "reflection"), /breach/);
  assert.doesNotMatch(await view("third", "agreements"), /发布前先备份/);
  assert.doesNotMatch(await view("third", "reflection"), /breach/);
  assert.match(await view("first", "dream"), /优先恢复/);
  const forbidden = await call("tools/call", {
    name: "memory_review", arguments: { view: "forget" }, _meta: { sessionId: "first" },
  });
  assert.equal(forbidden.isError, true);
  console.log("PASS read-only MCP views: corrected person, event-scoped breach, Reflection/Dream, project boundary");
  await invoke(plugin, f.cwd, "tools", "SessionStart");
  const event = tool_response => invoke(plugin, f.cwd, "tools", "PostToolUse", "", {
    turn_id: "turn-tools", tool_use_id: "same-execution", tool_name: "Bash", tool_response,
    tool_input: { command: "cat settings.ts" },
  });
  const before = observed.length;
  await event("unknown");
  const pending = store.activities("tools");
  assert.deepEqual(pending.map(e => e.summary), ["Bash unknown"]);
  const seed = observed[before];
  assert.equal(seed.query, "settings.ts");
  assert.match(seed.xml, /^<kibitzer-seed /);
  assert.equal(observed.length, before + 1);
  await event({ exit_code: 1 });
  const settled = store.activities("tools");
  assert.deepEqual(settled.map(e => e.summary), ["Bash failed"]);
  assert.equal(settled[0].id, pending[0].id);
  assert.equal(observed.length, before + 1, "new status without a new candidate woke the advisor");
  await submit("记住：settings.ts 的并发参数是 11");
  const [setting] = store.list();
  sources.set("settings.ts", setting);
  const pendingOutput = waitForOutput();
  const [toolHook, toolOutput] = await Promise.all([event({ exit_code: 1 }), pendingOutput]);
  assert.ok(toolHook.hookSpecificOutput.additionalContext.includes(`project/${setting.id}.md`));
  assert.ok(toolHook.hookSpecificOutput.additionalContext.includes(setting.text));
  assert.equal(toolHook.systemMessage, undefined);
  assert.equal(toolHook.hookSpecificOutput.additionalContext.split(advisorGuidance).length - 1, 1);
  assert.deepEqual(store.activities("tools"), settled);
  assert.deepEqual(observed.slice(before).map(c => c.role), ["advisor", "advisor", "output"]);
  const wake = observed[before + 1];
  assertNudge([wake, toolOutput], "settings.ts", setting);
  assert.match(wake.xml, /^<kibitzer-wake /);
  assert.equal(wake.thread, seed.thread);
  assert.ok(seed.paths.some(path => wake.input.includes(path)), "resident lost its earlier advisor context");
  assert.deepEqual(wake.paths, [`project/${setting.id}.md`]);
  assert.ok(wake.events.every(e => e.cursor > seed.events.at(-1).cursor), "wake replayed old events");
  assert.doesNotMatch(wake.xml, /cat settings\.ts|same-execution|turn-tools/);
  console.log("PASS stable tool event upgraded in place; only a new candidate wakes the resident with a delta");

  // Hold both advisor slots until the installed prompt hook returns its actual save receipt.
  for (const session of ["busy-a", "busy-b"]) {
    await invoke(plugin, f.cwd, session, "SessionStart");
    const path = `${session}.ts`;
    const started = Promise.withResolvers();
    holds.set(path, started);
    const timeout = AbortSignal.timeout(15000);
    const entered = Promise.race([started.promise, once(timeout, "abort").then(() => {
      throw new Error(`Missing advisor request for ${path}`);
    })]);
    assert.deepEqual(await invoke(plugin, f.cwd, session, "PreToolUse", "", {
      tool_name: "Read", tool_input: { path },
    }), {});
    await entered;
  }
  for (const [session, prompt] of [["third-session", "缩略图队列的超时时间是30秒"], ["busy-a", "导出队列的超时时间是45秒"]]) {
    const checkpoint = observed.length;
    const receipt = await submit(prompt, session);
    assert.deepEqual(observed.slice(checkpoint).map(call => call.role), ["fact"],
      `${session}: the new fact must be classified before the old tool responses are released`);
    assert.equal(receipt.systemMessage, `记忆秘书 · 已保存 · 本项目｜${prompt}`);
    const stored = store.list().filter(n => n.text === prompt);
    assert.equal(stored.length, 1);
    assert.ok(receipt.hookSpecificOutput.additionalContext.includes(stored[0].id));
    console.log(`PASS ${session}: a new fact is stored once before the two older tool responses finish`);
  }
} finally {
  release.resolve();
  try {
    if (mcp && mcp.exitCode === null) {
      mcp.stdin.end();
      const [status] = await once(mcp, "exit");
      assert.equal(status, 0);
      assert.ok(!readdirSync(join(f.codexHome, "memory-companion")).some(p => p.startsWith("bridge-")));
    }
  } finally {
    store.close();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    f.close();
    console.log("CLEAN: temporary MCP, model peer and profiles closed");
  }
}
