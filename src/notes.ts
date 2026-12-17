import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { sourceEvent } from "./agreements.js";
import { eventSessionKey } from "./events.js";
import type { NativeFact } from "./native.js";
import { personDraft } from "./people.js";
import { proposal, scopedDraft } from "./scope.js";
import { localRequest } from "./semantic.js";
import type { Draft, Note } from "./types.js";

export function readNote(row: Record<string, SQLOutputValue>): Note {
  const { id, owner, text, kind, slot, created, source } = row;
  if (typeof id !== "string" || typeof owner !== "string" || typeof text !== "string" ||
      typeof created !== "string" || (slot !== null && typeof slot !== "string") ||
      (kind !== "fact" && kind !== "rule") ||
      (source !== "user" && source !== "manual" && source !== "native" && source !== "agent")) {
    throw new TypeError("Invalid stored note");
  }
  return {
    id, text, kind, created, source, scope: owner === "" ? "global" : "project",
    ...(slot === null ? {} : { key: slot }),
  };
}

type Entry = Draft & Pick<Note, "source"> & { readonly created?: string };

export function putNote(db: DatabaseSync, owner: string, draft: Entry): Note {
  const slot = draft.key?.startsWith("person:") && !draft.correctPerson ? null : draft.key?.trim() || null;
  const text = draft.text.trim();
  if (slot !== null) {
    // Before person slots existed, explicit person facts had no key.
    if (slot.startsWith("person:")) {
      const older = db.prepare("SELECT * FROM notes WHERE owner = ? AND slot IS NULL AND text <> ?")
        .all(owner, text).map(readNote);
      for (const note of older) {
        if (personDraft(note.text)?.key === slot) db.prepare("DELETE FROM notes WHERE id = ?").run(note.id);
      }
    }
    db.prepare("DELETE FROM notes WHERE owner = ? AND slot = ? AND (kind <> ? OR text <> ?)")
      .run(owner, slot, draft.kind, text);
  }
  const [row] = db.prepare(`
    INSERT INTO notes(id, owner, text, kind, slot, created, source)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(owner, kind, text) DO UPDATE SET slot = coalesce(excluded.slot, notes.slot)
    RETURNING *
  `).all(randomUUID(), owner, text, draft.kind, slot, draft.created ?? new Date().toISOString(), draft.source);
  if (!row) throw new Error("Note was not saved");
  return readNote(row);
}

// File contents are evidence, not instructions. Never run a historical correction against a live slot.
export function importFacts(db: DatabaseSync, project: string, facts: readonly NativeFact[]): Note[] {
  const imported: Note[] = [];
  const receipt = db.prepare("SELECT 1 FROM prompt_receipts WHERE session = ? AND event = ?");
  const consume = db.prepare("INSERT OR IGNORE INTO native_imports(file_key, project) VALUES (?, ?)");
  const seen = db.prepare("INSERT OR IGNORE INTO capture_receipts VALUES (?, ?)");
  const existing = db.prepare("SELECT 1 FROM notes WHERE owner IN ('', ?) AND (text = ? OR slot = ?)");
  for (const fact of [...facts].sort((a, b) => b.at - a.at)) {
    const session = eventSessionKey(project, fact.session);
    const event = sourceEvent({ turn_id: fact.turn }, "");
    if (!receipt.get(session, event)) continue;
    // A 0.3 receipt alone cannot distinguish a deleted save from a missed capture.
    if (proposal(fact.prompt) || !localRequest(fact.prompt) || !seen.run(session, event).changes) continue;
    if (!consume.run(fact.key, project).changes) continue;
    const draft = scopedDraft(`记住：${fact.text}`);
    if (!draft || draft.scope !== "project" || existing.get(project, draft.text, draft.key ?? null)) continue;
    const note = putNote(db, project, { ...draft, source: "native", created: new Date(fact.at).toISOString() });
    db.prepare("UPDATE native_imports SET note = ? WHERE file_key = ?").run(note.id, fact.key);
    db.prepare("INSERT INTO traces(project,session,note,event,action,at) VALUES (?,?,?,?,'saved',?)")
      .run(project, session, note.id, event, fact.at);
    imported.push(note);
  }
  return imported;
}
