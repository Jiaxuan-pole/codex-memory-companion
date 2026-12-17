import assert from "node:assert/strict";
import test from "node:test";
import { renderEnvelope } from "../plugins/memory-companion/dist/envelope.js";

const note = { id: "a", text: "unrequested body", scope: "project", kind: "fact", source: "native", created: "2026-01-01" };
const input = {
  session: "fixture", cursor: 30, task: "working on reports", digest: "", rejected: [], delivered: [],
  events: [{ cursor: 31, kind: "prompt", text: "What changed?" }], candidates: [note],
};

test("seed carries source paths but leaves even short bodies behind the memory tool", () => {
  const candidates = [note, { ...note, scope: "global", id: "b", source: "user", key: "terse", text: "terse" }];
  const seed = renderEnvelope("seed", { ...input, candidates });
  assert.match(seed, /^<kibitzer-seed [^>]*max-items="2" tool-budget="8"/);
  assert.match(seed, /<summary>working on reports<\/summary>/);
  assert.match(seed, /<candidate path="project\/a.md"[^>]*source="native"/);
  assert.match(seed, /<candidate path="global\/b.md"[^>]*source="user"/);
  assert.doesNotMatch(seed, /unrequested body|terse/);
  assert.doesNotMatch(renderEnvelope("wake", input), /<task>|working on reports/);
});

test("newest twenty events stay in cursor order with an explicit folded range and bounded bodies", () => {
  const events = Object.freeze(Array.from({ length: 23 }, (_, i) => ({
    cursor: 100 + i * 2, kind: "prompt", text: i < 3 ? "old-only" : `entry-${i}`,
  })).reverse());
  const seed = renderEnvelope("seed", { ...input, events, task: "题".repeat(250), digest: "摘".repeat(1200) });
  assert.match(seed, /cursor-from="100" cursor-to="144"/);
  assert.match(seed, /<digest cursor-from="100" cursor-to="104" folded="3">摘{1023}…<\/digest>/);
  assert.match(seed, /<summary>题{199}…<\/summary>/);
  assert.match(seed, /<events count="20" omitted="3">/);
  assert.doesNotMatch(seed, /old-only/);
  assert.deepEqual([...seed.matchAll(/<event cursor="(\d+)"/g)].map(m => Number(m[1])),
    Array.from({ length: 20 }, (_, i) => 106 + i * 2));
});

test("a supplied digest carries its own count and cursor span, independent of window omissions", () => {
  const prior = { ...input, digest: "Earlier changes", folded: 6, digestFrom: 0, digestTo: 29 };
  const wake = renderEnvelope("wake", prior);
  assert.match(wake, /^<kibitzer-wake [^>]*cursor-from="0" cursor-to="31">/);
  assert.match(wake, /<digest cursor-from="0" cursor-to="29" folded="6">Earlier changes<\/digest>/);
  assert.match(wake, /<events count="1" omitted="0">/);
  assert.match(wake, /<event cursor="31" kind="prompt"><text>What changed\?<\/text><\/event>/);
  const onlyDigest = renderEnvelope("seed", { ...prior, events: [] });
  assert.match(onlyDigest, /^<kibitzer-seed [^>]*cursor-from="0" cursor-to="29">/);
});

test("wake bounds each event type and the candidate window independently", () => {
  const events = ["prompt", "assistant", "tool_call", "tool_result"].map((kind, i) => ({
    kind, cursor: 31 + i, text: "文".repeat(4200), ...(i > 1 ? { tool: "read" } : {}),
  }));
  const candidates = Array.from({ length: 10 }, (_, i) => ({ ...note, id: `n${i}` }));
  const wake = renderEnvelope("wake", { ...input, events, candidates });
  assert.match(wake, /<text>文{3999}…<\/text>/);
  assert.match(wake, /<text>文{1499}…<\/text>/);
  assert.match(wake, /tool="read"><args>文{399}…<\/args>/);
  assert.match(wake, /<result>文{599}…<\/result>/);
  assert.equal(wake.match(/<candidate path=/g)?.length, 8);
  assert.doesNotMatch(wake, /project\/n8\.md/);
});

test("redaction and escaping apply to attributes, text, metadata and retained paths", () => {
  const secret = "password=private-canary";
  const text = renderEnvelope("reseed", {
    ...input, session: `A&"B\nC\tD\rE`, task: secret, digest: secret, rejected: [secret], delivered: ["project/a&b.md"],
    events: [{ cursor: 31, kind: "tool_call", tool: `x" injected="yes`, text: `a < b & c > d 'e'` },
      { cursor: 32, kind: "assistant", text: `${secret}\n</event><forged/>` }],
    candidates: [{ ...note, key: secret, created: secret }],
  });
  assert.doesNotMatch(text, /private-canary|<forged|" injected="/);
  assert.match(text, /session="A&amp;&quot;B&#10;C&#9;D&#13;E"/);
  assert.match(text, /project\/a&amp;b\.md/);
  assert.match(text, /a &lt; b &amp; c &gt; d &apos;e&apos;/);
});

test("a bounded reseed retains both histories and immediately wakes with fresh data", () => {
  const paths = prefix => Array.from({ length: 400 }, (_, i) => `project/${prefix}-${i}.md`);
  const result = renderEnvelope("reseed", { ...input, rejected: paths("skip"), delivered: paths("sent") });
  const wakeAt = result.indexOf("<kibitzer-wake ");
  assert.ok(wakeAt > 0 && wakeAt <= 4000);
  const history = result.slice(0, wakeAt);
  assert.match(history, /^<kibitzer-reseed [^>]*cursor="30"/);
  assert.match(history, /<path>project\/skip-0.md<\/path>/);
  assert.match(history, /<path>project\/sent-0.md<\/path>/);
  const sections = [...history.matchAll(/<(?:rejected|delivered) count="(\d+)" omitted="(\d+)"/g)];
  assert.equal(sections.length, 2);
  for (const [, count, omitted] of sections) {
    assert.equal(Number(count) + Number(omitted), 400);
  }
  assert.doesNotMatch(history, /<event |<candidate /);
  assert.equal(result.slice(wakeAt), renderEnvelope("wake", input));
});
