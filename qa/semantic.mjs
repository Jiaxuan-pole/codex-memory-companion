import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { assertFact, assertNudge, peer } from "./peer.mjs";
import { fixture, root } from "./fixture.mjs";
import { projectId } from "../plugins/memory-companion/dist/project.js";
import { boundProject } from "../plugins/memory-companion/dist/sessions.js";
import { Store } from "../plugins/memory-companion/dist/store.js";

const request = "记个东西 当前视频的并发量是10";
const fact = "当前视频的并发量是10";
const question = "当前视频并发量是多少";
const chinese = "导出队列的超时时间是45秒";
const english = "Thumbnail workers process up to 17 images in parallel.";
const forged = "导出队列的超时时间是90秒";
const declined = "Thumbnail workers process up to 27 images in parallel.";
const quotes = new Map([[request, fact], [chinese, chinese], [english, english], [forged, "导出队列的超时时间是120秒"]]);

const f = fixture();
delete f.env.COMPANION_ADVISOR;
f.env.COMPANION_MARKETPLACE = root;
const home = join(f.codexHome, "memory-companion");
const sessions = new Set();
const sources = new Map();
const { server, calls, waitForOutput } = peer({
  classify(query) {
    const quote = quotes.get(query);
    if (quote) return { classification: "project", quote };
  },
  recall: query => sources.get(query),
});

function notes(cwd) {
  const store = new Store(home, projectId(cwd));
  try { return store.list(); } finally { store.close(); }
}

async function turn(prompt, cwd = f.cwd, source) {
  if (source) sources.set(prompt, source);
  const previous = notes(cwd);
  const start = calls.length;
  const pendingOutput = source ? waitForOutput() : undefined;
  // Hook trust is scoped to this one invocation in the disposable home with the local plugin.
  const [{ stdout }, output] = await Promise.all([
    f.codex("--no-daemon", "exec", "--ephemeral", "--cd", cwd, "--skip-git-repo-check",
      "--dangerously-bypass-hook-trust", "--sandbox", "read-only", "--json", prompt),
    pendingOutput,
  ]);
  const thread = stdout.trim().split("\n").map(line => JSON.parse(line)).find(event => event.type === "thread.started");
  assert.ok(thread?.thread_id && !sessions.has(thread.thread_id), "expected an independent Codex session");
  sessions.add(thread.thread_id);
  assert.equal(boundProject(home, thread.thread_id), projectId(cwd), "hook did not bind the requested project");
  const batch = calls.slice(start);
  const capture = prompt !== question;
  assert.deepEqual(batch.filter(c => c.role !== "output").map(c => c.role), [
    ...(capture ? ["fact"] : []), ...(source ? ["advisor"] : []), "main",
  ], `unexpected model calls for ${prompt}`);
  assert.equal(batch.filter(c => c.role === "output").length, source ? 1 : 0, `unexpected tool outputs for ${prompt}`);
  const main = batch.find(c => c.role === "main");
  assert.ok(main.input.includes(prompt), `missing main model request for ${prompt}`);
  if (capture) {
    assertFact(batch[0], prompt);
    for (const note of previous) {
      assert.ok(!batch[0].raw.includes(note.id) && !batch[0].raw.includes(note.text),
        "stored memory leaked into the classifier");
    }
  }
  if (source) {
    const ask = batch.find(c => c.role === "advisor");
    assert.ok(batch.indexOf(output) > batch.indexOf(ask), "tool output preceded its advisor");
    if (capture) assert.ok(batch.indexOf(output) < batch.indexOf(main), "capture completed before tool output");
    assertNudge([ask, output], prompt, source);
    assert.equal(ask.events.at(-1).kind, "prompt");
    assert.ok(!ask.input.includes(source.text), "candidate body leaked before the nudge");
    assert.ok(!JSON.parse(ask.input).some(item => item.role === "assistant"), "prior role history leaked into advisor");
    assert.ok(main.input.includes(`project/${source.id}.md`) && main.input.includes(source.text), "missing cited recall");
  }
  for (const note of notes(cwd === f.other ? f.cwd : f.other)) {
    assert.ok(batch.every(call => !call.raw.includes(note.id) && !call.raw.includes(note.text)),
      "a private project note reached another project's classifier, advisor or main model");
  }
  return { input: main.input, previous };
}

async function save(prompt, cwd = f.cwd) {
  const { input, previous } = await turn(prompt, cwd);
  const [saved, ...rest] = notes(cwd);
  assert.deepEqual(rest, previous);
  assert.equal(saved?.text, quotes.get(prompt));
  assert.equal(saved.scope, "project");
  assert.equal(saved.source, "user");
  assert.match(input, /Memory Companion.*Saved project/s);
  assert.ok(input.includes(saved.id), "receipt must refer to the persisted note");
  return saved;
}

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  appendFileSync(join(f.codexHome, "config.toml"), `
model_provider = "fixture"
model = "gpt-5.4"
[model_providers.fixture]
name = "Semantic QA"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
supports_websockets = false
`);
  await f.install();
  assert.deepEqual(notes(f.cwd), []);
  const saved = await save(request);
  await turn(question, f.cwd, saved);
  assert.deepEqual(notes(f.cwd), [saved]);
  await turn(question, f.other);
  assert.deepEqual(notes(f.other), []);
  console.log("PASS empty-store secretary capture, independent session recall and isolated second project");

  const timeout = await save(chinese);
  const workers = await save(english, f.other);
  console.log("PASS ordinary Chinese and English project statements without memory commands");
  for (const [prompt, cwd, original] of [[forged, f.cwd, timeout], [declined, f.other, workers]]) {
    const { input, previous } = await turn(prompt, cwd, original);
    assert.doesNotMatch(input, /Saved (?:global|project)/);
    assert.deepEqual(notes(cwd), previous, `unexpected save for ${prompt}`);
  }
  console.log("PASS forged quote and declined capture recalled the original facts without saving replacements");
} finally {
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  f.close();
  console.log("CLEAN: semantic peer and isolated Codex profile removed");
}
