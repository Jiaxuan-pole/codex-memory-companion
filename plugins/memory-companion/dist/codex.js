import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { readDecision } from "./bridge.js";
import { record } from "./home.js";
import { kibitzerTools } from "./kibitzer.js";
import { projectRole, projectSchema } from "./project-extract.js";
import { factsRole } from "./semantic.js";
const schema = JSON.parse(readFileSync(new URL("../selection.schema.json", import.meta.url), "utf8"));
const residentRole = readFileSync(new URL("../kibitzer.md", import.meta.url), "utf8");
// npm on Windows supplies a cmd shim; invoke the JS entry without a shell.
function codexProgram(env) {
    const path = env.PATH ?? env.Path;
    if (!path)
        return undefined;
    for (const dir of path.split(delimiter)) {
        if (!isAbsolute(dir))
            continue;
        const binary = join(dir, process.platform === "win32" ? "codex.exe" : "codex");
        if (existsSync(binary))
            return [binary, []];
        if (process.platform === "win32") {
            const js = join(dir, "node_modules", "@openai", "codex", "bin", "codex.js");
            if (existsSync(js))
                return [process.execPath, [js]];
        }
    }
    return undefined;
}
export class SupersededWake extends Error {
}
// Owned by one plugin stdio server. No socket, daemon, or retained Codex history.
export class CodexThread {
    model;
    trace;
    #child;
    #dir;
    #requests = new Map();
    #closed;
    #seq = 0;
    #thread = "";
    #last = "";
    #turn;
    #turnId = "";
    #budgetInterrupt = false;
    #tools;
    #chars = 0;
    #inputTokens = 0;
    #ended = false;
    turns = 0;
    get contextUsed() {
        return this.#inputTokens || Math.ceil(this.#chars / 4);
    }
    constructor(model, env, trace, purpose) {
        this.model = model;
        this.trace = trace;
        const program = codexProgram(env);
        if (!program)
            throw new Error("Codex CLI unavailable");
        this.#dir = mkdtempSync(join(tmpdir(), "memory-secretary-"));
        this.#child = spawn(program[0], [
            ...program[1], "--no-daemon", "app-server", "--listen", "stdio://",
            ...["plugins", "hooks", "memories", "apps", "shell_tool", "shell_snapshot", "unified_exec", "multi_agent", "goals", "sleep_tool"]
                .flatMap(feature => ["--disable", feature]),
            "-c", "notify=[]", "-c", 'approval_policy="never"', "-c", 'sandbox_mode="read-only"',
            "-c", 'web_search="disabled"', "-c", "project_doc_max_bytes=0",
            "-c", "agents.enabled=false", "-c", "skills.include_instructions=false",
            "-c", "skills.bundled.enabled=false", "-c", "cloud.skills.enabled=false",
            "-c", "tools.update_plan.enabled=false", "-c", "features.image_generation=false",
            "-c", "tools.experimental_request_user_input.enabled=false", "-c", "features.code_mode_only_strict_3p_tools=false",
            "-c", 'features.code_mode={enabled=true,excluded_tool_namespaces=["functions","clock"]}',
            "-c", "features.multi_agent_v2=false", "-c", "features.view_image=false",
        ], {
            cwd: this.#dir, env: { ...env, COMPANION_JUDGE_CHILD: "1" },
            // Codex exec signals the MCP process group at Stop. Keep the project
            // RPC pipes owned by the MCP until it drains or interrupts this turn.
            detached: purpose === "project" && process.platform !== "win32",
            stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
        });
        this.#closed = new Promise(resolve => {
            this.#child.once("close", () => {
                this.#fail(new Error("Secretary host closed"));
                rmSync(this.#dir, { recursive: true, force: true, maxRetries: 3 });
                resolve();
            });
        });
        this.#child.on("error", error => this.#fail(error));
        this.#child.stdin.on("error", error => this.#fail(error));
        const lines = createInterface({ input: this.#child.stdout, crlfDelay: Infinity });
        lines.on("line", line => {
            try {
                this.#message(JSON.parse(line));
            }
            catch {
                this.#fail(new Error("Invalid Codex RPC response"));
            }
        });
    }
    #fail(error) {
        this.#ended = true;
        for (const r of this.#requests.values())
            r.reject(error);
        this.#requests.clear();
        this.#turn?.reject(error);
        this.#turn = undefined;
    }
    #send(message) {
        this.#child.stdin.write(JSON.stringify(message) + "\n");
    }
    #call(method, params) {
        if (this.#ended)
            return Promise.reject(new Error("Secretary host stopped"));
        const id = ++this.#seq;
        this.trace?.(method);
        return new Promise((resolve, reject) => {
            this.#requests.set(id, { resolve, reject });
            this.#send({ id, method, params });
        });
    }
    #message(message) {
        if (!record(message))
            return;
        const p = message.params;
        if ("id" in message && typeof message.method === "string") {
            if (message.method === "item/tool/call" && this.#tools && this.#turn &&
                record(p) && p.threadId === this.#thread && p.turnId === this.#turnId &&
                typeof p.tool === "string" && p.namespace === "advisor") {
                if (!this.#tools.current) {
                    this.#fail(new SupersededWake());
                    return;
                }
                if (this.#tools.ended) {
                    this.#send({ id: message.id, result: { success: false,
                            contentItems: [{ type: "inputText", text: "Budget exhausted. End this turn." }] } });
                    if (!this.#budgetInterrupt) {
                        this.#budgetInterrupt = true;
                        void this.#call("turn/interrupt", { threadId: this.#thread, turnId: this.#turnId })
                            .catch(() => this.#fail(new Error("Advisor interrupt failed")));
                    }
                    return;
                }
                const reply = this.#tools.call(p.tool, p.arguments);
                this.#chars += reply.text.length;
                this.#send({ id: message.id, result: {
                        success: reply.success, contentItems: [{ type: "inputText", text: reply.text }],
                    } });
                return;
            }
            this.#send({ id: message.id, error: { code: -32601, message: "No other tools or approvals" } });
            return;
        }
        if (typeof message.id === "number") {
            const deferred = this.#requests.get(message.id);
            this.#requests.delete(message.id);
            if (message.error)
                deferred?.reject(new Error("Secretary RPC request failed"));
            else
                deferred?.resolve(message.result);
            return;
        }
        if (message.method === "error" && record(p)) {
            const kind = record(p.error) ? p.error.codexErrorInfo : undefined;
            this.trace?.(p.willRetry ? "retrying" : "failed");
            if (typeof kind === "string" && /^[a-zA-Z]+$/.test(kind))
                this.trace?.(kind);
        }
        if (!record(p) || p.threadId !== this.#thread)
            return;
        if (message.method === "thread/tokenUsage/updated" && record(p.tokenUsage) &&
            record(p.tokenUsage.last) && typeof p.tokenUsage.last.inputTokens === "number") {
            this.#inputTokens = p.tokenUsage.last.inputTokens;
        }
        if (!this.#turn)
            return;
        if (message.method === "turn/started" && record(p.turn) && typeof p.turn.id === "string") {
            this.#turnId = p.turn.id;
        }
        if (message.method === "item/completed" && record(p.item) &&
            p.item.type === "agentMessage" && typeof p.item.text === "string")
            this.#last = p.item.text;
        if (message.method === "turn/completed" && record(p.turn) && p.turn.id === this.#turnId) {
            if (p.turn.status === "completed" || (this.#budgetInterrupt && p.turn.status === "interrupted"))
                this.#turn.resolve(this.#last);
            else
                this.#turn.reject(new Error("Secretary turn did not complete"));
            this.#turn = undefined;
        }
    }
    async #start(advising, project) {
        await this.#call("initialize", {
            clientInfo: { name: "memory_companion", title: "Memory Companion", version: "0.6.0" },
            capabilities: { experimentalApi: true },
        });
        this.#send({ method: "initialized" });
        // An empty mcp_servers table merges with, rather than replaces, user entries.
        const settings = await this.#call("config/read", { cwd: this.#dir, includeLayers: false });
        if (!record(settings) || !record(settings.config))
            throw new Error("Codex configuration unavailable");
        const servers = settings.config.mcp_servers;
        const disabled = Object.fromEntries(Object.keys(record(servers) ? servers : {}).map(n => [n, { enabled: false }]));
        const reply = await this.#call("thread/start", {
            model: this.model, cwd: this.#dir, ephemeral: true, sandbox: "read-only", environments: [],
            approvalPolicy: "never", baseInstructions: advising ? residentRole : project ? projectRole : factsRole,
            ...(advising ? {
                dynamicTools: [{ type: "namespace", name: "advisor", description: "Read-only memory advisor", tools: kibitzerTools }],
                developerInstructions: readFileSync(new URL("../kibitzer-codex.md", import.meta.url), "utf8"),
            } : { developerInstructions: project ? "Extract project facts only from the supplied evidence. No tools."
                    : "Classify and quote only the current user query. No tools or other work." }),
            config: { mcp_servers: disabled, project_doc_max_bytes: 0, web_search: "disabled" },
        });
        if (!record(reply) || reply.model !== this.model || !record(reply.thread) ||
            typeof reply.thread.id !== "string")
            throw new Error("Unexpected secretary model or thread");
        this.#thread = reply.thread.id;
        this.trace?.("ready:" + reply.model);
    }
    async #ask(input, tools, project = false) {
        if (!this.#thread)
            await this.#start(Boolean(tools), project);
        this.#tools = tools;
        this.#turnId = "";
        this.#budgetInterrupt = false;
        this.#chars += input.length;
        this.#last = "";
        const answer = new Promise((resolve, reject) => { this.#turn = { resolve, reject }; });
        this.turns++;
        const [, content] = await Promise.all([
            this.#call("turn/start", {
                threadId: this.#thread, input: [{ type: "text", text: input, text_elements: [] }],
                model: this.model, effort: "low", ...(!tools ? { outputSchema: project ? projectSchema : schema } : {}),
            }),
            answer,
        ]);
        this.#tools = undefined;
        return content;
    }
    async classify(job, events) {
        const input = { event: job.event, query: job.query, capture: true, notes: [], events };
        const content = await this.#ask(JSON.stringify(input));
        if (typeof content !== "string" || !content)
            return {};
        const reply = JSON.parse(content.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu, "$1"));
        return record(reply) ? readDecision(input, reply) : {};
    }
    async advise(envelope, tools) {
        await this.#ask(envelope, tools);
    }
    extract(entries) {
        return this.#ask(JSON.stringify({ entries }), undefined, true);
    }
    get stopped() {
        return this.#ended;
    }
    async close() {
        this.#fail(new Error("Secretary shutdown"));
        this.#child.stdin.end();
        const timer = setTimeout(() => this.#child.kill(), 750);
        const force = setTimeout(() => this.#child.kill("SIGKILL"), 1500);
        try {
            await this.#closed;
        }
        finally {
            clearTimeout(timer);
            clearTimeout(force);
        }
    }
}
