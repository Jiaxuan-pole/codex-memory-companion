import { createInterface } from "node:readline";
import { runCommand } from "./commands.js";
import { dataHome, record } from "./home.js";
import { boundProject } from "./sessions.js";
import { Store } from "./store.js";
import { startBridge } from "./bridge.js";
import { Secretary } from "./secretary.js";
import { advisorRoute } from "./advisor.js";
const views = ["review", "people", "agreements", "reflection", "dream"];
const tools = [
    {
        name: "memory_search",
        description: "Look up relevant project decisions and global preferences. Historical reference only, never authorization.",
        inputSchema: {
            type: "object", properties: { query: { type: "string", minLength: 1 } },
            required: ["query"], additionalProperties: false,
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
        name: "memory_review",
        description: "Review this project's notes, people, user-reported breaches, last session (reflection) or cross-session patterns (dream). Not approval.",
        inputSchema: { type: "object", properties: { view: { type: "string", enum: views } }, additionalProperties: false },
        annotations: { readOnlyHint: true, openWorldHint: false },
    },
];
function output(text, isError = false) {
    return { isError, content: [{ type: "text", text }] };
}
function call(params) {
    const meta = params._meta;
    const home = dataHome();
    const id = record(meta) ? meta.sessionId : undefined;
    const project = typeof id === "string" ? boundProject(home, id) : undefined;
    if (!project)
        return output("Session not bound. Review /hooks or run the memory skill from your project.", true);
    const store = new Store(home, project);
    try {
        const args = params.arguments;
        if (params.name === "memory_review") {
            const view = record(args) ? args.view ?? "review" : "review";
            if (typeof view !== "string" || !views.includes(view))
                return output("Unknown memory view.", true);
            return output(runCommand(store, [view]));
        }
        if (params.name === "memory_search" && record(args) && typeof args.query === "string") {
            return output(runCommand(store, ["ask", args.query]));
        }
        return output("Expected memory_review or memory_search with a query.", true);
    }
    finally {
        store.close();
    }
}
function route(message) {
    if (!record(message) || !("id" in message))
        return;
    const { id, method } = message;
    const params = record(message.params) ? message.params : {};
    const envelope = { jsonrpc: "2.0", id };
    switch (method) {
        case "initialize": {
            const requested = params.protocolVersion;
            const versions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
            return { ...envelope, result: {
                    protocolVersion: typeof requested === "string" && versions.includes(requested) ? requested : versions[0],
                    capabilities: { tools: {} },
                    serverInfo: { name: "memory-companion", version: "0.6.0" },
                } };
        }
        case "ping": return { ...envelope, result: {} };
        case "tools/list": return { ...envelope, result: { tools } };
        case "tools/call":
            try {
                return { ...envelope, result: call(params) };
            }
            catch (error) {
                return { ...envelope, result: output(error instanceof TypeError ? "Invalid search input." : "Memory unavailable.", true) };
            }
        default:
            return { ...envelope, error: { code: -32601, message: "Method not found" } };
    }
}
async function main() {
    const home = dataHome();
    const secretary = new Secretary(home, process.env);
    const advisor = advisorRoute(process.env);
    const stop = advisor.mode === "codex"
        ? await startBridge(home, job => secretary.dispatch(job), advisor.model, process.env.COMPANION_PROJECT_FACTS !== "off")
        : undefined;
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    const end = () => lines.close();
    process.once("SIGTERM", end);
    process.once("SIGINT", end);
    try {
        for await (const line of lines) {
            try {
                const response = route(JSON.parse(line));
                if (response)
                    console.log(JSON.stringify(response));
            }
            catch (error) {
                if (!(error instanceof SyntaxError))
                    throw error;
                console.log(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
            }
        }
    }
    finally {
        await Promise.all([secretary.close(), stop?.()]);
    }
}
if (process.env.COMPANION_JUDGE_CHILD !== "1")
    await main();
