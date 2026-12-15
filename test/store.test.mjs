import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { projectId } from "../plugins/memory-companion/dist/project.js";
import { Store } from "../plugins/memory-companion/dist/store.js";

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), "companion-"));
  const home = join(root, "private data");
  const handles = [];
  t.after(() => {
    for (const store of handles) store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, open(project) {
    const store = new Store(home, project);
    handles.push(store);
    return store;
  } };
}

const fact = { text: "port = 8080", key: "port", kind: "fact", scope: "project" };

test("linked worktrees share memory; independent repositories and plain directories do not", t => {
  const { root, open } = sandbox(t);
  const config = join(root, "empty.gitconfig");
  writeFileSync(config, "");
  const git = (...args) => execFileSync("git", args, {
    cwd: root, stdio: "pipe",
    env: { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1",
      GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_COMMON_DIR: undefined, GIT_INDEX_FILE: undefined },
  });
  git("init", "-q", "main repo");
  git("-C", "main repo", "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
    "commit", "-qm", "initial", "--allow-empty");
  git("-C", "main repo", "worktree", "add", "--quiet", "--detach", join(root, "linked tree"));
  git("init", "-q", "separate");
  const nested = join(root, "linked tree", "subdir");
  mkdirSync(nested);
  mkdirSync(join(root, "plain"));
  const main = projectId(join(root, "main repo"));
  assert.match(main, /^[0-9a-f]{64}$/);
  const saved = open(main).save(fact, "user");
  assert.deepEqual(open(projectId(nested)).list(), [saved]);
  assert.deepEqual(open(projectId(join(root, "separate"))).list(), []);
  assert.notEqual(projectId(root), projectId(join(root, "plain")));
});

test("same-scope replays are stable; corrections invalidate old IDs, not other scopes", t => {
  const { home, open } = sandbox(t);
  const a = open("a"), b = open("b");
  const old = a.save(fact, "user");
  const shared = a.save({ ...fact, scope: "global" }, "manual");
  const other = b.save(fact, "manual");
  assert.deepEqual(a.save(fact, "manual"), old);
  assert.deepEqual(a.list(), [shared, old]);
  assert.deepEqual(b.list(), [other, shared]);
  assert.equal(b.forget(old.id), false);
  assert.equal(b.claim("s", old.id), false);
  assert.equal(a.claim("s", old.id), true);
  const changed = a.save({ ...fact, text: "port = 9000" }, "manual");
  assert.notEqual(changed.id, old.id);
  assert.equal(a.claim("late", old.id), false);
  assert.equal(a.seen("s", old.id), false);
  assert.equal(a.claim("s", changed.id), true);
  assert.deepEqual(open("a").list(), [changed, shared]);
  assert.deepEqual(b.list(), [other, shared]);
  assert.equal(b.forget(shared.id), true);
  assert.equal(a.claim("late", shared.id), false);
  assert.equal(a.forget(shared.id), false);
  assert.deepEqual(a.list(), [changed]);
  if (process.platform !== "win32") {
    assert.equal(statSync(home).mode & 0o777, 0o700);
    assert.equal(statSync(join(home, "memory.sqlite")).mode & 0o777, 0o600);
  }
});

test("reset reopens recall without losing turns; sweep expires only inactive sessions", t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2025, 0, 1) });
  const { open } = sandbox(t);
  const a = open("a"), another = open("a"), b = open("b");
  const note = a.save({ scope: "global", kind: "rule", text: "Check exports first" }, "user");
  assert.equal(a.claim("s", note.id), true);
  assert.equal(another.claim("s", note.id), false);
  assert.equal(b.claim("s", note.id), true);
  assert.equal(a.tick("s", false), 1);
  another.reset("s");
  assert.equal(a.seen("s", note.id), false);
  assert.equal(b.seen("s", note.id), true);
  assert.equal(a.tick("s", false), 2);
  assert.equal(another.tick("s", true), 0);
  assert.equal(a.tick("s", false), 1);
  assert.equal(a.claim("s", note.id), true);
  t.mock.timers.tick(31 * 86_400_000);
  assert.equal(a.claim("recent", note.id), true);
  a.sweep();
  assert.equal(another.seen("s", note.id), false);
  assert.equal(another.tick("s", false), 1);
  assert.equal(another.seen("recent", note.id), true);
  assert.deepEqual(another.list(), [note]);
});

test("the latest review includes only this project's claimed notes and never resurrects stale text", t => {
  const { open } = sandbox(t);
  const a = open("a"), b = open("b");
  const port = a.save(fact, "user");
  const policy = a.save({ text: "Remember code review", kind: "rule", scope: "global" }, "user");
  a.save({ text: "Unrelated release", kind: "fact", scope: "project" }, "manual");
  a.claim("one", port.id);
  a.claim("one", policy.id);
  a.reflect("one");
  assert.deepEqual(open("a").highlights(), [policy.id, port.id]);
  assert.deepEqual(b.highlights(), []);
  a.reflect("idle");
  assert.deepEqual(a.highlights(), [policy.id, port.id]);
  a.save({ ...fact, text: "port = 9000" }, "user");
  assert.deepEqual(a.highlights(), [policy.id]);
  assert.equal(b.forget(policy.id), true);
  assert.deepEqual(a.highlights(), []);
});

test("concurrent processes keep all writes, count every turn and deliver one hint", async t => {
  const { home, open } = sandbox(t);
  const module = new URL("../plugins/memory-companion/dist/store.js", import.meta.url);
  const script = `
    import { Store } from ${JSON.stringify(module.href)};
    process.once("message", index => {
      const db = new Store(process.argv[1], "project");
      try {
        const { id } = db.save(${JSON.stringify(fact)}, "user");
        db.save({ text: "worker " + index, scope: "project", kind: "fact" }, "manual");
        process.send({ id, claimed: db.claim("shared", id), turns: db.tick("shared", false) });
      } finally {
        db.close();
        process.disconnect();
      }
    });
    process.send("ready");
  `;
  const count = 6;
  const waiting = [];
  const jobs = Array.from({ length: count }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, home], {
      stdio: ["ignore", "ignore", "inherit", "ipc"], timeout: 20_000,
    });
    let result;
    child.once("error", reject);
    child.on("message", message => {
      if (message !== "ready") {
        result = message;
        return;
      }
      waiting.push(child);
      if (waiting.length === count) waiting.forEach((worker, index) => worker.send(index));
    });
    child.once("close", code => {
      if (code !== 0 || !result) return reject(new Error(`Store worker failed (${code})`));
      resolve(result);
    });
  }));
  const results = (await Promise.allSettled(jobs)).map(outcome => {
    if (outcome.status === "rejected") throw outcome.reason;
    return outcome.value;
  });
  assert.equal(new Set(results.map(r => r.id)).size, 1);
  assert.equal(results.filter(r => r.claimed).length, 1);
  assert.deepEqual(results.map(r => r.turns).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6]);
  const stored = open("project").list();
  assert.equal(stored.length, count + 1);
  assert.deepEqual(new Set(stored.map(n => n.text)), new Set([fact.text, ...jobs.map((_, i) => `worker ${i}`)]));
});
