import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fixture, local } from "./fixture.mjs";
import { answer, assertAdvisorGuide, envelope, toolRequest } from "./peer.mjs";
import { advisorGuidance, deliverNudges } from "../plugins/memory-companion/dist/delivery.js";
import { projectId } from "../plugins/memory-companion/dist/project.js";
import { Secretary } from "../plugins/memory-companion/dist/secretary.js";
import { bindSession } from "../plugins/memory-companion/dist/sessions.js";
import { Store } from "../plugins/memory-companion/dist/store.js";

const role = readFileSync(join(local, "kibitzer.md"), "utf8");
const f = fixture();
delete f.env.COMPANION_ADVISOR;
const home = join(f.codexHome, "memory-companion");
const project = projectId(f.cwd);
const store = new Store(home, project);
const other = new Store(home, projectId(f.other));
const secretary = new Secretary(home, f.env);
const session = "nightly-export";
const turn = "inspect-limits";
const query = "What limits apply to the nightly export?";
const waitingForFinal = Promise.withResolvers();
const releaseFinal = Promise.withResolvers();
const paused = Promise.withResolvers();
const releasePaused = Promise.withResolvers();
const dir = join(f.codexHome, "sessions", "2026", "12", "16");
const transcript = join(dir, "rollout-nightly.jsonl");
const row = (type, payload) => JSON.stringify({ type, payload }) + "\n";

// Each yield resumes with only the corresponding real tool output, never the request history.
function* inspect(hidden) {
  const read = yield ["read", { path: "settings.ts", offset: 2, limit: 2 }];
  const pool = read.match(/settings\.ts:2: const poolSize = (\d+);/);
  assert.equal(pool?.[1], "13", read);
  assert.match(read, /settings\.ts:3: \[REDACTED\]/);
  const grep = yield ["grep", { pattern: "reservedSlots", glob: "*.ts" }];
  const reserved = grep.match(/runner\.ts:1: const reservedSlots = (\d+);/);
  assert.equal(reserved?.[1], "2", grep);

  // This event arrived after seed. Only a fresh session_entries read can observe it.
  appendFileSync(transcript, row("event_msg", {
    type: "user_message", thread_id: session, message: "The nightly export uses Juniper.",
  }));
  const page = yield ["session_entries", { since: -1 }];
  const queue = page.match(/The nightly export uses (\w+)\./);
  assert.equal(queue?.[1], "Juniper", page);
  assert.match(page, /next_since/);
  const search = yield ["memory", { operation: "search", query: queue[1] }];
  const paths = search.match(/project\/[\w-]+\.md/g);
  assert.deepEqual(paths, [`project/${hidden.id}.md`], search);
  assert.match(search, /Juniper export policy/);
  assert.doesNotMatch(search, /concurrent exports/);
  const [path] = paths;
  const body = yield ["memory", { operation: "read", path }];
  assert.ok(body.includes(hidden.text), "memory read did not return the full discovered source");
  const cap = body.match(/at most (\d+) concurrent exports/);
  assert.equal(cap?.[1], "7", body);
  const hint = `The ${queue[1]} nightly export is capped at ${cap[1]} jobs in a ${pool[1]}-slot pool with ${reserved[1]} slots reserved.`;
  const rejected = yield ["nudge", { path: "project/forged.md", hint }];
  assert.match(rejected, /Nudge rejected.*visible memory path/);
  const accepted = yield ["nudge", { path, hint }];
  assert.match(accepted, /Observation recorded/);
}

const server = createServer();
try {
  bindSession(home, session, project);
  assert.equal(store.beginTurn(session, turn), true);
  const offered = store.save({ scope: "project", kind: "fact", text: "Reports use a blue heading." }, "user");
  const hidden = store.save({ scope: "project", kind: "fact", text:
    "Juniper export policy covers the nightly archive and all scheduled batch exports sharing the same worker pool. " +
    "The setting is independent of the number of workers reserved for interactive requests and the overall pool capacity. " +
    "The queue allows at most 7 concurrent exports." }, "user");
  const foreign = other.save({ scope: "project", kind: "fact", text: "Juniper belongs to FOREIGN_NOTE." }, "user");
  writeFileSync(join(f.cwd, "settings.ts"), "// pool\nconst poolSize = 13;\nAPI_KEY=SOURCE_CANARY\n");
  writeFileSync(join(f.cwd, "runner.ts"), "const reservedSlots = 2;\n");
  writeFileSync(join(f.other, "runner.ts"), "const reservedSlots = 88; // FOREIGN_FILE\n");
  mkdirSync(dir, { recursive: true });
  writeFileSync(transcript, row("session_meta", { id: session, cwd: f.cwd }) +
    row("event_msg", { type: "agent_message", message: "Checking the export schedule." }) +
    row("event_msg", { type: "user_message", thread_id: "other", message: "FOREIGN_THREAD" }));

  const steps = inspect(hidden);
  const sent = [];
  const failures = [];
  const privateData = /FOREIGN_NOTE|FOREIGN_FILE|FOREIGN_THREAD|SOURCE_CANARY/;
  let responses = 0;
  server.on("request", async (req, res) => {
    if (req.method !== "POST" || !req.url.endsWith("/responses")) return res.writeHead(404).end();
    try {
      let raw = "";
      req.setEncoding("utf8");
      for await (const part of req) raw += part;
      const body = JSON.parse(raw);
      responses++;
      assert.equal(body.model, "gpt-6.1-terra");
      assert.ok(body.input.some(item => item.role === "developer" && item.type === "message" &&
        item.content.some(part => part.type === "input_text" && part.text === role)),
        `request ${responses} did not receive the shipped advisor role verbatim`);
      assertAdvisorGuide(body.input, true);
      assert.doesNotMatch(raw, privateData);
      assert.ok(!raw.includes(foreign.id));
      const last = body.input.at(-1);
      const event = envelope(body.input.findLast(i => i.role === "user").content.at(-1).text.trim());
      if (event.query.startsWith("quota-") || event.query === "paired") {
        const paths = event.paths;
        const result = last.type === "custom_tool_call_output" || last.type === "function_call_output";
        if (result) assert.match(JSON.stringify(last.output), /Observation recorded/);
        if (result && event.query === "quota-one") {
          paused.resolve();
          await releasePaused.promise;
        }
        if (!result || (event.query === "paired" && last.call_id === "call_qa_pair_first")) {
          const id = result ? "pair_second" : event.query === "paired" ? "pair_first" : event.query;
          return answer(res, toolRequest(body, `call_qa_${id}`, "nudge", {
            path: paths[result ? 1 : 0], hint: result ? "The export limit is seven." : "Reports use a blue heading.",
          }));
        }
        return answer(res, { type: "message", role: "assistant", id: `msg_${responses}`,
          content: [{ type: "output_text", text: "Done." }] });
      }
      const previous = sent.at(-1);
      if (!previous) {
        const seed = event;
        assert.match(seed.xml, /^<kibitzer-seed /);
        assert.equal(seed.query, query);
        assert.deepEqual(seed.paths, [`project/${offered.id}.md`]);
        assert.match(seed.xml, /Checking the export schedule/);
        assert.doesNotMatch(raw, /Juniper|concurrent exports/);
        assert.ok(!raw.includes(hidden.id));
      }
      if (previous) {
        assert.equal(last.type, `${previous.type}_output`);
        assert.equal(last.call_id, previous.call_id);
      }
      const next = steps.next(previous && JSON.stringify(last.output));
      if (!next.done) {
        const item = toolRequest(body, `call_qa_${responses}`, ...next.value);
        sent.push(item);
        return answer(res, item);
      }
      waitingForFinal.resolve();
      await releaseFinal.promise;
    } catch (error) {
      waitingForFinal.resolve();
      failures.push(error);
    }
    answer(res, { type: "message", role: "assistant", id: "msg_done",
      content: [{ type: "output_text", text: "Inspection finished." }] });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  appendFileSync(join(f.codexHome, "config.toml"), `
model = "gpt-6.1-terra"
model_provider = "fixture"
[model_providers.fixture]
name = "Kibitzer QA"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
supports_websockets = false
`);
  const job = {
    project, session, turn, cwd: f.cwd, transcript, event: "prompt", query, capture: false, notes: [offered],
    revision: store.revision(), epoch: store.epoch(session),
  };
  const decision = await secretary.dispatch(job);
  await Promise.race([waitingForFinal.promise, once(AbortSignal.timeout(15000), "abort").then(() => {
    throw new Error("advisor never reached the final reply barrier");
  })]);
  if (failures.length) throw failures[0];
  assert.equal(sent.length, 7);
  assert.equal(responses, 8, "expected a single seed and seven matching tool outputs");
  console.log("PASS all eight requests received the shipped advisor role and a separate Codex guide verbatim");
  assert.ok(decision.nudges?.length, "an accepted nudge must arrive while the final model reply is held");
  const path = `project/${hidden.id}.md`;
  const hint = "The Juniper nightly export is capped at 7 jobs in a 13-slot pool with 2 slots reserved.";
  assert.deepEqual(decision.nudges, [{ path, hint }]);
  const delivery = deliverNudges(store, session, turn, decision.nudges);
  assert.ok(delivery.context.includes(`<recalled-memory source="[[${path}]]" origin="${hidden.source}" recorded-at="${hidden.created}">`));
  assert.ok(delivery.context.includes(hint));
  assert.equal(delivery.visible, undefined);
  assert.equal(delivery.recalled, true);
  assert.ok(advisorGuidance.length > 0);
  assert.equal(delivery.context.split(advisorGuidance).length - 1, 1);
  assert.doesNotMatch(delivery.context, /forged\.md|Inspection finished|blue heading|Juniper export policy/);
  assert.doesNotMatch(JSON.stringify(delivery), privateData);
  assert.ok(!delivery.context.includes(foreign.id) && !delivery.context.includes(offered.id));
  assert.deepEqual(store.traces().map(t => [t.action, t.note, t.event]), [["recalled", hidden.id, turn]]);
  assert.equal(deliverNudges(store, session, turn, decision.nudges), undefined);
  releaseFinal.resolve();
  await secretary.submit({ ...job, event: "tool", notes: [] });
  assert.deepEqual(store.drain(session), [], "finishing the wake must not enqueue the first hint again");
  console.log("PASS accepted observation delivered before the final model message; no replay on completion");
  for (const id of ["paired", "quota"]) {
    bindSession(home, id, project);
    store.beginTurn(id, turn);
  }
  const pair = { ...job, session: "paired", query: "paired", notes: [offered, hidden], epoch: store.epoch("paired") };
  const early = await secretary.dispatch(pair);
  assert.deepEqual(early.nudges, [{ path: `project/${offered.id}.md`, hint: "Reports use a blue heading." }]);
  assert.ok(deliverNudges(store, "paired", turn, early.nudges));
  await secretary.submit({ ...pair, event: "tool", notes: [] });
  if (failures.length) throw failures[0];
  const followUp = store.drain("paired");
  assert.deepEqual(followUp, [{ path, hint: "The export limit is seven." }]);
  assert.ok(deliverNudges(store, "paired", turn, followUp));
  assert.deepEqual(store.drain("paired"), []);
  assert.equal(deliverNudges(store, "paired", turn, followUp), undefined);
  console.log("PASS second nudge queued once; no first-nudge replay");

  const quota = { ...job, session: "quota", query: "quota-one", epoch: store.epoch("quota") };
  const first = await secretary.dispatch(quota);
  assert.ok(deliverNudges(store, "quota", turn, first.nudges));
  await Promise.race([paused.promise, once(AbortSignal.timeout(15000), "abort").then(() => {
    throw new Error("missing quota-one final-reply barrier");
  })]);
  store.beginTurn("quota", "next");
  const second = await secretary.submit({ ...quota, turn: "next", query: "quota-two", notes: [hidden] });
  assert.equal(second.nudges?.[0].path, path);
  releasePaused.resolve();
  const third = store.save({ scope: "project", kind: "fact", text: "Charts use green." }, "user");
  const beforeThird = responses;
  assert.deepEqual(await secretary.submit({ ...quota, turn: "next", revision: store.revision(),
    query: "quota-three", notes: [third] }), {});
  assert.equal(responses, beforeThird);
  assert.deepEqual(store.drain("quota"), []);
  if (failures.length) throw failures[0];
  console.log("PASS interrupting an early delivery preserves the two-wake limit and drops stale follow-ups");
  console.log("PASS one Codex advisor wake: read, grep, live session entries, hidden memory search/read, rejected then corrected nudge and cited hook delivery");
} finally {
  releaseFinal.resolve();
  releasePaused.resolve();
  await secretary.close();
  store.close();
  other.close();
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  f.close();
  console.log("CLEAN: app-server, loopback peer, transcript and disposable projects removed");
}
