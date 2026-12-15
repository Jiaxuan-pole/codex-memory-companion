import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { appendFileSync } from "node:fs";
import { join } from "node:path";

// This peer replaces the paid model only. Hooks, tool registration, context
// assembly and the CLI process are the real installed Codex.
function answer(res, item) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send("response.created", { response: { id: "resp_qa", status: "in_progress", output: [] } });
  send("response.output_item.done", { output_index: 0, item });
  send("response.completed", { response: {
    id: "resp_qa", status: "completed", output: [item],
    usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 },
  } });
  res.end();
}

export async function exercise(f) {
  const captures = [];
  let review = false;
  let reviewSent = false;
  const server = createServer(async (req, res) => {
    if (!req.url.endsWith("/responses") || req.method !== "POST") return res.writeHead(404).end();
    let raw = "";
    req.setEncoding("utf8");
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    captures.push({ input: JSON.stringify(body.input), tools: body.tools });
    if (review && !reviewSent) {
      const tool = body.tools.flatMap(t => t.type === "namespace"
        ? t.tools.map(child => ({ ...child, namespace: t.name }))
        : [t]).find(t => t.name?.endsWith("memory_review"));
      if (tool) {
        reviewSent = true;
        answer(res, { type: "function_call", namespace: tool.namespace, name: tool.name, call_id: "call_review",
          id: "fc_review", arguments: "{}" });
        return;
      }
      console.log("Review tool metadata:", body.tools.filter(t => JSON.stringify(t).includes("memory_review")));
    }
    answer(res, { type: "message", role: "assistant", id: "msg_qa",
      content: [{ type: "output_text", text: "OK" }] });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    appendFileSync(join(f.codexHome, "config.toml"), `
model_provider = "fixture"
model = "gpt-5.4"
[model_providers.fixture]
name = "Offline QA"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
supports_websockets = false
`);
    await f.install();
    async function turn(prompt) {
      const before = captures.length;
      // Only this disposable profile and the just-built plugin are present.
      const { stderr } = await f.codex("--no-daemon", "exec", "--ephemeral", "--skip-git-repo-check",
        "--dangerously-bypass-hook-trust", "--sandbox", "read-only", "--json", prompt);
      if (stderr.trim()) console.log("Codex:", stderr.slice(0, 800));
      assert.ok(captures.length > before, "No request reached the loopback peer");
      return captures.at(-1);
    }

    const seed = await turn("记住：蓝莓缓存并发为 731");
    assert.match(seed.input, /Memory Companion.*Saved/s, "Codex did not receive the capture receipt");
    const next = await turn("蓝莓缓存并发是多少？");
    assert.match(next.input, /Memory Companion.*蓝莓缓存并发为 731/s, "No recalled note in the second model input");
    console.log("PASS real Codex CLI + loopback Responses: capture receipt, new session received exact note");
    const irrelevant = await turn("页面上使用什么字体？");
    assert.doesNotMatch(irrelevant.input, /蓝莓缓存并发为 731/);
    console.log("PASS unrelated session did not receive the note");
    review = true;
    const inspected = await turn("Review the notes through the companion tool.");
    assert.ok(reviewSent, "MCP tool was not exposed to the model");
    const item = JSON.parse(inspected.input).find(i => i.type === "function_call_output" && i.call_id === "call_review");
    assert.match(JSON.stringify(item?.output ?? ""), /蓝莓缓存并发为 731/, "MCP could not read its bound project");
    console.log("PASS real Codex MCP round trip: bound project, exact stored note returned");
  } finally {
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
    assert.equal(server.listening, false);
    console.log("CLEAN: Responses peer stopped");
  }
}
