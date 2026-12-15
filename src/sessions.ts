import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// MCP starts in the plugin directory. Only a synchronous Codex hook can bind a
// session to a project. Never infer it from a tool argument or the last session.
function binding(home: string, session: string): string {
  return join(home, "sessions", createHash("sha256").update(session).digest("hex"));
}

export function boundProject(home: string, session: string): string | undefined {
  if (!session) return undefined;
  try {
    const value = readFileSync(binding(home, session), "utf8");
    return /^[a-f0-9]{64}$/.test(value) ? value : undefined;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

export function bindSession(home: string, session: string, project: string): void {
  if (boundProject(home, session) === project) return;
  mkdirSync(join(home, "sessions"), { recursive: true, mode: 0o700 });
  writeFileSync(binding(home, session), project, { mode: 0o600 });
}
