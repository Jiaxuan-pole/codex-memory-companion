import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { fixture, local } from "./fixture.mjs";
import { answer } from "./peer.mjs";
import { startBridge } from "../plugins/memory-companion/dist/bridge.js";
import { eventSessionKey } from "../plugins/memory-companion/dist/events.js";
import { projectId } from "../plugins/memory-companion/dist/project.js";
import { saveProjectFacts } from "../plugins/memory-companion/dist/project-notes.js";
import { Secretary } from "../plugins/memory-companion/dist/secretary.js";
import { bindSession } from "../plugins/memory-companion/dist/sessions.js";
import { Store } from "../plugins/memory-companion/dist/store.js";

const model = "gpt-6.1-terra";
const report = "已将 export_limit 改为 12。";
const prompts = ["缩略图队列的超时时间是30秒", "归档队列的超时时间是45秒"];

async function race(name, queries, stopOnly = false) {
  const f = fixture();
  const env = { ...f.env, COMPANION_MODEL: model };
  delete env.COMPANION_ADVISOR;
  delete env.COMPANION_PROJECT_FACTS;
  const home = join(f.codexHome, "memory-companion"), project = projectId(f.cwd);
  const store = new Store(home, project);
  const db = new DatabaseSync(join(home, "memory.sqlite"));
  const worker = new Secretary(home, env);
  const background = Promise.withResolvers(), foreground = Promise.withResolvers();
  const failure = new AbortController();
  const signal = AbortSignal.any([failure.signal, AbortSignal.timeout(25_000)]);
  const live = new Set(), decisions = new Map(), hooks = [];
  let stop, sequence = 0, projectRequests = 0;
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || !req.url.endsWith("/responses")) return res.writeHead(404).end();
    live.add(res);
    const closed = once(res, "close").then(() => live.delete(res));
    try {
      assert.ok(live.size <= 2, `${name}: more than two model calls in flight`);
      req.setEncoding("utf8");
      let raw = "";
      for await (const part of req) raw += part;
      const body = JSON.parse(raw);
      assert.equal(body.model, model);
      const input = JSON.parse(body.input.findLast(item => item.role === "user").content.at(-1).text);
      const reply = value => answer(res, { type: "message", role: "assistant", id: `reply_${++sequence}`,
        content: [{ type: "output_text", text: JSON.stringify(value) }] });
      if (Array.isArray(input.entries)) {
        projectRequests++;
        const entry = input.entries.find(e => e.kind === "assistant" && e.final && e.text === report);
        assert.ok(entry?.id, "missing durable final report");
        server.emit("project", res);
        await Promise.race([background.promise, closed]);
        if (!res.destroyed) reply({ facts: [{ text: report, stage: "changed", key: "export_limit", evidence: [entry.id] }] });
        return;
      }
      assert.equal(input.capture, true);
      assert.ok(queries.includes(input.query));
      server.emit(input.query, res);
      await Promise.race([foreground.promise, closed]);
      if (!res.destroyed) reply({ id: null, classification: "project", quote: input.query, inspect: false });
    } catch (error) {
      failure.abort(error);
      res.destroy();
    }
  });

  function capture(query, index) {
    const session = `foreground-${index}`;
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", join(local, "dist/hook.js")],
      { cwd: f.cwd, env, stdio: "pipe", timeout: 16_000 });
    let out = "", err = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { out += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { err += chunk; });
    const done = once(child, "close").then(([code]) => {
      assert.equal(code, 0, err);
      const decision = decisions.get(session);
      assert.equal(decision?.classification, "project", `${name}: lost live classification for ${session}`);
      assert.equal(decision.quote, query);
      const matches = store.list().filter(n => n.source === "user" && n.scope === "project" && n.text === query);
      assert.equal(matches.length, 1);
      const receipt = JSON.parse(out);
      assert.ok(receipt.hookSpecificOutput.additionalContext.includes(matches[0].id));
      assert.ok(receipt.systemMessage.includes(query));
    }).catch(error => failure.abort(error));
    hooks.push(done);
    child.stdin.end(JSON.stringify({ cwd: f.cwd, session_id: session, turn_id: `turn-${index}`,
      hook_event_name: "UserPromptSubmit", prompt: query }));
  }

  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    appendFileSync(join(f.codexHome, "config.toml"), `
model = "${model}"
model_provider = "fixture"
[model_providers.fixture]
name = "Priority QA"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
supports_websockets = false
`);
    stop = await startBridge(home, async job => {
      const decision = await worker.dispatch(job);
      if (job.capture) decisions.set(job.session, decision);
      return decision;
    }, model);
    const session = "background-A", turn = "replace";
    bindSession(home, session, project);
    const transcript = join(f.codexHome, "sessions", "project.jsonl");
    mkdirSync(join(f.codexHome, "sessions"), { recursive: true });
    writeFileSync(transcript, JSON.stringify({ type: "session_meta", payload: { id: session, cwd: f.cwd } }) + "\n");
    const job = { project, session, turn, transcript, cursor: -1 };
    db.exec("BEGIN IMMEDIATE");
    const [old] = saveProjectFacts(db, { ...job, turn: "old" },
      [{ text: "已将 export_limit 改为 8。", stage: "changed", key: "export_limit", evidence: ["seed"] }], Date.now() - 1000);
    db.exec("COMMIT");
    const revision = store.revision();
    store.projects.begin(job);
    if (!stopOnly) appendFileSync(transcript, JSON.stringify({ type: "event_msg", payload: {
      type: "agent_message", turn_id: turn, phase: "final_answer", message: report,
    } }) + "\n");
    assert.ok(store.projects.settle(job));
    const started = once(server, "project", { signal });
    await worker.dispatch({ project, session, turn, model, event: "project", capture: false,
      query: stopOnly ? report : "", notes: [] });
    const [held] = await started;
    const waiting = queries.map(query => once(server, query, { signal }));
    queries.forEach(capture);
    const responses = await Promise.all(waiting);
    assert.ok(responses.every(([res]) => live.has(res) && !res.destroyed));
    assert.equal(live.size, 2);
    const state = db.prepare("SELECT state FROM project_runs WHERE project=? AND session=?");
    const committed = async () => {
      while (state.get(project, eventSessionKey(project, session))?.state !== "done") await setImmediate(undefined, { signal });
      assert.ok(store.revision() > revision);
      assert.ok(!store.list().some(n => n.id === old.id));
      assert.ok(store.list().some(n => n.source === "agent" && n.key === old.key && n.text === `【已修改】${report}`));
    };
    if (name === "H5") {
      assert.ok(live.has(held) && !held.destroyed);
      background.resolve();
      await committed();
      assert.ok(live.has(responses[0][0]), "foreground ended before replacement committed");
    }
    foreground.resolve();
    await Promise.all(hooks);
    signal.throwIfAborted();
    if (name !== "H5") {
      background.resolve();
      await committed();
    }
    assert.equal(projectRequests, name === "H5" ? 1 : 2);
    signal.throwIfAborted();
    console.log(`PASS ${name}: ${hooks.length} live captures saved; same-key project replacement committed`);
  } catch (error) {
    throw failure.signal.reason ?? error;
  } finally {
    background.resolve();
    foreground.resolve();
    await Promise.all(hooks);
    await stop?.();
    await worker.close();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    db.close();
    store.close();
    f.close();
    assert.ok(!server.listening && !existsSync(f.temp));
    console.log(`CLEAN ${name}: hooks, bridge, model peer, sessions and temporary home`);
  }
}

await race("H5", prompts.slice(0, 1));
await race("H6", prompts);
await race("H6 Stop-only", prompts, true);
