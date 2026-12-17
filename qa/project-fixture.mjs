import assert from "node:assert/strict";
import {
  appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectId } from "../plugins/memory-companion/dist/project.js";
import { bindSession } from "../plugins/memory-companion/dist/sessions.js";
import { Store } from "../plugins/memory-companion/dist/store.js";

export const fact = { stage: "changed", text: "队列已改为分批写入。", evidence: ["entry-1"] };
export const report = (turn_id, message) => JSON.stringify({ type: "event_msg",
  payload: { type: "agent_message", phase: "final_answer", turn_id, message } }) + "\n";

export function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "project-queue-"));
  const home = join(root, "memory-companion"), cwd = join(root, "work tree");
  const dir = join(root, "sessions", "2026", "12", "17");
  mkdirSync(cwd);
  mkdirSync(dir, { recursive: true });
  const transcript = join(dir, "rollout-fixture.jsonl");
  const job = { project: projectId(cwd), session: "queue-session", turn: "first-turn", cursor: -1, transcript };
  bindSession(home, job.session, job.project);
  writeFileSync(transcript, JSON.stringify({ type: "session_meta", payload: { id: job.session, cwd } }) + "\n");
  const stores = new Set();
  function open(project = job.project) {
    const store = new Store(home, project);
    stores.add(store);
    return store;
  }
  function close(store) {
    stores.delete(store);
    store.close();
  }
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { job, home, open, close, other: projectId(root) };
}

export function assertPrivate(home) {
  for (const entry of readdirSync(home, { withFileTypes: true })) {
    if (entry.isFile()) {
      assert.doesNotMatch(readFileSync(join(home, entry.name), "utf8"), /prompt-canary|final-canary|tool-canary/);
    }
  }
}

export function ready(store, job) {
  store.projects.begin(job);
  appendFileSync(job.transcript, report(job.turn, fact.text));
  assert.equal(store.projects.settle(job), true);
}
