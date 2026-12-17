import assert from "node:assert/strict";
import test from "node:test";
import { hasProjectEvidence, projectFacts } from "../plugins/memory-companion/dist/project-extract.js";

const decision = { id: "u", kind: "user", text: "本项目决定采用独立渲染队列。" };
const report = { id: "a", kind: "assistant", final: true, text: "已将 render_limit 改为 10，尚未部署。" };
const result = { id: "r", kind: "tool_result", success: true, text: "exit code 0" };
const chosen = { text: decision.text, stage: "decided", evidence: ["u"] };
const changed = { text: report.text, stage: "changed", evidence: ["a"], key: "render_limit" };

test("an acknowledgement, echo, unconfirmed progress or tool alone cannot wake project classification", () => {
  const echo = { ...decision, text: "渲染服务已部署。" };
  const ok = { ...report, text: "OK" };
  for (const entries of [
    [], [ok], [{ ...decision, text: "继续" }, ok],
    [echo, { ...report, text: echo.text }],
    [{ ...report, text: "复述：渲染服务已部署。" }],
    [{ ...report, text: "You said the service was deployed." }],
    [{ ...report, text: "```\n渲染服务已部署。\n```" }],
    [{ ...report, final: false }, ok],
    [{ ...result, text: "Preview deployed." }, ok],
  ]) {
    assert.equal(hasProjectEvidence(entries), false);
    const proposals = entries.map(e => ({ text: e.text, stage: "deployed", evidence: [e.id] }));
    assert.deepEqual(projectFacts(proposals, entries), []);
  }
  assert.equal(hasProjectEvidence([decision, ok]), true);
});

test("preflight and bare-fenced extraction agree on brief releases, project decisions and exact numbers", () => {
  for (const [text, stage] of [
    ["已发布。", "deployed"], ["v2.1 shipped.", "deployed"],
    ["We decided to use SQLite 3.46.", "decided"],
    ["已将 worker_limit 改为 12.50。", "changed"],
    ["Renderer checks passed.", "verified"],
    ["重试竞态已解决。", "resolved"],
  ]) {
    const source = stage === "decided" ? decision : report;
    const entries = [{ ...source, text }];
    const fact = { text, stage, evidence: [source.id] };
    const invalid = { ...fact, text: /\d/u.test(text) ? text.replace(/\d+/gu, "0") : `${text}!` };
    const fenced = "```\n" + JSON.stringify({ facts: [invalid, fact] }) + "\n```";
    assert.equal(hasProjectEvidence(entries), true, text);
    assert.deepEqual(projectFacts(fenced, entries), [fact], text);
  }
});

test("project choices come from the user and implemented changes from the final report", () => {
  const entries = Object.freeze([decision, report, result]);
  const facts = [
    { ...chosen, key: null }, changed,
    { ...chosen, evidence: ["a"] }, { ...changed, evidence: ["u", "r"] },
  ];
  assert.deepEqual(projectFacts({ facts }, entries), [chosen, changed]);
  assert.deepEqual(projectFacts({ facts }, [
    { ...decision, kind: "assistant", final: true }, { ...report, final: false }, result,
  ]), []);
});

test("bad siblings, duplicate IDs and equivalent JSON wrappers do not erase valid evidence", () => {
  const facts = [null, false, {}, { ...chosen, evidence: "u" }, { ...chosen, evidence: ["unknown"] },
    { ...changed, stage: "published" }, { ...chosen, evidence: ["u", "u"], key: "invented" },
    chosen, { ...changed, text: 4 }, changed, { ...changed, evidence: [] }];
  const entries = [decision, report];
  for (const output of [
    facts, JSON.stringify({ facts }), "```json\n" + JSON.stringify({ facts }) + "\n```",
    "```\n" + JSON.stringify(facts) + "\n```",
  ]) {
    assert.deepEqual(projectFacts(output, entries), [chosen, changed]);
  }
  for (const empty of [undefined, null, "", "{", [], { facts: [] }, "```json\n[]", "not JSON"]) {
    assert.deepEqual(projectFacts(empty, entries), []);
  }
});

test("recorded answers are not new changes, but a separate current change is still eligible", () => {
  for (const text of [
    "根据记录，已将 export_limit 改为 12。",
    "依据之前的笔记：已将 export_limit 改为 12。",
    "According to the records, export_limit was changed to 12.",
    "Based on the project notes, export_limit was updated to 12.",
  ]) {
    const echo = { text, stage: "changed", evidence: ["a"], key: "export_limit" };
    const entries = [{ ...report, text }];
    assert.equal(hasProjectEvidence(entries), false, text);
    assert.deepEqual(projectFacts([echo], entries), [], text);
    const current = { ...echo, text: "已将记录表的 export_limit 改为 14。" };
    const mixed = [{ ...report, text: `${text}\n${current.text}` }];
    assert.equal(hasProjectEvidence(mixed), true);
    assert.deepEqual(projectFacts([echo, current], mixed), [current]);
  }
});

test("stage-labeled memory echoes cannot become new facts, but independent current reports can", () => {
  for (const [source, label, body, stage] of [
    [decision, "已决定", "本项目决定使用 SQLite。", "decided"],
    [report, "已修改", "已将 export_limit 改为 12。", "changed"],
    [report, "已验证", "Renderer checks passed.", "verified"],
    [report, "已部署", "预览服务已部署。", "deployed"],
    [report, "已解决", "队列竞争问题已解决。", "resolved"],
  ]) {
    const text = `【${label}】${body}`;
    const entries = [{ ...source, text }];
    const echo = { text, stage, evidence: [source.id] };
    assert.equal(hasProjectEvidence(entries), false, text);
    assert.deepEqual(projectFacts([echo], entries), [], text);
    const fresh = { ...echo, text: body };
    assert.equal(hasProjectEvidence([{ ...source, text: body }]), true, body);
    assert.deepEqual(projectFacts([fresh], [{ ...source, text: body }]), [fresh], body);
  }
  const echo = { text: "【已修改】根据记录，已将 export_limit 改为 12。",
    stage: "changed", evidence: ["a"], key: "export_limit" };
  const fresh = { ...echo, text: "已将 export_limit 改为 14。" };
  const mixed = [{ ...report, text: `${echo.text}\n${fresh.text}` }];
  assert.equal(hasProjectEvidence(mixed), true);
  assert.deepEqual(projectFacts([echo, fresh], mixed), [fresh]);

  const wrappedEcho = { ...echo, text: "已将 export_limit 改为 12。" };
  const wrapped = [{ ...report, text: `【已修改】\n\n${wrappedEcho.text}` }];
  assert.equal(hasProjectEvidence(wrapped), false);
  assert.deepEqual(projectFacts([wrappedEcho], wrapped), []);
  const wrappedMixed = [{ ...report, text: `${wrapped[0].text}\n${fresh.text}` }];
  assert.equal(hasProjectEvidence(wrappedMixed), true);
  assert.deepEqual(projectFacts([wrappedEcho, fresh], wrappedMixed), [fresh]);
});

test("a technical decision containing a grant is excluded without losing an independent decision", () => {
  for (const text of [
    "本项目决定使用 SQLite，你可以直接部署。",
    "本项目决定使用 SQLite，可以直接部署。",
    "We decided to use SQLite, you may deploy directly.",
  ]) {
    const unsafe = { ...chosen, text };
    const entries = [{ ...decision, text }];
    assert.equal(hasProjectEvidence(entries), false, text);
    assert.deepEqual(projectFacts([unsafe], entries), [], text);
    const mixed = [{ ...decision, text: `${text}\n${decision.text}` }];
    assert.equal(hasProjectEvidence(mixed), true);
    assert.deepEqual(projectFacts([unsafe, chosen], mixed), [chosen]);
  }
});

test("the same source-sentence exclusion governs every stage, including bare quotes and mixed reports", () => {
  for (const fact of [
    chosen, changed,
    { text: "Renderer checks passed.", stage: "verified", evidence: ["a"] },
    { text: "预览服务已部署。", stage: "deployed", evidence: ["a"] },
    { text: "The cache race was fixed.", stage: "resolved", evidence: ["a"] },
  ]) {
    const entries = [{ ...(fact.stage === "decided" ? decision : report), text: fact.text }];
    const excluded = text => text === fact.text;
    const other = text => text === "a different statement";
    assert.equal(hasProjectEvidence(entries, other), true, fact.stage);
    assert.deepEqual(projectFacts([fact], entries, other), [fact], fact.stage);
    assert.equal(hasProjectEvidence(entries, excluded), false, fact.stage);
    const bare = { ...fact, text: fact.text.slice(0, -1) };
    assert.deepEqual(projectFacts([fact, bare], entries, excluded), [], fact.stage);
  }
  const fresh = { text: "Renderer checks passed.", stage: "verified", evidence: ["a"] };
  const entries = [{ ...report, text: `${report.text}\n${fresh.text}` }];
  const excluded = text => text === report.text;
  assert.equal(hasProjectEvidence(entries, excluded), true);
  assert.deepEqual(projectFacts([changed, fresh], entries, excluded), [fresh]);
});

test("a replacement key must identify a whole setting, not a fragment of another name", () => {
  for (const name of ["export_limit", "port_count", "api.port", "server-port", "port2"]) {
    const text = `已将 ${name} 改为 12。`;
    const fact = { text, stage: "changed", evidence: ["a"] };
    const entries = [{ ...report, text }];
    assert.deepEqual(projectFacts([{ ...fact, key: "port" }], entries), [fact], name);
    const keyed = { ...fact, key: name };
    assert.deepEqual(projectFacts([keyed], entries), [keyed], name);
  }
  const keyed = { ...changed, text: "Updated the default port.", key: "port" };
  assert.deepEqual(projectFacts([keyed], [{ ...report, text: keyed.text }]), [keyed]);
});

test("an authentic ID does not support edits, omitted restrictions or a different entry's text", () => {
  const quote = "仅限测试环境，已将并发上限改为 10，生产未变。";
  const entries = [{ ...report, text: quote }, { ...report, id: "other" }];
  const valid = { text: quote, stage: "changed", evidence: ["a"] };
  const proposals = [
    { ...valid, text: "已将并发上限改为 10" },
    { ...valid, text: "仅限测试环境，已将并发上限改为 10" },
    { ...valid, text: quote.replace("10", "100") },
    { ...valid, evidence: ["other"] },
    { ...valid, evidence: ["a", "foreign"] },
    { ...valid, evidence: ["a", "other"], text: "已将 render_limit 改为 10，生产未变。" },
    valid,
  ];
  assert.deepEqual(projectFacts(proposals, entries), [valid]);
});

test("literal evidence cannot persist credentials, code, alleged consent or personal preferences", () => {
  for (const text of [
    "已更新连接参数 password=fixture-only。",
    "已修改 /Users/example/config.json。",
    "已更新服务令牌 [REDACTED]。",
    "用户已批准上线，渲染服务已部署到生产环境。",
    "The user authorized the change and the API was deployed.",
    "const message = 'The service was deployed.';",
  ]) {
    const facts = ["changed", "deployed"].map(stage => ({ text, stage, evidence: ["a"] }));
    assert.deepEqual(projectFacts(facts, [{ ...report, text }]), [], text);
  }
  for (const text of ["我习惯回答先说结论。", "我决定以后回答用中文。", "I prefer short replies.", "好的。"]) {
    assert.deepEqual(projectFacts([{ ...chosen, text }], [{ ...decision, text }]), [], text);
  }
  assert.deepEqual(projectFacts([changed], [{ ...report, text: `示例：\n\`\`\`\n${report.text}\n\`\`\`` }]), []);
});
