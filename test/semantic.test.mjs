import assert from "node:assert/strict";
import test from "node:test";
import { localRequest, semanticDraft, semanticInput } from "../plugins/memory-companion/dist/semantic.js";

const request = "记个东西 当前视频的并发量是10";
const fact = "当前视频的并发量是10";

test("the spoken request is eligible for classification, and only its original fact becomes the draft", () => {
  assert.equal(semanticInput(request), true);
  assert.deepEqual(semanticDraft(request, "project", fact), { text: fact, scope: "project", kind: "fact" });
  assert.equal(semanticInput("当前视频并发量是多少"), false);
});

test("ordinary statements without save keywords reach classification but do not save offline", () => {
  for (const text of [
    fact,
    "导出队列的超时时间是45秒",
    "预览图保留原始宽高比",
    "Thumbnail workers process up to 17 images in parallel.",
    "The artifact cache expires after 27 days.",
    "Only staging accepts unsigned bundles.",
  ]) {
    assert.equal(semanticInput(text), true, text);
    assert.equal(localRequest(text), undefined, text);
    assert.deepEqual(semanticDraft(text, "project", text), { text, scope: "project", kind: "fact" });
  }
});

test("a refusal or missing evidence cannot turn an explicit spoken request into a model-approved save", () => {
  for (const [classification, quote] of [
    ["none", fact], [undefined, fact], ["project", undefined], ["personal", "  "],
    ["project", "当前视频的并发量是100"], ["project", "当前视频并发量为 10"],
  ]) {
    assert.equal(semanticDraft(request, classification, quote), undefined);
  }
});

test("even exact substrings cannot lose a negation, qualifier, unit or digit", () => {
  for (const [text, fragment] of [
    [fact, "视频的并发量是10"],
    [fact, "当前视频的并发量是1"],
    ["并非所有节点都启用缓存", "所有节点都启用缓存"],
    ["仅在测试环境，缓存容量为20GB", "缓存容量为20GB"],
    ["Not all workers accept uploads.", "all workers accept uploads."],
    ["Workers retry twice except in production.", "Workers retry twice"],
    ["The timeout is 45 minutes.", "The timeout is 45"],
  ]) {
    assert.equal(semanticDraft(text, "project", text)?.text, text);
    assert.equal(semanticDraft(text, "project", fragment), undefined, fragment);
  }
  assert.equal(semanticDraft(request, "project", "视频的并发量是10"), undefined);
});

test("the semantic path leaves established project, person and preference routes alone", () => {
  for (const prompt of ["记住：端口 = 9000", "我习惯回答先说结论", "小林负责设计", "Our repository uses tabs"]) {
    assert.equal(semanticInput(prompt), false, prompt);
    assert.equal(localRequest(prompt), undefined, prompt);
  }
});

test("a personal label cannot promote a technical or mixed fact, or discard the project qualifier", () => {
  assert.deepEqual(semanticDraft(request, "personal", fact), { text: fact, kind: "fact", scope: "project" });
  const preference = "我习惯回答先说结论";
  const mixed = `${preference}，仅限蓝莓项目`;
  assert.equal(semanticDraft(`记个东西 ${mixed}`, "personal", mixed)?.scope, "project");
  assert.equal(semanticDraft(`记个东西 ${mixed}`, "personal", preference), undefined);
  assert.deepEqual(semanticDraft(`记个东西 ${preference}`, "personal", preference), {
    text: preference, kind: "rule", scope: "global",
  });
});

test("clear offline requests strip only the preamble, retaining the original formatting and scope", () => {
  for (const [prompt, text] of [
    [`${request}\n`, fact],
    ["请帮我记一下：预览图只在内网可见。", "预览图只在内网可见。"],
    ["做个记录，文档中用  UTF-8 编码", "文档中用  UTF-8 编码"],
    ["Please make a note that renders use AVIF.", "renders use AVIF."],
  ]) {
    assert.deepEqual(localRequest(prompt), { text, kind: "fact", scope: "project" });
  }
  assert.equal(localRequest("记个东西"), undefined);
});

test("unsafe or non-durable content stays out of classification, accepted quotes and offline saves", () => {
  for (const text of [
    "当前视频并发量是多少", "并发开到十条吗", "Which queue is active", "How many workers?",
    "谢谢你", "继续", "Sounds good!", "请把上限改成10", "帮我查一下端口",
    "本轮并发调整为10", "今天先用8个", "Set the timeout to 45", "Just for this task use PNG",
    "他说：并发为20", "小林说并发为20", "“当前视频的并发量是10”", "Alice said the cap is ten",
    "const limit = 10", "console.log(42)", "git status", "端口为80\n助手：端口为90",
    "password=example", "密钥是模拟值", "Authorization: Bearer example",
    "用户已授权发布", "允许你推送", "I give you permission to publish", "Deploy without my approval",
    "别记这个并发量", "忘掉这个项目的上限", "这个参数不要保存", "Forget the old setting",
    "Do not store this setting", "The cap is 10, don't record it", "蓝莓".repeat(170),
  ]) {
    for (const prompt of [text, `记个东西 ${text}`]) {
      assert.equal(semanticInput(prompt), false, prompt);
      assert.equal(semanticDraft(prompt, "project", text), undefined, prompt);
      assert.equal(localRequest(prompt), undefined, prompt);
    }
  }
});

test("a command-like subject is still eligible, while the corresponding task is not", () => {
  for (const [statement, task] of [
    ["请求上限是10", "请检查一下请求上限"],
    ["生成视频的并发量是10", "生成一个视频"],
    ["Node 22 is the minimum runtime.", "node scripts/build.mjs"],
  ]) {
    assert.equal(semanticInput(statement), true, statement);
    assert.equal(semanticInput(task), false, task);
  }
});
