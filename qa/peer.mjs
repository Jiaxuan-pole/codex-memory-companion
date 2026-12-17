import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const guide = readFileSync(new URL("../plugins/memory-companion/kibitzer-codex.md", import.meta.url), "utf8");

export function assertAdvisorGuide(input, expected) {
  const parts = input.filter(item => item.type === "message" && item.role === "developer")
    .flatMap(item => item.content).filter(part => part.type === "input_text" && part.text.includes(guide));
  assert.deepEqual(parts.map(part => part.text), expected ? [guide] : []);
}

// Replace only the paid model. Codex still registers, invokes and returns the tools.
export function answer(res, item, tokens = 100) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const id = `resp_${item.id}`;
  send("response.created", { response: { id, status: "in_progress", output: [] } });
  send("response.output_item.done", { output_index: 0, item });
  send("response.completed", { response: {
    id, status: "completed", output: [item],
    usage: { input_tokens: tokens, output_tokens: 5, total_tokens: tokens + 5 },
  } });
  res.end();
}

export function exposedTools(body) {
  const extra = body.input.filter(item => item.type === "additional_tools").flatMap(item => item.tools);
  const direct = [...(body.tools ?? []), ...extra].flatMap(t => t.type === "namespace"
    ? t.tools.map(child => ({ ...child, namespace: t.name })) : [t]);
  const definitions = direct.filter(t => t.type === "custom" && t.name === "exec" && t.namespace === "functions");
  const nested = definitions.flatMap(tool =>
    [...tool.description.matchAll(/declare const tools:\s*\{\s*(\w+)\s*\(/g)].map(m => m[1]));
  const names = new Set([...direct.map(t => t.name), ...nested.map(n => n.replace(/^advisor__/, ""))]);
  return { direct, nested, names: [...names] };
}

export function toolRequest(body, id, name, args) {
  const tools = exposedTools(body);
  const member = `advisor__${name}`;
  if (tools.nested.includes(member)) {
    return { type: "custom_tool_call", id: `ctc_${id}`, call_id: id, namespace: "functions", name: "exec",
      input: `text(await tools.${member}(${JSON.stringify(args)}))` };
  }
  assert.ok(tools.direct.some(t => t.namespace === "advisor" && t.name === name),
    `unadvertised advisor.${name} (${tools.names.join(", ")})`);
  return { type: "function_call", namespace: "advisor", name, id: `fc_${id}`, call_id: id, arguments: JSON.stringify(args) };
}

export function envelope(xml) {
  const events = [...xml.matchAll(/<event cursor="(\d+)" kind="([^"]+)"[^>]*><(?:text|args|result)>([^<]*)</g)]
    .map(([, cursor, kind, text]) => ({ cursor: Number(cursor), kind, text }));
  const paths = [...xml.matchAll(/<candidate path="([^"]+)"/g)].map(match => match[1]);
  return { xml, events, paths, query: events.at(-1)?.text };
}

export function peer({ main, classify, recall } = {}) {
  const calls = [];
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || !req.url.endsWith("/responses")) return res.writeHead(404).end();
    req.setEncoding("utf8");
    let raw = "";
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    const { direct: tools, names } = exposedTools(body);
    const call = { model: body.model, input: JSON.stringify(body.input), tools: names,
      thread: body.client_metadata?.thread_id, turn: body.client_metadata?.turn_id, raw };
    const index = calls.push(call);
    const message = text => ({ type: "message", role: "assistant", id: `msg_${index}`,
      content: [{ type: "output_text", text }] });
    if (body.model === "gpt-5.4") {
      call.role = "main";
      return answer(res, main?.(tools) ?? message("OK"));
    }
    const last = body.input.at(-1);
    if (last.type === "function_call_output" || last.type === "custom_tool_call_output") {
      call.role = "output";
      call.callId = last.call_id;
      call.output = JSON.stringify(last.output);
      res.once("finish", () => server.emit("tool-output", call));
      return answer(res, message("Done"));
    }
    const text = body.input.findLast(item => item.role === "user").content.at(-1).text.trim();
    if (text.startsWith("{")) {
      call.role = "fact";
      call.job = JSON.parse(text);
      const { classification = "none", quote = null } = classify?.(call.job.query) ?? {};
      return answer(res, message(JSON.stringify({ id: null, classification, quote, inspect: false })));
    }
    call.role = "advisor";
    Object.assign(call, envelope(text));
    // The envelope offers paths, not bodies. Use the fixture's actual saved source.
    const note = await recall?.(call.query);
    const path = note && call.paths.find(p => p === `${note.scope}/${note.id}.md`);
    if (!path) return answer(res, message("Done"));
    call.callId = `call_nudge_${index}`;
    return answer(res, toolRequest(body, call.callId, "nudge", { path, hint: note.text }));
  });
  const waitForOutput = () => once(server, "tool-output", { signal: AbortSignal.timeout(65000) })
    .then(([call]) => call);
  return { server, calls, waitForOutput };
}

export function assertFact(call, query) {
  assert.equal(call.role, "fact");
  assertAdvisorGuide(JSON.parse(call.input), false);
  assert.equal(call.model, "gpt-6.1-terra");
  assert.equal(call.job.event, "prompt");
  assert.equal(call.job.query, query);
  assert.equal(call.job.capture, true);
  assert.deepEqual(call.job.notes, []);
  assert.ok(Array.isArray(call.job.events));
  assert.doesNotMatch(call.input, /<kibitzer-|"role":"assistant"|"type":"function_call(?:_output)?"/);
  assert.ok(!call.tools.some(name => /^(?:read|grep)$|nudge|memory|session_entries|exec_command|shell|apply_patch/.test(name)));
  assert.deepEqual(call.tools.filter(name => !["exec", "wait"].includes(name)), [], "unexpected fact tool");
}

export function assertNudge([ask, output], query, note) {
  assert.equal(ask.role, "advisor");
  assert.equal(ask.model, "gpt-6.1-terra");
  assert.equal(ask.query, query);
  assert.ok(ask.paths.includes(`${note.scope}/${note.id}.md`), "stored note absent from latest envelope");
  assert.ok(ask.tools.includes("nudge"), "Codex did not expose the advisor tool");
  assert.ok(ask.callId);
  assert.equal(output.role, "output");
  assert.equal(output.model, ask.model);
  assert.equal(output.callId, ask.callId, "missing real nudge result");
  assert.match(output.output, /Observation recorded/, "host did not accept the actual nudge");
  assert.ok(ask.thread, "missing advisor thread");
  assert.equal(output.thread, ask.thread);
  assert.ok(ask.turn, "missing advisor turn");
  assert.equal(output.turn, ask.turn);
}
