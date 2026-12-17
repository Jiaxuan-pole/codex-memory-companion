import { isUtf8 } from "node:buffer";
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync, } from "node:fs";
import { isAbsolute, join, parse, resolve } from "node:path";
import { sensitive } from "./capture.js";
const source = /\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|swift|cs|cpp|c|hpp|h|php|vue|svelte|css|html|sql|mdx?|rst|adoc|txt)$/i;
const boundary = /^(?:\.git|\.hg|\.svn|package\.json|go\.mod|Cargo\.toml|pyproject\.toml|pom\.xml|build\.gradle(?:\.kts)?|composer\.json|Gemfile)$/i;
const ignored = /^(?:node_modules|vendor|dist|out|build|coverage|target|__pycache__|venv|logs?|cache|tmp|backups?)$/i;
const readFlags = process.platform === "win32" ? constants.O_RDONLY :
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const privateName = /secret|credent|passwd|password|passphrase|cookie|token|private|keychain|api[-_ ]?key|id_rsa|密钥|密码|凭据|(?:^|[. _-])(?:auth|env|keys?|ssh|vault|sessions?|transcripts?|creds)(?:[. _-]|$)/iu;
function canonical(path) {
    const real = realpathSync.native(path);
    return real === path || (process.platform === "darwin" && real.normalize("NFC") === path.normalize("NFC"));
}
// Only directory entries supply path components. Neither a query nor a note is a path to open.
function shortlist(root, query, hints) {
    const dirs = [""];
    const files = [];
    let remaining = 1024;
    directory: for (const dir of dirs) {
        const full = join(root, dir);
        const entries = [];
        try {
            if (!canonical(full))
                continue;
            const handle = opendirSync(full);
            try {
                for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
                    if (--remaining < 0)
                        break;
                    // A project marker may be the last entry: discard the whole subtree.
                    if (dir && boundary.test(entry.name))
                        continue directory;
                    const name = entry.name.normalize("NFKC");
                    if (/^[\p{L}\p{N}_][\p{L}\p{N}\p{M} ._+-]*$/u.test(name) &&
                        !privateName.test(name) && !sensitive(name))
                        entries.push(entry);
                }
            }
            finally {
                handle.closeSync();
            }
        }
        catch (error) {
            if (error instanceof Error && "code" in error)
                continue;
            throw error;
        }
        if (remaining < 0)
            break;
        for (const entry of entries) {
            const path = dir ? `${dir}/${entry.name}` : entry.name;
            if (path.length > 256)
                continue;
            if (entry.isDirectory() && !ignored.test(entry.name) && dirs.length < 40)
                dirs.push(path);
            if (!entry.isFile() || !source.test(entry.name))
                continue;
            const name = entry.name.normalize("NFC").toLowerCase();
            const position = query.indexOf(name);
            const score = position >= 0 ? 100 + 1 / (position + 1)
                : path.normalize("NFC").toLowerCase().split(/[^\p{L}\d]+/u).filter(word => word.length >= 3 && hints.has(word)).length;
            files.push({ path, score });
        }
    }
    return files.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, 32).map(f => f.path);
}
function readSource(path, buffer, remaining) {
    const before = lstatSync(path);
    if (!before.isFile() || before.nlink !== 1 || !before.size || before.size > Math.min(buffer.length, remaining))
        return 0;
    const fd = openSync(path, readFlags);
    try {
        const opened = fstatSync(fd);
        if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino ||
            opened.size !== before.size || !canonical(path))
            return 0;
        return readSync(fd, buffer, 0, opened.size, 0);
    }
    finally {
        closeSync(fd);
    }
}
function literal(text) {
    return text.normalize("NFKC").toLowerCase().replace(/["'`]/g, "").replace(/\s+/gu, " ")
        .replace(/ ?(?::=|:|=) ?/g, "=").trim();
}
function anchors(note) {
    const text = literal(note.text).replace(/[。.!！]+$/u, "");
    if (!/[a-z\p{Script=Han}]/u.test(text) || text.length < 4)
        return [];
    // An assignment needs the actual value, not just another occurrence of its key.
    if (text.includes("=") || note.key)
        return [text];
    const words = note.text.match(/[a-zA-Z][\w.-]*/g) ?? [];
    return [text, ...words.filter(w => w.length >= 5 && /[a-z][A-Z]|[._-]\w|^[A-Z]+$/.test(w)).map(literal)];
}
function contains(line, term) {
    for (let i = line.indexOf(term); i >= 0; i = line.indexOf(term, i + 1)) {
        const end = i + term.length;
        if (!/[\w-]/.test(line[i - 1] ?? "") && !/[\w-]/.test(line[end] ?? "") &&
            !(line[end] === "." && /\d/.test(line[end + 1] ?? "")))
            return true;
    }
    return false;
}
export function inspectProject(cwd, query, notes) {
    if (!isAbsolute(cwd) || !query.trim() || sensitive(query))
        return [];
    const candidates = new Map();
    const hints = new Set();
    for (const note of notes.slice(0, 8)) {
        if (!note.id.trim() || sensitive(note.id) || sensitive(note.key ?? "") || sensitive(note.text))
            continue;
        const terms = anchors(note);
        if (!terms.length)
            continue;
        candidates.set(note.id, terms);
        for (const word of `${note.key ?? ""} ${note.text}`.toLowerCase().split(/[^\p{L}\d]+/u))
            hints.add(word);
    }
    if (!candidates.size)
        return [];
    const normalized = query.normalize("NFC").toLowerCase();
    for (const word of normalized.split(/[^\p{L}\d]+/u))
        hints.add(word);
    const base = resolve(cwd);
    let root;
    try {
        if (!lstatSync(base).isDirectory())
            return [];
        root = realpathSync.native(base);
    }
    catch (error) {
        if (error instanceof Error && "code" in error)
            return [];
        throw error;
    }
    if (root === parse(root).root)
        return [];
    const paths = shortlist(root, normalized, hints);
    if (!paths.length)
        return [];
    const results = [];
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let remaining = 512 * 1024;
    for (const path of paths) {
        if (!remaining)
            break;
        let size;
        try {
            size = readSource(join(root, path), buffer, remaining);
        }
        catch (error) {
            if (error instanceof Error && "code" in error)
                continue;
            throw error;
        }
        if (!size)
            continue;
        remaining -= size;
        const bytes = buffer.subarray(0, size);
        if (bytes.includes(0) || !isUtf8(bytes))
            continue;
        const content = bytes.toString("utf8");
        if (sensitive(content))
            continue;
        let line = 0;
        for (const raw of content.split(/\r\n?|\n/)) {
            line++;
            if (raw.length < 4 || raw.length > 4096)
                continue;
            const value = literal(raw);
            const ids = [];
            for (const [id, terms] of candidates) {
                if (terms.some(term => contains(value, term)))
                    ids.push(id);
            }
            if (ids.length)
                results.push({ path, line, ids });
            if (results.length === 8)
                return results;
        }
    }
    return results;
}
