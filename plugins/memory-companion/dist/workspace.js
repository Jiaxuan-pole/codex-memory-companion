import { isUtf8 } from "node:buffer";
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, parse, posix, resolve } from "node:path";
import { sensitive } from "./capture.js";
import { redact } from "./journal.js";
const source = /\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|swift|cs|cpp|c|hpp|h|php|vue|svelte|css|html|sql|mdx?|rst|adoc|txt)$/i;
const markers = [".git", ".hg", ".svn", "package.json", "go.mod", "Cargo.toml", "pyproject.toml", "pom.xml",
    "build.gradle", "build.gradle.kts", "composer.json", "Gemfile", "deno.json", "deno.jsonc"];
const ignored = /^(?:node_modules|vendor|dist|out|build|coverage|target|__pycache__|venv|logs?|cache|tmp|artifacts)$/i;
const restricted = /secret|credent|passwd|password|passphrase|cookie|token|private|keychain|api[-_ ]?key|id_(?:rsa|dsa|ecdsa|ed25519)|密钥|密码|凭据|(?:^|[. _-])(?:auth|env|keys?|ssh|vault|sessions?|transcripts?|creds|pem|backups?|dumps?|generated|gen|min|bundle|pb)(?:[. _-]|$)/iu;
const maxBytes = 64 * 1024 * 1024;
const flags = process.platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const unavailable = () => new Error("Workspace path unavailable");
function allowed(part) {
    const name = part.normalize("NFKC");
    return /^[\p{L}\p{N}_][\p{L}\p{N}\p{M} ._+-]*$/u.test(name) && !/[. ]$/u.test(name) &&
        !ignored.test(name) && !restricted.test(name) && !sensitive(name);
}
function canonical(path) {
    const actual = realpathSync.native(path);
    return actual === path || (process.platform === "darwin" && actual.normalize("NFC") === path.normalize("NFC"));
}
// Check every ancestor, including for a direct path into a nested checkout.
function directory(path) {
    return lstatSync(path).isDirectory() && canonical(path) &&
        !markers.some(marker => lstatSync(join(path, marker), { throwIfNoEntry: false }));
}
function locate(cwd, path) {
    try {
        if (!isAbsolute(cwd) || !lstatSync(resolve(cwd)).isDirectory() || !path || path.length > 4096 || /^[\\/]/u.test(path))
            throw unavailable();
        const root = realpathSync.native(cwd);
        const parts = path.split(/[\\/]+/u).filter(p => p && p !== ".");
        if (root === parse(root).root || !parts.every(allowed))
            throw unavailable();
        let full = root;
        for (const [index, part] of parts.entries()) {
            full = join(full, part);
            if (index === parts.length - 1 && source.test(part) && lstatSync(full).isFile()) {
                return { root, relative: parts.join("/"), file: true };
            }
            if (!directory(full))
                throw unavailable();
        }
        return { root, relative: parts.join("/"), file: false };
    }
    catch {
        throw unavailable();
    }
}
function* walk(root, start, deadline) {
    const queue = [start];
    let remaining = 5000;
    for (const dir of queue) {
        if (!remaining || performance.now() >= deadline)
            return;
        const full = join(root, dir);
        try {
            if (dir && !directory(full))
                continue;
            const handle = opendirSync(full);
            try {
                while (remaining && performance.now() < deadline) {
                    const entry = handle.readSync();
                    if (!entry)
                        break;
                    remaining--;
                    if (!allowed(entry.name))
                        continue;
                    const relative = dir ? `${dir}/${entry.name}` : entry.name;
                    if (entry.isDirectory())
                        queue.push(relative);
                    if (entry.isFile() && source.test(entry.name))
                        yield relative;
                }
            }
            finally {
                handle.closeSync();
            }
        }
        catch {
            if (dir === start)
                throw unavailable();
        }
    }
}
const credential = /(?:pass(?:word|wd|phrase)|pwd|secret|token|credentials?|authorization|cookie|session[-_ ]?id|(?:api|access|secret|signing|private)[-_ ]?key|密码|口令|密钥|私钥|令牌|凭据|验证码)["'`]?(?:[ \t]*:[ \t]*string)?\s*(?::=?|[=：＝]|是|为|\bis\b)\s*/giu;
// A range can start inside a value. Refuse the file before either tool can
// select a line if the credential cannot be redacted one line at a time.
function multilineCredential(text) {
    if (/-----BEGIN\s+[A-Z0-9][A-Z0-9 \t-]*-----/iu.test(text) || /\b(?:bearer|basic)[ \t]*[\r\n]\s*\S/iu.test(text))
        return true;
    const newline = /[\r\n]/gu;
    let end = 0;
    for (const match of text.matchAll(credential)) {
        if (/[\r\n]/u.test(match[0]))
            return true;
        const start = match.index + match[0].length;
        if (start >= end) {
            newline.lastIndex = start;
            end = newline.exec(text)?.index ?? text.length;
            if (end === text.length)
                return false;
            if (/(?:[+\\({\[]|\?\?|\|\||&&)\s*$/u.test(text.slice(start, end)) ||
                /^\s*(?:\+|\?\?|\|\||&&)/u.test(text.slice(end)))
                return true;
        }
        const value = text.slice(start, end);
        if (/^(?:[|>({\[]|<<|\/\/|\/\*|#)/u.test(value))
            return true;
        const quote = /^(?:[rubf]{1,2})?("""|'''|`|"|')/iu.exec(value);
        if (!quote?.[1])
            continue;
        let index = quote[0].length;
        while (index < value.length && !value.startsWith(quote[1], index))
            index += value[index] === "\\" ? 2 : 1;
        if (index >= value.length)
            return true;
    }
    return false;
}
function load(path, budget) {
    const before = lstatSync(path, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > budget.bytes || !canonical(path))
        throw unavailable();
    const fd = openSync(path, flags);
    try {
        const file = fstatSync(fd, { bigint: true });
        if (!file.isFile() || file.nlink !== 1n || file.dev !== before.dev || file.ino !== before.ino ||
            file.size !== before.size || !canonical(path))
            throw unavailable();
        const bytes = Buffer.allocUnsafe(Number(file.size));
        budget.bytes -= bytes.length;
        if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length || bytes.includes(0) || !isUtf8(bytes))
            throw unavailable();
        const text = bytes.toString("utf8");
        if (/generated by|@generated|code generated|do not edit/i.test(text.slice(0, 512)) || multilineCredential(text))
            throw unavailable();
        return text;
    }
    finally {
        closeSync(fd);
    }
}
function* lines(text) {
    let start = 0;
    for (const end of text.matchAll(/\r\n?|\n/gu)) {
        yield text.slice(start, end.index);
        start = end.index + end[0].length;
    }
    if (start < text.length)
        yield text.slice(start);
}
export function readWorkspace(cwd, path, offset = 1, limit = 6000) {
    if (!Number.isSafeInteger(offset) || offset < 1 || !Number.isSafeInteger(limit) || limit < 1)
        throw new Error("Invalid line range");
    const { root, relative, file } = locate(cwd, path);
    if (!file)
        throw unavailable();
    let text;
    try {
        text = load(join(root, relative), { bytes: maxBytes });
    }
    catch {
        throw unavailable();
    }
    let output = "", line = 0;
    for (const raw of lines(text)) {
        if (++line < offset)
            continue;
        const prefix = `${output ? "\n" : ""}${relative}:${line}: `;
        const room = 6000 - output.length - prefix.length;
        if (room < 1)
            break;
        output += prefix + redact(raw).slice(0, room);
        if (output.length === 6000 || line - offset + 1 === limit)
            break;
    }
    return output;
}
export function grepWorkspace(cwd, pattern, path = ".", glob) {
    if (!pattern || /[\r\n]/u.test(pattern))
        throw new Error("Expected a single literal search string");
    const mask = glob?.replaceAll("\\", "/");
    if (mask && (mask.length > 256 || !/^[\p{L}\p{N}\p{M} ._+?*/-]+$/u.test(mask) ||
        mask.split("/").some(p => p === ".." || p.split("*").length > 3)))
        throw new Error("Invalid file glob");
    const deadline = performance.now() + 10000;
    const { root, relative, file } = locate(cwd, path);
    const budget = { bytes: maxBytes };
    const hits = [];
    for (const name of file ? [relative] : walk(root, relative, deadline)) {
        if (!budget.bytes || performance.now() >= deadline)
            break;
        if (mask) {
            const within = relative && !file ? name.slice(relative.length + 1) : name;
            if (!posix.matchesGlob(mask.includes("/") ? within : posix.basename(name), mask))
                continue;
        }
        let text;
        try {
            text = load(join(root, name), budget);
        }
        catch {
            if (file)
                throw unavailable();
            continue;
        }
        let number = 0;
        for (const raw of lines(text)) {
            if (performance.now() >= deadline)
                return hits.join("\n");
            number++;
            // Searching the redacted line prevents guesses about hidden values from producing hits.
            const line = redact(raw);
            const index = line.indexOf(pattern);
            if (index < 0)
                continue;
            const prefix = `${name}:${number}: `;
            const width = 200 - prefix.length;
            if (width < 1)
                continue;
            const start = Math.max(0, index - Math.max(0, width - pattern.length));
            hits.push(prefix + line.slice(start, start + width));
            if (hits.length === 40)
                return hits.join("\n");
        }
    }
    return hits.join("\n");
}
