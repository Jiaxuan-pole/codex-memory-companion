import { createHash } from "node:crypto";
import { sensitive } from "./capture.js";
import type { Trace } from "./insights.js";
import type { Note } from "./types.js";

export function sourceEvent(raw: Record<string, unknown>, prompt: string): string {
  if (typeof raw.tool_use_id === "string" && raw.tool_use_id) {
    return createHash("sha256").update(JSON.stringify([raw.turn_id, raw.tool_use_id])).digest("hex");
  }
  const id = [raw.turn_id, raw.message_id, raw.event_id].find(x => typeof x === "string" && x);
  // Hosts without a turn ID undercount identical feedback rather than counting a retry twice.
  return createHash("sha256").update(typeof id === "string" ? `turn:${id}` : `text:${prompt}`).digest("hex");
}

function canonical(text: string): string {
  return text.normalize("NFKC").trim().replace(/[。.!！]+$/u, "").trim();
}

// Only the current user's own report can increment a count. A reminder is not a breach.
export function reportedBreach(prompt: string, notes: readonly Note[]): Note | undefined {
  if (sensitive(prompt) || /[\p{Cc}\p{Cf}?？]/u.test(prompt)) return;
  const match = /^(?:你(?:又|再次)?(?:违反了?|违背了?|没(?:有)?遵守)(?:这条|我们的)?(?:约定|规则)|你又忘了(?:这条)?约定|you (?:again )?(?:broke|violated|ignored) (?:our |the )?(?:agreement|rule)(?: again)?)\s*[:：]\s*(.+)$/iu.exec(prompt.trim());
  if (!match?.[1]) return;
  const subject = canonical(match[1]);
  const matches = notes.filter(n => n.kind === "rule" &&
    (n.id === subject || canonical(n.text) === subject));
  return matches.length === 1 ? matches[0] : undefined;
}

export function agreements(traces: readonly Trace[], notes: readonly Note[]): string {
  const lines = ["用户明确反馈的违约次数（非自动判责，历史不代表授权）："];
  for (const rule of notes) {
    if (rule.kind !== "rule" || sensitive(rule.text)) continue;
    const reports = traces.filter(t => t.action === "breach" && t.note === rule.id);
    lines.push(`[${rule.scope}/${rule.source}] ${rule.id} ×${reports.length} ${JSON.stringify(rule.text)}`);
    for (const t of reports) {
      lines.push(`  ${new Date(t.at).toISOString()} user ${t.session.slice(0, 12)}/${t.event.slice(0, 12)}`);
    }
  }
  return lines.join("\n");
}
