import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { fixture } from "../qa/fixture.mjs";
import { advisorGuidance, deliverNudges } from "../plugins/memory-companion/dist/delivery.js";
import { memoryPath } from "../plugins/memory-companion/dist/kibitzer.js";
import { Store } from "../plugins/memory-companion/dist/store.js";

function setup(t) {
  const f = fixture();
  const home = join(f.codexHome, "memory-companion");
  const store = new Store(home, "one");
  const other = new Store(home, "two");
  t.after(() => { store.close(); other.close(); f.close(); });
  store.beginTurn("a", "T1");
  const note = store.save({ kind: "fact", text: "Export limit = 10", scope: "project" }, "user");
  const origin = { turn: "T1", revision: store.revision(), epoch: store.epoch("a") };
  const tip = { path: memoryPath(note), hint: 'The note records a limit of 10 < 12 & "local".' };
  return { store, other, note, origin, tip };
}

test("only one live same-session hint reaches the main agent; its XML is escaped", t => {
  const { store, other, origin, tip, note } = setup(t);
  store.enqueue("a", [tip, tip], origin);
  assert.deepEqual(other.drain("a"), []);
  assert.deepEqual(store.drain("b"), []);
  const ready = store.drain("a");
  assert.deepEqual(ready, [tip]);
  assert.deepEqual(store.drain("a"), []);
  const result = deliverNudges(store, "a", "T1", ready);
  assert.ok(result.context.includes(`source="[[project/${note.id}.md]]"`));
  assert.ok(result.context.includes(`origin="${note.source}"`));
  assert.ok(result.context.includes(`recorded-at="${note.created}"`));
  assert.ok(!result.context.includes(note.text), "the cited hint must not expose the entire note");
  assert.match(result.context, /10 &lt; 12 &amp; &quot;local&quot;/);
  assert.equal(result.recalled, true);
  assert.equal(result.visible, undefined);
  assert.ok(advisorGuidance.length > 0);
  assert.ok(result.context.startsWith(`${advisorGuidance}\n`));
  assert.equal(result.context.split(advisorGuidance).length - 1, 1);
  assert.equal(deliverNudges(store, "a", "T1", ready), undefined);
  assert.equal(store.traces().filter(r => r.action === "recalled").length, 1);
});

test("two observations retain separate source types, timestamps and paths", t => {
  const { store, tip, note } = setup(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2025, 0, 6) });
  const manual = store.save({ kind: "rule", scope: "global", text: "I prefer short answers" }, "manual");
  const hint = "Prefers short answers.";
  const delivered = deliverNudges(store, "a", "T1", [tip, { path: memoryPath(manual), hint }]);
  assert.equal(delivered.visible, undefined);
  assert.equal(delivered.recalled, true);
  assert.ok(advisorGuidance.length > 0);
  assert.equal(delivered.context.split(advisorGuidance).length - 1, 1);
  assert.ok(delivered.context.startsWith(`${advisorGuidance}\n`));
  const records = [...delivered.context.matchAll(/<recalled-memory ([^>]+)>([\s\S]*?)<\/recalled-memory>/g)];
  assert.equal(records.length, 2);
  for (const [index, source] of [note, manual].entries()) {
    const attributes = records[index][1].split(/\s+/);
    assert.ok(attributes.includes(`source="[[${memoryPath(source)}]]"`));
    assert.ok(attributes.includes(`origin="${source.source}"`));
    assert.ok(attributes.includes(`recorded-at="${source.created}"`));
  }
  assert.ok(records[1][2].includes(hint));
});

test("foreign or empty advice cannot emit advisor guidance or claim a record", t => {
  const { store, other, tip } = setup(t);
  assert.equal(deliverNudges(store, "a", "T1", []), undefined);
  assert.equal(deliverNudges(other, "a", "T1", [tip]), undefined);
  assert.equal(deliverNudges(store, "a", "T1", [{ path: "project/foreign.md", hint: tip.hint }]), undefined);
  assert.deepEqual(store.traces().filter(row => row.action === "recalled"), []);
});

test("a new prompt discards already queued tips and refuses late delivery from the earlier wake", t => {
  const { store, origin, tip } = setup(t);
  store.enqueue("a", [tip], origin);
  store.beginTurn("a", "T2");
  assert.notEqual(store.epoch("a"), origin.epoch, "the earlier advisor must relinquish its undelivered offer");
  store.enqueue("a", [tip], origin);
  assert.deepEqual(store.drain("a"), []);
});

test("compaction and deletion invalidate completed and still-running advice", t => {
  const { store, origin, tip, note } = setup(t);
  store.enqueue("a", [tip], origin);
  store.reset("a", true);
  store.enqueue("a", [tip], origin);
  assert.deepEqual(store.drain("a"), []);
  const after = { ...origin, epoch: store.epoch("a") };
  store.enqueue("a", [tip], after);
  assert.equal(store.forget(note.id), true);
  store.enqueue("a", [tip], after);
  assert.deepEqual(store.drain("a"), []);
  assert.equal(deliverNudges(store, "a", "T1", [tip]), undefined);
});

test("deferred advice expires after one day even in an idle session", t => {
  const { store, origin, tip } = setup(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 16) });
  store.enqueue("a", [tip], origin);
  t.mock.timers.tick(86_400_001);
  assert.deepEqual(store.drain("a"), []);
});
