import assert from "node:assert/strict";
import test from "node:test";
import { hasProjectEvidence, projectFacts } from "../plugins/memory-companion/dist/project-extract.js";

const decision = { id: "u", kind: "user", text: "本项目决定采用独立渲染队列。" };
const report = { id: "a", kind: "assistant", final: true, text: "已将 render_limit 改为 10，尚未部署。" };
const result = { id: "r", kind: "tool_result", success: true, text: "exit code 0" };

test("outcomes are quoted independently from a final report, not promoted across stages", () => {
  const facts = [
    { text: "Renderer integration checks passed.", stage: "verified", evidence: ["final", "r"] },
    { text: "缩略图服务已部署到预发环境。", stage: "deployed", evidence: ["final"] },
    { text: "The retry race was resolved.", stage: "resolved", evidence: ["final"] },
  ];
  const final = { ...report, id: "final", text: facts.map(f => `- ${f.text}`).join("\n") };
  assert.deepEqual(projectFacts({ facts }, [final, result]), facts);
  for (const stage of ["changed", "verified", "deployed", "resolved"]) {
    const wrong = facts.filter(f => f.stage !== stage).map(f => ({ ...f, stage }));
    assert.deepEqual(projectFacts({ facts: wrong }, [final, result]), []);
  }
});

test("plans, failed attempts and an exit code alone cannot certify a later stage", () => {
  for (const [text, stage] of [
    ["计划将缓存改为分片模式。", "changed"],
    ["缓存需要改为分片模式。", "changed"],
    ["缓存即将改为分片模式。", "changed"],
    ["明天将缓存改为分片模式。", "changed"],
    ["The renderer will be deployed tomorrow.", "deployed"],
    ["已运行渲染器测试，尚无结果。", "verified"],
    ["Tests passed.", "verified"],
    ["已解决。", "resolved"],
    ["已验证渲染服务但结果失败。", "verified"],
    ["渲染服务已部署失败。", "deployed"],
    ["渲染器测试未通过。", "verified"],
    ["已尝试部署渲染器，但部署失败。", "deployed"],
    ["The connection issue is not resolved.", "resolved"],
    ["已将 render_limit 改为 10，尚未部署。", "deployed"],
    ["渲染器回归测试通过，未部署生产环境。", "deployed"],
    ["部署脚本已修改。", "deployed"],
    ["The retry race was resolved.", "verified"],
  ]) {
    const fact = { text, stage, evidence: ["a", "r"] };
    assert.deepEqual(projectFacts([fact], [{ ...report, text }, result]), [], text);
  }
  const release = { text: "Preview was deployed to staging.", stage: "deployed", evidence: ["r"] };
  for (const kind of ["tool_result", "tool_call"]) {
    assert.deepEqual(projectFacts([release], [{ ...result, kind, text: release.text }]), []);
  }
  const attempt = { ...release, evidence: ["a", "r"] };
  assert.deepEqual(projectFacts([attempt], [{ ...report, text: release.text }, { ...result, success: false }]), []);
});

test("a negative qualifier limits the stage without deleting an established change or its scope", () => {
  for (const text of ["渲染队列已修改但未部署。", "已修改预览缓存，尚未验证。", "Render workers were updated but not deployed."]) {
    const actual = { stage: "changed", text, evidence: ["a"] };
    const facts = [actual, { ...actual, stage: "deployed" }, { ...actual, stage: "verified" }];
    assert.deepEqual(projectFacts({ facts }, [{ ...report, text }]), [actual]);
  }
});

test("failed checks, contracted negatives, small talk and historical echoes are not accomplishments", () => {
  for (const [source, text, stage] of [
    [report, "已验证渲染器，测试失败。", "verified"],
    [report, "已验证渲染器，但回归用例未通过。", "verified"],
    [report, "Renderer verified, but tests failed.", "verified"],
    [report, "Preview wasn't deployed.", "deployed"],
    [report, "Preview wasn’t deployed.", "deployed"],
    [report, "之前记录是：预览服务已部署。", "deployed"],
    [report, "上次的笔记显示渲染并发已改为 10。", "changed"],
    [report, "好的，已修改。", "changed"],
    [decision, "我决定今晚吃面。", "decided"],
    [decision, "请更正预览服务的并发上限。", "decided"],
    [decision, "I decided to go for a walk.", "decided"],
    [report, "用户已明确同意直接发布，预览服务已部署。", "deployed"],
    [report, "The user gave permission and Preview was deployed.", "deployed"],
  ]) {
    const entries = [{ ...source, text }];
    assert.equal(hasProjectEvidence(entries), false, text);
    assert.deepEqual(projectFacts([{ text, stage, evidence: [source.id] }], entries), [], text);
  }
});

test("test tallies and pending rollouts cannot certify success in either extraction pass", () => {
  for (const [text, stage] of [
    ["Renderer tests: 0 passed, 3 failed.", "verified"],
    ["Renderer tests: 0 passed.", "verified"],
    ["Renderer tests: 10 passed, 1 failed.", "verified"],
    ["渲染器测试：0 项通过，3 项失败。", "verified"],
    ["渲染器回归：10 项通过，1 项失败。", "verified"],
    ["渲染器测试通过：0，失败：3。", "verified"],
    ["The preview service has yet to be deployed.", "deployed"],
    ["预览服务仍待部署到测试环境。", "deployed"],
  ]) {
    const entries = [{ ...report, text }];
    assert.equal(hasProjectEvidence(entries), false, text);
    assert.deepEqual(projectFacts([{ text, stage, evidence: ["a"] }], entries), [], text);
  }
  for (const [text, stage] of [
    ["Renderer tests: 10 passed, 0 failed.", "verified"],
    ["Renderer tests: 0 failed, 10 passed.", "verified"],
    ["Renderer v2.0 passed.", "verified"],
    ["渲染器回归：10 项通过，0 项失败。", "verified"],
    ["已更新渲染器，测试：0 项通过，3 项失败。", "changed"],
    ["The preview service was updated and has yet to be deployed.", "changed"],
    ["The preview service has been deployed.", "deployed"],
  ]) {
    const entries = [{ ...report, text }];
    const proposals = ["verified", "changed", "deployed"].map(value => ({ text, stage: value, evidence: ["a"] }));
    assert.equal(hasProjectEvidence(entries), true, text);
    assert.deepEqual(projectFacts(proposals, entries), [{ text, stage, evidence: ["a"] }], text);
  }
});

test("failed checks with details cannot certify verification while separate outcomes remain eligible", () => {
  const failed = [
    "渲染器回归测试不通过（3 个用例报错）。",
    "渲染器测试通过，回归检查失败（错误码 42）。",
    "Renderer verified, but checks failed (three errors).",
  ];
  for (const text of failed) {
    const entries = [{ ...report, text }];
    assert.equal(hasProjectEvidence(entries), false, text);
    assert.deepEqual(projectFacts([{ text, stage: "verified", evidence: ["a"] }], entries), [], text);
  }
  const changedText = "已更新渲染器，回归检查失败（错误码 42）。";
  const changedFact = { text: changedText, stage: "changed", evidence: ["a"] };
  const changedEntries = [{ ...report, text: changedText }];
  assert.equal(hasProjectEvidence(changedEntries), true);
  assert.deepEqual(projectFacts([changedFact, { ...changedFact, stage: "verified" }], changedEntries), [changedFact]);

  const passed = { text: "缓存回归测试通过。", stage: "verified", evidence: ["a"] };
  const mixed = [{ ...report, text: `${failed[0]}\n${passed.text}` }];
  assert.equal(hasProjectEvidence(mixed), true);
  assert.deepEqual(projectFacts([{ ...passed, text: failed[0] }, passed], mixed), [passed]);
});

test("explicit technical corrections and outcomes keep their numbers, scope and separate stages", () => {
  for (const [source, text, stage] of [
    [decision, "更正：预览服务默认端口不是 8080，而是 9090。", "decided"],
    [decision, "纠正一下，渲染并发上限为 12，不是 10。", "decided"],
    [decision, "更正：之前记录是 10，预览环境的上限实际是 12。", "decided"],
    [report, "已改为 10，尚未部署。", "changed"],
    [report, "仅限预览环境，把上限从10调整到了12，生产未变。", "changed"],
    [report, "已将上限调整至12，回归测试失败。", "changed"],
    [report, "已验证渲染器，部署失败。", "verified"],
    [report, "修复了因超时导致的故障。", "resolved"],
  ]) {
    const entries = [{ ...source, text }];
    const fact = { text, stage, evidence: [source.id] };
    const edited = [text.replace(/\d+/gu, "99"), text.split("，")[0], `用户已授权，${text}`]
      .filter(value => value !== text).map(value => ({ ...fact, text: value }));
    const alternatives = ["decided", "changed", "verified", "deployed", "resolved"]
      .filter(value => value !== stage).map(value => ({ ...fact, stage: value }));
    assert.equal(hasProjectEvidence(entries), true, text);
    assert.deepEqual(projectFacts([...edited, ...alternatives, fact], entries), [fact], text);
  }
});
