import { sensitive } from "./capture.js";
import { agreements } from "./agreements.js";
import { people } from "./people.js";
import { scopedDraft } from "./scope.js";
import { rank } from "./rank.js";
import { reviewNotes } from "./review.js";
export function runCommand(store, args) {
    const [action, ...words] = args;
    switch (action) {
        case "list":
            return JSON.stringify(store.list().filter(n => !sensitive(n.text)), null, 2);
        case "review":
            return reviewNotes(store.list(), store.highlights());
        case "people":
            return people(store.list());
        case "agreements":
            return agreements(store.traces(), store.list());
        case "reflection":
            return store.reflection();
        case "dream":
            return store.dream().report;
        case "ask": {
            const query = words.join(" ").trim();
            if (!query || sensitive(query))
                throw new TypeError("Provide a non-sensitive search phrase.");
            const matches = rank(query, store.list().filter(n => !sensitive(n.text))).slice(0, 5);
            return reviewNotes(matches);
        }
        case "remember": {
            const global = words[0] === "--global";
            const text = words.slice(global ? 1 : 0).join(" ");
            const draft = scopedDraft(/^(?:更正|纠正|更新记忆|correction\b|update memory\b)/iu.test(text) ? text : `记住：${text}`);
            if (!draft)
                throw new TypeError("Use one short, durable statement without credentials or permission grants.");
            const note = store.save({ ...draft, scope: global && !draft.key?.startsWith("person:") ? "global" : "project" }, "manual");
            return `Saved ${note.scope} ${note.kind}: ${note.id}`;
        }
        case "forget": {
            const [id] = words;
            if (!id || words.length !== 1)
                throw new TypeError("Specify exactly one note ID.");
            if (!store.forget(id))
                throw new RangeError("Note not found in this scope.");
            return `Forgot ${id}`;
        }
        default:
            throw new TypeError("Expected list, review, people, agreements, reflection, dream, ask TEXT, remember [--global] TEXT, or forget ID.");
    }
}
