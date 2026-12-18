import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { finalReport, projectEntries } from "../plugins/memory-companion/dist/project-events.js";
import { hasProjectEvidence, projectFacts } from "../plugins/memory-companion/dist/project-extract.js";
import { projectId } from "../plugins/memory-companion/dist/project.js";
import { bindSession } from "../plugins/memory-companion/dist/sessions.js";

const session = "private-thread", turn = "private-turn";
const line = (type, payload) => JSON.stringify({ type, payload }) + "\n";
const response = payload => line("response_item", payload);
const message = (role, text, phase) => response({ type: "message", role, phase,
  content: [{ type: role === "user" ? "input_text" : "output_text", text }] });
const completed = (item, turn_id = turn) =>
  line("event_msg", { type: "item_completed", thread_id: session, turn_id, item });
const context = (cwd, turn_id = turn) => line("turn_context", { cwd, turn_id });

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "project-events-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "memory-companion"), cwd = join(root, "project");
  const dir = join(root, "sessions", "2026", "12", "17");
  mkdirSync(cwd);
  mkdirSync(dir, { recursive: true });
  const transcript = join(dir, "rollout-test.jsonl");
  const meta = line("session_meta", { id: session, cwd });
  writeFileSync(transcript, meta);
  const job = { session, turn, project: projectId(cwd), transcript, cursor: Buffer.byteLength(meta) };
  bindSession(home, session, job.project);
  return { root, cwd, home, job, append: text => appendFileSync(transcript, text),
    read: changes => projectEntries(home, { ...job, ...changes }) };
}

test("mirrored messages keep one opaque source, and only confirmed final text is a report", t => {
  const f = fixture(t);
  const prompt = "改用批量写入", lastMessage = "队列现已按 20 条一批写入。";
  f.append(context(f.cwd) + message("user", prompt) +
    completed({ type: "UserMessage", content: [{ type: "text", text: prompt + "\n" }] }) +
    message("assistant", "准备修改队列", "commentary") + message("assistant", lastMessage) +
    completed({ type: "AgentMessage", phase: "final_answer", content: [{ type: "Text", text: lastMessage }] }));
  const first = f.read({ prompt, lastMessage });
  assert.deepEqual(first.entries.map(e => [e.kind, e.text, e.final]), [
    ["user", prompt, undefined], ["assistant", "准备修改队列", false], ["assistant", lastMessage, true],
  ]);
  assert.equal(new Set(first.entries.map(e => e.id)).size, 3);
  assert.deepEqual(f.read(), first);
  assert.doesNotMatch(JSON.stringify(first), /private-thread|private-turn|rollout-test|project-events-/);
});

test("host failure beats the mirrored command envelope, and arbitrary tool output cannot claim success", t => {
  const f = fixture(t);
  f.append(response({ type: "function_call", call_id: "x", name: "exec_command", arguments: '{"cmd":"check"}' }) +
    response({ type: "function_call_output", call_id: "x", output: "Exit code: 0\nOutput:\ndone" }) +
    completed({ type: "CommandExecution", id: "x", command: ["check"], status: "failed", exit_code: 1, aggregated_output: "broken" }) +
    completed({ type: "CommandExecution", id: "y", command: ["verify"], status: "completed", exit_code: 0, aggregated_output: "passed" }) +
    response({ type: "custom_tool_call", call_id: "z", name: "deploy", input: "target" }) +
    response({ type: "custom_tool_call_output", call_id: "z", output: '{"ok":true}' }));
  const { entries } = f.read();
  assert.deepEqual(entries.map(e => [e.kind, e.tool, e.success]), [
    ["tool_call", "exec_command", undefined], ["tool_result", "exec_command", false],
    ["tool_call", "exec_command", undefined], ["tool_result", "exec_command", true],
    ["tool_call", "deploy", undefined], ["tool_result", "deploy", undefined],
  ]);
  assert.equal(entries[1].text, "broken");
});

test("completed output wrappers cannot certify success or mask a failed host command in either order", t => {
  const f = fixture(t);
  const wrapped = call_id => response({ type: "function_call_output", call_id, status: "completed", output: "delivered" });
  const failed = id => completed({ type: "CommandExecution", id, status: "completed", exit_code: 1, aggregated_output: "check failed" });
  const generic = completed({ type: "CommandExecution", id: "d", status: "completed", aggregated_output: "done" });
  f.append(wrapped("a") + failed("a") + failed("b") + wrapped("b") + wrapped("c") + generic + failed("d") + generic);
  const results = f.read().entries.filter(e => e.kind === "tool_result");
  assert.deepEqual(results.map(e => [e.success, e.text]), [
    [false, "check failed"], [false, "check failed"], [undefined, "delivered"], [false, "check failed"],
  ]);
});

test("Stop freezes the byte range and a partial UTF-8 record is not consumed until LF", t => {
  const f = fixture(t);
  const start = message("user", "修改缓存");
  const end = Buffer.from(message("assistant", "缓存改为十分钟", "final_answer"));
  const cut = end.indexOf("十") + 1;
  f.append(start);
  f.append(end);
  const cursor = f.job.cursor + Buffer.byteLength(start);
  const partial = f.read({ until: cursor + cut });
  assert.deepEqual(partial.entries.map(e => e.text), ["修改缓存"]);
  assert.equal(partial.cursor, cursor);
  assert.deepEqual(f.read({ cursor, until: cursor + end.length - 1 }), { entries: [], cursor });
  const rest = f.read({ cursor });
  assert.equal(rest.cursor, cursor + end.length);
  assert.deepEqual(rest.entries.map(e => e.text), ["缓存改为十分钟"]);
  assert.deepEqual(f.read({ cursor: rest.cursor }).entries, []);
});

test("a missing origin never authorizes history; turn markers, project changes and the next prompt delimit evidence", t => {
  const f = fixture(t);
  f.append(message("assistant", "old unmarked", "final_answer") +
    context(f.cwd, "old") + message("user", "old turn") +
    context(f.root, turn) + message("assistant", "foreign project", "final_answer") +
    context(f.cwd) + completed({ type: "UserMessage", content: [{ type: "text", text: "current" }] }) +
    message("assistant", "current report", "final_answer") +
    message("user", "next prompt") + message("assistant", "next report", "final_answer"));
  assert.deepEqual(f.read({ cursor: -1 }).entries.map(e => e.text), ["current", "current report"]);
  assert.deepEqual(f.read({ cursor: -1, turn: "never-seen" }).entries, []);
});

test("only a bound Stop can supply missing transcript evidence; an explicit invalid path is not a fallback", t => {
  const f = fixture(t);
  const host = { cursor: -1, prompt: "切换写入方式", lastMessage: "已切换为批量写入。" };
  f.append(message("assistant", "unmarked history", "final_answer"));
  const current = f.read({ ...host, transcript: undefined });
  assert.deepEqual(current.entries.map(e => [e.text, e.final]), [[host.prompt, undefined], [host.lastMessage, true]]);
  assert.deepEqual(f.read(host).entries, current.entries);
  const outside = join(f.root, "outside.jsonl");
  writeFileSync(outside, line("session_meta", { id: session, cwd: f.cwd }) + context(f.cwd) + message("user", "outside"));
  assert.deepEqual(f.read({ ...host, transcript: outside }), { entries: [], cursor: -1 });
  bindSession(f.home, session, projectId(f.root));
  assert.deepEqual(f.read({ ...host, transcript: undefined }), { entries: [], cursor: -1 });
});

test("reasoning, injected prompts, secrets and raw local identifiers never reach the classifier", t => {
  const f = fixture(t);
  f.append(message("developer", "hidden policy") + message("user", "<environment_context>hidden</environment_context>") +
    message("assistant", "hidden thinking", "analysis") +
    completed({ type: "AgentMessage", content: [{ type: "reasoning", text: "hidden" }] }) +
    line("event_msg", { type: "user_message", thread_id: "other", message: "hidden thread" }) +
    message("assistant", "Authorization: Bearer hidden-token") +
    response({ type: "function_call", name: "read", arguments: `open /tmp/private-file in ${session}` }) +
    message("assistant", "缓存按租户隔离。", "final_answer"));
  const entries = f.read().entries;
  assert.deepEqual(entries.map(e => e.kind), ["tool_call", "assistant"]);
  assert.doesNotMatch(JSON.stringify(entries), /hidden|private-file|private-thread|private-turn|\/tmp/);
});

test("local paths after punctuation and embedded identities stay out of messages and tool data", t => {
  const f = fixture(t);
  const report = "缓存已更新，路径:/tmp/rollout-private-thread.jsonl。";
  f.append(message("assistant", report, "final_answer") +
    message("assistant", "记录已写入 rollout-private-thread.jsonl。", "final_answer") +
    response({ type: "function_call", call_id: "x", name: "read", arguments: "file:/tmp/cache-local.txt" }) +
    response({ type: "function_call_output", call_id: "x", output: "trace-private-turn.log and rollout-private-thread.jsonl" }) +
    message("assistant", "缓存改为按项目隔离。", "final_answer"));
  const { entries } = f.read({ lastMessage: report });
  assert.deepEqual(entries.filter(e => e.kind === "assistant").map(e => e.text), ["缓存改为按项目隔离。"]);
  assert.doesNotMatch(JSON.stringify(entries), /private-thread|private-turn|rollout-|cache-local|\/tmp/);
});

test("mixed final reports retain independent prose without code, sensitive sentences or a clipped fence", t => {
  const f = fixture(t);
  const report = [
    "缓存已改为分段写入，尚未部署。", "````ts", "const token = 'private-canary';", "```",
    "此处只是示例：服务已部署。", "````", "密码是secret-canary。队列回归测试通过。",
    "~~~sh", "echo hidden-command", "~~~", "```", "不完整代码中的结论。",
  ].join("\n");
  f.append(message("assistant", report, "final_answer"));
  const expected = "缓存已改为分段写入，尚未部署。\n队列回归测试通过。";
  const { entries } = f.read({ lastMessage: report });
  assert.deepEqual(entries.map(e => [e.kind, e.final, e.text]), [["assistant", true, expected]]);
  assert.deepEqual(f.read({ transcript: undefined, lastMessage: report }).entries, entries);
});

for (const [header, historical, marker] of [
  ["刚才记忆秘书提醒我：", ["已将 export_limit 改为 12。"], ""],
  ["记忆秘书提醒：", ["已将 export_limit 改为 12。", "已将 batch_limit 改为 4。"], "-"],
  ["The secretary reminded me:", ["The export limit was changed to 12.", "The batch limit was changed to 4."], "numbered"],
]) {
  test(`fenced final reports retain historical attribution: ${header}`, t => {
    const f = fixture(t);
    const list = historical.map((text, index) => marker === "numbered" ? `${index + 1}. ${text}` :
      marker ? `${marker} ${text}` : text);
    const raw = [header, ...list, "```js", "const fence_canary = 42;", "```", "密码是secret-canary。"].join("\n");
    f.append(message("assistant", raw, "final_answer"));
    const transcript = f.read({ lastMessage: raw }).entries;
    const stop = f.read({ transcript: undefined, cursor: -1, lastMessage: raw }).entries;
    assert.equal(transcript.length, 1);
    assert.deepEqual(stop, transcript);
    assert.equal(finalReport(raw, f.job), transcript[0].text);
    assert.doesNotMatch(JSON.stringify(transcript), /fence_canary|secret-canary|```/);
    const facts = historical.map(text => ({ text, stage: "changed", evidence: [transcript[0].id] }));
    assert.equal(hasProjectEvidence(transcript), false);
    assert.deepEqual(projectFacts(facts, transcript), []);
  });
}

test("fenced historical advice cannot erase an independent current outcome", t => {
  const f = fixture(t);
  const historical = "已将 export_limit 改为 12。";
  const current = "已将 queue_limit 改为 14。";
  const raw = ["刚才记忆秘书提醒我：", historical, "```js", "const fence_canary = 42;", "```",
    "密码是secret-canary。", current].join("\n");
  f.append(message("assistant", raw, "final_answer"));
  const entries = f.read({ lastMessage: raw }).entries;
  assert.equal(entries.length, 1);
  assert.equal(finalReport(raw, f.job), entries[0].text);
  assert.doesNotMatch(JSON.stringify(entries), /fence_canary|secret-canary|```/);
  const old = { text: historical, stage: "changed", evidence: [entries[0].id] };
  const fresh = { text: current, stage: "changed", evidence: [entries[0].id] };
  assert.equal(hasProjectEvidence(entries), true);
  assert.deepEqual(projectFacts([old, fresh], entries), [fresh]);
});

test("wrapped credentials never reach project entries while independent sentences survive", t => {
  const before = "服务已启用批量写入。";
  const after = "队列回归测试通过。";
  for (const secret of [
    "已将数据库密码改为\nfixture-only-123，并已更新配置。",
    "Updated the database password to\nfixture-only-456, then updated configuration.",
  ]) {
    for (const separator of ["\n", " "]) {
      const f = fixture(t);
      const report = ["缓存已改为 8", before, `${secret}${separator}${after}`].join("\n");
      f.append(message("assistant", report, "final_answer"));
      const transcript = f.read({ lastMessage: report }).entries;
      const stop = f.read({ transcript: undefined, lastMessage: report }).entries;
      assert.deepEqual(transcript.map(e => [e.kind, e.final, e.text]),
        [["assistant", true, `${before}\n${after}`]]);
      assert.deepEqual(stop, transcript);
      assert.doesNotMatch(JSON.stringify([transcript, stop]), /fixture-only/);
    }
  }
});

test("a clipped transcript must re-establish the turn and a long report must not drop half a claim", t => {
  const f = fixture(t);
  const complete = "后台队列已改为串行执行。";
  f.append(context(f.cwd) + response({ type: "reasoning", data: "x".repeat(600_000) }) +
    message("assistant", "ambiguous tail", "final_answer"));
  assert.deepEqual(f.read().entries, []);
  f.append(context(f.cwd) +
    message("assistant", complete + "详情".repeat(1990) + "服务已部署，但此次仅为演练，不代表实际上线。", "final_answer"));
  assert.deepEqual(f.read().entries.map(e => [e.text, e.final]), [[complete, true]]);
});

test("a long reasoning record before the cursor cannot transfer a previous turn's delayed final", t => {
  for (const length of [70 * 1024, 600 * 1024]) {
    const f = fixture(t);
    const previous = context(f.cwd, "old") + message("user", "previous request") +
      response({ type: "reasoning", data: "x".repeat(length) });
    const cursor = f.job.cursor + Buffer.byteLength(previous);
    f.append(previous + message("assistant", "previous delayed final", "final_answer") +
      context(f.cwd) + message("assistant", "current report", "final_answer"));
    assert.deepEqual(f.read({ cursor }).entries.map(e => e.text), ["current report"]);
  }
});

test("a matching turn marker still establishes a resumed turn across a 70 KiB reasoning record", t => {
  const f = fixture(t);
  const prior = context(f.cwd) + response({ type: "reasoning", data: "x".repeat(70 * 1024) });
  f.append(prior + message("assistant", "same turn report", "final_answer"));
  assert.deepEqual(f.read({ cursor: f.job.cursor + Buffer.byteLength(prior) }).entries.map(e => e.text), ["same turn report"]);
});

test("a cursor in the previous turn cannot promote its late untagged final; same-turn resumes do not replay", t => {
  const f = fixture(t);
  const prior = context(f.cwd, "old") + message("user", "previous request");
  f.append(prior);
  const cursor = f.job.cursor + Buffer.byteLength(prior);
  f.append(message("assistant", "prior delayed final", "final_answer") +
    context(f.cwd) + message("user", "this request"));
  const current = f.read({ cursor });
  assert.deepEqual(current.entries.map(e => e.text), ["this request"]);
  f.append(message("assistant", "current final", "final_answer"));
  assert.deepEqual(f.read({ cursor: current.cursor }).entries.map(e => e.text), ["current final"]);
});
