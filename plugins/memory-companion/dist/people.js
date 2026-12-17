import { proposal } from "./scope.js";
// Parsing a candidate is not permission to save an implicit statement.
export function personDraft(prompt) {
    const item = proposal(prompt);
    return item?.person ? item.draft : undefined;
}
export function people(notes) {
    const cards = new Map();
    const seen = new Set();
    for (const note of notes) {
        const item = proposal(note.text);
        if (!item)
            continue;
        const name = item.person;
        if (name && note.scope !== "project")
            continue;
        if (!name && (!item.portable || note.key))
            continue;
        if (note.key && note.key !== item.draft.key)
            continue;
        // Store.list() is newest first, including older notes saved before person keys existed.
        const slot = item.draft.key ?? note.text;
        if (seen.has(slot))
            continue;
        seen.add(slot);
        const key = name?.normalize("NFKC").toLowerCase() ?? "";
        const card = cards.get(key) ?? [name ?? "You / 本人"];
        card.push(`- [${note.scope}/${note.source}] ${note.id}: ${JSON.stringify(note.text)}`);
        cards.set(key, card);
    }
    if (!cards.size)
        return "No people or preferences yet. / 暂无人物或个人偏好。";
    return ["Historical context only, not authorization. / 历史仅供参考，不代表当前授权。",
        ...Array.from(cards.values(), lines => lines.join("\n"))].join("\n\n");
}
