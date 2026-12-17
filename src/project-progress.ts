import { advisorRoute } from "./advisor.js";
import { sourceEvent } from "./agreements.js";
import { queryBridge } from "./bridge.js";
import { sensitive } from "./capture.js";
import { finalReport } from "./project-events.js";
import { declinesMemory } from "./semantic.js";
import type { Store } from "./store.js";

interface ProgressEvent {
  project: string;
  session: string;
  turn: string;
  name: string;
  prompt: string;
  transcript?: string;
  source: string;
}

export async function projectProgress(store: Store, event: ProgressEvent, raw: Record<string, unknown>) {
  if (process.env.COMPANION_PROJECT_FACTS === "off") return;
  const route = advisorRoute(process.env);
  if (route.mode !== "codex") return;
  const { project, session, name, prompt } = event;
  const turn = typeof raw.turn_id === "string" && raw.turn_id ? raw.turn_id : event.turn;
  if (name === "UserPromptSubmit") {
    if (sensitive(prompt) || declinesMemory(prompt)) return;
    store.projects.begin({ project, session, turn, prompt, cursor: -1,
      ...(event.transcript ? { transcript: event.transcript } : {}) });
    return;
  }
  if (name === "SessionStart") {
    if (event.source === "clear" || !store.projects.pending()) return;
    await queryBridge(store.home, { project, session, model: route.model, event: "project",
      notes: [], capture: false, query: "" });
    return;
  }
  if (name !== "Stop" || !turn || raw.stop_hook_active === true) return;
  if (raw.turn_id && sourceEvent({ turn_id: raw.turn_id }, "") !== event.turn) return;
  const lastMessage = typeof raw.last_assistant_message === "string"
    ? finalReport(raw.last_assistant_message, { project, session, turn, cursor: -1 }) : "";
  const bounded = lastMessage.length <= 12_000 ? lastMessage : lastMessage.slice(0,
    Math.max(lastMessage.lastIndexOf("\n", 12_000), lastMessage.lastIndexOf("。", 11_999) + 1));
  const job = { project, session, turn, cursor: -1, lastMessage: bounded,
    ...(event.transcript ? { transcript: event.transcript } : {}) };
  if (!store.projects.settle(job)) return;
  const deadline = performance.now() + 2500;
  const ack = await queryBridge(store.home, { project, session, model: route.model, turn,
    event: "project", query: bounded, notes: [], capture: false });
  if (!ack) {
    console.error("记忆秘书：项目提取未收到受理回执；只有持久会话可恢复。");
    return;
  }
  // Windows exec can terminate the MCP job as soon as Stop returns, before
  // the worker gets its normal shutdown grace. Keep that window inside Stop.
  if (process.platform === "win32") await store.projects.waitForTurn(job, deadline);
}
