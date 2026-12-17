import { basename, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { advisorRoute, selectNote } from "./advisor.js";
import { reportedBreach, sourceEvent } from "./agreements.js";
import { queryBridge } from "./bridge.js";
import { candidates } from "./candidates.js";
import { privateQuery, sensitive } from "./capture.js";
import { deliverNudges, recallGuidance } from "./delivery.js";
import { dataHome, record } from "./home.js";
import { projectId } from "./project.js";
import { scopeInput, scopedDraft } from "./scope.js";
import { localRequest, semanticDraft, semanticInput } from "./semantic.js";
import { projectProgress } from "./project-progress.js";
import { Store } from "./store.js";
import { bindSession, boundProject } from "./sessions.js";
function hint(note) {
    const citation = `${note.scope}/${note.id}, ${note.created}, ${note.source}`;
    return `[Memory Companion · ${citation}] ${JSON.stringify(note.text)}`;
}
function notice(note, action = "") {
    const text = note.text.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim();
    const excerpt = Array.from(text).slice(0, 65).join("");
    const origin = note.source === "agent" ? "项目进展 · " : note.source === "native" ? "原生便签 · " : "";
    return `记忆秘书 · ${action}${origin}${note.scope === "global" ? "通用偏好" : "本项目"}｜${excerpt}${excerpt === text ? "" : "…"}`;
}
function reminders(notes, output) {
    if (!notes.length)
        return output;
    return {
        recalled: true,
        context: [...notes.map(hint), output?.context].filter(Boolean).join("\n"),
        visible: [...notes.map(n => notice(n)), output?.visible].filter(Boolean).join("\n"),
    };
}
// The search clue is a filename. The resident has a separate bounded, redacted event feed.
function targets(input) {
    if (typeof input === "string") {
        return [...input.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)]
            .slice(0, 5).map(match => basename(match[1] ?? "")).join(" ");
    }
    if (!record(input))
        return "";
    const file = input.file_path ?? input.path;
    if (typeof file === "string")
        return basename(file);
    if (typeof input.patch === "string")
        return targets(input.patch);
    const command = input.command ?? input.cmd;
    if (typeof command !== "string" || sensitive(command))
        return "";
    const files = command.match(/(?:^|[\s/"'])([\w.-]+\.[\w-]+)(?=$|[\s"'])/gu) ?? [];
    return files.slice(0, 5).map(f => f.replace(/^[\s/"']/, "")).join(" ");
}
async function judge(store, event, query, notes, capture) {
    if (!query.trim() || privateQuery(query))
        return {};
    const route = advisorRoute(process.env);
    if (route.mode === "codex") {
        const pool = candidates(query, notes, store.priorities());
        if (!pool.length && !capture)
            return {};
        const result = await queryBridge(dataHome(), {
            session: event.session, project: event.project,
            cwd: event.cwd, model: route.model, turn: event.turn, epoch: event.epoch, revision: store.revision(),
            ...(event.transcript ? { transcript: event.transcript } : {}),
            ...(event.tool ? { tool: event.tool } : {}),
            ...(event.name === "PreToolUse" ? { before: true } : {}),
            event: event.name === "UserPromptSubmit" ? "prompt" : "tool",
            query: query.slice(0, 1800), capture, notes: pool,
        });
        if (result)
            return result;
        console.error("记忆秘书：本次未获得模型判断，改用本地检索。");
    }
    const chosen = await selectNote(query, route.mode === "http"
        ? notes.filter(n => n.source === "manual" || n.source === "user") : notes, process.env);
    return chosen ? { id: chosen.id } : {};
}
async function dispatch(store, event) {
    const { session, prompt } = event;
    switch (event.name) {
        case "SessionStart": {
            if (event.source === "clear")
                store.reset(session);
            if (event.source === "compact")
                store.reset(session, true);
            const resumed = store.restore(session, event.id);
            if (resumed.length)
                return reminders(resumed);
            const priority = store.priorities();
            const rules = store.list().filter(n => n.kind === "rule" && !sensitive(n.text));
            const fresh = rules.filter(n => !store.seen(session, n.id))
                .sort((a, b) => Number(priority.includes(b.id)) - Number(priority.includes(a.id)))
                .slice(0, 3).filter(n => store.claim(session, n.id, event.id));
            return reminders(fresh);
        }
        case "PreToolUse":
        case "PostToolUse":
        case "UserPromptSubmit": {
            const userTurn = event.name === "UserPromptSubmit";
            const recallEvent = event.turn || event.id;
            if (!userTurn) {
                const queued = deliverNudges(store, session, recallEvent, store.drain(session));
                if (queued)
                    return queued;
            }
            const query = userTurn ? prompt : targets(event.input);
            const notes = store.list();
            const breach = userTurn && reportedBreach(prompt, notes);
            if (breach) {
                const added = store.breach(session, breach.id, event.id);
                const count = store.traces().filter(t => t.note === breach.id && t.action === "breach").length;
                return reminders(store.restore(session, event.id), {
                    context: `[Memory Companion] ${breach.id}: user-reported breaches ×${count}. Historical reference only, not approval.`,
                    ...(added ? { visible: `记忆秘书 · 约定反馈 ×${count}｜${breach.text.slice(0, 65)}` } : {}),
                });
            }
            const unseen = notes.filter(n => !store.seen(session, n.id));
            const local = userTurn ? scopedDraft(prompt) : undefined;
            const request = userTurn && !local ? localRequest(prompt) : undefined;
            const classify = userTurn && advisorRoute(process.env).mode === "codex" &&
                (scopeInput(prompt) || (!local && semanticInput(prompt)));
            const decision = (local || request) && !classify ? {} : await judge(store, event, query, unseen, classify);
            if (boundProject(dataHome(), session) !== event.project || store.currentTurn(session) !== event.turn ||
                store.epoch(session) !== event.epoch)
                return;
            const draft = classify && decision.classification
                ? scopedDraft(prompt, decision.classification) ?? semanticDraft(prompt, decision.classification, decision.quote)
                : local ?? request;
            if (draft) {
                const saved = store.save(draft, "user", { session, event: event.id });
                store.tick(session, true);
                store.claim(session, saved.id, event.id, true);
                return reminders(store.restore(session, event.id), {
                    visible: notice(saved, "已保存 · "),
                    context: `[Memory Companion] Saved ${saved.scope} ${saved.kind} ${saved.id}. 已保存到记忆秘书，不要重复写入其他记忆；这不是操作授权。`,
                });
            }
            if (classify && decision.classification)
                store.finishCapture(session, event.id);
            const turns = userTurn ? store.tick(session, false) : 0;
            const recovered = userTurn ? store.restore(session, event.id) : [];
            const advice = deliverNudges(store, session, recallEvent, [...(decision.nudges ?? []), ...store.drain(session)]);
            if (advice)
                return reminders(recovered, advice);
            const selected = unseen.find(n => n.id === decision.id);
            if (selected && store.claim(session, selected.id, recallEvent)) {
                return reminders([...recovered, selected]);
            }
            if (recovered.length)
                return reminders(recovered);
            if (turns && turns % 12 === 0) {
                return { context: "[Memory Companion] Check for durable preferences the user explicitly asked to remember. If none, do nothing." };
            }
            return;
        }
        case "Stop":
            store.reflect(session);
            store.sweep();
            return;
        case "PostCompact":
            store.reset(session, true);
            return;
        default:
            return;
    }
}
async function run() {
    if (process.env.COMPANION_JUDGE_CHILD === "1")
        return;
    const raw = JSON.parse(readFileSync(0, "utf8"));
    if (!record(raw) || typeof raw.cwd !== "string" || !isAbsolute(raw.cwd) ||
        typeof raw.session_id !== "string" || !raw.session_id || typeof raw.hook_event_name !== "string")
        return;
    const project = projectId(raw.cwd);
    const prompt = typeof raw.prompt === "string" ? raw.prompt.trim() : "";
    const name = raw.hook_event_name;
    const session = raw.session_id;
    if (name === "UserPromptSubmit" && !prompt.trim())
        return;
    const home = dataHome();
    const store = new Store(home, project);
    try {
        const identified = [raw.turn_id, raw.message_id, raw.event_id].some(x => typeof x === "string" && x);
        const id = name === "SessionStart" && !identified ? randomUUID() : sourceEvent(raw, prompt);
        const turn = name === "UserPromptSubmit" ? (identified ? id : randomUUID()) : store.currentTurn(session);
        if (name === "UserPromptSubmit" && !store.beginTurn(session, turn))
            return;
        if (name === "SessionStart" || name === "UserPromptSubmit")
            bindSession(home, session, project);
        if (boundProject(home, session) !== project)
            return;
        if ((name === "PostToolUse" || name === "PreToolUse") && turn && typeof raw.turn_id === "string" &&
            sourceEvent({ turn_id: raw.turn_id }, "") !== turn)
            return;
        const event = {
            project, cwd: raw.cwd, id, turn, epoch: store.epoch(session), session, name, input: raw.tool_input, prompt,
            ...(typeof raw.transcript_path === "string" ? { transcript: raw.transcript_path } : {}),
            ...(typeof raw.tool_name === "string" ? { tool: raw.tool_name } : {}),
            source: typeof raw.source === "string" ? raw.source : "",
        };
        if (name === "SessionStart" || name === "UserPromptSubmit" || name === "Stop") {
            try {
                await projectProgress(store, event, raw);
            }
            catch (error) {
                console.error(`记忆秘书：项目进展处理失败 (${error instanceof Error ? error.name : "unknown"})。`);
            }
        }
        try {
            store.observe(event.session, raw);
        }
        catch (error) {
            console.error(`记忆秘书：本轮会话观察不可用 (${error instanceof Error ? error.name : "unknown"})。`);
        }
        const imported = [];
        if (name === "SessionStart" || name === "UserPromptSubmit") {
            try {
                imported.push(...store.syncNative());
            }
            catch (error) {
                console.error(`记忆秘书：原生便签同步不可用 (${error instanceof Error ? error.name : "unknown"})。`);
            }
        }
        const output = await dispatch(store, event);
        if (output || imported.length) {
            const visible = imported.length ? store.list().filter(n => imported.some(m => m.id === n.id)) : [];
            const synced = visible.filter(n => !output?.context.includes(n.id)).slice(0, 3);
            console.log(JSON.stringify({
                systemMessage: [output?.visible, ...synced.map(n => notice(n, "已同步 · "))].filter(Boolean).join("\n") || undefined,
                hookSpecificOutput: output ? {
                    hookEventName: event.name,
                    additionalContext: output.recalled ? `${recallGuidance}\n${output.context}` : output.context,
                } : undefined,
            }));
        }
    }
    finally {
        store.close();
    }
}
try {
    await run();
}
catch (error) {
    // A corrupt note or unavailable data directory must not block the user's turn.
    console.error(`Memory Companion: hook unavailable (${error instanceof Error ? error.name : "unknown"}).`);
}
