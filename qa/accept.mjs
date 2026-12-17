import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fixture, local, selector, run, root } from "./fixture.mjs";

function enabled(installed) {
  assert.deepEqual(installed.map(p => [p.pluginId, p.enabled]), [[selector, true]]);
  return installed[0];
}

async function install(f) {
  const first = enabled(await f.install());
  const { stdout } = await f.codex("plugin", "add", selector, "--json");
  const plugin = JSON.parse(stdout).installedPath;
  for (const file of ["hook.js", "cli.js", "mcp.js"]) {
    assert.deepEqual(readFileSync(join(plugin, "dist", file)), readFileSync(join(local, "dist", file)));
  }
  console.log("PASS install:", first.pluginId, first.version, "cached modules match source distribution");
  const original = await f.cli(plugin, "remember", "anchor = sunrise");
  enabled(await f.install());
  assert.match(await f.cli(plugin, "review"), /anchor = sunrise/);
  console.log("PASS reinstall: one enabled entry, data retained");
  await f.codex("plugin", "remove", selector, "--json");
  const removed = await f.codex("plugin", "list", "-m", "companion", "--json");
  assert.equal(JSON.parse(removed.stdout).installed.length, 0);
  await f.codex("plugin", "marketplace", "remove", "companion", "--json");
  assert.match(readFileSync(join(f.codexHome, "config.toml"), "utf8"), /approval_policy\s*=\s*"never"/);
  enabled(await f.install());
  assert.ok((await f.cli(plugin, "review")).includes(original.split(": ").at(-1)));
  console.log("PASS uninstall + fresh install: exact note and unrelated config retained");
}

async function recall(f) {
  enabled(await f.install());
  const { stdout } = await f.codex("plugin", "add", selector, "--json");
  const plugin = JSON.parse(stdout).installedPath;
  const inject = (event, session, prompt, extra = {}) => {
    const payload = { hook_event_name: event, session_id: session, prompt, cwd: f.cwd, ...extra };
    const raw = execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(plugin, "dist", "hook.js")],
      { cwd: f.cwd, env: f.env, input: JSON.stringify(payload), encoding: "utf8", timeout: 5000 });
    if (!raw) return "";
    const { hookEventName, additionalContext } = JSON.parse(raw).hookSpecificOutput;
    assert.equal(hookEventName, event);
    return additionalContext;
  };
  const prompt = (...args) => inject("UserPromptSubmit", ...args);
  const q = "视频生成并发是多少？";
  assert.match(prompt("one", "记住：视频生成并发为 10"), /Saved/);
  assert.equal(prompt("other", q, { cwd: f.other }), "");
  assert.equal(prompt("two", "网页背景颜色"), "");
  const first = prompt("two", q);
  assert.match(first, /project\/.+user.*视频生成并发为 10/);
  assert.equal(prompt("two", q), "");
  inject("PostCompact", "two");
  assert.match(prompt("two", q), /视频生成并发为 10/);
  assert.equal(prompt("two", "记住：密码是虚构的测试值"), "");
  console.log("PASS project isolation, relevant cross-session recall, suppression, compaction, sensitive input");
  prompt("one", "记住：archive.toml 需要签名");
  const post = { tool_input: { command: "cat archive.toml" }, tool_response: "never save this text" };
  assert.equal(inject("PostToolUse", "unbound", "", post), "");
  inject("SessionStart", "work");
  assert.equal(inject("PostToolUse", "work", "", { ...post, cwd: f.other }), "");
  assert.match(inject("PostToolUse", "work", "", post), /archive\.toml/);
  assert.equal(inject("PostToolUse", "work", "", post), "");
  prompt("one", "记住：worker_limit = 3");
  prompt("one", "更正：worker_limit = 8");
  inject("Stop", "one");
  const notes = JSON.parse(await f.cli(plugin, "list"));
  assert.equal(notes.length, 3);
  const review = await f.cli(plugin, "review");
  assert.match(review, /worker_limit = 8/);
  assert.match(review, /★ \[project\/user\].+worker_limit = 8/);
  assert.doesNotMatch(review, /worker_limit = 3|never save this|密码/);
  await f.cli(plugin, "forget", notes.find(n => n.text.includes("并发")).id);
  assert.equal(prompt("three", q), "");
  console.log("PASS tool-triggered recall, keyed correction, review, deletion");
}

const cases = {
  install, recall,
  advisor: async () => {
    const r = await run(process.execPath, ["--test", "test/advisor.test.mjs"], { cwd: root });
    console.log(r.stdout);
  },
  codex: async f => (await import("./codex.mjs")).exercise(f),
  native: async f => (await import("./codex.mjs")).exercise(f, true),
};
const selected = process.argv[2];
if (!Object.hasOwn(cases, selected)) throw new Error("usage: node qa/accept.mjs install|recall|advisor|codex|native");
const f = fixture();
try {
  await cases[selected](f);
} finally {
  f.close();
  assert.equal(existsSync(f.temp), false);
  console.log("CLEAN: isolated profile and workspaces removed");
}
