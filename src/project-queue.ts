import { createHash, randomUUID } from "node:crypto";
import { fstatSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { sourceEvent } from "./agreements.js";
import { extract } from "./capture.js";
import { writeTransaction } from "./database.js";
import { eventSessionKey } from "./events.js";
import { bytes, transcript } from "./journal.js";
import { projectText, saveProjectFacts } from "./project-notes.js";
import type { ProjectFact, ProjectJob } from "./project-types.js";
import { boundProject } from "./sessions.js";

const lifetime = 24 * 3600_000;

function receipt(job: ProjectJob) {
  return createHash("sha256").update(JSON.stringify([job.project, job.session, job.turn])).digest("hex");
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export function statementHash(text: string) {
  const body = text.trim().replace(/^(?:[-*+]|\d+[.)])\s+/u, "")
    .replace(/^【(?:已决定|已修改|已验证|已部署|已解决)】\s*/u, "");
  return digest((extract(body)?.text ?? body).replace(/[。.!！]$/u, ""));
}

function snapshot(home: string, job: ProjectJob, seal = false) {
  let file: { identity: string; end: number; hash: string | null } | undefined;
  try {
    transcript(job.transcript, { home, session: job.session, project: job.project }, source => {
      const size = fstatSync(source.fd).size;
      const end = job.until ?? size;
      if (end > size) return;
      const hash = seal
        ? createHash("sha256").update(bytes(source.fd, Math.max(0, end - 576 * 1024), end)).digest("hex")
        : null;
      file = { identity: source.identity, end, hash };
    });
  } catch (error) {
    if (!(error instanceof Error && "code" in error)) throw error;
  }
  return file;
}

export interface ProjectRun {
  id: string;
  lease: string;
  at: number;
  job: ProjectJob;
}

export class ProjectQueue {
  constructor(private readonly db: DatabaseSync, private readonly home: string, private readonly project: string) {}

  begin(job: ProjectJob) {
    // An incomplete fingerprint set could turn an untracked prompt echo into a new fact.
    const prompt = job.prompt ?? "";
    if (prompt.length > 12_000) return;
    const hashes = new Set<string>();
    for (const sentence of prompt.split(/\n|(?<=[。！？])|(?<=[.!?])\s+/u)) {
      if (!sentence.trim()) continue;
      hashes.add(statementHash(sentence));
      if (hashes.size > 96) return;
    }
    const file = snapshot(this.home, job);
    this.db.prepare(`INSERT OR IGNORE INTO project_runs
      (id,project,session,at,cursor,identity,prompts,state) VALUES (?,?,?,?,?,?,?,'open')`)
      .run(receipt(job), this.project, eventSessionKey(this.project, job.session), Date.now(),
        file?.end ?? -1, file?.identity ?? null, hashes.size ? JSON.stringify([...hashes]) : null);
  }

  forget(id: string) {
    const row = this.db.prepare("DELETE FROM notes WHERE id=? AND owner IN ('',?) RETURNING owner,text")
      .get(id, this.project);
    if (row?.owner === this.project) {
      this.db.prepare(`INSERT OR REPLACE INTO project_forgotten
        SELECT ?, ?, coalesce(max(rowid),0) FROM project_runs WHERE project=?`)
        .run(this.project, statementHash(String(row.text)), this.project);
    }
    return !!row;
  }

  cancel(session: string) {
    this.db.prepare(`UPDATE project_runs SET state='cancelled',lease=NULL,pointer=NULL,identity=NULL,prompts=NULL,snapshot=NULL
      WHERE session=? AND state IN ('open','ready','running')`).run(eventSessionKey(this.project, session));
  }

  sweep() {
    this.db.prepare(`UPDATE project_runs SET state='expired',lease=NULL,pointer=NULL,identity=NULL,prompts=NULL,snapshot=NULL
      WHERE state IN ('open','ready','running') AND at < ?`).run(Date.now() - lifetime);
  }

  // Never spool the hook's prompt, final answer or raw tool output. Only a checked
  // on-disk rollout can resume after the process exits.
  settle(job: ProjectJob) {
    const id = receipt(job);
    const row = this.db.prepare("SELECT cursor,identity FROM project_runs WHERE id=? AND state='open'").get(id);
    if (!row || boundProject(this.home, job.session) !== this.project) return false;
    const file = snapshot(this.home, job, true);
    if (row.identity && (row.identity !== file?.identity || Number(row.cursor) > file.end)) return false;
    if (!file && !job.lastMessage) return false;
    const pointer = file ? JSON.stringify({
      session: job.session, turn: job.turn, transcript: job.transcript, until: file.end,
    }) : null;
    return this.db.prepare(`UPDATE project_runs SET state='ready', at=?, pointer=?, identity=?, snapshot=?
      WHERE id=? AND state='open'`).run(Date.now(), pointer, file?.identity ?? null, file?.hash ?? null, id).changes === 1;
  }

  pending() {
    const now = Date.now();
    return !!this.db.prepare(`SELECT 1 FROM project_runs WHERE project=? AND at>=? AND pointer IS NOT NULL AND attempts<2
      AND (state='ready' OR (state='running' AND expires < ?)) LIMIT 1`).get(this.project, now - lifetime, now);
  }

  // Observe only the acknowledged turn. Neither a timeout nor an unrelated
  // session's activity should change the lease or cause another extraction.
  async waitForTurn(job: ProjectJob, deadline: number): Promise<void> {
    const id = receipt(job);
    const active = this.db.prepare("SELECT 1 FROM project_runs WHERE id=? AND project=? AND state IN ('ready','running')");
    for (let interval = 10; active.get(id, this.project); interval = Math.min(interval * 2, 100)) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) return;
      await delay(Math.min(interval, remaining));
    }
  }

  claim(signal?: ProjectJob): ProjectRun | undefined {
    const preferred = signal ? receipt(signal) : "";
    const take = this.db.prepare(`UPDATE project_runs SET state='running', lease=?, expires=?, attempts=attempts+1
      WHERE id=(SELECT id FROM project_runs WHERE project=? AND at>=? AND attempts<2 AND
        (state='ready' OR (state='running' AND expires < ?)) AND (id=? OR pointer IS NOT NULL)
        ORDER BY (id=?) DESC, at, rowid LIMIT 1)
      RETURNING id,at,pointer,cursor,identity,snapshot,prompts`);
    for (;;) {
      const lease = randomUUID();
      const now = Date.now();
      const row = take.get(lease, now + 60_000, this.project, now - lifetime, now, preferred, preferred);
      if (!row) return;
      const job: ProjectJob = signal && !row.pointer
        ? { ...signal, cursor: -1 }
        : { ...JSON.parse(String(row.pointer)), project: this.project, cursor: Number(row.cursor) };
      if (signal?.lastMessage && preferred === row.id) job.lastMessage = signal.lastMessage;
      if (typeof row.prompts === "string") job.promptHashes = JSON.parse(row.prompts);
      const run = { job, id: String(row.id), lease, at: Number(row.at) };
      const file = job.transcript && snapshot(this.home, job, true);
      if (boundProject(this.home, job.session) !== this.project ||
          (row.identity && (!file || file.identity !== row.identity || file.hash !== row.snapshot))) {
        this.complete(run, [], job.cursor, "cancelled");
        continue;
      }
      return run;
    }
  }

  recalled(run: ProjectRun): string[] {
    const session = eventSessionKey(run.job.project, run.job.session);
    const event = sourceEvent({ turn_id: run.job.turn }, "");
    const rows = this.db.prepare(`
      SELECT n.source,n.text FROM traces t JOIN notes n ON n.id=t.note
      WHERE t.project=? AND t.session=? AND t.event=? AND t.action='recalled'
      ORDER BY t.sequence
    `).all(this.project, session, event);
    return rows.map(row => row.source === "agent"
      ? String(row.text).replace(/^【(?:已决定|已修改|已验证|已部署|已解决)】/u, "")
      : String(row.text));
  }

  complete(run: ProjectRun, facts: readonly ProjectFact[], cursor: number, state = "done") {
    return writeTransaction(this.db, () => {
      const claimed = this.db.prepare(`UPDATE project_runs SET state=?, cursor=?, pointer=NULL, prompts=NULL,
        snapshot=NULL, identity=NULL, lease=NULL, expires=NULL WHERE id=? AND lease=? AND state='running' RETURNING rowid`)
        .get(state, cursor, run.id, run.lease);
      if (!claimed || !facts.length || boundProject(this.home, run.job.session) !== this.project) return [];
      const forgotten = this.db.prepare("SELECT 1 FROM project_forgotten WHERE project=? AND digest=? AND cutoff>=?");
      const usable = facts.filter(f => ![f.text, projectText(f)].some(text =>
        forgotten.get(this.project, statementHash(text), Number(claimed.rowid))));
      return saveProjectFacts(this.db, run.job, usable, run.at);
    });
  }

  release(run: ProjectRun) {
    const ready = this.db.prepare(`UPDATE project_runs SET state='ready', lease=NULL, expires=NULL
      WHERE id=? AND lease=? AND pointer IS NOT NULL AND attempts<2`).run(run.id, run.lease);
    if (ready.changes) return true;
    this.complete(run, [], run.job.cursor, "interrupted");
    return false;
  }
}
