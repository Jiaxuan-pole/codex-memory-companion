import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
export function run(exe, args, options) {
  const operation = execute(exe, args, options);
  // codex exec appends piped input to its prompt and waits for EOF.
  operation.child.stdin?.end();
  return operation;
}
export const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const selector = "memory-companion@companion";
export const local = join(root, "plugins", "memory-companion");
export const windows = process.platform === "win32";

export function fixture() {
  const temp = mkdtempSync(join(tmpdir(), "companion qa "));
  const home = join(temp, "home");
  const codexHome = join(home, ".codex");
  const cwd = join(temp, "project 甲");
  const other = join(temp, "project 乙");
  for (const p of [codexHome, cwd, other]) mkdirSync(p, { recursive: true });
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: codexHome,
    COMPANION_ADVISOR: "offline",
    COMPANION_MARKETPLACE: process.env.QA_MARKETPLACE || root,
  };
  for (const key of Object.keys(env)) {
    if (/^(OPENAI_|CODEX_(?:API|THREAD|SESSION|SHELL|INTERNAL)|COMPANION_(?:MODEL|API)|PLUGIN_|GIT_(?:WORK_TREE|DIR|COMMON_DIR))/.test(key)) {
      delete env[key];
    }
  }
  writeFileSync(join(codexHome, "config.toml"), '# existing user preference\napproval_policy = "never"\n');

  async function codex(...args) {
    const options = { cwd, env, timeout: 60000, maxBuffer: 4 * 1024 * 1024 };
    if (windows) {
      // Pass JSON arguments as data to avoid cmd.exe reparsing spaces or inline TOML.
      return run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        '$a = ConvertFrom-Json $env:QA_ARGS; $cli = Get-Command codex -CommandType Application | Select-Object -First 1; & $cli.Path @a; exit $LASTEXITCODE'],
        { ...options, env: { ...env, QA_ARGS: JSON.stringify(args) } });
    }
    return run("codex", args, options);
  }

  async function install() {
    const [exe, args] = windows
      ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-File", join(root, "install.ps1")]]
      : ["/bin/sh", [join(root, "install.sh")]];
    await run(exe, args, { cwd, env, timeout: 90000 });
    const { stdout } = await codex("plugin", "list", "--json", "--marketplace", "companion");
    return JSON.parse(stdout).installed;
  }
  async function cli(plugin, ...args) {
    const { stdout } = await run(process.execPath, [join(plugin, "dist", "cli.js"), ...args], { cwd, env });
    return stdout.trim();
  }
  return { temp, home, env, codexHome, cwd, other, codex, install, cli,
    close: () => rmSync(temp, { recursive: true, force: true, maxRetries: 3 }) };
}
