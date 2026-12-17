import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { queryBridge, startBridge } from "../plugins/memory-companion/dist/bridge.js";

const job = {
  session: "session-canary", project: "project-canary", event: "prompt", capture: true,
  query: "query-canary\n先说结论。",
  notes: [{ id: "decision-canary", text: "note-canary", scope: "project", kind: "rule",
    source: "user", created: "2025-01-01T00:00:00Z" }],
};
const answer = { id: job.notes[0].id, classification: "personal" };

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "companion-bridge-"));
  const active = new Set();
  t.after(async () => {
    await Promise.all([...active].map(stop => stop()));
    rmSync(home, { recursive: true, force: true });
  });
  async function start(handle, model, projects) {
    const stop = await startBridge(home, handle, model, projects);
    active.add(stop);
    return async () => {
      await stop();
      active.delete(stop);
    };
  }
  return { home, start };
}

test("a foreground pin cannot route project evidence to an opted-out MCP or fake an acknowledgement", async t => {
  const { home, start } = fixture(t);
  const received = [];
  await start(async input => {
    received.push(input.event);
    return answer;
  }, undefined, false);
  assert.deepEqual(await queryBridge(home, job), answer);
  const signal = { ...job, event: "project", capture: false, query: "已实现导出。", notes: [] };
  const reject = await start(async () => ({}));
  assert.equal(await queryBridge(home, signal), undefined);
  await reject();
  await start(async input => {
    received.push(input.event);
    return { accepted: true };
  });
  assert.deepEqual(await queryBridge(home, signal), { accepted: true });
  assert.deepEqual(received, [job.event, "project"]);
});

test("a hook can arrive just before MCP; close removes its private endpoint", async t => {
  const { home, start } = fixture(t);
  const received = [];
  const pending = queryBridge(home, job);
  const stop = await start(async input => {
    received.push(input);
    return answer;
  });
  assert.deepEqual(await pending, answer);
  assert.deepEqual(received, [job]);
  const [dir] = readdirSync(home);
  const root = join(home, dir);
  if (process.platform !== "win32") assert.equal(statSync(root).mode & 0o777, 0o700);
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.doesNotMatch(name + readFileSync(path, "utf8"), /canary|先说结论|personal/);
  }
  await stop();
  assert.deepEqual(readdirSync(home), []);
  assert.equal(await queryBridge(home, job), undefined);
});

test("a session stays on its live MCP across prompt, tool and peer startup", async t => {
  const { home, start } = fixture(t);
  const calls = [];
  const first = await start(async input => { calls.push(["first", input.event]); return answer; });
  assert.deepEqual(await queryBridge(home, job), answer);
  const second = await start(async input => { calls.push(["second", input.event]); return {}; });
  await queryBridge(home, { ...job, query: "file.txt", event: "tool", capture: false });
  await queryBridge(home, { ...job, query: "another question" });
  assert.deepEqual(calls, [["first", "prompt"], ["first", "tool"], ["first", "prompt"]]);
  await first();
  assert.deepEqual(await queryBridge(home, job), {});
  assert.deepEqual(calls.at(-1), ["second", "prompt"]);
  await second();
  assert.deepEqual(readdirSync(home), []);
});

test("a verified native note is selectable and a quote must come from this prompt, not the previous turn", async t => {
  const { home, start } = fixture(t);
  const quote = "本季度导出并发不超过 10";
  const original = { ...job, turn: "one", query: `记个东西 ${quote}。`, notes: [{ ...job.notes[0], source: "native" }] };
  const reply = { id: original.notes[0].id, classification: "project", quote };
  await start(async () => reply);
  assert.deepEqual(await queryBridge(home, original), reply);
  const current = { ...original, turn: "two", query: "下季度导出并发不超过 12。", notes: [{ ...original.notes[0], text: quote }] };
  assert.deepEqual(await queryBridge(home, current), { id: reply.id, classification: "project" });
  assert.equal(await queryBridge(home, { ...original, notes: [{ ...original.notes[0], source: "unverified" }] }), undefined);
});

test("only verbatim nonblank spans survive a positive capture decision", async t => {
  const { home, start } = fixture(t);
  const prompt = { ...job, query: "I prefer  short reports in English." };
  const quote = "I prefer  short reports in English";
  const reply = { ...answer, quote };
  await start(async () => reply);
  assert.deepEqual(await queryBridge(home, prompt), reply);
  for (const invalid of ["", "  ", null, 42, "I prefer short reports", "I prefer  English", "note-canary"]) {
    reply.quote = invalid;
    assert.deepEqual(await queryBridge(home, prompt), answer);
  }
  reply.quote = quote;
  reply.classification = "none";
  assert.deepEqual(await queryBridge(home, prompt), { id: answer.id, classification: "none" });
  reply.classification = "unknown";
  assert.deepEqual(await queryBridge(home, prompt), { id: answer.id });
});

test("tool events and disabled capture allow recall but cannot supply user statements", async t => {
  const { home, start } = fixture(t);
  await start(async input => ({ ...answer, quote: input.query }));
  for (const fields of [{ event: "tool", capture: true }, { event: "tool", capture: false }, { capture: false }]) {
    assert.deepEqual(await queryBridge(home, { ...job, ...fields }), { id: answer.id });
  }
});

test("same session and home route only to the exact model, including unlabelled peers", async t => {
  const { home, start } = fixture(t);
  const calls = [];
  const listen = model => start(async input => {
    calls.push([model, input.model, input.turn]);
    return answer;
  }, model);
  const first = "first-model-canary";
  const second = "second-model-canary";
  await listen(first);
  assert.deepEqual(await queryBridge(home, { ...job, model: first, turn: "one" }), answer);
  await listen(second);
  await listen(undefined);
  assert.deepEqual(await queryBridge(home, { ...job, model: second, turn: "two" }), answer);
  assert.deepEqual(await queryBridge(home, job), answer);
  assert.deepEqual(await queryBridge(home, { ...job, model: first, turn: "three" }), answer);
  assert.deepEqual(calls, [
    [first, first, "one"], [second, second, "two"], [undefined, undefined, undefined], [first, first, "three"],
  ]);
  for (const dir of readdirSync(home)) {
    const path = join(home, dir);
    for (const name of readdirSync(path)) {
      assert.doesNotMatch(name + readFileSync(join(path, name), "utf8"), /canary/);
    }
  }
});

test("a stale descriptor cannot redirect a model-bound submission to a different live model", async t => {
  const { home, start } = fixture(t);
  const calls = [];
  await start(async input => { calls.push(input); return answer; }, "first");
  const [first] = readdirSync(home);
  await start(async input => { calls.push(input); return answer; }, "second");
  const second = readdirSync(home).find(dir => dir !== first);
  const path = join(home, first, "endpoint.json");
  const meta = JSON.parse(readFileSync(path, "utf8"));
  const { port, token } = JSON.parse(readFileSync(join(home, second, "endpoint.json"), "utf8"));
  writeFileSync(path, JSON.stringify({ ...meta, port, token }));
  assert.equal(await queryBridge(home, { ...job, model: "first" }), undefined);
  assert.deepEqual(calls, []);
});

test("malformed optional model and turn fields cannot reach the handler", async t => {
  const { home, start } = fixture(t);
  const calls = [];
  await start(async input => { calls.push(input); return answer; });
  for (const fields of [{ model: 1 }, { model: " " }, { turn: null }, { turn: { id: 1 } }]) {
    assert.equal(await queryBridge(home, { ...job, ...fields }), undefined);
  }
  assert.deepEqual(calls, []);
});

test("a wrong token cannot dispatch a job; an unknown candidate cannot escape", async t => {
  const { home, start } = fixture(t);
  let calls = 0;
  await start(async () => { calls++; return { id: "not-a-candidate" }; });
  const [dir] = readdirSync(home);
  const path = join(home, dir, "endpoint.json");
  const meta = JSON.parse(readFileSync(path, "utf8"));
  const wrong = (meta.token[0] === "0" ? "1" : "0") + meta.token.slice(1);
  writeFileSync(path, JSON.stringify({ ...meta, token: wrong }));
  assert.equal(await queryBridge(home, job), undefined);
  assert.equal(calls, 0);
  writeFileSync(path, JSON.stringify(meta));
  assert.deepEqual(await queryBridge(home, job), {});
  assert.equal(calls, 1);
});

test("a failed submitted job is never sent to a second MCP", async t => {
  const { home, start } = fixture(t);
  const calls = [];
  for (const name of ["one", "two"]) {
    await start(async () => { calls.push(name); throw new Error("failed after dispatch"); });
  }
  assert.equal(await queryBridge(home, job), undefined);
  assert.equal(calls.length, 1);
});

test("an unrelated listener on a recycled port gets neither the token nor the job", async t => {
  const { home, start } = fixture(t);
  await start(async () => answer);
  const [dir] = readdirSync(home);
  const path = join(home, dir, "endpoint.json");
  const meta = JSON.parse(readFileSync(path, "utf8"));
  let received = "";
  let connections = 0;
  const peer = createServer(socket => {
    connections++;
    socket.write("a".repeat(32) + "\n");
    socket.on("data", chunk => {
      received += chunk.toString();
      if (received.endsWith("\n")) socket.write("0".repeat(64) + "\n");
    });
  });
  peer.listen(0, "127.0.0.1");
  await once(peer, "listening");
  t.after(() => new Promise(resolve => peer.close(resolve)));
  writeFileSync(path, JSON.stringify({ ...meta, port: peer.address().port }));
  assert.equal(await queryBridge(home, { ...job, model: "other-model" }), undefined);
  assert.equal(connections, 0, "a model mismatch must be filtered before connecting");
  assert.equal(await queryBridge(home, job), undefined);
  assert.match(received, /^[a-f0-9]{96}\n$/);
  assert.equal(received.includes(meta.token), false);
});

test("shutdown after receipt does not replay on a peer", { timeout: 4000 }, async t => {
  const { home, start } = fixture(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const stop = await start(async () => {
    entered.resolve();
    await release.promise;
    return answer;
  });
  const pending = queryBridge(home, job);
  await entered.promise;
  let peerCalls = 0;
  await start(async () => { peerCalls++; return answer; });
  try {
    await stop();
    assert.equal(await pending, undefined);
    assert.equal(peerCalls, 0);
  } finally {
    release.resolve();
  }
});
