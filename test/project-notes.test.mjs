import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sourceEvent } from "../plugins/memory-companion/dist/agreements.js";
import { openDatabase } from "../plugins/memory-companion/dist/database.js";
import { eventSessionKey } from "../plugins/memory-companion/dist/events.js";
import { putNote, readNote } from "../plugins/memory-companion/dist/notes.js";
import { saveProjectFacts } from "../plugins/memory-companion/dist/project-notes.js";

const job = { project: "video", session: "raw-session", turn: "raw-turn", cursor: 12,
  transcript: "raw-path", prompt: "raw-prompt", lastMessage: "raw-response" };
const fact = { text: "渲染并发上限为 10", key: " Ｖideo   Limit ", stage: "changed", evidence: ["a1", "r2"] };
const at = Date.UTC(2026, 11, 17);

function database(t) {
  const home = mkdtempSync(join(tmpdir(), "project-notes-"));
  const db = openDatabase(home);
  t.after(() => {
    db.close();
    rmSync(home, { recursive: true, force: true });
  });
  return db;
}

test("one fact keeps distinct evidence and hashed origins, not conversation bodies; forgetting removes both", t => {
  const db = database(t);
  const saved = saveProjectFacts(db, job, [fact, fact], at);
  assert.equal(saved.length, 1);
  const [note] = saved;
  assert.deepEqual([note.scope, note.kind, note.source, note.created], ["project", "fact", "agent", new Date(at).toISOString()]);
  assert.ok(note.text.includes(fact.text) && note.text !== fact.text);
  assert.deepEqual(saveProjectFacts(db, job, [{ ...fact, evidence: ["r2", "a1", "a1"] }], at + 100), []);
  const session = eventSessionKey(job.project, job.session);
  const turn = sourceEvent({ turn_id: job.turn }, "");
  const sources = db.prepare("SELECT * FROM project_sources ORDER BY evidence").all();
  assert.deepEqual(sources.map(row => [row.note, row.session, row.turn, row.stage, row.evidence]),
    ["a1", "r2"].map(id => [note.id, session, turn, fact.stage, id]));
  assert.doesNotMatch(JSON.stringify(sources), /raw-|渲染并发/);
  assert.deepEqual(db.prepare("SELECT * FROM traces").all().map(r => [r.project, r.session, r.note, r.event, r.action, r.at]),
    [[job.project, session, note.id, turn, "saved", at]]);
  db.prepare("DELETE FROM notes WHERE id = ?").run(note.id);
  assert.deepEqual(db.prepare("SELECT * FROM project_sources").all(), []);
  assert.deepEqual(db.prepare("SELECT * FROM traces").all(), []);
});

test("only a newer value can replace the same normalized project and stage slot, including after reaffirmation", t => {
  const db = database(t);
  const [old, verified] = saveProjectFacts(db, job, [fact, { ...fact, stage: "verified" }], at);
  assert.notEqual(old.text, verified.text);
  const [other] = saveProjectFacts(db, { ...job, project: "audio" }, [fact], at);
  const next = { ...fact, key: "video limit", text: "渲染并发上限为 20" };
  const [changed] = saveProjectFacts(db, { ...job, turn: "change" }, [next], at + 1);
  assert.equal(changed.key, old.key);
  assert.deepEqual(saveProjectFacts(db, { ...job, session: "second" }, [next], at + 3), []);
  assert.deepEqual(saveProjectFacts(db, { ...job, turn: "delayed" }, [fact], at + 2), []);
  assert.deepEqual(db.prepare("SELECT * FROM notes ORDER BY rowid").all().map(readNote), [verified, other, changed]);
  assert.equal(db.prepare("SELECT COUNT(DISTINCT session) AS n FROM project_sources WHERE note = ?").get(changed.id).n, 2);
  assert.equal(db.prepare("SELECT 1 FROM project_sources WHERE note = ?").get(old.id), undefined);
});

test("matching a protected slot or identical staged text never retags or deletes a non-agent note", t => {
  const db = database(t);
  const [example] = saveProjectFacts(db, job, [fact], at);
  for (const source of ["user", "manual", "native"]) {
    const draft = { kind: "fact", scope: "project", source };
    const occupied = putNote(db, source, { ...draft, text: "保留此配置", key: example.key });
    const same = putNote(db, source, { ...draft, text: example.text, key: "original" });
    const facts = [fact, { ...fact, text: "渲染并发上限为 30" }];
    assert.deepEqual(saveProjectFacts(db, { ...job, project: source }, facts, at + 1), []);
    assert.deepEqual(db.prepare("SELECT * FROM notes WHERE owner = ? ORDER BY rowid").all(source).map(readNote), [occupied, same]);
    assert.equal(db.prepare("SELECT 1 FROM traces WHERE project = ?").get(source), undefined);
  }
});

test("unkeyed facts remain independent, never become global and roll back with the owning write", t => {
  const db = database(t);
  const first = { text: "渲染器使用独立队列", stage: "decided", evidence: ["u1"] };
  const second = { ...first, key: "   ", text: "音轨使用独立队列" };
  assert.deepEqual(saveProjectFacts(db, { ...job, project: "" }, [first], at), []);
  db.exec("BEGIN IMMEDIATE");
  const saved = saveProjectFacts(db, job, [first, second, { ...fact, evidence: [] }], at);
  assert.equal(saved.length, 2);
  assert.ok(saved.every(note => note.key === undefined));
  assert.deepEqual(db.prepare("SELECT * FROM notes ORDER BY rowid").all().map(readNote), saved);
  db.exec("ROLLBACK");
  assert.deepEqual(db.prepare("SELECT * FROM notes").all(), []);
  assert.deepEqual(db.prepare("SELECT * FROM traces").all(), []);
});
