import type { DatabaseSync } from "node:sqlite";
import { openDatabase, writeTransaction } from "./database.js";
import { eventSessionKey, observe, recentByKey, recentEvents } from "./events.js";
import { consolidate, reflectSession, type Trace } from "./insights.js";
import { importFacts, putNote, readNote } from "./notes.js";
import { nativeFacts } from "./native.js";
import { memoryPath, type Nudge } from "./kibitzer.js";
import { ProjectQueue } from "./project-queue.js";
import type { Draft, Note } from "./types.js";

const sessionLifetime = 30 * 24 * 60 * 60 * 1000;

export class Store {
  readonly #db: DatabaseSync;
  readonly projects: ProjectQueue;
  readonly #project: string;

  constructor(readonly home: string, project: string) {
    this.#project = project;
    this.#db = openDatabase(home);
    this.projects = new ProjectQueue(this.#db, home, project);
  }

  #write<T>(operation: () => T): T {
    return writeTransaction(this.#db, operation);
  }

  save(draft: Draft, source: "user" | "manual", origin?: { session: string; event: string }): Note {
    return this.#write(() => {
      if (origin) this.finishCapture(origin.session, origin.event);
      return putNote(this.#db, draft.scope === "global" ? "" : this.#project, { ...draft, source });
    });
  }

  syncNative(): Note[] {
    const consumed = this.#db.prepare("SELECT file_key FROM native_imports").all().map(r => String(r.file_key));
    const facts = nativeFacts(this.home, this.#project, new Set(consumed));
    if (!facts.length) return [];
    return this.#write(() => importFacts(this.#db, this.#project, facts));
  }

  finishCapture(session: string, event: string): void {
    this.#db.prepare("INSERT OR IGNORE INTO capture_receipts VALUES (?, ?)").run(this.#session(session), event);
  }

  list(): Note[] {
    return this.#db.prepare("SELECT * FROM notes WHERE owner IN ('', ?) ORDER BY rowid DESC")
      .all(this.#project).map(readNote);
  }

  forget(id: string): boolean {
    return this.#write(() => this.projects.forget(id));
  }

  #session(session: string): string {
    return eventSessionKey(this.#project, session);
  }

  observe(session: string, raw: Record<string, unknown>): void {
    observe(this.#db, this.#project, session, raw);
  }

  activities(session: string) {
    return recentEvents(this.#db, this.#project, session);
  }

  // Receipts deliberately outlive notes: a replay must not undo forget or correction.
  beginTurn(session: string, event: string): boolean {
    const key = this.#session(session);
    return this.#write(() => {
      if (!this.#db.prepare("INSERT OR IGNORE INTO prompt_receipts VALUES (?, ?)").run(key, event).changes) return false;
      if (this.#db.prepare("DELETE FROM pending_nudges WHERE session = ?").run(key).changes) {
        // An undelivered path must be eligible on the new question.
        this.#bumpEpoch(key);
      }
      return true;
    });
  }

  #bumpEpoch(key: string): void {
    this.#db.prepare(`
      INSERT INTO advisor_epochs VALUES (?, 1) ON CONFLICT(session) DO UPDATE SET epoch = epoch + 1
    `).run(key);
  }

  epoch(session: string): number {
    return Number(this.#db.prepare("SELECT epoch FROM advisor_epochs WHERE session = ?")
      .get(this.#session(session))?.epoch ?? 0);
  }

  currentTurn(session: string): string {
    const row = this.#db.prepare("SELECT event FROM prompt_receipts WHERE session = ? ORDER BY rowid DESC LIMIT 1")
      .get(this.#session(session));
    return typeof row?.event === "string" ? row.event : "";
  }

  revision(): number {
    return Number(this.#db.prepare("SELECT coalesce(sum(revision), 0) AS n FROM invalidations WHERE owner IN ('', ?)")
      .get(this.#project)?.n);
  }

  #trace(key: string, note: string, event: string, action: Trace["action"]): boolean {
    return this.#db.prepare(`
      INSERT INTO traces(project, session, note, event, action, at)
      SELECT ?, ?, id, ?, ?, ? FROM notes WHERE id = ? AND owner IN ('', ?)
      ON CONFLICT DO NOTHING
    `).run(this.#project, key, event, action, Date.now(), note, this.#project).changes === 1;
  }

  breach(session: string, id: string, event: string): boolean {
    return this.#trace(this.#session(session), id, event, "breach");
  }

  traces(key?: string): Trace[] {
    const where = key === undefined ? "" :
      "AND session = ? AND sequence <= (SELECT last_trace FROM reviews WHERE project = traces.project)";
    return this.#db.prepare(`
      SELECT session, note, event, action, at FROM traces WHERE project = ? ${where} ORDER BY at, rowid
    `).all(this.#project, ...(key === undefined ? [] : [key])).map(({ session, note, event, action, at }) => {
      if (typeof session !== "string" || typeof note !== "string" || typeof event !== "string" ||
          typeof at !== "number" || (action !== "saved" && action !== "recalled" && action !== "breach")) {
        throw new TypeError("Invalid memory trace");
      }
      return { session, note, event, action, at };
    });
  }

  reflection(): string {
    const review = this.#db.prepare("SELECT session, last_event FROM reviews WHERE project = ?").get(this.#project);
    if (typeof review?.session !== "string") return "暂无已结束的会话。";
    const events = recentByKey(this.#db, this.#project, review.session);
    const stop = events.findIndex(e => e.id === review.last_event);
    return reflectSession(events.slice(0, stop + 1), this.traces(review.session), this.list());
  }

  dream() {
    return consolidate(this.traces(), this.list());
  }

  priorities(): string[] {
    return this.#db.prepare("SELECT note FROM priorities WHERE project = ? ORDER BY rowid")
      .all(this.#project).map(row => String(row.note));
  }

  seen(session: string, id: string): boolean {
    return this.#db.prepare("SELECT 1 FROM claims WHERE session = ? AND note = ?")
      .get(this.#session(session), id) !== undefined;
  }

  enqueue(session: string, nudges: readonly Nudge[], origin: { revision: number; turn: string; epoch: number }): void {
    this.#write(() => {
      if (origin.revision !== this.revision() || this.epoch(session) !== origin.epoch || this.currentTurn(session) !== origin.turn) return;
      const byPath = new Map(this.list().map(note => [memoryPath(note), note]));
      const add = this.#db.prepare("INSERT OR IGNORE INTO pending_nudges VALUES (?, ?, ?, ?, ?)");
      for (const nudge of nudges) {
        const note = byPath.get(nudge.path);
        if (note && !this.seen(session, note.id)) {
          add.run(this.#session(session), note.id, nudge.hint, Date.now(), origin.revision);
        }
      }
    });
  }

  drain(session: string): Nudge[] {
    const key = this.#session(session);
    return this.#write(() => {
      this.#db.prepare("DELETE FROM pending_nudges WHERE created < ?").run(Date.now() - 86_400_000);
      const rows = this.#db.prepare("DELETE FROM pending_nudges WHERE session = ? RETURNING note,hint,revision").all(key);
      if (!rows.length) return [];
      const current = this.revision();
      const paths = new Map(this.list().map(n => [n.id, memoryPath(n)]));
      return rows.flatMap(r => {
        const path = paths.get(String(r.note));
        return path && r.revision === current ? [{ path, hint: String(r.hint) }] : [];
      });
    });
  }

  claim(session: string, id: string, event = "session", saved = false): boolean {
    const key = this.#session(session);
    return this.#write(() => {
      // The candidate may have been replaced or forgotten while the advisor ran.
      const current = this.#db.prepare("SELECT 1 FROM notes WHERE id = ? AND owner IN ('', ?)")
        .get(id, this.#project);
      if (!current) return false;
      this.#db.prepare(`
        INSERT INTO sessions(session, touched) VALUES (?, ?)
        ON CONFLICT(session) DO UPDATE SET touched = excluded.touched
      `).run(key, Date.now());
      const claimed = this.#db.prepare("INSERT INTO claims VALUES (?, ?) ON CONFLICT DO NOTHING")
        .run(key, id).changes === 1;
      if (claimed || saved) this.#trace(key, id, event, saved ? "saved" : "recalled");
      return claimed;
    });
  }

  reset(session: string, compact = false): void {
    const key = this.#session(session);
    this.#write(() => {
      this.#bumpEpoch(key);
      if (!compact) this.projects.cancel(session);
      this.#db.prepare("DELETE FROM pending_nudges WHERE session = ?").run(key);
      if (compact) {
        this.#db.prepare(`
          INSERT OR IGNORE INTO pending_recall
          SELECT session, note FROM claims WHERE session = ? ORDER BY rowid DESC LIMIT 6
        `).run(key);
      }
      if (!compact) this.#db.prepare("DELETE FROM pending_recall WHERE session = ?").run(key);
      this.#db.prepare("DELETE FROM claims WHERE session = ?").run(key);
    });
  }

  restore(session: string, event = "compact"): Note[] {
    const key = this.#session(session);
    return this.#write(() => {
      const rows = this.#db.prepare(`
        SELECT n.* FROM pending_recall p JOIN notes n ON n.id = p.note
        WHERE p.session = ? AND n.owner IN ('', ?)
        ORDER BY n.kind = 'rule' DESC, p.rowid LIMIT 3
      `).all(key, this.#project);
      this.#db.prepare("DELETE FROM pending_recall WHERE session = ?").run(key);
      const claim = this.#db.prepare("INSERT OR IGNORE INTO claims VALUES (?, ?)");
      return rows.map(readNote).filter(n => {
        if (!claim.run(key, n.id).changes) return false;
        this.#trace(key, n.id, event, "recalled");
        return true;
      });
    });
  }

  tick(session: string, saved: boolean): number {
    const [row] = this.#db.prepare(`
      INSERT INTO sessions(session, turns, touched) VALUES (?, ?, ?)
      ON CONFLICT(session) DO UPDATE SET
        turns = CASE WHEN excluded.turns = 0 THEN 0 ELSE sessions.turns + 1 END,
        touched = excluded.touched
      RETURNING turns
    `).all(this.#session(session), saved ? 0 : 1, Date.now());
    if (typeof row?.turns !== "number") throw new TypeError("Invalid prompt count");
    return row.turns;
  }

  sweep(): void {
    this.#db.prepare("DELETE FROM sessions WHERE touched < ?").run(Date.now() - sessionLifetime);
    this.projects.sweep();
  }

  // Keep references, not a second copy of potentially superseded facts.
  reflect(session: string): void {
    this.#write(() => {
      this.#db.prepare(`
        INSERT OR REPLACE INTO reviews(project, session, last_event, last_trace)
        SELECT ?, ?, ?, coalesce(max(sequence), 0) FROM traces
      `).run(this.#project, this.#session(session), this.activities(session).at(-1)?.id ?? "");
      this.#db.prepare("DELETE FROM priorities WHERE project = ?").run(this.#project);
      const promote = this.#db.prepare("INSERT INTO priorities(project, note) VALUES (?, ?)");
      for (const id of this.dream().priority) promote.run(this.#project, id);
      const claimed = this.#db.prepare(
        "SELECT note FROM claims WHERE session = ? ORDER BY rowid DESC LIMIT 6",
      ).all(this.#session(session));
      if (!claimed.length) return;
      this.#db.prepare("DELETE FROM highlights WHERE project = ?").run(this.#project);
      const add = this.#db.prepare("INSERT INTO highlights(project, note) VALUES (?, ?)");
      for (const { note } of claimed) {
        if (typeof note !== "string") throw new TypeError("Invalid note reference");
        add.run(this.#project, note);
      }
    });
  }

  highlights(): string[] {
    return this.#db.prepare(
      "SELECT note FROM highlights WHERE project = ? ORDER BY rowid",
    ).all(this.#project).map(({ note }) => {
      if (typeof note !== "string") throw new TypeError("Invalid note reference");
      return note;
    });
  }

  close(): void {
    this.#db.close();
  }
}
