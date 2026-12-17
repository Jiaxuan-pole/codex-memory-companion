import { createHash } from "node:crypto";
import { sensitive } from "./capture.js";
import { rank } from "./rank.js";
// Only the advisor may decide whether a non-lexical candidate is relevant.
export function candidates(query, notes, priority = []) {
    const text = query.trim();
    if (!text || sensitive(text))
        return [];
    const pool = new Map();
    for (const note of notes) {
        if (!note.id.trim() || !note.text.trim() || pool.has(note.id) ||
            sensitive(note.id) || sensitive(note.key ?? "") || sensitive(note.text))
            continue;
        pool.set(note.id, note);
    }
    const result = rank(text, [...pool.values()]);
    for (const note of result)
        pool.delete(note.id);
    for (const id of priority) {
        const hot = pool.get(id);
        if (!hot)
            continue;
        result.push(hot);
        pool.delete(id);
        if (result.length === 8)
            return result;
    }
    if (pool.size + result.length <= 8)
        return [...result, ...pool.values()];
    // The store lists newest first. Keep an old note and a recent one of the other kind.
    const rest = [...pool.values()];
    const oldest = rest.pop();
    if (oldest) {
        const other = rest.findIndex(note => note.kind !== oldest.kind);
        if (result.length < 7)
            result.push(...rest.splice(Math.max(0, other), 1));
        result.push(oldest);
    }
    // Sample across the whole history, at a repeatable position within each interval.
    const slots = 8 - result.length;
    const offset = createHash("sha256").update(text).digest().readUInt32BE(0) / 2 ** 32;
    for (let i = 0; i < slots; i++) {
        const note = rest[Math.floor((i + offset) * rest.length / slots)];
        if (note)
            result.push(note);
    }
    return result;
}
