import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
export function writeTransaction(db, operation) {
    db.exec("BEGIN IMMEDIATE");
    try {
        const value = operation();
        db.exec("COMMIT");
        return value;
    }
    catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }
}
export function openDatabase(home) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const path = join(home, "memory.sqlite");
    const db = new DatabaseSync(path);
    try {
        if (process.platform !== "win32")
            chmodSync(path, 0o600);
        db.exec(`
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
      CREATE TABLE IF NOT EXISTS traces (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        project TEXT NOT NULL, session TEXT NOT NULL,
        note TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
        event TEXT NOT NULL, action TEXT NOT NULL, at INTEGER NOT NULL,
        UNIQUE(project, session, note, event, action)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS prompt_receipts (
        session TEXT NOT NULL, event TEXT NOT NULL, UNIQUE(session, event)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS capture_receipts (
        session TEXT NOT NULL, event TEXT NOT NULL, PRIMARY KEY(session, event)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS native_imports (
        file_key TEXT PRIMARY KEY, project TEXT NOT NULL,
        note TEXT REFERENCES notes(id) ON DELETE SET NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS invalidations (
        owner TEXT PRIMARY KEY, revision INTEGER NOT NULL
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS retire_context AFTER DELETE ON notes
      BEGIN
        INSERT INTO invalidations VALUES (old.owner, 1)
        ON CONFLICT(owner) DO UPDATE SET revision = revision + 1;
      END;
      CREATE INDEX IF NOT EXISTS trace_note ON traces(note);
      CREATE TABLE IF NOT EXISTS reviews (
        project TEXT PRIMARY KEY, session TEXT NOT NULL,
        last_event TEXT NOT NULL, last_trace INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS priorities (
        project TEXT NOT NULL,
        note TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
        PRIMARY KEY(project, note)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pending_recall (
        session TEXT NOT NULL REFERENCES sessions(session) ON DELETE CASCADE,
        note TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
        PRIMARY KEY(session, note)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pending_nudges (
        session TEXT NOT NULL, note TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
        hint TEXT NOT NULL, created INTEGER NOT NULL, revision INTEGER NOT NULL,
        PRIMARY KEY(session, note)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS advisor_epochs (
        session TEXT PRIMARY KEY, epoch INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS project_runs (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, session TEXT NOT NULL,
        at INTEGER NOT NULL, cursor INTEGER NOT NULL, identity TEXT,
        state TEXT NOT NULL, pointer TEXT, lease TEXT, expires INTEGER,
        snapshot TEXT, prompts TEXT, attempts INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE INDEX IF NOT EXISTS project_work ON project_runs(project, state, at);
      CREATE TABLE IF NOT EXISTS project_forgotten (
        project TEXT NOT NULL, digest TEXT NOT NULL, cutoff INTEGER NOT NULL,
        PRIMARY KEY(project, digest)
      ) STRICT;
      COMMIT;
    `);
        return db;
    }
    catch (error) {
        db.close();
        throw error;
    }
}
