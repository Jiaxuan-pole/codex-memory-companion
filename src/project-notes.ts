import type { DatabaseSync } from "node:sqlite";
import { sourceEvent } from "./agreements.js";
import { eventSessionKey } from "./events.js";
import { putNote, readNote } from "./notes.js";
import type { ProjectFact, ProjectJob } from "./project-types.js";
import type { Note } from "./types.js";

const stages = { decided: "已决定", changed: "已修改", verified: "已验证", deployed: "已部署", resolved: "已解决" };

export function projectText(fact: ProjectFact) {
  return `【${stages[fact.stage]}】${fact.text.trim()}`;
}

// The caller holds the same write transaction as the Stop receipt and cursor.
export function saveProjectFacts(db: DatabaseSync, job: ProjectJob, facts: readonly ProjectFact[], at: number): Note[] {
  if (!job.project || !facts.length) return [];
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_sources (
      note TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      session TEXT NOT NULL, turn TEXT NOT NULL, stage TEXT NOT NULL, evidence TEXT NOT NULL,
      PRIMARY KEY(note, session, turn, evidence)
    ) STRICT;
  `);
  const session = eventSessionKey(job.project, job.session);
  const turn = sourceEvent({ turn_id: job.turn }, "");
  const created = new Date(at).toISOString();
  const byText = db.prepare("SELECT * FROM notes WHERE owner = ? AND kind = 'fact' AND text = ?");
  // putNote replaces a slot by owner alone. Only our own older stage may yield it.
  const protectedSlot = db.prepare(`
    SELECT 1 FROM notes n WHERE owner = ? AND slot = ? AND (
      source <> 'agent' OR kind <> 'fact' OR
      NOT EXISTS (SELECT 1 FROM project_sources WHERE note = n.id AND stage = ?) OR
      EXISTS (SELECT 1 FROM traces WHERE note = n.id AND action = 'saved' AND at >= ?)
    )
  `);
  const trace = db.prepare(`
    INSERT INTO traces(project, session, note, event, action, at) VALUES (?, ?, ?, ?, 'saved', ?)
    ON CONFLICT DO NOTHING
  `);
  const cite = db.prepare(`
    INSERT INTO project_sources(note, session, turn, stage, evidence) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT DO NOTHING
  `);
  const saved: Note[] = [];
  for (const fact of facts) {
    if (!fact.evidence.length) continue;
    const text = projectText(fact);
    const existing = byText.get(job.project, text);
    if (existing && existing.source !== "agent") continue;
    const normalized = fact.key?.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu, " ");
    const key = normalized && !existing?.slot ? `agent:${fact.stage}:${normalized}` : undefined;
    if (key && protectedSlot.get(job.project, key, fact.stage, at)) continue;
    const note = existing && !key ? readNote(existing) : putNote(db, job.project, {
      text, kind: "fact", scope: "project", source: "agent", created, ...(key ? { key } : {}),
    });
    trace.run(job.project, session, note.id, turn, at);
    for (const id of fact.evidence) cite.run(note.id, session, turn, fact.stage, id);
    if (!existing) saved.push(note);
  }
  return saved;
}
