import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fact, fixture, ready } from "../qa/project-fixture.mjs";
import { bindSession } from "../plugins/memory-companion/dist/sessions.js";

async function within(promise) {
  let timer;
  try {
    await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("turn wait did not finish")), 3000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

for (const terminal of ["complete", "cancel"]) {
  test(`waiting follows only the acknowledged turn until ${terminal}`, async t => {
    const { job, home, open } = fixture(t);
    const observer = open(), worker = open();
    const sibling = { ...job, session: "sibling", turn: "other", transcript: undefined, lastMessage: fact.text };
    bindSession(home, sibling.session, job.project);
    ready(observer, job);
    worker.projects.begin(sibling);
    assert.equal(worker.projects.settle(sibling), true);

    let readyFinished = false, runningFinished = false;
    const readyWait = observer.projects.waitForTurn(job, performance.now() + 10000).then(() => { readyFinished = true; });
    let runningWait;
    try {
      await Promise.resolve();
      assert.equal(readyFinished, false, "ready turn must remain pending");
      const run = worker.projects.claim(job);
      assert.equal(run.job.turn, job.turn);
      runningWait = observer.projects.waitForTurn(job, performance.now() + 10000).then(() => { runningFinished = true; });
      await Promise.resolve();
      assert.equal(readyFinished, false, "ready observer must remain pending while running");
      assert.equal(runningFinished, false, "running observer must remain pending");
      if (terminal === "complete") worker.projects.complete(run, [], run.job.until);
      else worker.projects.cancel(job.session);
      await within(Promise.all([readyWait, runningWait]));
      assert.equal(readyFinished, true);
      assert.equal(runningFinished, true);
      const remaining = worker.projects.claim(sibling);
      assert.equal(remaining.job.session, sibling.session);
      worker.projects.complete(remaining, [], -1);
    } finally {
      worker.projects.cancel(job.session);
      await Promise.allSettled([readyWait, ...(runningWait ? [runningWait] : [])]);
    }
  });
}

test("an expired turn wait neither claims nor changes ready or running receipts", async t => {
  const { job, home, open } = fixture(t);
  const observer = open(), worker = open();
  ready(observer, job);
  const db = new DatabaseSync(join(home, "memory.sqlite"), { readOnly: true });
  try {
    const rows = () => db.prepare("SELECT * FROM project_runs ORDER BY id").all();
    for (const state of ["ready", "running"]) {
      if (state === "running") assert.ok(worker.projects.claim(job));
      const before = rows();
      assert.equal(before[0].state, state);
      await observer.projects.waitForTurn(job, performance.now() - 1);
      assert.deepEqual(rows(), before);
    }
  } finally {
    db.close();
  }
});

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
