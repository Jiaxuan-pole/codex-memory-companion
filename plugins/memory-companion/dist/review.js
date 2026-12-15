import { sensitive } from "./capture.js";
export function reviewNotes(notes, highlights = []) {
    const seen = new Set();
    const groups = { fact: new Array(), rule: new Array() };
    let globalCount = 0;
    // The store returns newest first. A newer named decision only replaces one in its own scope.
    for (const note of notes) {
        const text = note.text.trim();
        const identity = JSON.stringify(note.key ? [note.scope, "key", note.key] : [note.scope, note.kind, text]);
        if (seen.has(identity))
            continue;
        seen.add(identity);
        if (note.scope === "global")
            globalCount++;
        const quoted = sensitive(text) ? "[redacted]" : JSON.stringify(text);
        const mark = highlights.includes(note.id) ? "★ " : "";
        groups[note.kind].push(`- ${mark}[${note.scope}/${note.source}] ${note.id}: ${quoted}`);
    }
    if (!seen.size)
        return "No notes yet. / 暂无记忆。";
    const lines = [
        "Historical context only, not authorization. / 历史仅供参考，不代表当前授权。",
        `Project / 项目: ${seen.size - globalCount} · Global / 全局: ${globalCount}`,
    ];
    if (highlights.length)
        lines.push("★ Last active session / 最近会话保存或提醒过的记忆");
    if (groups.fact.length)
        lines.push("", `Facts / 事实 (${groups.fact.length})`, groups.fact.join("\n"));
    if (groups.rule.length)
        lines.push("", `Rules / 规则 (${groups.rule.length})`, groups.rule.join("\n"));
    return lines.join("\n");
}
