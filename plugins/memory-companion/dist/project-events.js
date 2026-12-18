import { createHash } from "node:crypto";
import { fstatSync } from "node:fs";
import { isAbsolute } from "node:path";
import { record } from "./home.js";
import { completeLines, parse, redact, transcript } from "./journal.js";
import { advisorAttribution } from "./project-extract.js";
import { boundProject } from "./sessions.js";
function textOf(value) {
    if (typeof value === "string")
        return value.trim();
    if (!Array.isArray(value))
        return "";
    const parts = value;
    return parts.filter(record).flatMap(p => (p.type === "text" || p.type === "Text" || p.type === "input_text" || p.type === "output_text") &&
        typeof p.text === "string" ? [p.text] : []).join("\n").trim();
}
function safe(text, job) {
    const value = redact(text.trim());
    if (!value || value.includes("[REDACTED]") || /`{3}|~{3}/u.test(value))
        return "";
    const masked = value.replace(/(?:file:\/\/|(?<![\w/])(?:[a-z]:[\\/]|\/(?!\/)|\\\\))[^\s"'<>]+/giu, "[path]");
    if (!masked.includes(job.session) && !masked.includes(job.turn))
        return masked;
    // Hide the complete filename, not just the identifier inside it.
    return masked.replace(/[^\s"'<>/\\]+/gu, token => token.includes(job.session) || token.includes(job.turn) ? "[id]" : token);
}
function reportProse(raw, job) {
    const lines = [];
    let fence = "";
    for (const line of raw.split(/\r?\n/u)) {
        const trimmed = line.trim();
        const marker = /^(`{3,}|~{3,})/u.exec(trimmed)?.[1];
        if (fence) {
            if (marker?.startsWith(fence) && marker === trimmed)
                fence = "";
            continue;
        }
        if (marker) {
            fence = marker;
            continue;
        }
        if (/`{3}|~{3}/u.test(line))
            return "";
        if (!/^(?:\t| {4})/u.test(line))
            lines.push(trimmed);
    }
    const prose = lines.join("\n");
    // Reject injected role blocks as a unit. Never splice a claim around a code or secret fragment.
    if (!redact(prose))
        return "";
    // Keep wrapped lines together for redaction. A leading list number is not a sentence.
    return prose.split(/(?<=[。！？])|(?<=[.!?])(?<!^\d+\.)\s+/mu).map(part => part.trim())
        .filter(part => safe(part, job) === part)
        .flatMap(part => part.split(/\n/u).map(line => line.trim()))
        // Keep the attribution with its quote, or the next line looks like a new result.
        .filter(part => /[。！？.!?]$/u.test(part) || (/[:：]$/u.test(part) && advisorAttribution(part)))
        .filter(part => !/[`{}<>]/u.test(part) && safe(part, job) === part)
        .join("\n");
}
export function finalReport(raw, job) {
    const text = raw.trim();
    return /`{3}|~{3}/u.test(text) || safe(text, job) !== text ? reportProse(text, job) : text;
}
function outcome(item) {
    const result = record(item.result) ? item.result : undefined;
    if (item.status === "failed" || item.status === "declined" || item.success === false || item.is_error === true ||
        result?.Err !== undefined || (record(result?.Ok) && result.Ok.isError === true))
        return false;
    if (typeof item.exit_code === "number")
        return item.exit_code === 0;
    // A completed output item confirms delivery of a result, not a successful command.
    const envelope = item.type === "function_call_output" || item.type === "custom_tool_call_output" ||
        item.type === "FunctionCallOutput";
    if (item.success === true || result?.Ok !== undefined || (!envelope && item.status === "completed"))
        return true;
    return undefined;
}
function commandExit(tool, output) {
    if (!["exec_command", "write_stdin", "shell", "shell_command", "Bash", "apply_patch"].includes(tool))
        return undefined;
    const body = output.startsWith("{") ? parse(output) : undefined;
    if (typeof body?.output === "string" && record(body.metadata) && typeof body.metadata.exit_code === "number") {
        return body.metadata.exit_code === 0;
    }
    const code = /^(?:Chunk ID: [^\n]+\n)?(?:Wall time: [^\n]+\n)?(?:Process exited with code |Exit code: )(-?\d+)(?:\r?\n|$)/i.exec(output);
    return code ? code[1] === "0" : undefined;
}
function collect(job) {
    const entries = new Map();
    const tools = new Map();
    const confirmed = new Set();
    const source = (kind, identity) => createHash("sha256").update(JSON.stringify([job.project, job.session, job.turn, kind, identity])).digest("hex").slice(0, 24);
    function message(kind, raw, final = false) {
        const report = kind === "assistant" && final;
        const body = report ? finalReport(raw, job) : raw.trim();
        if (!report && safe(body, job) !== body)
            return;
        // The extractor quotes these sentences verbatim. Never manufacture a sentence end at the cap.
        const limit = kind === "user" ? 2000 : 4000;
        const end = Math.max(body.lastIndexOf("\n", limit), body.lastIndexOf("。", limit - 1) + 1, body.lastIndexOf(". ", limit - 1) + 1);
        const text = body.length <= limit ? body : body.slice(0, end).trimEnd();
        if (!text)
            return;
        const id = source(kind, body);
        if (entries.has(id) && !final)
            return;
        if (final)
            entries.delete(id);
        entries.set(id, { id, kind, text, ...(kind === "assistant" ? { final } : {}) });
    }
    function toolEvent(item, offset) {
        const type = item.type;
        const paired = type === "CommandExecution" || type === "McpToolCall" || type === "DynamicToolCall";
        const call = paired || type === "function_call" || type === "custom_tool_call" ||
            type === "exec_command_begin" || type === "patch_apply_begin" || type === "mcp_tool_call_begin";
        const result = paired || type === "FunctionCallOutput" || type === "FileChange" ||
            type === "function_call_output" || type === "custom_tool_call_output" ||
            type === "exec_command_end" || type === "patch_apply_end" || type === "mcp_tool_call_end";
        if (!call && !result)
            return;
        const rawId = item.call_id ?? item.id;
        const ref = typeof rawId === "string" && rawId ? `call:${rawId}` : `offset:${offset}`;
        const name = item.name ?? item.tool ?? item.tool_name;
        const tool = tools.get(ref) ?? (typeof name === "string" && /^[\w.:-]{1,64}$/.test(name) && safe(name, job) === name ? name :
            type === "CommandExecution" || type === "exec_command_begin" || type === "exec_command_end" ? "exec_command" :
                type === "FileChange" || type === "patch_apply_begin" || type === "patch_apply_end" ? "apply_patch" : "tool");
        if (call) {
            tools.set(ref, tool);
            const id = source("tool_call", ref);
            const args = item.arguments ?? item.input ?? item.command;
            const text = safe(typeof args === "string" ? args : args == null ? "" : JSON.stringify(args), job);
            if (!entries.has(id) && text)
                entries.set(id, { id, kind: "tool_call", tool, text: text.slice(0, 400) });
        }
        if (!result)
            return;
        const id = source("tool_result", ref);
        const host = outcome(item);
        const reply = record(item.result) ? item.result : undefined;
        const content = record(reply?.Ok) ? reply.Ok.content : reply?.content;
        const output = textOf(item.output ?? item.aggregated_output ?? content ?? reply?.Err ?? item.stdout);
        const success = host ?? commandExit(tool, output);
        // Definite host failure wins in either mirror order; a textual exit cannot override the host.
        const previous = entries.get(id);
        if (confirmed.has(id) && (host !== false || previous?.success === false))
            return;
        if (previous && (success === undefined || (previous.success !== undefined && host === undefined)))
            return;
        const text = safe([output, textOf(item.stderr)].filter(Boolean).join("\n"), job) ||
            (typeof item.exit_code === "number" ? `exit code: ${item.exit_code}` : host === undefined ? "" : host ? "completed" : "failed");
        if (!text)
            return;
        if (host !== undefined)
            confirmed.add(id);
        entries.set(id, { id, kind: "tool_result", tool, text: text.slice(0, 600),
            ...(success === undefined ? {} : { success }) });
    }
    function read(file) {
        const size = fstatSync(file.fd).size;
        const to = Math.min(size, job.until ?? size);
        const start = Math.max(file.start, job.cursor);
        if (to < start)
            return job.cursor;
        // Spend the unused part of the bounded window on turn context, never on earlier evidence.
        const from = Math.max(file.start - 1, to - 512 * 1024);
        const boundary = Math.max(start - 1, from);
        // A byte cursor alone cannot identify a delayed untagged final when its turn marker was clipped.
        let active = job.cursor >= 0 && from === file.start - 1;
        let user = job.prompt?.trim();
        const userSources = new Set();
        const cursor = completeLines(file, { from, to }, (row, offset) => {
            if (row.type !== "turn_context" && row.type !== "event_msg" && row.type !== "response_item")
                return;
            if (!record(row.payload))
                return;
            const p = row.payload;
            if (p.thread_id !== undefined && p.thread_id !== job.session)
                return;
            const item = p.type === "item_completed" && record(p.item) ? p.item : p;
            if (item.thread_id !== undefined && item.thread_id !== job.session)
                return;
            const turn = p.turn_id ?? item.turn_id ?? row.turn_id;
            if (row.type === "turn_context" || p.type === "turn_started" || p.type === "task_started") {
                active = turn ? turn === job.turn : active && !userSources.size;
                return;
            }
            if (offset <= boundary)
                return;
            if (turn && turn !== job.turn) {
                active = false;
                return;
            }
            if ([row.channel, p.channel, item.channel, item.phase].some(v => v === "analysis" || v === "reasoning" || v === "thinking"))
                return;
            if (item.role !== undefined && item.role !== "user" && item.role !== "assistant")
                return;
            if (turn === job.turn)
                active = true;
            if (!active)
                return;
            const type = item.type;
            if (type === "task_complete" || type === "turn_complete" || type === "turn_aborted") {
                if (type !== "turn_aborted")
                    message("assistant", textOf(item.last_agent_message), true);
                active = false;
                return;
            }
            const role = type === "message" ? item.role :
                type === "UserMessage" || type === "user_message" ? "user" :
                    type === "AgentMessage" || type === "agent_message" ? "assistant" : undefined;
            if (role === "user" || role === "assistant") {
                const text = textOf(item.message ?? item.content ?? item.text);
                if (role === "user") {
                    if (!text || !redact(text))
                        return;
                    if (!turn && ((user && text !== user) || userSources.has(row.type))) {
                        active = false;
                        return;
                    }
                    user = text;
                    userSources.add(row.type);
                }
                message(role, text, item.phase === "final_answer" || item.phase === "final");
                return;
            }
            toolEvent(item, offset);
        });
        return Math.max(job.cursor, cursor ?? job.cursor);
    }
    if (job.prompt)
        message("user", job.prompt);
    return { read, entries, message };
}
export function projectEntries(home, job) {
    const empty = { entries: [], cursor: job.cursor };
    if (!isAbsolute(home) || !job.session || !job.turn)
        return empty;
    try {
        if (boundProject(home, job.session) !== job.project)
            return empty;
        const batch = collect(job);
        let cursor;
        if (job.transcript) {
            transcript(job.transcript, { home, project: job.project, session: job.session }, file => {
                cursor = batch.read(file);
            });
            if (cursor === undefined || boundProject(home, job.session) !== job.project)
                return empty;
        }
        if (job.lastMessage)
            batch.message("assistant", job.lastMessage, true);
        const all = [...batch.entries.values()];
        const entries = all.length > 48 && all[0]?.kind === "user" ? [all[0], ...all.slice(-47)] : all.slice(-48);
        return { entries, cursor: cursor ?? job.cursor };
    }
    catch (error) {
        if (error instanceof Error && "code" in error)
            return empty;
        throw error;
    }
}
