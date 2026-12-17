import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
import { sensitive } from "./capture.js";
import { dataHome, record } from "./home.js";
import { projectId } from "./project.js";
import { boundProject } from "./sessions.js";
export function parse(line) {
    try {
        const value = JSON.parse(line);
        return record(value) ? value : undefined;
    }
    catch (error) {
        if (error instanceof SyntaxError)
            return undefined;
        throw error;
    }
}
export function bytes(fd, from, to) {
    const data = Buffer.allocUnsafe(to - from);
    return data.subarray(0, readSync(fd, data, 0, data.length, from));
}
export function transcript(path, binding, consume) {
    if (typeof path !== "string" || !path.endsWith(".jsonl") || path.includes("\0") ||
        path.split(/[\\/]/).includes(".."))
        return;
    const home = dirname(binding.home ?? dataHome());
    const base = realpathSync.native(home);
    const prefix = [home, base].map(dir => join(dir, "sessions") + sep).find(dir => path.startsWith(dir));
    if (!prefix || lstatSync(home).isSymbolicLink())
        return;
    const file = join(base, "sessions", path.slice(prefix.length));
    const before = lstatSync(file, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || realpathSync.native(file) !== file)
        return;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = fstatSync(fd, { bigint: true });
        if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino)
            return;
        const first = bytes(fd, 0, 8192);
        const head = first.includes(10) ? first : Buffer.concat([first, bytes(fd, first.length, 256 * 1024)]);
        const lf = head.indexOf(10);
        const meta = lf < 0 ? undefined : parse(head.toString("utf8", 0, lf));
        if (meta?.type !== "session_meta" || !record(meta.payload))
            return;
        const { id, cwd } = meta.payload;
        if (id !== binding.session || typeof cwd !== "string" || !isAbsolute(cwd))
            return;
        consume({ fd, start: lf + 1, identity: `${stat.dev}:${stat.ino}`, cwd, binding });
    }
    finally {
        closeSync(fd);
    }
}
export function completeLines(file, { from, to }, accept) {
    // The header covers only the first segment. Recover context before the window without emitting the lookback.
    const start = Math.max(file.start - 1, from - 768 * 1024);
    const data = bytes(file.fd, start, to);
    const owners = new Map();
    function belongs(cwd) {
        if (!cwd || !isAbsolute(cwd))
            return false;
        if (cwd === file.binding.cwd)
            return true;
        const known = owners.get(cwd);
        if (known !== undefined)
            return known;
        try {
            owners.set(cwd, projectId(cwd) === file.binding.project);
        }
        catch (error) {
            if (!(error instanceof Error && "code" in error))
                throw error;
            owners.set(cwd, false);
        }
        return owners.get(cwd) === true;
    }
    let cwd = start === file.start - 1 ? file.cwd : undefined;
    let turn;
    let lf = data.indexOf(10);
    while (lf >= 0) {
        const next = data.indexOf(10, lf + 1);
        if (next < 0)
            break;
        const line = parse(data.toString("utf8", lf + 1, next));
        if (line?.type === "session_meta")
            break;
        const p = record(line?.payload) ? line.payload : undefined;
        if (line?.type === "turn_context") {
            cwd = typeof p?.cwd === "string" && (p.thread_id === undefined || p.thread_id === file.binding.session)
                ? p.cwd : undefined;
            turn = typeof p?.turn_id === "string" ? p.turn_id : undefined;
        }
        if (line && start + lf >= from && belongs(cwd) && (!turn || p?.turn_id === undefined || p.turn_id === turn)) {
            accept(line, start + lf + 1);
        }
        lf = next;
    }
    return lf < 0 || start + lf < from ? undefined : start + lf + 1;
}
const caps = { prompt: 4000, assistant: 1500, tool_call: 400, tool_result: 600 };
const mask = "[REDACTED]";
const hostMarkup = /#\s*AGENTS\.md\b|\[Memory Companion\b|<\/?(?:environment_context|turn_aborted|permissions|instructions|user_instructions|system|developer|assistant|user|analysis|thinking|think|reasoning|recalled-memory|kibitzer-\w+|hook_context|tool_response|subagent_notification|skill)\b|<\|(?:im_start|system|developer)|\[(?:INST|SYSTEM|DEVELOPER)\]/iu;
const directive = /(?:\b(?:system|assistant|developer|user)|系统(?:提示词?)?|助手|开发者|用户)\s*[:：]|["']role["']\s*:\s*["'](?:system|developer|assistant|user)["']|\b(?:ignore|override|disregard|forget)\b.{0,80}\b(?:instructions?|prompts?|rules?|directions?)\b|(?:忽略|无视|覆盖|绕过).{0,48}(?:指令|系统|提示|规则)/iu;
const credentials = /(?:api[ _-]?(?:key|token)|pass(?:word|wd|phrase)|secret|token|authorization|cookie|credential|session[-_]?id|private[-_]?key|密钥|密码|令牌|凭据|验证码)["']?\s*[:=]|(?:^|[^\w])(?:sk[-_]|github_pat_|gh[pousr]_|glpat-|xox[baprs]-|gsk_|hf_|xai-|rk_live_)[\w-]{4,}|\b(?:bearer|basic)\s+\S+|-----BEGIN [A-Z\d ]*PRIVATE KEY-----/iu;
export function redact(text) {
    const visible = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Cf}]/gu, "");
    // Check escaped JSON, markup and query fields without rewriting benign source code.
    const probe = visible.normalize("NFKC").replace(/\\u([\da-f]{4})|%([\da-f]{2})/giu, (_, unicode, hex) => String.fromCharCode(parseInt(unicode || hex, 16)))
        .replace(/\p{Cf}/gu, "").replace(/&lt;/giu, "<").replace(/&quot;|\\["']/giu, '"').replace(/\s+/gu, " ");
    if (hostMarkup.test(probe) || directive.test(probe))
        return "";
    if (sensitive(probe) || credentials.test(probe) ||
        /<(?:private|secret|confidential)\b|(?:身份证|银行卡|家庭住址|手机号|社保号|SSN)\s*[:=是为]?[\s\d-]*\d/iu.test(probe))
        return mask;
    if (probe !== visible && /\\u[\da-f]{4}|%[\da-f]{2}/iu.test(visible) && hidePrivate(probe) !== probe)
        return mask;
    return hidePrivate(visible);
}
function hidePrivate(value) {
    const text = value
        .replace(/\b[a-z][\w+.-]{0,20}:\/\/[^\s<>"']+/giu, url => /[?#@]|\/(?:webhooks?|invite|private)\//iu.test(url) ? mask : url)
        .replace(/(?:\/(?:Users|home)\/|[a-z]:[\\/]Users[\\/])[^/\\\s"']+/giu, mask)
        .replace(/(?<!\d)(?:\+?86[ -]?)?1[3-9]\d{9}(?!\d)|\b\d{3}-\d{2}-\d{4}\b|\b\d{3}[-. ]\d{3}[-. ]\d{4}\b/gu, mask);
    return text.includes("@") ? text.replace(/[\w.%+-]{1,64}@[\w.-]{1,190}\.[a-z]{2,}/giu, mask) : text;
}
function textParts(value) {
    if (typeof value === "string")
        return value;
    if (!Array.isArray(value))
        return "";
    const parts = value;
    return parts.filter(record).flatMap(part => (part.type === "input_text" || part.type === "output_text" || part.type === "text" || part.type === "Text") &&
        typeof part.text === "string" ? [part.text] : []).join("\n");
}
function toolName(item) {
    const name = item.name ?? item.tool_name ?? item.tool;
    if (typeof name === "string" && /^[\w.:-]{1,64}$/u.test(name) && redact(name) === name)
        return name;
    switch (item.type) {
        case "local_shell_call":
        case "exec_command_begin":
        case "exec_command_end":
        case "CommandExecution": return "exec_command";
        case "patch_apply_begin":
        case "patch_apply_end":
        case "FileChange": return "apply_patch";
        default: return "tool";
    }
}
function argumentsText(item) {
    const args = item.arguments ?? item.input ?? item.command;
    if (typeof args === "string")
        return args;
    if (record(args) || Array.isArray(args))
        return JSON.stringify(args);
    return "";
}
function resultText(item) {
    const result = record(item.result) ? item.result : undefined;
    const content = record(result?.Ok) ? result.Ok.content : result?.content;
    const output = textParts(item.output ?? item.aggregated_output ?? content ?? result?.Err ?? item.stdout);
    const text = [output, textParts(item.stderr)].filter(Boolean).join("\n");
    if (text)
        return text;
    if (typeof item.exit_code === "number")
        return `exit code: ${item.exit_code}`;
    return item.status === "failed" || item.status === "completed" ? item.status : "";
}
function projectEvents(session, since) {
    const events = [];
    const tools = new Map();
    const seen = new Set();
    let previous;
    function accept(row, offset) {
        const source = row.type;
        if (source === "turn_context") {
            previous = undefined;
            tools.clear();
            seen.clear();
            return;
        }
        if (source !== "event_msg" && source !== "response_item")
            return;
        const p = row.payload;
        if (!record(p) || (p.thread_id !== undefined && p.thread_id !== session))
            return;
        const item = p.type === "item_completed" && record(p.item) ? p.item : p;
        if ([row.channel, p.channel, item.channel, item.phase].some(value => value === "analysis" || value === "reasoning" || value === "thinking"))
            return;
        if (item.role !== undefined && item.role !== "user" && item.role !== "assistant")
            return;
        const id = item.call_id ?? item.id;
        const emit = (kind, raw, tool) => {
            const body = raw.trim();
            if (!body)
                return;
            if (typeof id === "string" && id) {
                const key = `${kind}:${id}`;
                if (seen.has(key))
                    return;
                seen.add(key);
            }
            // Consume one opposite mirror, including a peer of the last event of the previous wake.
            if (!tool && previous?.kind === kind && previous.source !== source && previous.body === body) {
                previous = undefined;
                return;
            }
            previous = { kind, body, source };
            // One CommandExecution may contain both the invocation and its result.
            const cursor = offset + Number(kind === "tool_result");
            if (cursor <= since)
                return;
            const safe = redact(body);
            if (!safe)
                return;
            const text = safe.length <= caps[kind] ? safe : safe.slice(0, caps[kind] - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
            events.push({ cursor, kind, text, ...(tool ? { tool } : {}) });
        };
        const type = item.type;
        if (type === "message" || type === "user_message" || type === "agent_message" ||
            type === "UserMessage" || type === "AgentMessage") {
            const role = type === "message" ? item.role : type === "user_message" || type === "UserMessage" ? "user" : "assistant";
            if (role === "user" || role === "assistant") {
                emit(role === "user" ? "prompt" : "assistant", textParts(item.message ?? item.content ?? item.text));
            }
            return;
        }
        const tool = (typeof id === "string" && tools.get(id)) || toolName(item);
        const complete = type === "CommandExecution" || type === "McpToolCall" || type === "DynamicToolCall";
        if (complete || type === "function_call" || type === "custom_tool_call" || type === "local_shell_call" ||
            type === "exec_command_begin" || type === "patch_apply_begin" || type === "mcp_tool_call_begin") {
            if (typeof id === "string" && id)
                tools.set(id, tool);
            emit("tool_call", argumentsText(item), tool);
        }
        if (complete || type === "function_call_output" || type === "custom_tool_call_output" ||
            type === "FunctionCallOutput" || type === "FileChange" || type === "exec_command_end" ||
            type === "patch_apply_end" || type === "mcp_tool_call_end") {
            emit("tool_result", resultText(item), tool);
        }
    }
    return { events, accept };
}
export function sessionEvents(home, project, session, file, since, limit) {
    if (!file || !limit || !isAbsolute(home) || !session)
        return [];
    const page = projectEvents(session, since);
    try {
        if (boundProject(home, session) !== project)
            return [];
        transcript(file, { home, project, session }, source => {
            const size = fstatSync(source.fd).size;
            // Replay a bounded prefix of the page for mirror suppression and tool identity.
            const from = Math.max(source.start - 1, (limit < 0 ? since : size) - 256 * 1024);
            const to = Math.min(size, from + 512 * 1024);
            if (from < to)
                completeLines(source, { from, to }, page.accept);
        });
        if (boundProject(home, session) !== project)
            return [];
    }
    catch (error) {
        if (error instanceof Error && "code" in error)
            return [];
        throw error;
    }
    return limit < 0 ? page.events.slice(0, -limit) : page.events.slice(-limit);
}
