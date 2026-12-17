import assert from "node:assert/strict";
import test from "node:test";
import { selectNote } from "../plugins/memory-companion/dist/advisor.js";
import { candidates } from "../plugins/memory-companion/dist/candidates.js";
import { rank } from "../plugins/memory-companion/dist/rank.js";

function note(id, text, kind = "fact") {
  return { id, text, kind, scope: "project", source: "user", created: "2026-01-01T00:00:00Z" };
}

test("paraphrases and translations reach the advisor without lexical overlap", () => {
  const memo = note("a", "发布前先备份", "rule");
  for (const query of ["上线之前要做什么？", "What should we do before deployment?"]) {
    assert.deepEqual(rank(query, [memo]), []);
    assert.equal(candidates(query, [memo])[0], memo);
  }
});

test("an unrelated candidate is not an offline reminder", async () => {
  const notes = [note("a", "Use a dark color palette")];
  assert.deepEqual(candidates("天气预报", notes), notes);
  assert.equal(await selectNote("天气预报", notes, { COMPANION_ADVISOR: "offline" }), undefined);
});

test("empty and sensitive data never enter either part of the shortlist", () => {
  const safe = note("safe", "Archive weekly");
  const notes = [note(" ", "archive"), note("blank", "\t"), note("x", "Archive password=example"),
    note("token=example", "weekly"), { ...note("k", "archive"), key: "password=example" }, safe, safe];
  assert.deepEqual(candidates("archive", notes), [safe]);
  assert.deepEqual(candidates("archive password=example", notes), []);
  assert.deepEqual(candidates("  ", notes), []);
  assert.deepEqual(candidates("archive", []), []);
});

test("five lexical hits keep priority while older facts and rules get query-stable coverage", () => {
  const notes = Object.freeze(Array.from({ length: 40 }, (_, i) =>
    note(`n${i}`, i < 5 ? "cobalt" : "purple", i === 27 ? "rule" : "fact")));
  const result = candidates("cobalt", notes);
  assert.deepEqual(result.slice(0, 5), notes.slice(0, 5));
  assert.equal(result.length, 8);
  assert.equal(new Set(result.map(n => n.id)).size, 8);
  assert.ok(result.includes(notes[27]) && result.includes(notes[39]));
  assert.deepEqual(candidates("cobalt", notes), result);
  const covered = new Set(Array.from({ length: 8 }, (_, i) => candidates(`cobalt ${i}`, notes)).flat());
  assert.ok(covered.size > result.length);
});

test("Dream can prioritize live long-tail candidates without exceeding eight or overriding direct hits", () => {
  const notes = Array.from({ length: 30 }, (_, i) => note(`n${i}`, i < 5 ? "cobalt" : "other"));
  const hot = ["n12", "n13", "n14"];
  for (const ids of [hot.slice(0, 2), hot]) {
    const matches = candidates("cobalt", notes, ["retired", "n0", ...ids, "n12"]);
    assert.equal(matches.length, 8);
    assert.deepEqual(matches.slice(0, 5), notes.slice(0, 5));
    assert.deepEqual(matches.slice(5, 5 + ids.length).map(n => n.id), ids);
    assert.equal(new Set(matches).size, 8);
  }
});
