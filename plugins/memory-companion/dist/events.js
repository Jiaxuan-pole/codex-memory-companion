import { createHash } from "node:crypto";
import { fstatSync } from "node:fs";
import { isAbsolute } from "node:path";
import { dataHome, record } from "./home.js";
import { bytes, completeLines, parse, transcript } from "./journal.js";
import { projectId } from "./project.js";
import { boundProject } from "./sessions.js";
export { completeLines, transcript };
export function eventSessionKey(project, session) {
    return createHash("sha256").update(project).update("\0").update(session).digest("hex");
}
function windowEntries(value) {
    if (typeof value !== "string")
        return [];
    const entries = JSON.parse(value);
    if (!Array.isArray(entries))
        throw new TypeError("Invalid activity window");
    return entries.filter((e) => record(e) && typeof e.id === "string" &&
        typeof e.summary === "string" && typeof e.mirror === "string" && typeof e.source === "string" &&
        ["user", "assistant", "tool_call", "tool_result", "compact"].some(kind => kind === e.kind));
}
export function recentByKey(db, project, key) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='event_windows'").get())
        return [];
    const row = db.prepare("SELECT entries FROM event_windows WHERE project=? AND session_key=?").get(project, key);
    return windowEntries(row?.entries).map(({ id, kind, summary }) => ({ id, kind, summary }));
}
export function recentEvents(db, project, session) {
    return recentByKey(db, project, eventSessionKey(project, session));
}
const budget = 256 * 1024;
// A truncate-and-regrow can leave both the inode and the size unchanged.
function anchor(file, position) {
    return createHash("sha256").update(file.identity)
        .update(bytes(file.fd, Math.max(0, position - 4096), position)).digest("hex");
}
function advance(file, window, accept) {
    const size = fstatSync(file.fd).size;
    if (window.position && (window.position < file.start || window.position > size ||
        window.anchor !== anchor(file, window.position))) {
        window.entries = [];
        window.position = 0;
    }
    const start = window.position || file.start;
    if (size < start)
        return;
    const from = Math.max(start - 1, size - budget);
    window.position = completeLines(file, { from, to: size }, accept) ?? start;
    window.anchor = anchor(file, window.position);
}
function hostOutcome(item) {
    const hook = record(item.tool_response) ? item.tool_response : undefined;
    const code = item.exit_code ?? hook?.exit_code;
    const status = item.status ?? hook?.status;
    const ok = item.success ?? hook?.success;
    const result = record(item.result) ? item.result : undefined;
    if (ok === false || status === "failed" || status === "declined" || item.is_error === true || hook?.is_error === true ||
        result?.Err !== undefined || (record(result?.Ok) && result.Ok.isError === true))
        return "failed";
    if (typeof code === "number")
        return code === 0 ? "succeeded" : "failed";
    if (ok === true || status === "completed" || result?.Ok !== undefined)
        return "succeeded";
    return undefined;
}
// Only built-in execution envelopes carry an exit code. Tool-authored JSON is not a receipt.
function executionOutcome(tool, output) {
    if (!["exec_command", "write_stdin", "shell", "shell_command", "Bash", "apply_patch"].includes(tool) ||
        typeof output !== "string")
        return "unknown";
    const body = output.startsWith("{") ? parse(output) : undefined;
    if (typeof body?.output === "string" && record(body.metadata) && typeof body.metadata.exit_code === "number") {
        return body.metadata.exit_code === 0 ? "succeeded" : "failed";
    }
    const match = /^(?:Chunk ID: [^\n]+\n)?(?:Wall time: [^\n]+\n)?(?:Process exited with code |Exit code: )(-?\d+)(?:\r?\n|$)/i.exec(output);
    return match ? (match[1] === "0" ? "succeeded" : "failed") : "unknown";
}
const tools = new Set(["exec_command", "write_stdin", "apply_patch", "shell", "shell_command",
    "update_plan", "view_image", "web_search", "Bash", "Read", "Write", "Edit"]);
function collector(window, key, session) {
    const hash = (text) => createHash("sha256").update(key).update("\0").update(text).digest("hex");
    return (line, offset) => {
        const source = line.type;
        if (source !== "event_msg" && source !== "response_item" && source !== "compacted" &&
            !(source === "hook" && offset === -1))
            return;
        const p = line.payload;
        if (!record(p) || (p.thread_id !== undefined && p.thread_id !== session))
            return;
        const item = p.type === "item_completed" && record(p.item) ? p.item : p;
        const type = source === "hook" ? p.hook_event_name : source === "compacted" ? source : item.type;
        const entries = window.entries;
        const identity = source === "hook" ? (type === "PostToolUse" ? p.tool_use_id : p.turn_id) : item.call_id ?? item.id;
        const token = typeof identity === "string" && identity ? `id:${identity}` : undefined;
        if (source === "hook" && !token)
            return;
        const add = (kind, summary, evidence = {}) => {
            const mirror = evidence.mirror ?? "";
            const id = hash(`${kind}:${token ?? `byte:${offset}:${mirror || summary}`}`);
            const entry = { id, kind, summary, mirror, source: evidence.host ? "host" : source };
            const index = entries.findIndex(e => e.id === id);
            const old = entries[index];
            if (old) {
                if (kind !== "tool_result" || old.source === "host" || summary.endsWith(" unknown"))
                    return;
                if (evidence.host || old.summary.endsWith(" unknown"))
                    entries[index] = entry;
                return;
            }
            // Pair opposite representations only. Two identical turns are still two turns.
            const last = entries.at(-1);
            if (mirror && last?.mirror === mirror && !last.source.includes(source)) {
                entries[entries.length - 1] = { ...last, source: `${last.source}+${source}` };
                return;
            }
            entries.push(entry);
            if (entries.length > 24)
                entries.shift();
        };
        const role = type === "message" ? item.role :
            type === "user_message" || type === "UserMessage" || type === "UserPromptSubmit" ? "user" :
                type === "agent_message" || type === "AgentMessage" ? "assistant" : undefined;
        if (role === "user" || role === "assistant") {
            const content = Array.isArray(item.content) ? item.content : [];
            const message = item.message ?? item.prompt ?? content.filter(record)
                .map(c => typeof c.text === "string" ? c.text : "").join("");
            if (typeof message !== "string" || !message.trim() ||
                /^(?:# AGENTS\.md instructions|<(?:environment_context|turn_aborted|permissions instructions)>)/i.test(message))
                return;
            const correction = /^(?:更正|纠正|不对|你错了|我说过|我不是说|correction\b|actually\b|that's wrong\b)/i.test(message.trim());
            add(role, role === "assistant" ? "assistant message" : correction ? "user correction" : "user request", { mirror: hash(`${role}:${message.trim()}`) });
            return;
        }
        if (type === "context_compacted" || type === "compacted" || type === "compaction" ||
            type === "context_compaction" || type === "ContextCompaction" || type === "PostCompact") {
            add("compact", "context compacted", { mirror: "compact" });
            return;
        }
        const name = item.name ?? item.tool_name;
        const tool = typeof name === "string" && tools.has(name) ? name :
            type === "exec_command_end" || type === "exec_command_begin" || type === "CommandExecution" ? "exec_command" :
                type === "patch_apply_end" || type === "patch_apply_begin" || type === "FileChange" ? "apply_patch" : "tool";
        if (type === "function_call" || type === "custom_tool_call" || type === "local_shell_call" ||
            type === "exec_command_begin" || type === "patch_apply_begin" || type === "mcp_tool_call_begin") {
            add("tool_call", tool);
            return;
        }
        if (type === "function_call_output" || type === "custom_tool_call_output" || type === "exec_command_end" ||
            type === "patch_apply_end" || type === "mcp_tool_call_end" || type === "PostToolUse" ||
            type === "CommandExecution" || type === "FileChange" || type === "McpToolCall" || type === "FunctionCallOutput") {
            const call = token && hash(`tool_call:${token}`);
            const label = entries.find(e => e.id === call && e.summary !== "tool")?.summary ?? tool;
            const host = hostOutcome(item);
            const status = host ?? executionOutcome(label, item.output ?? item.tool_response);
            add("tool_result", `${label} ${status}`, { host: host !== undefined });
        }
    };
}
export function observe(db, project, session, raw) {
    const cwd = raw.cwd;
    if (!session || session !== raw.session_id || typeof cwd !== "string" || !isAbsolute(cwd))
        return;
    const home = dataHome();
    const key = eventSessionKey(project, session);
    function save(file) {
        db.exec(`CREATE TABLE IF NOT EXISTS event_windows (
      project TEXT NOT NULL, session_key TEXT NOT NULL, touched INTEGER NOT NULL,
      position INTEGER NOT NULL, anchor TEXT NOT NULL, entries TEXT NOT NULL,
      PRIMARY KEY(project, session_key)
    ) STRICT`);
        const row = db.prepare("SELECT * FROM event_windows WHERE project=? AND session_key=?").get(project, key);
        const window = {
            position: typeof row?.position === "number" ? row.position : 0,
            anchor: typeof row?.anchor === "string" ? row.anchor : "",
            entries: windowEntries(row?.entries),
        };
        const accept = collector(window, key, session);
        if (file)
            advance(file, window, accept);
        if (!file)
            accept({ type: "hook", payload: raw }, -1);
        if (!file && !window.entries.length)
            return;
        if (boundProject(home, session) !== project)
            return;
        db.prepare("INSERT OR REPLACE INTO event_windows VALUES (?,?,?,?,?,?)")
            .run(project, key, Date.now(), window.position, window.anchor, JSON.stringify(window.entries));
        db.exec(`DELETE FROM event_windows WHERE rowid IN
      (SELECT rowid FROM event_windows ORDER BY touched DESC, rowid DESC LIMIT -1 OFFSET 512)`);
    }
    try {
        if (boundProject(home, session) !== project || projectId(cwd) !== project)
            return;
        // Open after acquiring the writer lock: a waiting hook must not replay a rotated file.
        db.exec("BEGIN IMMEDIATE");
        try {
            if (raw.transcript_path == null)
                save();
            if (raw.transcript_path != null)
                transcript(raw.transcript_path, { cwd, session, project }, save);
            db.exec("COMMIT");
        }
        catch (error) {
            db.exec("ROLLBACK");
            throw error;
        }
    }
    catch (error) {
        if (error instanceof Error && "code" in error &&
            ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(String(error.code)))
            return;
        throw error;
    }
}
