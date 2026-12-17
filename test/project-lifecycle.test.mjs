import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fact, fixture, ready } from "../qa/project-fixture.mjs";

test("an old extraction cannot restore a forgotten explicit decision by retaining the save command", t => {
  const { job, open } = fixture(t);
  const store = open();
  const text = "本项目决定使用 SQLite。";
  const saved = store.save({ text, scope: "project", kind: "fact" }, "user");
  ready(store, job);
  const run = store.projects.claim();
  assert.ok(store.forget(saved.id));
  const late = { text: `记住：${text}`, stage: "decided", evidence: ["user"] };
  assert.deepEqual(store.projects.complete(run, [late], run.job.until), []);
  assert.deepEqual(store.list(), []);
  ready(store, { ...job, turn: "new-decision" });
  const next = store.projects.claim();
  assert.equal(store.projects.complete(next, [{ ...late, text }], next.job.until).length, 1);
});

test("yielded work can resume once, then clears volatile evidence and leaves the replay receipt", t => {
  const { job, open, home } = fixture(t);
  const store = open();
  ready(store, { ...job, prompt: "完成修改" });
  const initial = store.projects.claim();
  assert.equal(store.projects.release(initial), true);
  const resumed = store.projects.claim();
  assert.equal(store.projects.release(resumed), false);
  assert.equal(store.projects.pending(), false);
  assert.equal(store.projects.claim(job), undefined);
  const live = { ...job, turn: "live", prompt: "执行", transcript: undefined, lastMessage: fact.text };
  store.projects.begin(live);
  assert.ok(store.projects.settle(live));
  assert.equal(store.projects.release(store.projects.claim(live)), false);
  const db = new DatabaseSync(join(home, "memory.sqlite"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT state,pointer,prompts,snapshot,identity,lease FROM project_runs").all();
    assert.equal(rows.length, 2);
    for (const { state, ...temporary } of rows) {
      assert.equal(state, "interrupted");
      assert.ok(Object.values(temporary).every(value => value === null));
    }
  } finally {
    db.close();
  }
});
