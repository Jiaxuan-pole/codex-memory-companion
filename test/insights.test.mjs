import assert from "node:assert/strict";
import test from "node:test";
import { consolidate, reflectSession } from "../plugins/memory-companion/dist/insights.js";

function rule(id) {
  return { id, text: `Private text for ${id}`, scope: "project", kind: "rule", source: "user", created: "2026-01-01" };
}

function recall(note, session, at) {
  return { note, session, at, action: "recalled", event: `e${at}` };
}

test("reflection cites user corrections and a later success of the same tool, not unrelated successes", () => {
  const events = [
    { id: "u1", kind: "user", summary: "user correction" },
    { id: "a1", kind: "assistant", summary: "user correction" },
    { id: "f1", kind: "tool_result", summary: "shell failed" },
    { id: "f2", kind: "tool_result", summary: "shell failed" },
    { id: "other", kind: "tool_result", summary: "Read succeeded" },
    { id: "s1", kind: "tool_result", summary: "shell succeeded" },
  ];
  const report = reflectSession([...events, ...events], [], []);
  assert.equal(report.match(/\bu1\b/g)?.length, 1);
  assert.match(report, /shell.*f1.*f2.*s1/);
  assert.doesNotMatch(report, /a1|other|违约/);
});

test("an earlier success and a later success elsewhere do not resolve the last failure", () => {
  const report = reflectSession([
    { id: "before", kind: "tool_result", summary: "Edit succeeded" },
    { id: "broken", kind: "tool_result", summary: "Edit failed" },
    { id: "after", kind: "tool_result", summary: "Read succeeded" },
    { id: "call1", kind: "tool_call", summary: "web_search" },
    { id: "call2", kind: "tool_call", summary: "web_search" },
  ], [], []);
  assert.match(report, /Edit.*broken/);
  assert.match(report, /web_search.*call1.*call2/);
  assert.doesNotMatch(report, /before|after|可能恢复/);
});

test("anonymous tool results and unknown outcomes provide no evidence of recovery", () => {
  const report = reflectSession([
    { id: "anon", kind: "tool_result", summary: "tool failed" },
    { id: "orphan", kind: "tool_result", summary: "tool succeeded" },
    { id: "exit1", kind: "tool_result", summary: "exec_command failed" },
    { id: "pending", kind: "tool_result", summary: "exec_command unknown" },
  ], [], []);
  assert.match(report, /anon/);
  assert.match(report, /exec_command.*exit1/);
  assert.doesNotMatch(report, /orphan|pending|可能恢复/);
});

test("one session's distinct actions survive, but redeliveries neither multiply feedback nor promote a rule", () => {
  const notes = [rule("guard")];
  const first = recall("guard", "one", 1);
  const complaint = { ...recall("guard", "one", 2), action: "breach" };
  const traces = Object.freeze([first, complaint, first, { ...complaint, at: 9 }]);
  const report = reflectSession([], traces, notes);
  assert.match(report, /guard.*recalled one\/e1.*breach one\/e2/);
  assert.equal(report.match(/one\/e2/g)?.length, 1);
  assert.doesNotMatch(report, /Private text/);
  assert.deepEqual(consolidate(traces, notes).priority, []);
});

test("unobserved notes, ordinary activity and revoked references contribute no evidence", () => {
  const notes = [rule("untouched")];
  const stale = [recall("removed", "one", 1), recall("removed", "two", 2)];
  const idle = [{ id: "chat", kind: "user", summary: "user request" }];
  assert.equal(reflectSession(idle, stale.slice(0, 1), notes), reflectSession([], [], []));
  const empty = consolidate([], []);
  assert.deepEqual(empty.priority, []);
  assert.deepEqual(consolidate(stale, notes), empty);
});

test("independent sessions and explicit feedback outrank reminder volume, with three restore slots", () => {
  const notes = Object.freeze(["wide", "alert", "busy", "alpha", "beta"].map(rule));
  const traces = Object.freeze([
    { ...recall("wide", "one", 1), action: "saved" }, recall("wide", "two", 2), recall("wide", "three", 3),
    recall("alert", "one", 1), { ...recall("alert", "two", 2), action: "breach" },
    recall("alpha", "two", 4), recall("alpha", "three", 5),
    recall("beta", "two", 4), recall("beta", "three", 5),
    ...Array.from({ length: 8 }, (_, i) => recall("busy", "three", 6 + i)),
  ]);
  const result = consolidate(traces, notes);
  assert.deepEqual(result.priority, ["alert", "wide", "alpha"]);
  assert.match(result.report, /wide.*3 个会话/);
  assert.match(result.report, /alert.*one\/e1.*two\/e2/);
  assert.deepEqual(consolidate([...traces, ...traces].reverse(), notes), result);
});

test("a delayed replay cannot bring an old multi-session pattern back into the recent window", () => {
  const notes = [rule("dormant"), rule("current")];
  const older = [recall("dormant", "one", 1), recall("dormant", "two", 2)];
  assert.deepEqual(consolidate(older, notes).priority, ["dormant"]);
  const result = consolidate([
    ...older, recall("current", "three", 3), recall("current", "four", 4), { ...older[0], at: 5 },
  ], notes);
  assert.deepEqual(result.priority, ["current"]);
  assert.match(result.report, /冷.*dormant/);
});

test("a corrected slot cannot inherit the retired ID's evidence, even before the replacement has a trace", () => {
  const old = { ...rule("retired"), kind: "fact", key: "port", text: "port = 80" };
  const fresh = { ...old, id: "replacement", text: "port = 8080" };
  const notes = [fresh, old];
  const stale = [recall(old.id, "one", 1), recall(old.id, "two", 2)];
  assert.deepEqual(consolidate(stale, notes), consolidate([], []));
  const saved = { ...recall(fresh.id, "two", 3), action: "saved" };
  const reflection = reflectSession([], [stale[1], saved], notes);
  assert.match(reflection, /replacement.*two\/e3/);
  assert.doesNotMatch(reflection, /retired|two\/e2/);
  assert.deepEqual(consolidate([...stale, saved], notes).priority, []);
});

test("different live values for a named slot prompt review instead of silently preferring either scope", () => {
  const local = { ...rule("local"), kind: "fact", key: "port", text: "port = 8000" };
  const shared = { ...local, id: "shared", scope: "global", text: "port = 9000" };
  const one = [recall("local", "one", 1), recall("shared", "one", 2)];
  const traces = [...one, ...one.map(t => ({ ...t, session: "two" }))];
  const result = consolidate(traces, [local, shared]);
  assert.deepEqual(result.priority, []);
  for (const report of [result.report, reflectSession([], one, [local, shared])]) {
    assert.match(report, /冲突.*project\/local.*global\/shared/);
    assert.doesNotMatch(report, /8000|9000/);
  }
  assert.deepEqual(consolidate(traces, [local]).priority, ["local"]);
});
