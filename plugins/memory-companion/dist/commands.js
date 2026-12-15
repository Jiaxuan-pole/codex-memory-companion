import { extract, sensitive } from "./capture.js";
import { rank } from "./rank.js";
import { reviewNotes } from "./review.js";
export function runCommand(store, args) {
    const [action, ...words] = args;
    switch (action) {
        case "list":
            return JSON.stringify(store.list().filter(n => !sensitive(n.text)), null, 2);
        case "review":
            return reviewNotes(store.list(), store.highlights());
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
            const draft = extract(`Remember: ${text}`);
            if (!draft)
                throw new TypeError("Use one short, durable statement without credentials or permission grants.");
            const note = store.save({ ...draft, scope: global ? "global" : "project" }, "manual");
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
            throw new TypeError("Expected list, review, ask TEXT, remember [--global] TEXT, or forget ID.");
    }
}
