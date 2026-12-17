import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { fixture } from "./fixture.mjs";
import { answer, exposedTools } from "./peer.mjs";
import { projectId } from "../plugins/memory-companion/dist/project.js";
import { projectProgress } from "../plugins/memory-companion/dist/project-progress.js";
import { sourceEvent } from "../plugins/memory-companion/dist/agreements.js";
import { bindSession } from "../plugins/memory-companion/dist/sessions.js";
import { Store } from "../plugins/memory-companion/dist/store.js";
import { Secretary } from "../plugins/memory-companion/dist/secretary.js";
import { startBridge } from "../plugins/memory-companion/dist/bridge.js";

const f = fixture();
const home = join(f.codexHome, "memory-companion");
const project = projectId(f.cwd);
const session = "synthetic-project-parent";
const model = "gpt-6.1-terra";
const env = { ...f.env, COMPANION_MODEL: model };
delete env.COMPANION_ADVISOR;
delete env.COMPANION_PROJECT_FACTS;
const store = new Store(home, project);
const ledger = new DatabaseSync(join(home, "memory.sqlite"), { readOnly: true });
bindSession(home, session, project);
const started = Promise.withResolvers();
const release = Promise.withResolvers();
const reports = ["已把 export_limit 改为 12。", "已把 export_limit 改为 16。", "已把 export_limit 改为 25。"];
const seen = [];
const failures = [];
const server = createServer(async (req, res) => {
  try {
    let text = "";
    for await (const part of req.setEncoding("utf8")) text += part;
    const body = JSON.parse(text);
    assert.equal(body.model, model);
    assert.ok(!exposedTools(body).names.some(n => /memory|nudge|read|apply_patch|exec_command/.test(n)));
    const { entries } = JSON.parse(body.input.findLast(item => item.role === "user").content.at(-1).text);
    const actual = entries.find(e => e.kind === "assistant" && e.final);
    assert.ok(actual);
    assert.doesNotMatch(JSON.stringify(entries), /parent-canary|synthetic-project-parent|private-token/);
    seen.push(actual.text);
    if (actual.text === reports[0]) {
      started.resolve();
      await release.promise;
    }
    if (actual.text === reports[1]) return res.writeHead(400).end("synthetic project failure");
    const fact = { text: actual.text, evidence: [actual.id],
      stage: actual.text.includes("已部署") ? "deployed" : "changed", key: "export_limit" };
    answer(res, { type: "message", id: `project_${seen.length}`, role: "assistant",
      content: [{ type: "output_text", text: JSON.stringify({ facts: [fact] }) }] });
  } catch (error) {
    failures.push(error);
    started.resolve();
    res.writeHead(400).end("invalid fixture request");
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
appendFileSync(join(f.codexHome, "config.toml"), `
model = "${model}"
model_provider = "fixture"
[model_providers.fixture]
name = "PF06 worker"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
supports_websockets = false
`);
const worker = new Secretary(home, env);
const stop = await startBridge(home, job => worker.dispatch(job), model);
const key = { project, session };
const signal = (turn, query) => ({ ...key, event: "project", turn, model, query, capture: false, notes: [] });
const enqueue = (turn, lastMessage, prompt = "调整导出限制") => {
  const job = { ...key, cursor: -1, turn, lastMessage, prompt };
  store.projects.begin(job);
  assert.ok(store.projects.settle(job));
  return signal(turn, lastMessage);
};
try {
  const previous = { ...process.env };
  const raw = { turn_id: "one", last_assistant_message: `已将数据库密码改为 private-token。${reports[0]}` };
  const submit = { ...key, turn: sourceEvent(raw, ""), prompt: "调整导出限制", source: "", name: "UserPromptSubmit" };
  try {
    process.env.COMPANION_MODEL = model;
    for (const name of ["COMPANION_MODEL_URL", "COMPANION_PROJECT_FACTS", "COMPANION_ADVISOR"]) delete process.env[name];
    await projectProgress(store, submit, raw);
    await projectProgress(store, { ...submit, name: "Stop" }, raw);
  } finally {
    for (const name of ["COMPANION_MODEL", "COMPANION_MODEL_URL", "COMPANION_PROJECT_FACTS", "COMPANION_ADVISOR"]) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
  await Promise.race([started.promise, once(AbortSignal.timeout(15000), "abort").then(() => {
    throw new Error("missing project extraction");
  })]);
  assert.deepEqual(failures, []);
  assert.deepEqual(store.list(), []);
  await worker.dispatch(signal("one", reports[0]));
  await worker.dispatch(enqueue("failure", reports[1]));
  await worker.dispatch(enqueue("echo", "渲染服务已部署。", "渲染服务已部署。"));
  await worker.dispatch(enqueue("ordinary", "OK"));
  release.resolve();
  await worker.close();
  assert.deepEqual(failures, []);
  assert.deepEqual(store.list().map(n => [n.scope, n.source, n.text]), [["project", "agent", `【已修改】${reports[0]}`]]);
  assert.deepEqual(seen, reports.slice(0, 2));
  assert.deepEqual(ledger.prepare("SELECT state FROM project_runs ORDER BY rowid").all().map(r => r.state),
    ["done", "failed", "done", "done"], "both no-call turns must actually finish");
  console.log("PASS nonblocking delivery, duplicate wake, failure isolation and ephemeral echo rejection");

  const dir = join(f.codexHome, "sessions");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "project.jsonl");
  const job = { ...key, turn: "restore", cursor: -1, transcript: file };
  writeFileSync(file, JSON.stringify({ type: "session_meta", payload: { id: session, cwd: f.cwd } }) + "\n");
  store.projects.begin(job);
  appendFileSync(file, JSON.stringify({ type: "event_msg", payload: {
    type: "agent_message", turn_id: job.turn, message: reports[2], phase: "final_answer",
  } }) + "\n");
  assert.ok(store.projects.settle(job));
  for (const options of [{ COMPANION_ADVISOR: "offline" }, { COMPANION_PROJECT_FACTS: "off" },
    { COMPANION_MODEL_URL: `http://127.0.0.1:${server.address().port}/v1` }]) {
    const disabled = new Secretary(home, { ...env, ...options });
    await disabled.dispatch(signal("", ""));
    await disabled.close();
    assert.ok(store.projects.pending());
  }
  const resumed = new Secretary(home, env);
  await resumed.dispatch(signal("", ""));
  await resumed.close();
  assert.deepEqual(failures, []);
  assert.deepEqual(store.list().map(n => n.text), [`【已修改】${reports[2]}`]);
  assert.equal(seen.filter(t => t === reports[2]).length, 1);
  assert.equal(store.projects.pending(), false);
  console.log("PASS offline, disabled and third-party modes do not drain; fresh MCP drains once and updates same key");
  const again = new Secretary(home, env);
  const deployment = enqueue("actual-deployment", "渲染服务已部署。", "完成发布并报告状态");
  await again.dispatch(deployment);
  await again.close();
  assert.deepEqual(failures, []);
  assert.equal(seen.filter(s => s === "渲染服务已部署。").length, 1);
  assert.ok(store.list().some(n => n.text === "【已部署】渲染服务已部署。"));
  console.log("PASS an identical final sentence is eligible on a new, non-echoing request");
  const prior = store.list().find(note => note.text.endsWith(reports[2]));
  const question = "recall-only";
  assert.ok(store.claim(session, prior.id, sourceEvent({ turn_id: question }, "")));
  const recall = new Secretary(home, env);
  await recall.dispatch(enqueue(question, prior.text, "之前的导出上限是多少？"));
  await recall.close();
  assert.equal(ledger.prepare("SELECT state FROM project_runs ORDER BY rowid DESC LIMIT 1").get().state, "done");
  assert.ok(store.list().some(note => note.id === prior.id));
  assert.equal(store.traces().filter(trace => trace.note === prior.id && trace.action === "saved").length, 1);
  assert.deepEqual(seen, [...reports, "渲染服务已部署。"]);
  console.log("PASS an answer repeating a cited project record causes neither a call nor a new provenance");
} finally {
  release.resolve();
  await stop();
  await worker.close();
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  ledger.close();
  store.close();
  f.close();
  console.log("CLEAN project worker: temporary Codex profile, loopback server and threads removed");
}
