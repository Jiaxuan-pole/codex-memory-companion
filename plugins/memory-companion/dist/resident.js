import { CodexThread } from "./codex.js";
import { renderEnvelope } from "./envelope.js";
import { sessionEvents, redact } from "./journal.js";
import { Kibitzer, memoryPath } from "./kibitzer.js";
import { projectId } from "./project.js";
const windowMs = 10 * 60_000;
// A path first seen within the last three wakes can still be reconsidered on reseed.
export class Resident {
    home;
    model;
    env;
    outputAt;
    #thread;
    #cursor = -1;
    #journal = -1;
    #task = "";
    #lastPrompt = "";
    #wakes = 0;
    #offered = new Map();
    #delivered = new Set();
    #rejected = new Set();
    #searched = new Set();
    constructor(home, model, env, outputAt) {
        this.home = home;
        this.model = model;
        this.env = env;
        this.outputAt = outputAt;
    }
    #events(job) {
        const history = sessionEvents(this.home, job.project, job.session, job.transcript, this.#journal, 96);
        const last = history.at(-1);
        if (last)
            this.#journal = last.cursor;
        const events = [];
        for (const entry of history) {
            // UserPromptSubmit precedes the rollout's user message. Do not replay that prompt on wake.
            if (entry.kind === "prompt" && this.#lastPrompt === entry.text) {
                this.#lastPrompt = "";
                continue;
            }
            this.#cursor = Math.max(this.#cursor + 1, entry.cursor);
            events.push({ ...entry, cursor: this.#cursor });
        }
        const text = redact(job.query);
        const kind = job.event === "prompt" ? "prompt" : "tool_call";
        if (kind === "prompt") {
            this.#task ||= text;
            this.#lastPrompt = text;
        }
        if (last?.kind !== kind || last.text !== text || !events.length) {
            events.push({ cursor: ++this.#cursor, kind, text, ...(job.tool ? { tool: job.tool } : {}) });
        }
        return events;
    }
    async wake(job, notes, offered, current, onFirst) {
        while (this.outputAt.length && Date.now() - this.outputAt[0] >= windowMs)
            this.outputAt.shift();
        if (this.outputAt.length >= 2 || !offered.length)
            return [];
        const reseed = Boolean(this.#thread && (this.#thread.stopped || this.#thread.contextUsed >= 28_800));
        if (reseed) {
            for (const [path, first] of this.#offered) {
                if (!this.#delivered.has(path) && this.#wakes - first >= 3)
                    this.#rejected.add(path);
            }
        }
        const candidates = offered.filter(n => {
            const path = memoryPath(n);
            return !this.#delivered.has(path) && !this.#rejected.has(path) && (reseed || !this.#offered.has(path));
        });
        if (!candidates.length)
            return [];
        const phase = reseed ? "reseed" : this.#thread ? "wake" : "seed";
        if (reseed) {
            await this.#thread?.close();
            this.#thread = undefined;
            this.#offered.clear();
            this.#searched.clear();
        }
        if (!current())
            return [];
        const cursor = this.#cursor;
        const events = this.#events(job);
        const older = events.slice(0, -20);
        const digest = older.map(e => `${e.cursor} ${e.kind}: ${e.text.slice(0, 100)}`).join("\n").slice(-1024);
        const envelope = renderEnvelope(phase, {
            session: job.session, cursor, task: this.#task, events, candidates, digest,
            ...(older.length ? { folded: older.length, digestFrom: older[0].cursor, digestTo: older.at(-1).cursor } : {}),
            rejected: [...this.#rejected], delivered: [...this.#delivered],
        });
        for (const note of candidates)
            this.#offered.set(memoryPath(note), this.#wakes);
        const tools = new Kibitzer({
            notes, current, delivered: this.#delivered, offered: [...this.#offered.keys(), ...this.#searched],
            ...(job.cwd && projectId(job.cwd) === job.project ? { cwd: job.cwd } : {}),
            entries: since => sessionEvents(this.home, job.project, job.session, job.transcript, since, -31),
        }, onFirst && (nudge => {
            this.outputAt.push(Date.now());
            onFirst(nudge);
        }));
        const thread = this.#thread ??= new CodexThread(this.model, this.env);
        await thread.advise(envelope, tools);
        this.#wakes++;
        for (const path of tools.searched)
            this.#searched.add(path);
        if (!current() || !tools.nudges.length)
            return [];
        if (!onFirst)
            this.outputAt.push(Date.now());
        for (const entry of tools.nudges)
            this.#delivered.add(entry.path);
        return tools.nudges;
    }
    async close() {
        await this.#thread?.close();
    }
}
