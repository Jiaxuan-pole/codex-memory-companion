import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { assertNudge, peer } from "./peer.mjs";
import { projectId } from "../plugins/memory-companion/dist/project.js";
import { boundProject } from "../plugins/memory-companion/dist/sessions.js";
import { Store } from "../plugins/memory-companion/dist/store.js";
import { advisorGuidance, recallGuidance } from "../plugins/memory-companion/dist/delivery.js";

export { answer } from "./peer.mjs";

export async function exercise(f, semantic = false) {
  if (semantic) delete f.env.COMPANION_ADVISOR;
  const home = join(f.codexHome, "memory-companion");
  const project = projectId(f.cwd);
  const store = new Store(home, project);
  const sessions = new Set();
  function guidanceCount(call, guidance) {
    assert.equal(typeof guidance, "string");
    assert.ok(guidance.length > 0);
    const developer = JSON.parse(call.input).filter(item => item.type === "message" && item.role === "developer")
      .flatMap(item => item.content ?? []).filter(part => part.type === "input_text")
      .map(part => part.text).join("\n");
    return developer.split(guidance).length - 1;
  }
  const question = semantic ? "How many berry cache jobs may run in parallel?" : "蓝莓缓存并发是多少？";
  let review = false;
  let reviewSent = false;
  const { server, calls, waitForOutput } = peer({
    recall: query => query === question ? store.list().find(n => n.text === "蓝莓缓存并发为 731") : undefined,
    main(tools) {
      if (!review || reviewSent) return;
      const tool = tools.find(t => t.name?.endsWith("memory_review"));
      if (!tool) return;
      reviewSent = true;
      return { type: "function_call", namespace: tool.namespace, name: tool.name, call_id: "call_review",
        id: "fc_review", arguments: "{}" };
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    appendFileSync(join(f.codexHome, "config.toml"), `
model_provider = "fixture"
model = "gpt-5.4"
[model_providers.fixture]
name = "Offline QA"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
supports_websockets = false
`);
    await f.install();
    async function turn(prompt) {
      const before = calls.length;
      // Only this disposable profile and the just-built plugin are present.
      const { stdout, stderr } = await f.codex("--no-daemon", "exec", "--ephemeral", "--skip-git-repo-check",
        "--dangerously-bypass-hook-trust", "--sandbox", "read-only", "--json", prompt);
      if (stderr.trim()) console.log("Codex:", stderr.slice(0, 800));
      const thread = stdout.trim().split("\n").map(line => JSON.parse(line)).find(e => e.type === "thread.started");
      assert.ok(thread?.thread_id && !sessions.has(thread.thread_id), "expected an independent Codex session");
      sessions.add(thread.thread_id);
      assert.equal(boundProject(home, thread.thread_id), project);
      const main = calls.slice(before).filter(call => call.role === "main");
      assert.ok(main[0]?.input.includes(prompt), "No main request reached the loopback peer");
      return main.at(-1);
    }

    const seed = await turn("记住：蓝莓缓存并发为 731");
    assert.match(seed.input, /Memory Companion.*Saved/s, "Codex did not receive the capture receipt");
    const [note] = store.list();
    assert.equal(note.text, "蓝莓缓存并发为 731");
    assert.ok(seed.input.includes(note.id));
    assert.equal(guidanceCount(seed, advisorGuidance), 0);
    assert.deepEqual(calls.map(c => c.role), ["main"], "explicit save must stay local");
    const pendingOutput = semantic ? waitForOutput() : undefined;
    const [next, output] = await Promise.all([turn(question), pendingOutput]);
    if (semantic) {
      assert.equal(guidanceCount(next, advisorGuidance), 1);
      assert.equal(guidanceCount(next, recallGuidance), 1);
      const roles = calls.map(c => c.role);
      assert.deepEqual(roles.filter(role => role !== "output"), ["main", "advisor", "main"], "unexpected recursion");
      assert.equal(roles.filter(role => role === "output").length, 1, "unexpected tool output count");
      assert.ok(calls.indexOf(output) > 1, "tool output preceded its advisor");
      assertNudge([calls[1], output], question, note);
      assert.doesNotMatch(calls[1].input, /蓝莓缓存并发为 731/);
      assert.ok(next.input.includes(`project/${note.id}.md`), "missing cited nudge");
      const records = JSON.parse(next.input)
        .filter(item => item.type === "message")
        .flatMap(item => item.content)
        .filter(part => part.type === "input_text")
        .flatMap(part => [...part.text.matchAll(/<recalled-memory\b([^>]*)>([\s\S]*?)<\/recalled-memory>/g)]);
      const record = records.find(([, attributes]) =>
        attributes.split(/\s+/).includes(`source="[[project/${note.id}.md]]"`));
      assert.ok(record, "missing recalled record for bound project note");
      const attributes = record[1].split(/\s+/);
      assert.ok(attributes.includes(`origin="${note.source}"`), "incorrect recalled note origin");
      assert.ok(attributes.includes(`recorded-at="${note.created}"`), "incorrect recalled note creation timestamp");
      assert.ok(record[2].includes(note.text), "missing note text inside its recalled record");
    }
    if (!semantic) {
      assert.match(next.input, /Memory Companion.*蓝莓缓存并发为 731/s);
      assert.equal(guidanceCount(next, advisorGuidance), 0);
      assert.equal(guidanceCount(next, recallGuidance), 1);
    }
    assert.ok(next.input.includes(note.text), "No recalled note in the second model input");
    console.log("PASS real Codex CLI + loopback Responses: capture receipt, new session received exact note");
    const before = calls.length;
    const irrelevant = await turn("页面上使用什么字体？");
    assert.doesNotMatch(irrelevant.input, /蓝莓缓存并发为 731/);
    assert.ok(!irrelevant.input.includes(note.id));
    assert.equal(guidanceCount(irrelevant, advisorGuidance), 0);
    if (semantic) {
      assert.deepEqual(calls.slice(before).map(c => c.role), ["advisor", "main"]);
      assert.equal(calls[before].query, "页面上使用什么字体？");
      assert.deepEqual(calls[before].paths, [`project/${note.id}.md`]);
      console.log("PASS native Codex → MCP → Terra (loopback) → note in main model input, unrelated query declined");
    }
    console.log("PASS unrelated session did not receive the note");
    review = true;
    const inspected = await turn("Please review the notes through the companion tool.");
    assert.ok(reviewSent, "MCP tool was not exposed to the model");
    const item = JSON.parse(inspected.input).find(i => i.type === "function_call_output" && i.call_id === "call_review");
    assert.match(JSON.stringify(item?.output ?? ""), /蓝莓缓存并发为 731/, "MCP could not read its bound project");
    console.log("PASS real Codex MCP round trip: bound project, exact stored note returned");

    if (!semantic) {
      const { stdout } = await f.codex("--no-daemon", "exec", "--skip-git-repo-check",
        "--dangerously-bypass-hook-trust", "--sandbox", "read-only", "--json", "更正：berry_limit = 742");
      const thread = stdout.trim().split("\n").map(line => JSON.parse(line)).find(e => e.type === "thread.started");
      assert.ok(thread?.thread_id);
      const events = store.activities(thread.thread_id);
      assert.equal(events.filter(e => e.kind === "user" && e.summary.includes("correction")).length, 1);
      assert.ok(events.some(e => e.kind === "assistant"), "missing real assistant event: " + JSON.stringify(events));
      for (const { id, ...activity } of events) {
        assert.match(id, /^[0-9a-f]{64}$/);
        assert.doesNotMatch(JSON.stringify(activity), /berry_limit|742|OK/);
      }
      assert.match(store.reflection(), /用户纠正/);
      console.log("PASS real non-ephemeral Codex rollout: one correction, assistant activity, redacted Reflection");
    }
  } finally {
    store.close();
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
    assert.equal(server.listening, false);
    console.log("CLEAN: Responses peer stopped");
  }
}
