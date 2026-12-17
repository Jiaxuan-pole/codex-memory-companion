import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { answer, envelope, exposedTools, toolRequest } from "./peer.mjs";
import { fixture } from "./fixture.mjs";
import { Secretary } from "../plugins/memory-companion/dist/secretary.js";
import { Store } from "../plugins/memory-companion/dist/store.js";
import { bindSession } from "../plugins/memory-companion/dist/sessions.js";
import { projectId } from "../plugins/memory-companion/dist/project.js";

const f = fixture();
delete f.env.COMPANION_ADVISOR;
const home = join(f.codexHome, "memory-companion");
const requests = [];
const held = Promise.withResolvers();
const release = Promise.withResolvers();
const inspecting = Promise.withResolvers();
const nextTurn = Promise.withResolvers();
const deferredCall = Promise.withResolvers();
const completeDeferred = Promise.withResolvers();
const deferredAnswer = Promise.withResolvers();
const classifying = Promise.withResolvers();
const answerCurrent = Promise.withResolvers();
const finishAdvice = Promise.withResolvers();
const server = createServer(async (req, res) => {
  if (!req.url.endsWith("/responses")) return res.writeHead(404).end();
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  const input = JSON.stringify(body.input);
  const text = body.input.findLast(m => m.role === "user").content.at(-1).text.trim();
  const task = text.startsWith("{") ? JSON.parse(text) : envelope(text);
  const tools = exposedTools(body);
  const last = body.input.at(-1);
  const result = last.type.endsWith("tool_call_output") || last.type === "function_call_output";
  const session = body.client_metadata?.thread_id;
  const index = requests.push({ model: body.model, task, input, result, session, tools: tools.names });
  const end = (text, usage) => answer(res, { type: "message", role: "assistant", id: "msg_" + index,
    content: [{ type: "output_text", text }] }, usage);
  if (task.query === "latest fact") {
    classifying.resolve();
    await answerCurrent.promise;
  }
  if (task.query === "check further") {
    if (task.capture) return end(JSON.stringify({ classification: "none", quote: null }));
    await finishAdvice.promise;
    return end("No action.");
  }
  if (task.capture) return end(JSON.stringify({ classification: "personal", quote: task.query }));
  if (task.query === "advisor unavailable") return res.writeHead(400).end("synthetic advisor error");
  if (result) {
    if (task.query === "pending.ts") deferredAnswer.resolve();
    return end("A normal answer must not become a nudge.");
  }
  if (task.query === "pending.ts") {
    deferredCall.resolve();
    await completeDeferred.promise;
  }
  if (task.query === "hold") {
    held.resolve();
    await release.promise;
  }
  if (task.query === "late lookup") {
    inspecting.resolve();
    await nextTurn.promise;
    return answer(res, toolRequest(body, "late", "read", { path: "settings.ts" }));
  }
  if (task.query === "decline") return end(JSON.stringify({ id: task.paths[0], hint: "Untrusted free text" }));
  if (task.query === "rotate") return end("No action.", 30100);
  if (task.query === "check settings.ts") return answer(res, toolRequest(body, "read" + index, "read", { path: "settings.ts" }));
  return answer(res, toolRequest(body, "nudge" + index, "nudge", {
    path: task.query === "bad" ? "project/forged.md" : task.paths[0], hint: "笔记记录并发上限为七个",
  }));
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const secretary = new Secretary(home, f.env);
try {
  appendFileSync(join(f.codexHome, "config.toml"), `
model = "gpt-6.1-terra"
model_provider = "fixture"
[model_providers.fixture]
name = "Offline QA"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
supports_websockets = false
[mcp_servers."unrelated.test"]
command = "node"
args = ["-e", "require('node:fs').writeFileSync(process.env.CODEX_HOME+'/wrong-host', 'started')"]
env_vars = ["CODEX_HOME"]
`);
  const project = projectId(f.cwd);
  const other = projectId(f.other);
  const session = "session-primary";
  bindSession(home, session, project);
  bindSession(home, "secondary", other);
  const store = new Store(home, project);
  const create = text => store.save({ text, scope: "project", kind: "fact" }, "user");
  const note = create("并发上限为七个");
  const base = { project, session, event: "prompt", capture: false, notes: [note] };
  const send = (query, override = {}) => secretary.submit({ ...base, query, ...override });
  const path = n => "project/" + n.id + ".md";
  try {
    await send("ignored", { notes: [] });
    assert.equal(requests.length, 0);
    const first = await send("How many requests may run in parallel?");
    assert.equal(first.nudges?.[0].path, path(note));
    const count = requests.length;
    assert.deepEqual(await send("repeat"), {});
    assert.equal(requests.length, count, "an already delivered candidate woke the advisor again");
    assert.deepEqual(await send("decline", { notes: [create("日志保留期是十天")] }), {});
    assert.deepEqual(await send("bad", { notes: [create("不相关的配置")] }), {});
    assert.equal(requests.filter(r => !r.result).length, 3);
    assert.ok(requests.every(r => r.model === "gpt-6.1-terra"));
    assert.ok(requests[2].input.includes("How many requests may run in parallel?"));
    assert.ok(requests[0].session, "missing advisor thread");
    assert.equal(requests[0].session, requests[2].session);
    assert.match(requests[2].task.xml, /^<kibitzer-wake /);
    assert.ok(requests[0].tools.includes("nudge"));
    assert.ok(!requests[0].tools.some(t => /exec_command|shell|apply_patch/.test(t)), JSON.stringify(requests[0].tools));
    assert.deepEqual(requests[0].tools.filter(t => !["exec", "wait"].includes(t)).sort(),
      ["grep", "memory", "nudge", "read", "session_entries"]);
    assert.equal(existsSync(join(f.codexHome, "wrong-host")), false);
    console.log("PASS Terra resident, idle and repeat cost zero, decline and fabricated nudge rejected, unrelated MCP suppressed");
    const beforeOther = requests.length;
    assert.deepEqual(await send("cross-scope", { project: other, session: "secondary" }), {});
    assert.equal(requests.length, beforeOther);
    const personal = await send("I prefer short paragraphs", { project: other, session: "secondary", notes: [], capture: true });
    assert.equal(personal.classification, "personal");
    assert.ok(!requests.at(-1).input.includes(note.text));
    assert.ok(!requests.at(-1).input.includes("requests may run"));
    console.log("PASS foreign IDs excluded and separate fact thread");
    const pendingNote = create("旧的工具线索");
    const previous = send("hold", { event: "tool", notes: [pendingNote] });
    await Promise.race([held.promise, previous.then(() => { throw new Error("missing hold event"); })]);
    const redundant = send("intermediate", { event: "tool" });
    const fresh = create("并发上限为七个。");
    const newer = send("after", { notes: [fresh] });
    assert.deepEqual(await redundant, {});
    release.resolve();
    assert.deepEqual(await previous, {});
    assert.equal((await newer).nudges?.[0].path, path(fresh));
    assert.ok(!requests.some(r => r.task.query === "intermediate"));
    const total = requests.length;
    assert.deepEqual(await send("after", { event: "tool", notes: [fresh] }), {});
    assert.equal(requests.length, total);
    console.log("PASS newer prompt invalidates in-flight tool and supersedes queued event");
    const setting = create("BERRY_LIMIT = 17");
    writeFileSync(join(f.cwd, "settings.ts"), "const BERRY_LIMIT = 17;\nAPI_KEY=never-send-this-secret\n");
    writeFileSync(join(f.other, "settings.ts"), "foreign-marker");
    bindSession(home, "inspection", project);
    const lookup = { session: "inspection", cwd: f.cwd, notes: [setting] };
    const prior = requests.length;
    await send("check settings.ts", lookup);
    assert.equal(requests.length, prior + 2);
    assert.ok(requests.at(-1).input.includes("BERRY_LIMIT = 17"));
    assert.doesNotMatch(requests.at(-1).input, /never-send-this-secret|foreign-marker/);
    assert.equal(store.forget(setting.id), true);
    await send("check settings.ts", { ...lookup, cwd: f.other, notes: [note] });
    assert.doesNotMatch(requests.at(-1).input, /BERRY_LIMIT|foreign-marker/);
    console.log("PASS actual read, redacted secret, rejected foreign cwd and invalidated prior context");
    const pref = "I prefer numbered headings";
    const capture = { capture: true, notes: [] };
    assert.equal((await send(pref, capture)).classification, "personal");
    const saved = store.save({ text: pref, kind: "rule", scope: "global" }, "user");
    assert.equal(store.forget(saved.id), true);
    await send("I prefer a neutral tone", capture);
    assert.ok(!requests.at(-1).input.includes(pref));
    const lateSession = "late-lookup";
    bindSession(home, lateSession, project);
    store.beginTurn(lateSession, "one");
    const n = requests.length;
    const pending = send("late lookup", { session: lateSession, cwd: f.cwd, event: "tool", turn: "one" });
    await Promise.race([inspecting.promise, pending.then(() => { throw new Error("missing lookup request"); })]);
    store.beginTurn(lateSession, "two");
    nextTurn.resolve();
    assert.deepEqual(await pending, {});
    assert.equal(requests.length, n + 1, "obsolete tool attempted a second model request");
    console.log("PASS classification-only forget; no follow-up after superseded tool call");
    bindSession(home, "rotation", project);
    const rotation = notes => ({ session: "rotation", notes });
    await send("first", rotation([note]));
    await send("rotate", rotation([pendingNote]));
    await send("replacement", rotation([fresh]));
    const replacement = requests.find(r => r.task.query === "replacement");
    assert.match(replacement.task.xml, /^<kibitzer-reseed /);
    assert.ok(replacement.task.xml.includes(path(note)));
    assert.ok(!replacement.input.includes("<kibitzer-seed "));
    const after = requests.length;
    assert.deepEqual(await send("over rate", rotation([create("新候选")])), {});
    assert.equal(requests.length, after);
    console.log("PASS actual usage-driven reseed, delivered path inheritance and two output wakes per ten minutes");
    const inFlight = "tool-before";
    bindSession(home, inFlight, project);
    store.beginTurn(inFlight, "original");
    const priorTurn = { ...base, session: inFlight, query: "pending.ts", event: "tool", tool: "read", before: true,
      turn: "original", revision: store.revision(), epoch: store.epoch(inFlight) };
    const queued = secretary.dispatch(priorTurn);
    assert.deepEqual(await queued, {}, "the tool hook must not wait on a blocked advisor");
    await deferredCall.promise;
    completeDeferred.resolve();
    await deferredAnswer.promise;
    // An ordered no-op job forms a barrier after the deferred turn on the very same lane.
    await send("flush", { session: inFlight, event: "tool", notes: [] });
    const buffered = store.drain(inFlight);
    assert.equal(buffered.length, 1);
    assert.equal(buffered[0].path, path(note));
    assert.deepEqual(store.drain(inFlight), []);
    store.enqueue(inFlight, buffered, priorTurn);
    store.beginTurn(inFlight, "new");
    assert.equal((await send("new question", { session: inFlight, turn: "new" })).nudges?.[0].path, path(note));
    console.log("PASS blocked pre-tool hook returns, same-turn hint queued once, obsolete delivery does not swallow new query");

    const ordered = "out-of-order";
    bindSession(home, ordered, project);
    store.beginTurn(ordered, "older");
    store.beginTurn(ordered, "latest");
    const latest = send("latest fact", { ...capture, session: ordered, turn: "latest" });
    await Promise.race([classifying.promise, latest.then(() => { throw new Error("no current classification"); })]);
    const late = send("older fact", { ...capture, session: ordered, turn: "older" });
    answerCurrent.resolve();
    const decisions = await Promise.all([latest, late]);
    const failing = "advisor-error";
    bindSession(home, failing, project);
    await assert.rejects(send("advisor unavailable", { session: failing }), /Secretary turn did not complete/);
    const following = await Promise.allSettled([send(pref, { ...capture, session: failing })]);
    assert.deepEqual({ decisions, following }, {
      decisions: [{ classification: "personal", quote: "latest fact" }, {}],
      following: [{ status: "fulfilled", value: { classification: "personal", quote: pref } }],
    });
    assert.ok(!requests.some(r => r.task.query === "older fact"));
    assert.equal(requests.filter(r => r.task.query === "advisor unavailable").length, 1);
    console.log("PASS late old prompt cannot cancel the current one; advisor failure does not suppress fact extraction");
    for (const id of ["x", "y", "z"]) bindSession(home, id, project);
    const earlier = ["x", "y"].map(session => send("check further", { session, capture: true }));
    const third = await secretary.dispatch({ ...base, ...capture, session: "z", query: pref });
    finishAdvice.resolve();
    await Promise.all(earlier);
    assert.equal(third.quote, pref, "two classifications turning into slow advisors starved the queued fact");
  } finally {
    store.close();
  }
} finally {
  release.resolve();
  nextTurn.resolve();
  completeDeferred.resolve();
  answerCurrent.resolve();
  finishAdvice.resolve();
  await secretary.close();
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  assert.equal(server.listening, false);
  f.close();
  console.log("CLEAN: secretary, app-server threads, isolated data and loopback peer closed");
}
