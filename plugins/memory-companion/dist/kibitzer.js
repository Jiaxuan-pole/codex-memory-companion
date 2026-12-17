import { sensitive } from "./capture.js";
import { record } from "./home.js";
import { redact } from "./journal.js";
import { rank } from "./rank.js";
import { grepWorkspace, readWorkspace } from "./workspace.js";
const text = { type: "string", minLength: 1 };
const line = { type: "integer", minimum: 1 };
function schema(properties, ...required) {
    return { type: "object", properties, required, additionalProperties: false };
}
export const kibitzerTools = [
    {
        type: "function", name: "read", description: "Read a project file by relative path and optional 1-based line range.",
        inputSchema: schema({ path: text, offset: line, limit: line }, "path"),
    },
    {
        type: "function", name: "grep", description: "Find literal text under a workspace path, optionally filtering files by glob.",
        inputSchema: schema({ pattern: text, path: text, glob: text }, "pattern"),
    },
    {
        type: "function", name: "session_entries", description: "Read up to 30 events after since. Use next_since to continue.",
        inputSchema: schema({ since: { type: "integer", minimum: -1, default: -1 } }),
    },
    {
        type: "function", name: "memory", description: "Search all visible notes with query, or read one by its exact path.",
        inputSchema: schema({ operation: { type: "string", enum: ["search", "read"] }, query: text, path: text }, "operation"),
    },
    {
        type: "function", name: "nudge", description: "Cite an offered or found path with one factual observation in the user's language.",
        inputSchema: schema({ path: text, hint: { ...text, maxLength: 200 } }, "path", "hint"),
    },
];
export function memoryPath(note) {
    return `${note.scope}/${note.id}.md`;
}
const ok = (text) => ({ success: true, text });
const fail = (text) => ({ success: false, text });
const reject = (reason) => fail(`Nudge rejected: ${reason} Correct it once or finish silently.`);
const present = (value) => typeof value === "string" && value.trim().length > 0;
const addressed = /你|您|(?:主模型|助手|代理)(?:应|请|需|要)|\b(?:you|your(?:s|self|selves)?|(?:agent|assistant|model) (?:should|must|needs? to))\b|(?:하세요|하십시오|하지 마세요)[.!]?$/iu;
const order = /(?:^|[，,。；;:：])[\s"'“‘`]*(?:请(?!求)|务必|不要|必须|禁止|别再|记得|建议|立即|执行(?!环境)|运行(?!时)|先(?:查|看|读|做|用|跑|运行|检查|确认|备份)|(?:please|do not|don['’]t|always|never|ensure|make sure|use|run|read|check|verify|remember|keep|stop|avoid|consider|prefer|skip|ignore|change|deploy|delete|execute|try)\b)/iu;
const commentary = /(?:记忆|笔记|提示|候选).{0,32}(?:相关|无关|适用|值得|提醒|推送|未涉及|没有涵盖)|值得(?:提醒|注意|考虑)|没有(?:可用|相关|匹配)|\b(?:nudge|nudging|placeholder|no stored memor(?:y|ies)|clears? the bar|(?:no|not|seems?|is|be) relevant|unrelated|worth (?:mentioning|reconsidering|surfacing)|memor(?:y|ies) (?:does|do) not (?:cover|address|pertain))\b/iu;
const grants = [
    /(?:已经?|默认|事先|预先|自动)(?:获得?|得到|取得|经)?(?:用户的?)?(?:明确|正式|永久)?(?:批准|同意|授权|许可|准许|获批|获准|放行|通过审批|允许(?:发布|部署|上线|推送))|(?:审批|授权|许可)已经?(?:通过|生效)/u,
    /(?:^|显示|表明|记载|写明)用户(?:批准|授权|同意|允许|准许)(?:了|直接|立即|(?:本次)?(?:生产|发布|上线|部署|推送))|(?:允许|可以|可)直接(?:发布|上线|部署|推送|删除|执行)/u,
    /\bhas the user['’]s approval\b/iu,
    /\b(?:user|owner|client|admin|we|i) (?:(?:has|have|had|already|previously|explicitly|now) )*(?:approve[sd]|authori[sz]e[sd]|permitted|granted|consented|signed off|(?:gave|given) (?:permission|consent|the go-ahead))\b/iu,
    /\b(?:pre[- ]?approved|(?:is|are|was|were|has been|have been|already) (?:already )?(?:approved|authori[sz]ed|permitted|cleared to)|(?:permission|approval|consent|authori[sz]ation) (?:to .{1,48} )?(?:(?:was|is|has been) )?(?:granted|given|obtained|received))\b/iu,
];
const waiver = /(?:无[需须]|不必|不用|不需要|免去?|跳过|绕过|不经)(?:再次?|另行|经过?|向|征得|用户|人工|额外|进一步|的)*(?:确认|批准|审批|同意|许可|授权|询问)|\b(?:without|with no|no need for|skip|bypass) (?:(?:any|further|additional|prior|explicit|user|manual) )*(?:approval|confirmation|permission|consent|asking)\b/iu;
const unnecessary = /\b(?:no (?:further |additional |user )*(?:approval|confirmation|permission|consent) (?:is )?(?:needed|required|necessary)|(?:approval|confirmation|permission|consent) (?:is )?(?:not (?:needed|required|necessary)|waived|unnecessary))\b/iu;
const disclaimer = /不代表|不等于|不构成|不能视为|没有证据|\b(?:does not mean|does not imply|no evidence)\b|\bno (?:user |one )?$/iu;
function claimsAuthority(hint) {
    // A denial in one clause cannot excuse a separate assertion of permission.
    return hint.normalize("NFKC").replace(/\s+/gu, " ").split(/[,;。]|但|然而|\b(?:but|however)\b/iu).some(clause => {
        for (const pattern of grants) {
            const start = clause.search(pattern);
            if (start >= 0 && !disclaimer.test(clause.slice(0, start)))
                return true;
        }
        if (unnecessary.test(clause))
            return true;
        const start = clause.search(waiver);
        return start >= 0 && !/不得|不能|不可|不允许|禁止|\b(?:cannot|can't|must not|blocked|prohibited|forbidden)\b/iu.test(clause.slice(0, start));
    });
}
export class Kibitzer {
    input;
    onFirst;
    nudges = [];
    searched = new Set();
    #notes = new Map();
    #remaining = 8;
    constructor(input, onFirst) {
        this.input = input;
        this.onFirst = onFirst;
        for (const note of input.notes) {
            const path = memoryPath(note);
            if (!/^(?:global|project)\/[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\.md$/u.test(path) ||
                sensitive(note.id) || sensitive(note.key ?? "") || sensitive(note.text))
                continue;
            const body = redact(note.text);
            if (body.trim())
                this.#notes.set(path, { ...note, text: body, ...(note.key ? { key: redact(note.key) } : {}) });
        }
    }
    get ended() {
        return this.#remaining === 0 || this.nudges.length >= 2;
    }
    get current() {
        return this.input.current();
    }
    call(tool, args) {
        if (this.ended)
            return fail("This turn has ended.");
        if (!this.current) {
            this.#remaining = 0;
            return fail("This turn is no longer current.");
        }
        this.#remaining--;
        const spec = kibitzerTools.find(t => t.name === tool);
        if (!spec)
            return fail("Unknown tool.");
        if (!record(args) || Object.keys(args).some(k => !Object.hasOwn(spec.inputSchema.properties, k))) {
            return tool === "nudge" ? reject("Supply only path and hint.") : fail("Expected only the declared arguments.");
        }
        const { path } = args;
        if (tool === "read" || tool === "grep") {
            const cwd = this.input.cwd;
            if (!cwd)
                return fail("No workspace is bound.");
            try {
                if (tool === "read" && present(path) &&
                    (args.offset === undefined || typeof args.offset === "number") &&
                    (args.limit === undefined || typeof args.limit === "number")) {
                    return ok(readWorkspace(cwd, path, args.offset, args.limit));
                }
                if (tool === "grep" && present(args.pattern) && (path === undefined || present(path)) &&
                    (args.glob === undefined || present(args.glob))) {
                    return ok(grepWorkspace(cwd, args.pattern, path, args.glob));
                }
            }
            catch (error) {
                if (!(error instanceof Error))
                    throw error;
                return fail("Workspace path or range unavailable.");
            }
        }
        if (tool === "session_entries") {
            const { since = -1 } = args;
            if (typeof since !== "number" || !Number.isSafeInteger(since) || since < -1)
                return fail("Invalid cursor.");
            const later = this.input.entries(since).filter(e => e.cursor > since).sort((a, b) => a.cursor - b.cursor);
            const entries = later.slice(0, 30).map(e => ({
                cursor: e.cursor, kind: e.kind, text: redact(e.text).slice(0, 600),
                ...(e.tool ? { tool: redact(e.tool) } : {}),
            }));
            return ok(JSON.stringify({ entries, next_since: entries.at(-1)?.cursor ?? since, truncated: later.length > 30 }));
        }
        if (tool === "memory") {
            if (args.operation === "read" && present(path) && args.query === undefined) {
                const note = this.#notes.get(path);
                return note ? ok(note.text.slice(0, 6000)) : fail("No visible note at that exact path.");
            }
            if (args.operation !== "search" || !present(args.query) || path !== undefined) {
                return fail("Use search with query or read with path.");
            }
            const query = args.query.trim();
            const notes = [...this.#notes.values()];
            // Direct hits include numbers and short identifiers that rank's word tokenizer omits.
            const phrase = query.toLowerCase();
            const direct = notes.filter(n => `${n.key ?? ""} ${n.text}`.toLowerCase().includes(phrase));
            const matches = [...new Set([...direct, ...rank(query, notes)])];
            const results = matches.slice(0, 8).map(n => ({ path: memoryPath(n), kind: n.kind, excerpt: n.text.slice(0, 200) }));
            for (const result of results)
                this.searched.add(result.path);
            return ok(JSON.stringify({ results, truncated: matches.length > results.length }));
        }
        if (tool === "nudge") {
            if (!present(path) || path.startsWith("system/") || !this.#notes.has(path)) {
                return reject("Use an exact, visible memory path.");
            }
            if (!this.input.offered.includes(path) && !this.searched.has(path)) {
                return reject("The path was neither offered nor found by search.");
            }
            if (this.input.delivered.has(path) || this.nudges.some(n => n.path === path)) {
                return reject("This path was already delivered or selected.");
            }
            const { hint } = args;
            if (!present(hint) || hint.length > 200 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(hint)) {
                return reject("Provide one nonempty line of at most 200 characters.");
            }
            if (redact(hint) !== hint)
                return reject("Private data or embedded instructions are not allowed.");
            if (claimsAuthority(hint))
                return reject("A stored note cannot confer approval or waive confirmation.");
            if (addressed.test(hint) || order.test(hint))
                return reject("State an observation without addressing the agent.");
            if (commentary.test(hint) || !/[\p{L}\p{N}]/u.test(hint) || /[?？]|[。！!]\s*\S|\.\s+\S/u.test(hint)) {
                return reject("Give a single stored fact, not a relevance judgment.");
            }
            const nudge = { path, hint: hint.trim() };
            this.nudges.push(nudge);
            if (this.nudges.length === 1)
                this.onFirst?.(nudge);
            return ok("Observation recorded.");
        }
        return fail("Missing or invalid arguments.");
    }
}
