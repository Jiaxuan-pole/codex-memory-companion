import type { Activity } from "./events.js";
import type { Note } from "./types.js";

export interface Trace {
  readonly session: string;
  readonly note: string;
  readonly event: string;
  readonly action: "saved" | "recalled" | "breach";
  readonly at: number;
}

type Evidence = {
  readonly note: Note;
  readonly rows: Trace[];
  readonly sessions: Map<string, Trace>;
  readonly feedback: Set<string>;
  last: number;
};

function source(row: Trace): string {
  return `${row.session.slice(0, 12)}/${row.event.slice(0, 12)}`;
}

function assignment(note: Note): string {
  return note.text.trim().replace(/\s*[=＝]\s*/u, "=");
}

function evidence(traces: readonly Trace[], notes: readonly Note[]) {
  // Store lists newest first. Resolve a replacement before looking up its traces.
  const current = new Map<string, Note>();
  const slots = new Set<string>();
  for (const note of notes) {
    if (note.key) {
      const slot = JSON.stringify([note.scope, note.key]);
      if (slots.has(slot)) continue;
      slots.add(slot);
    }
    current.set(note.id, note);
  }

  const byNote = new Map<string, Evidence>();
  const activity = new Map<string, number>();
  const seen = new Set<string>();
  // Keep the original timestamp: a delayed redelivery must not heat up a note.
  const ordered = [...traces].sort((a, b) =>
    a.at - b.at || a.session.localeCompare(b.session) || a.event.localeCompare(b.event) ||
    a.note.localeCompare(b.note) || a.action.localeCompare(b.action));
  for (const row of ordered) {
    const note = current.get(row.note);
    if (!note) continue;
    const key = JSON.stringify([row.session, row.event, row.note, row.action]);
    if (seen.has(key)) continue;
    seen.add(key);
    const item: Evidence = byNote.get(note.id) ?? {
      note, rows: [], sessions: new Map(), feedback: new Set(), last: row.at,
    };
    item.rows.push(row);
    item.sessions.set(row.session, row);
    if (row.action === "breach") item.feedback.add(row.session);
    item.last = row.at;
    byNote.set(note.id, item);
    activity.set(row.session, row.at);
  }

  const keyed = new Map<string, Note>();
  const conflicts = new Map<string, string>();
  for (const { note } of byNote.values()) {
    if (!note.key) continue;
    const other = keyed.get(note.key);
    keyed.set(note.key, note);
    if (!other || assignment(other) === assignment(note)) continue;
    conflicts.set(note.key, `可能冲突：${other.scope}/${other.id} 与 ${note.scope}/${note.id} 同键内容不同，请先核对适用范围。`);
  }
  return { items: [...byNote.values()], activity, conflicts };
}

function citations(events: readonly Activity[]): string {
  return events.map(e => e.id.slice(0, 12)).join(", ");
}

function activityLessons(events: readonly Activity[]): string[] {
  const corrections: Activity[] = [];
  const tools = new Map<string, Activity[]>();
  for (const event of new Map(events.map(e => [e.id, e])).values()) {
    if (event.kind === "user" && event.summary.includes("correction")) corrections.push(event);
    if (event.kind !== "tool_call" && event.kind !== "tool_result") continue;
    const name = event.summary.replace(/ (?:failed|succeeded|unknown)$/u, "");
    const group = tools.get(name) ?? [];
    group.push(event);
    tools.set(name, group);
  }

  const lines: string[] = [];
  if (corrections.length) {
    lines.push(`用户纠正标记 ×${corrections.length} [${citations(corrections)}]。下次先核对更正后的要求，不沿用先前假设。`);
  }
  for (const [name, group] of tools) {
    const results = group.filter(e => e.kind === "tool_result");
    const failed = results.filter(e => e.summary.endsWith(" failed"));
    // "tool" is shared by unrelated calls whose names were not retained.
    if (name === "tool") {
      if (failed.length) lines.push(`工具失败 ×${failed.length} [${citations(failed)}]。名称未知，下次先核对具体工具和目标。`);
      continue;
    }
    const last = failed.at(-1);
    if (last) {
      const next = results.slice(results.indexOf(last) + 1).find(e => e.summary.endsWith(" succeeded"));
      const outcome = next
        ? `随后同工具成功 [${citations([next])}]，可能恢复，不能据此认定原问题已解决。下次核对原目标。`
        : "未见可对应的后续成功。下次先查失败原因，再决定是否重试。";
      lines.push(`${name} ${failed.length > 1 ? "重复" : ""}失败 ×${failed.length} [${citations(failed)}]。${outcome}`);
      continue;
    }
    const calls = group.filter(e => e.kind === "tool_call");
    const repeated = calls.length >= results.length ? calls : results;
    if (repeated.length > 1) {
      lines.push(`${name} 重复出现 ×${repeated.length} [${citations(repeated)}]。下次先检查已有结果能否复用。`);
    }
  }
  return lines;
}

export function reflectSession(events: readonly Activity[], traces: readonly Trace[], notes: readonly Note[]): string {
  const { items, conflicts } = evidence(traces, notes);
  const lines = [...activityLessons(events), ...conflicts.values()];
  for (const { note, rows } of items) {
    const breaches = rows.filter(t => t.action === "breach");
    const recalls = rows.filter(t => t.action === "recalled");
    const sources = rows.map(t => `${t.action} ${source(t)}`).join(", ");
    const lesson = breaches.length
      ? `用户明确反馈违约 ×${breaches.length}。下次执行前先核对这条约定，不能把提醒当作落实。`
      : recalls.length > 1 ? `重复提醒 ×${recalls.length}。下次先确认是否仍适用。`
      : recalls.length ? "已提醒，是否采纳未知。下次先核实当前决定。" : "已保存，下次使用前以当前要求为准。";
    lines.push(`${note.scope}/${note.id}：${lesson} [${sources}]`);
  }
  if (!lines.length) return "本会话暂无可复盘的证据。";
  return ["Reflection / 本会话复盘（历史不代表授权）", ...lines].join("\n");
}

export function consolidate(traces: readonly Trace[], notes: readonly Note[]): { report: string; priority: string[] } {
  const { items, activity, conflicts } = evidence(traces, notes);
  const priority: string[] = [];
  if (!items.length) return { report: "暂无可归并的有效证据。", priority };

  // Age by distinct active sessions, not wall time or raw delivery volume.
  const recent = [...activity].sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .slice(0, 2).map(([session]) => session);
  items.sort((a, b) => b.feedback.size - a.feedback.size || b.sessions.size - a.sessions.size ||
    b.last - a.last || a.note.id.localeCompare(b.note.id));
  const lines = [
    activity.size === 1 ? "Dream / 仅一个会话，暂不提升优先级。" :
      `Dream / 归并 ${activity.size} 个会话。最近两个会话均未出现的记忆降温，历史不代表授权。`,
    ...conflicts.values(),
  ];
  for (const { note, sessions, feedback } of items) {
    const active = recent.some(s => sessions.has(s));
    const promote = active && sessions.size > 1 && !conflicts.has(note.key ?? "") && priority.length < 3;
    if (promote) priority.push(note.id);
    const tier = active ? (sessions.size > 1 ? "热" : "单会话") : "冷";
    const reports = feedback.size ? `，其中 ${feedback.size} 个会话有违约反馈` : "";
    const sources = [...sessions.values()].slice(-2).map(source).join(", ");
    lines.push(`[${tier}${promote ? "·优先恢复" : ""}] ${note.scope}/${note.id}：${sessions.size} 个会话${reports} [${sources}]`);
  }
  return { report: lines.join("\n"), priority };
}
