import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { sensitive } from "./capture.js";
import { record } from "./home.js";
import { projectId } from "./project.js";
import { proposal, scopedDraft } from "./scope.js";
import { localRequest, semanticInput } from "./semantic.js";
import { boundProject } from "./sessions.js";
const digest = (value) => createHash("sha256").update(value).digest("hex");
const noteDir = join("memories", "extensions", "ad_hoc", "notes");
const rollout = /^rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\.jsonl$/iu;
function canonical(path) {
    return realpathSync.native(path).normalize("NFC") === path.normalize("NFC");
}
function names(path, match, files) {
    try {
        if (!canonical(path))
            return [];
        const dir = opendirSync(path);
        const found = [];
        try {
            for (let n = 0; n <= 1024; n++) {
                const entry = dir.readSync();
                if (!entry)
                    return found.sort().reverse();
                if ((files ? entry.isFile() : entry.isDirectory()) && match.test(entry.name))
                    found.push(entry.name);
            }
            // A partial directory cannot establish that a generated filename is unique.
            return [];
        }
        finally {
            dir.closeSync();
        }
    }
    catch (error) {
        if (error instanceof Error && "code" in error)
            return [];
        throw error;
    }
}
function regular(path) {
    const file = lstatSync(path, { throwIfNoEntry: false });
    return file?.isFile() && file.nlink === 1 && canonical(path) ? file : undefined;
}
function* rollouts(root) {
    let dirs = [join(root, "sessions")];
    for (const pattern of [/^\d{4}$/, /^(?:0[1-9]|1[0-2])$/, /^(?:0[1-9]|[12]\d|3[01])$/]) {
        dirs = dirs.slice(0, 4).flatMap(dir => names(dir, pattern, false).map(part => join(dir, part)));
    }
    let remaining = 512;
    for (const dir of dirs.slice(0, 31)) {
        for (const name of names(dir, rollout, true)) {
            if (!remaining--)
                return;
            const session = rollout.exec(name)?.[1];
            if (session)
                yield { session, path: join(dir, name) };
        }
    }
}
function parse(line) {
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
function readBounded(path, limit, header) {
    const file = regular(path);
    if (!file || (!header && file.size > limit))
        return;
    const flags = process.platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const fd = openSync(path, flags);
    try {
        const stat = fstatSync(fd);
        if (stat.dev !== file.dev || stat.ino !== file.ino || stat.size !== file.size || !canonical(path))
            return;
        const bytes = (offset, length) => {
            const data = Buffer.allocUnsafe(length);
            return data.subarray(0, readSync(fd, data, 0, length, offset));
        };
        if (!header) {
            const data = bytes(0, file.size);
            return data.length === file.size && isUtf8(data) ? data.toString() : undefined;
        }
        const head = bytes(0, Math.min(file.size, 256 * 1024));
        const lf = head.indexOf(10);
        if (lf < 0)
            return;
        const meta = parse(head.toString("utf8", 0, lf));
        if (meta?.type !== "session_meta" || !header(meta.payload))
            return;
        const start = Math.max(lf, file.size - limit);
        const tail = bytes(start, file.size - start);
        const first = tail.indexOf(10), last = tail.lastIndexOf(10);
        if (first < 0 || first === last)
            return;
        return tail.toString("utf8", first + 1, last);
    }
    finally {
        closeSync(fd);
    }
}
function receipts(body, session) {
    const users = new Map();
    const writes = [];
    for (const line of body.split("\n")) {
        const row = parse(line);
        if (row?.type === "session_meta")
            return [];
        if (row?.type !== "event_msg" || !record(row.payload))
            continue;
        const { type, thread_id, turn_id: turn, item, completed_at_ms: at } = row.payload;
        if (type !== "item_completed" || thread_id !== session || typeof turn !== "string" || !turn || !record(item))
            continue;
        if (item.type === "UserMessage") {
            const part = Array.isArray(item.content) && item.content.length === 1 ? item.content[0] : undefined;
            const text = record(part) && part.type === "text" && typeof part.text === "string" ? part.text : "";
            users.set(turn, users.has(turn) && users.get(turn) !== text ? "" : text);
            continue;
        }
        const prompt = users.get(turn);
        if (!prompt || item.type !== "CommandExecution" || item.status !== "completed" || item.exit_code !== 0 ||
            typeof at !== "number" || !Number.isSafeInteger(at) || at <= 0 || !Number.isFinite(new Date(at).getTime()) ||
            typeof item.aggregated_output !== "string" || item.aggregated_output.length > 2048 ||
            !Array.isArray(item.command) || item.command.length !== 3)
            continue;
        const [shell, flag, script] = item.command;
        if (typeof shell !== "string" || !/^(?:\/(?:usr\/)?bin\/)?(?:zsh|bash|sh)$/.test(shell) ||
            (flag !== "-lc" && flag !== "-c") || typeof script !== "string" || script.length > 8192)
            continue;
        writes.push({ turn, prompt, at, script, output: item.aggregated_output });
    }
    return writes.filter(write => users.get(write.turn) === write.prompt);
}
function literal(word) {
    if (/^'[^'\n]*'$/u.test(word) || /^"[^"$`\\\n]*"$/u.test(word))
        return word.slice(1, -1);
    return /^[\p{L}\p{M}\d_./:+-]+$/u.test(word) ? word : undefined;
}
// Recognize whole commands, never evaluate a script or use its paths to open files.
function destinations(write, dirs, files) {
    const script = write.script.trim();
    const generated = /^notes_dir=([^\n]+)\nmkdir -p "\$notes_dir" && note_path="\$notes_dir\/\$\(date '\+%Y-%m-%dT%H-%M-%S'\)(-[\p{L}\p{M}\d_.-]+\.md)" && /u.exec(script);
    const body = script.slice(generated?.[0].length ?? 0);
    const command = /^(\(set -C;\s*)?(?:printf (?:'%s(?:\\n|\n)'|"%s\\n")|echo) ('[^'\n]*'|"[^"$`\\\n]*")\s*>\s*(.+?)(\))?\s*&&\s*cat\s+(.+)$/u.exec(body);
    if (!command || !!command[1] !== !!command[4] || !command[2] || !command[3] || !command[5] ||
        `${literal(command[2])}\n` !== write.output)
        return;
    if (generated) {
        const dir = generated[1] ?? "";
        if (!dirs.some(path => path === dir || path === literal(dir)) ||
            command[3] !== '"$note_path"' || command[5] !== '"$note_path"')
            return;
        // date runs in the shell's timezone, possibly after midnight in a long-lived session.
        const date = new Date(write.at);
        const local = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, "0")).join("-");
        const day = /^\d{4}-\d\d-\d\d(?=[，,：: ])/u.exec(write.output)?.[0] ?? local;
        if (day !== local && day !== date.toISOString().slice(0, 10))
            return;
        return files.filter(name => name.startsWith(`${day}T`) && /^T(?:[01]\d|2[0-3])-[0-5]\d-[0-5]\d$/u.test(name.slice(10, 19)) &&
            name.slice(19) === generated[2]);
    }
    const target = literal(command[3]);
    if (!target || target !== literal(command[5]))
        return;
    const name = basename(target);
    return dirs.some(dir => join(dir, name) === target) && files.includes(name) ? [name] : undefined;
}
function comparable(text) {
    return text.normalize("NFKC").replace(/[。.]$/u, "").trim().replace(/\s+/gu, " ")
        .replace(/(?<=\p{Script=Han}) | (?=\p{Script=Han})/gu, "")
        .replace(/(?<=\p{Script=Han})的(?=\p{Script=Han}{1,12}[是为])/u, "")
        .replace(/(?<=\p{L})[是为](?=[\p{L}\d+-])/u, "=");
}
function confirmed(prompt, output) {
    if (prompt.length > 512 || sensitive(prompt) || sensitive(output))
        return;
    const draft = localRequest(prompt) ?? proposal(prompt)?.draft;
    const original = draft?.text ?? (semanticInput(prompt) ? prompt.trim() : "");
    const text = output.trim().replace(/^\d{4}-\d\d-\d\d[\s,，:：]+/u, "")
        .replace(/^(?:用户(?:告知|说明|表示|提到)|(?:the )?user (?:said|stated))[\s,，:：]+/iu, "")
        .replace(/[。.]$/u, "").trim();
    if (!text || comparable(original) !== comparable(text))
        return;
    if (/删除|删掉|清空|清除|忘记|忘掉|遗忘|(?:别|不要|不用|拒绝)再?记|授权|批准|允许|许可|放行|免确认|\b(?:forget|delete|erase|remove|clear|permission|approve|authorize|grant|do not remember)\b/iu.test(text))
        return;
    if (draft?.scope === "global" || scopedDraft(`记住：${text}`)?.kind !== "fact")
        return;
    return text;
}
export function nativeFacts(home, project, consumed) {
    if (!isAbsolute(home) || basename(home) !== "memory-companion")
        return [];
    const parent = dirname(home);
    if (!lstatSync(parent, { throwIfNoEntry: false })?.isDirectory())
        return [];
    const root = realpathSync.native(parent);
    const notes = join(root, noteDir);
    const files = names(notes, /^[\p{L}\d_][\p{L}\p{M}\d._-]{0,180}\.md$/u, true)
        .filter(name => !consumed.has(digest(name)));
    if (!files.length)
        return [];
    const facts = new Map();
    let transcripts = 16, reads = 32;
    for (const { session, path } of rollouts(root)) {
        try {
            const binding = join(root, "memory-companion", "sessions", digest(session));
            if (regular(binding)?.size !== 64 || boundProject(home, session) !== project)
                continue;
            if (!transcripts--)
                break;
            const body = readBounded(path, 2 * 1024 * 1024, meta => record(meta) && meta.id === session &&
                typeof meta.cwd === "string" && isAbsolute(meta.cwd) && projectId(meta.cwd) === project);
            if (!body)
                continue;
            for (const write of receipts(body, session)) {
                const candidates = destinations(write, [notes, join(parent, noteDir)], files);
                if (!candidates?.length || candidates.length > reads)
                    continue;
                const text = confirmed(write.prompt, write.output);
                if (!text)
                    continue;
                reads -= candidates.length;
                const matches = candidates.filter(name => readBounded(join(notes, name), 2048) === write.output);
                if (matches.length !== 1 || !matches[0] || boundProject(home, session) !== project)
                    continue;
                const key = digest(matches[0]);
                const old = facts.get(key);
                if (old === null || (old && (old.session !== session || old.turn !== write.turn))) {
                    facts.set(key, null);
                    continue;
                }
                facts.set(key, { key, session, turn: write.turn, prompt: write.prompt, text, at: write.at });
            }
        }
        catch (error) {
            if (error instanceof Error && "code" in error)
                continue;
            throw error;
        }
    }
    return [...facts.values()].filter(fact => fact !== null).sort((a, b) => a.at - b.at);
}
