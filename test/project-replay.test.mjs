import assert from "node:assert/strict";
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import test from "node:test";
import { sourceEvent } from "../plugins/memory-companion/dist/agreements.js";
import { assertPrivate, fact, fixture, ready, report } from "../qa/project-fixture.mjs";

test("a durable Stop survives restart and release without borrowing the next signal's final answer", t => {
  const { open, close, job, home } = fixture(t);
  const first = open();
  first.projects.begin({ ...job, prompt: "prompt-canary" });
  appendFileSync(job.transcript, JSON.stringify({ type: "response_item",
    payload: { type: "function_call_output", output: "tool-canary" } }) + "\n" + report(job.turn, fact.text));
  assert.equal(first.projects.settle({ ...job, lastMessage: "final-canary" }), true);
  assertPrivate(home);
  close(first);
  const second = open();
  assert.equal(second.projects.pending(), true);
  const old = second.projects.claim({ ...job, turn: "next", lastMessage: "next-turn-canary" });
  assert.equal(old.job.turn, job.turn);
  assert.equal(old.job.lastMessage, undefined);
  assert.equal(old.job.prompt, undefined);
  second.projects.release(old);
  close(second);
  const third = open();
  const fresh = third.projects.claim();
  assert.equal(fresh.job.turn, job.turn);
  assert.equal(fresh.job.until, old.job.until);
  assert.equal(fresh.job.cursor, old.job.cursor);
  third.projects.release(old);
  assert.deepEqual(third.projects.complete(old, [fact], old.job.until), []);
  assert.equal(third.projects.complete(fresh, [fact], fresh.job.until).length, 1);
});

test("a different file at the same path cannot replace a settled transcript", t => {
  const { job, open } = fixture(t);
  const store = open();
  const header = readFileSync(job.transcript, "utf8");
  ready(store, job);
  renameSync(job.transcript, job.transcript + ".held");
  writeFileSync(job.transcript, header + report(job.turn, "替换文件中的另一条结论。"));
  assert.equal(store.projects.claim(job), undefined);
  assert.equal(store.projects.pending(), false);
});

test("an in-place edit of the same size after Stop cannot be extracted as the original answer", t => {
  const { job, open } = fixture(t);
  const store = open();
  ready(store, job);
  const text = readFileSync(job.transcript, "utf8");
  const edited = text.replace("分批", "提前");
  assert.notEqual(edited, text);
  assert.equal(Buffer.byteLength(edited), Buffer.byteLength(text));
  writeFileSync(job.transcript, edited);
  assert.equal(store.projects.claim(), undefined);
  assert.equal(store.projects.pending(), false);
});

test("forget blocks in-flight restoration and replay of a completed snapshot, not a new turn", t => {
  const { job, open } = fixture(t);
  const worker = open(), editor = open();
  ready(worker, job);
  const done = worker.projects.claim();
  const [saved] = worker.projects.complete(done, [fact], done.job.until);
  ready(worker, { ...job, turn: "pending" });
  const pending = worker.projects.claim();
  assert.equal(editor.forget(saved.id), true);
  assert.deepEqual(worker.projects.complete(pending, [fact], pending.job.until), []);
  worker.projects.begin(job);
  assert.equal(worker.projects.settle(job), false);
  assert.equal(editor.projects.claim(job), undefined);
  assert.deepEqual(editor.list(), []);
  assert.deepEqual(editor.traces(), []);
  ready(editor, { ...job, turn: "new-source" });
  const fresh = editor.projects.claim();
  assert.equal(editor.projects.complete(fresh, [fact], fresh.job.until).length, 1);
});

test("forget filters only the forgotten fact, preserving unrelated progress in the same batch", t => {
  const { job, open } = fixture(t);
  const worker = open(), editor = open();
  ready(worker, job);
  const run = worker.projects.claim();
  const [saved] = worker.projects.complete(run, [fact], run.job.until);
  ready(worker, { ...job, turn: "other-work" });
  const pending = worker.projects.claim();
  assert.equal(editor.forget(saved.id), true);
  const other = { ...fact, text: "已实现增量导出。" };
  const notes = worker.projects.complete(pending, [fact, other], pending.job.until);
  assert.deepEqual(notes.map(n => n.text), ["【已修改】已实现增量导出。"]);
  assert.deepEqual(editor.list(), notes);
});

test("a retained receipt blocks punctuation variants in either direction, not new evidence", t => {
  const { job, open } = fixture(t);
  const db = open();
  const bare = { ...fact, text: fact.text.slice(0, -1) };
  for (const [i, saved, delayed] of [[1, fact, bare], [2, bare, fact]]) {
    ready(db, { ...job, turn: `original-${i}` });
    const start = db.projects.claim();
    const [note] = db.projects.complete(start, [saved], start.job.until);
    ready(db, { ...job, turn: `pending-${i}` });
    const old = db.projects.claim();
    assert.equal(db.forget(note.id), true);
    assert.deepEqual(db.projects.complete(old, [delayed], old.job.until), []);
    assert.deepEqual(db.list(), []);
  }
});

test("a single resume skips an invalid snapshot and claims the later intact turn", t => {
  const { job, open } = fixture(t);
  const db = open();
  ready(db, job);
  const original = readFileSync(job.transcript, "utf8");
  writeFileSync(job.transcript, original.replace("分批", "提前"));
  ready(db, { ...job, turn: "unrelated" });
  const run = db.projects.claim();
  assert.equal(run.job.turn, "unrelated");
  assert.equal(db.projects.complete(run, [fact], run.job.until).length, 1);
});

test("only the source note actually recalled on this turn can suppress the report", t => {
  const { job, open } = fixture(t);
  const db = open();
  const other = db.save({ scope: "project", kind: "fact", text: "旧的手动约定" }, "manual");
  ready(db, job);
  const original = db.projects.claim();
  const [note] = db.projects.complete(original, [fact], original.job.until);
  const next = { ...job, turn: "question" };
  db.claim(job.session, other.id, sourceEvent({ turn_id: job.turn }, ""));
  db.claim(job.session, note.id, sourceEvent({ turn_id: next.turn }, ""));
  ready(db, next);
  assert.deepEqual(db.projects.recalled(db.projects.claim()), [fact.text]);
});
