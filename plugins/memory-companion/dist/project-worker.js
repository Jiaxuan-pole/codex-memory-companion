import { CodexThread } from "./codex.js";
import { hasProjectEvidence, projectFacts } from "./project-extract.js";
import { projectEntries } from "./project-events.js";
import { statementHash } from "./project-queue.js";
import { boundProject } from "./sessions.js";
import { Store } from "./store.js";
// A wake contains only the live Stop fallback. Durable jobs are claimed from
// the database so two MCP processes cannot submit the same turn concurrently.
export class ProjectWorker {
    home;
    env;
    model;
    idle;
    #pending = [];
    #current;
    #task;
    #interrupted = false;
    #closingThread;
    #closing = false;
    constructor(home, env, model, idle) {
        this.home = home;
        this.env = env;
        this.model = model;
        this.idle = idle;
    }
    get busy() {
        return !!this.#task;
    }
    wake(job) {
        if (!this.#closing)
            this.#pending.push(job);
    }
    yield() {
        if (!this.#current || this.#closingThread)
            return;
        this.#interrupted = true;
        this.#closingThread = this.#current.close();
    }
    start() {
        if (this.#task)
            return;
        const signal = this.#pending.shift();
        if (!signal)
            return;
        this.#task = this.#process(signal).catch(error => {
            console.error(`记忆秘书：项目事实未保存 (${error instanceof Error ? error.name : "unknown"})。`);
        }).finally(() => {
            this.#task = undefined;
            if (!this.#closing)
                this.idle();
        });
    }
    async #process(signal) {
        if (boundProject(this.home, signal.session) !== signal.project)
            return;
        const store = new Store(this.home, signal.project);
        try {
            const run = store.projects.claim(signal);
            if (!run)
                return;
            this.#interrupted = false;
            try {
                await this.#extract(store, run);
            }
            catch (error) {
                if (this.#interrupted) {
                    if (store.projects.release(run)) {
                        console.error("记忆秘书：后台提取已让位，保留本轮范围，最多再处理一次。");
                        this.wake(run.job);
                    }
                    return;
                }
                store.projects.complete(run, [], run.job.cursor, "failed");
                throw error;
            }
        }
        finally {
            if (store.projects.pending() && !this.#pending.some(p => p.project === signal.project)) {
                this.wake({ project: signal.project, session: signal.session, turn: "", cursor: -1 });
            }
            store.close();
        }
    }
    async #extract(store, run) {
        const { entries, cursor } = projectEntries(this.home, run.job);
        const known = new Set(store.projects.recalled(run).map(statementHash));
        const echoed = new Set(run.job.promptHashes);
        for (const entry of entries) {
            if (entry.kind !== "user")
                continue;
            for (const part of entry.text.split(/\n|(?<=[。！？])|(?<=[.!?])\s+/u))
                echoed.delete(statementHash(part));
        }
        const excluded = (text) => {
            const hash = statementHash(text);
            return echoed.has(hash) || known.has(hash);
        };
        if (!hasProjectEvidence(entries, excluded)) {
            store.projects.complete(run, [], cursor);
            return;
        }
        const thread = this.#current = new CodexThread(this.model, this.env, undefined, "project");
        const deadline = setTimeout(() => { this.#closingThread ??= thread.close(); }, 30_000);
        try {
            const response = await thread.extract(entries);
            const saved = store.projects.complete(run, projectFacts(response, entries, excluded), cursor);
            if (saved.length)
                console.error(`记忆秘书：新增 ${saved.length} 条项目进展。`);
        }
        finally {
            clearTimeout(deadline);
            this.#current = undefined;
            await (this.#closingThread ?? thread.close());
            this.#closingThread = undefined;
        }
    }
    async close() {
        this.#closing = true;
        const deadline = setTimeout(() => {
            this.#pending.length = 0;
            this.yield();
        }, 2500);
        try {
            do {
                this.start();
                await this.#task;
            } while (this.#pending.length);
        }
        finally {
            clearTimeout(deadline);
        }
    }
}
