import assert from "node:assert/strict";
import { appendFileSync, statSync } from "node:fs";
import test from "node:test";
import { projectEntries } from "../plugins/memory-companion/dist/project-events.js";
import { bindSession } from "../plugins/memory-companion/dist/sessions.js";
import { assertPrivate, fact, fixture, ready, report } from "../qa/project-fixture.mjs";

test("two connections can settle and own a turn only once, with the original byte window", t => {
  const { job, home, open, other } = fixture(t);
  const a = open(), b = open();
  appendFileSync(job.transcript, report("prior", "历史报告。"));
  const start = statSync(job.transcript).size;
  a.projects.begin(job);
  assert.equal(b.projects.claim(job), undefined);
  appendFileSync(job.transcript, report(job.turn, fact.text));
  b.projects.begin(job);
  assert.equal(b.projects.settle(job), true);
  const end = statSync(job.transcript).size;
  appendFileSync(job.transcript, report(job.turn, "迟到的另一个结论。"));
  assert.equal(a.projects.settle(job), false);
  assert.equal(open(other).projects.claim(), undefined);
  const run = a.projects.claim(job);
  assert.ok(run);
  assert.equal(b.projects.claim(job), undefined);
  assert.equal(run.job.cursor, start);
  assert.equal(run.job.until, end);
  const { entries, cursor } = projectEntries(home, run.job);
  assert.deepEqual(entries.map(e => e.text), [fact.text]);
  const [saved] = a.projects.complete(run, [{ ...fact, evidence: [entries[0].id] }], cursor);
  assert.equal(saved.source, "agent");
  assert.ok(saved.text.includes(fact.text));
  assert.deepEqual(b.list(), [saved]);
  assert.deepEqual(b.projects.complete(run, [{ ...fact, text: "重复结果" }], cursor), []);
  assert.equal(b.projects.claim(), undefined);
  assert.deepEqual(a.list(), [saved]);
});

test("a live-only answer is never spooled, cannot be claimed by another turn and cannot be replayed after release", t => {
  const { home, job, open } = fixture(t);
  const signal = { ...job, transcript: undefined, prompt: "prompt-canary", lastMessage: "final-canary" };
  const { projects } = open();
  projects.begin(signal);
  assert.equal(projects.settle(signal), true);
  assert.equal(projects.pending(), false);
  assert.equal(projects.claim({ ...signal, turn: "wrong" }), undefined);
  const run = projects.claim(signal);
  assert.equal(run.job.lastMessage, signal.lastMessage);
  assertPrivate(home);
  projects.release(run);
  assert.equal(projects.claim(signal), undefined);
});

test("clearing the session cancels open, ready and running work; rebinding also prevents late writes", t => {
  const { job, home, open, other } = fixture(t);
  const worker = open(), hook = open();
  ready(hook, job);
  const running = worker.projects.claim();
  ready(hook, { ...job, turn: "ready" });
  const unfinished = { ...job, turn: "open" };
  hook.projects.begin(unfinished);
  const sibling = { ...job, session: "sibling", transcript: undefined, lastMessage: fact.text };
  bindSession(home, sibling.session, job.project);
  hook.projects.begin(sibling);
  assert.equal(hook.projects.settle(sibling), true);
  hook.reset(job.session);
  assert.equal(hook.projects.settle(unfinished), false);
  assert.equal(worker.projects.claim(), undefined);
  const survivor = worker.projects.claim(sibling);
  assert.equal(survivor.job.session, sibling.session);
  worker.projects.complete(survivor, [], -1);
  assert.deepEqual(worker.projects.complete(running, [fact], running.job.until), []);
  ready(hook, { ...job, turn: "after-clear" });
  const next = worker.projects.claim();
  bindSession(home, job.session, other);
  assert.deepEqual(worker.projects.complete(next, [fact], next.job.until), []);
  assert.deepEqual(hook.list(), []);
  assert.deepEqual(open(other).list(), []);
});

test("an abandoned lease can be reclaimed only after expiry and its old owner cannot commit", t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 17) });
  const { job, open, close } = fixture(t);
  const first = open();
  ready(first, job);
  const abandoned = first.projects.claim();
  close(first);
  const second = open();
  t.mock.timers.tick(60_000 - 1);
  assert.equal(second.projects.claim(), undefined);
  t.mock.timers.tick(2);
  const reclaimed = second.projects.claim();
  assert.ok(reclaimed);
  assert.deepEqual(second.projects.complete(abandoned, [fact], abandoned.job.until), []);
  assert.equal(second.projects.complete(reclaimed, [fact], reclaimed.job.until).length, 1);
});

test("sweep drops stale snapshots but keeps recent work", t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 17) });
  const { job, open } = fixture(t);
  const store = open();
  ready(store, job);
  t.mock.timers.tick(86_400_000 - 1);
  store.sweep();
  assert.equal(store.projects.pending(), true);
  ready(store, { ...job, turn: "recent" });
  t.mock.timers.tick(2);
  store.sweep();
  assert.equal(store.projects.claim().job.turn, "recent");
  assert.equal(store.projects.claim(), undefined);
});

test("restart skips expired ready and abandoned jobs without waiting for a Stop sweep", t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 17) });
  const { job, open, close } = fixture(t);
  const first = open();
  ready(first, job);
  assert.ok(first.projects.claim());
  ready(first, { ...job, turn: "queued" });
  close(first);
  t.mock.timers.tick(86_400_001);
  const next = open();
  assert.equal(next.projects.pending(), false);
  assert.equal(next.projects.claim(job), undefined);
  ready(next, { ...job, turn: "fresh" });
  assert.equal(next.projects.claim().job.turn, "fresh");
});

test("oversize prompts are not queued with incomplete fingerprints, duplicate lines count once", t => {
  const { job, open } = fixture(t);
  const db = open();
  const signal = { ...job, transcript: undefined, lastMessage: fact.text };
  for (const prompt of ["x\n".repeat(100000), Array.from({ length: 97 }, (_, i) => `item-${i}`).join("\n")]) {
    db.projects.begin({ ...signal, prompt });
    assert.equal(db.projects.settle(signal), false);
  }
  db.projects.begin({ ...signal, prompt: "duplicate\n".repeat(250) });
  assert.equal(db.projects.settle(signal), true);
  assert.equal(db.projects.claim(signal).job.promptHashes.length, 1);
});
