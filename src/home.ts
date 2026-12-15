import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export function dataHome(): string {
  const base = process.env.CODEX_HOME || join(homedir(), ".codex");
  if (!isAbsolute(base)) throw new TypeError("CODEX_HOME must be absolute");
  return join(base, "memory-companion");
}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
