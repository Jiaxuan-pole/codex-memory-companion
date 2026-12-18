import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fixture, root } from "./fixture.mjs";
import { answer, assertFact, assertNudge, envelope, exposedTools, toolRequest } from "./peer.mjs";
import { eventSessionKey } from "../plugins/memory-companion/dist/events.js";
import { projectId } from "../plugins/memory-companion/dist/project.js";
import { boundProject } from "../plugins/memory-companion/dist/sessions.js";
import { Store } from "../plugins/memory-companion/dist/store.js";
import { advisorGuidance, recallGuidance } from "../plugins/memory-companion/dist/delivery.js";

const request = "视频导出队列正在调整并发配置";
const question = "视频导出并发上限是多少？";
const changed = "已将视频导出并发上限改为 12。";
const verified = "视频导出并发上限回归测试已通过。";
const report = `${changed}\n${verified}`;

async function scenario(ephemeral) {
  const mode = ephemeral ? "ephemeral" : "persistent";
  const f = fixture();
  delete f.env.COMPANION_ADVISOR;
  delete f.env.COMPANION_PROJECT_FACTS;
  f.env.COMPANION_MARKETPLACE = root;
  const home = join(f.codexHome, "memory-companion");
  const project = projectId(f.cwd);
  const calls = [], sessions = new Set(), notes = [];
  const diagnostics = new Set();
  let peerError;

  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || !req.url.endsWith("/responses")) return res.writeHead(404).end();
    try {
      req.setEncoding("utf8");
      let raw = "";
      for await (const part of req) raw += part;
      const body = JSON.parse(raw);
      const call = { raw, model: body.model, thread: body.client_metadata?.thread_id, turn: body.client_metadata?.turn_id,
        input: JSON.stringify(body.input), tools: exposedTools(body).names };
      const index = calls.push(call);
      const reply = text => answer(res, { type: "message", id: `msg_${index}`, role: "assistant",
        phase: "final_answer", content: [{ type: "output_text", text }] });
      if (body.model === "gpt-5.4") {
        call.role = "main";
        return reply(call.input.includes(request) ? report : "收到。");
      }
      const last = body.input.at(-1);
      if (last.type === "function_call_output" || last.type === "custom_tool_call_output") {
        Object.assign(call, { role: "output", callId: last.call_id, output: JSON.stringify(last.output) });
        res.once("finish", () => server.emit("tool-output", call));
        return reply("Done");
      }
      const text = body.input.findLast(item => item.role === "user").content.at(-1).text.trim();
      if (text.startsWith("{")) {
        const job = JSON.parse(text);
        if (!Array.isArray(job.entries)) {
          Object.assign(call, { role: "fact", job });
          return reply(JSON.stringify({ id: null, classification: "none", quote: null, inspect: false }));
        }
        call.role = "project";
        const final = job.entries.find(e => e.kind === "assistant" && e.final === true && e.text === report);
        assert.ok(final?.id, `${mode}: extraction did not receive the actual final report`);
        assert.deepEqual(Object.keys(job), ["entries"]);
        assert.ok(!job.entries.some(e => e.kind === "user" && e.text.includes("12")));
        call.evidence = final.id;
        return reply(JSON.stringify({ facts: [changed, verified].map((text, i) => ({
          text, stage: i ? "verified" : "changed", evidence: [final.id], key: null,
        })) }));
      }
      Object.assign(call, { role: "advisor" }, envelope(text));
      const [note] = notes;
      const path = note && call.paths.find(p => p === `project/${note.id}.md`);
      if (!path) return reply("Done");
      call.callId = `call_nudge_${index}`;
      return answer(res, toolRequest(body, call.callId, "nudge", { path, hint: note.text }));
    } catch (error) {
      peerError ??= error;
      res.writeHead(400).end();
    }
  });

  async function turn(cwd, prompt) {
    const start = calls.length;
    const { stdout } = await f.codex("--no-daemon", "exec", ...(ephemeral ? ["--ephemeral"] : []),
      "--cd", cwd, "--skip-git-repo-check", "--dangerously-bypass-hook-trust", "--sandbox", "read-only", "--json", prompt);
    if (peerError) throw peerError;
    const events = stdout.trim().split("\n").map(line => JSON.parse(line));
    for (const { item } of events.filter(e => e.type === "item.completed" && e.item?.type === "error")) {
      const message = `${item.severity ?? "unspecified"}: ${item.message}`.replaceAll(f.temp, "<fixture>");
      if (!diagnostics.has(message)) console.warn(`${mode} host: ${message}`);
      diagnostics.add(message);
    }
    const id = events.find(e => e.type === "thread.started")?.thread_id;
    assert.ok(id && !sessions.has(id), `${mode}: missing fresh CLI thread`);
    sessions.add(id);
    assert.equal(boundProject(home, id), projectId(cwd));
    const batch = calls.slice(start);
    const main = batch.find(c => c.role === "main");
    assert.ok(main?.input.includes(prompt));
    return { id, main, batch };
  }

  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    appendFileSync(join(f.codexHome, "config.toml"), `
model_provider = "fixture"
model = "gpt-5.4"
[model_providers.fixture]
name = "Project QA"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
supports_websockets = false
`);
    await f.install();
    const first = await turn(f.cwd, request);
    assert.ok(advisorGuidance.length > 0);
    const developer = main => JSON.parse(main.input)
      .filter(item => item.type === "message" && item.role === "developer")
      .flatMap(item => item.content ?? []).filter(part => part.type === "input_text")
      .map(part => part.text).join("\n");
    const guidanceCount = main => developer(main).split(advisorGuidance).length - 1;
    assert.equal(guidanceCount(first.main), 0);
    assert.ok(!first.main.input.includes(changed) && !first.main.input.includes(verified));
    const capture = first.batch.find(c => c.role === "fact");
    assertFact(capture, request);
    const session = eventSessionKey(project, first.id);
    const db = new DatabaseSync(join(home, "memory.sqlite"), { readOnly: true });
    try {
      // An SSE response is not a commit. The run state, notes and citations change in one transaction.
      const state = db.prepare("SELECT state,cursor FROM project_runs WHERE project=? AND session=?");
      const deadline = AbortSignal.timeout(35_000);
      for (let interval = 10; ; interval = Math.min(interval * 2, 250)) {
        if (peerError) throw peerError;
        const row = state.get(project, session);
        const status = row?.state;
        if (status === "done") {
          if (ephemeral) assert.equal(row.cursor, -1, "expected the bound Stop without a rollout");
          if (!ephemeral) assert.ok(row.cursor > 0, "expected a persistent transcript cursor");
          break;
        }
        assert.ok(["open", "ready", "running"].includes(status) && !deadline.aborted, `${mode}: run ${status}`);
        await delay(interval);
      }
      const extractions = calls.filter(c => c.role === "project");
      assert.equal(extractions.length, 1);
      const [extract] = extractions;
      assert.equal(extract.model, "gpt-6.1-terra");
      assert.ok(extract.thread && capture.thread);
      assert.equal(new Set([first.id, capture.thread, extract.thread]).size, 3);
      assert.notEqual(first.main.thread, extract.thread);
      assert.doesNotMatch(extract.input, /<kibitzer-|"role":"assistant"/);
      assert.ok(!extract.tools.some(name => /nudge|memory|session_entries|exec_command|apply_patch/.test(name)));
      const sources = db.prepare(`SELECT n.id, n.owner, n.source, n.kind, n.text, s.stage, s.session, s.evidence
        FROM notes n LEFT JOIN project_sources s ON s.note=n.id ORDER BY s.stage`).all();
      assert.deepEqual(sources.map(r => [r.owner, r.source, r.kind, r.stage, r.text, r.session, r.evidence]), [
        [project, "agent", "fact", "changed", `【已修改】${changed}`, session, extract.evidence],
        [project, "agent", "fact", "verified", `【已验证】${verified}`, session, extract.evidence],
      ]);
      notes.push(...sources.map(row => ({ ...row, scope: "project" })));
    } finally {
      db.close();
    }

    const [note] = notes;
    const pending = once(server, "tool-output", { signal: AbortSignal.timeout(65_000) });
    const [next, [output]] = await Promise.all([turn(f.cwd, question), pending]);
    const ask = next.batch.find(c => c.role === "advisor");
    assertNudge([ask, output], question, note);
    assert.notEqual(ask.thread, capture.thread);
    assert.ok(!calls.some(c => c.role === "project" && c.thread === ask.thread));
    const context = JSON.parse(next.main.input).flatMap(item => item.content ?? []).map(p => p.text).join("\n");
    assert.equal(guidanceCount(next.main), 1);
    assert.ok(developer(next.main).includes(recallGuidance));
    assert.ok(context.includes(`source="[[project/${note.id}.md]]" origin="agent"`) && context.includes(note.text),
      `${mode}: missing cited project progress in the next real main request`);
    const other = await turn(f.other, question);
    assert.equal(guidanceCount(other.main), 0);
    assert.ok(other.batch.every(c => notes.every(row => !c.raw.includes(row.id) && !c.raw.includes(row.text))));
    assert.ok(other.batch.every(c => !c.raw.includes(changed) && !c.raw.includes(verified)));
    const foreign = new Store(home, projectId(f.other));
    try { assert.deepEqual(foreign.list(), []); } finally { foreign.close(); }
    console.log(`PASS ${mode}: independent extraction, agent provenance, cited recall and project isolation`);
  } finally {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    f.close();
    assert.ok(!server.listening && !existsSync(f.temp));
    console.log(`CLEAN ${mode}: local peer and temporary profile removed`);
  }
}

await scenario(false);
await scenario(true);
