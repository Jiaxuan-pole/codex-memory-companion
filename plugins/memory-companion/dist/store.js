import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
const sessionLifetime = 30 * 24 * 60 * 60 * 1000;
function readNote(row) {
    const { id, owner, text, kind, slot, created, source } = row;
    if (typeof id !== "string" || typeof owner !== "string" || typeof text !== "string" ||
        typeof created !== "string" || (slot !== null && typeof slot !== "string") ||
        (kind !== "fact" && kind !== "rule") || (source !== "user" && source !== "manual")) {
        throw new TypeError("Invalid stored note");
    }
    return {
        id, text, kind, created, source, scope: owner === "" ? "global" : "project",
        ...(slot === null ? {} : { key: slot }),
    };
}
export class Store {
    #db;
    #project;
    constructor(home, project) {
        this.#project = project;
        mkdirSync(home, { recursive: true, mode: 0o700 });
        const path = join(home, "memory.sqlite");
        this.#db = new DatabaseSync(path);
        try {
            if (process.platform !== "win32")
                chmodSync(path, 0o600);
            this.#db.exec(`
        PRAGMA busy_timeout = 3000;
        PRAGMA foreign_keys = ON;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS notes (
          id TEXT PRIMARY KEY, owner TEXT NOT NULL, text TEXT NOT NULL, kind TEXT NOT NULL,
          slot TEXT, created TEXT NOT NULL, source TEXT NOT NULL,
          UNIQUE(owner, kind, text), UNIQUE(owner, slot)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS sessions (
          session TEXT PRIMARY KEY, turns INTEGER NOT NULL DEFAULT 0, touched INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS claims (
          session TEXT NOT NULL REFERENCES sessions(session) ON DELETE CASCADE,
          note TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
          PRIMARY KEY(session, note)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS highlights (
          project TEXT NOT NULL,
          note TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
          PRIMARY KEY(project, note)
        ) STRICT;
        COMMIT;
      `);
        }
        catch (error) {
            this.#db.close();
            throw error;
        }
    }
    #write(operation) {
        this.#db.exec("BEGIN IMMEDIATE");
        try {
            const value = operation();
            this.#db.exec("COMMIT");
            return value;
        }
        catch (error) {
            this.#db.exec("ROLLBACK");
            throw error;
        }
    }
    save(draft, source) {
        const owner = draft.scope === "global" ? "" : this.#project;
        const slot = draft.key?.trim() || null;
        const text = draft.text.trim();
        return this.#write(() => {
            // A correction retires the old ID and its claims. An exact replay keeps both.
            if (slot !== null) {
                this.#db.prepare("DELETE FROM notes WHERE owner = ? AND slot = ? AND (kind <> ? OR text <> ?)").run(owner, slot, draft.kind, text);
            }
            const [row] = this.#db.prepare(`
        INSERT INTO notes(id, owner, text, kind, slot, created, source)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(owner, kind, text) DO UPDATE SET slot = coalesce(excluded.slot, notes.slot)
        RETURNING *
      `).all(randomUUID(), owner, text, draft.kind, slot, new Date().toISOString(), source);
            if (!row)
                throw new Error("Note was not saved");
            return readNote(row);
        });
    }
    list() {
        return this.#db.prepare("SELECT * FROM notes WHERE owner IN ('', ?) ORDER BY rowid DESC")
            .all(this.#project).map(readNote);
    }
    forget(id) {
        return this.#db.prepare("DELETE FROM notes WHERE id = ? AND owner IN ('', ?)")
            .run(id, this.#project).changes === 1;
    }
    #session(session) {
        return createHash("sha256").update(this.#project).update("\0").update(session).digest("hex");
    }
    seen(session, id) {
        return this.#db.prepare("SELECT 1 FROM claims WHERE session = ? AND note = ?")
            .get(this.#session(session), id) !== undefined;
    }
    claim(session, id) {
        const key = this.#session(session);
        return this.#write(() => {
            // The candidate may have been replaced or forgotten while the advisor ran.
            const current = this.#db.prepare("SELECT 1 FROM notes WHERE id = ? AND owner IN ('', ?)")
                .get(id, this.#project);
            if (!current)
                return false;
            this.#db.prepare(`
        INSERT INTO sessions(session, touched) VALUES (?, ?)
        ON CONFLICT(session) DO UPDATE SET touched = excluded.touched
      `).run(key, Date.now());
            return this.#db.prepare("INSERT INTO claims VALUES (?, ?) ON CONFLICT DO NOTHING")
                .run(key, id).changes === 1;
        });
    }
    reset(session) {
        this.#db.prepare("DELETE FROM claims WHERE session = ?").run(this.#session(session));
    }
    tick(session, saved) {
        const [row] = this.#db.prepare(`
      INSERT INTO sessions(session, turns, touched) VALUES (?, ?, ?)
      ON CONFLICT(session) DO UPDATE SET
        turns = CASE WHEN excluded.turns = 0 THEN 0 ELSE sessions.turns + 1 END,
        touched = excluded.touched
      RETURNING turns
    `).all(this.#session(session), saved ? 0 : 1, Date.now());
        if (typeof row?.turns !== "number")
            throw new TypeError("Invalid prompt count");
        return row.turns;
    }
    sweep() {
        this.#db.prepare("DELETE FROM sessions WHERE touched < ?").run(Date.now() - sessionLifetime);
    }
    // Keep references, not a second copy of potentially superseded facts.
    reflect(session) {
        this.#write(() => {
            const claimed = this.#db.prepare("SELECT note FROM claims WHERE session = ? ORDER BY rowid DESC LIMIT 6").all(this.#session(session));
            if (!claimed.length)
                return;
            this.#db.prepare("DELETE FROM highlights WHERE project = ?").run(this.#project);
            const add = this.#db.prepare("INSERT INTO highlights(project, note) VALUES (?, ?)");
            for (const { note } of claimed) {
                if (typeof note !== "string")
                    throw new TypeError("Invalid note reference");
                add.run(this.#project, note);
            }
        });
    }
    highlights() {
        return this.#db.prepare("SELECT note FROM highlights WHERE project = ? ORDER BY rowid").all(this.#project).map(({ note }) => {
            if (typeof note !== "string")
                throw new TypeError("Invalid note reference");
            return note;
        });
    }
    close() {
        this.#db.close();
    }
}
