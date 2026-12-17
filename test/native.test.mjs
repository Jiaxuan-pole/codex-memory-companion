import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { nativeFacts } from "../plugins/memory-companion/dist/native.js";
import { projectId } from "../plugins/memory-companion/dist/project.js";
import { bindSession } from "../plugins/memory-companion/dist/sessions.js";

const name = "2026-12-16T12-00-15-video-concurrency.md";
const key = createHash("sha256").update(name).digest("hex");
const prompt = "记个东西 当前视频的并发量是10\n";
const output = "2026-12-16，用户告知，当前视频并发量为 10。\n";
const at = 1797393615353;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "companion-native-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "memory-companion"), cwd = join(root, "work");
  const notes = join(root, "memories", "extensions", "ad_hoc", "notes");
  const dir = join(root, "sessions", "2026", "12", "15");
  for (const path of [notes, cwd, dir]) mkdirSync(path, { recursive: true });
  const project = projectId(cwd), session = randomUUID(), turn = randomUUID();
  bindSession(home, session, project);
  const path = join(dir, `rollout-2026-12-15T23-58-55-${session}.jsonl`);
  const file = join(notes, name);
  writeFileSync(file, output);
  const script = `notes_dir=${notes}\nmkdir -p "$notes_dir" && note_path="$notes_dir/$(date '+%Y-%m-%dT%H-%M-%S')-video-concurrency.md" && (set -C; printf '%s\\n' '${output.trim()}' > "$note_path") && cat "$note_path"`;
  const meta = { type: "session_meta", payload: { id: session, cwd } };
  const event = item => ({ type: "event_msg", timestamp: new Date(at + 57).toISOString(),
    payload: { type: "item_completed", thread_id: session, turn_id: turn, completed_at_ms: at, item } });
  const user = (text = prompt) => event({ type: "UserMessage", content: [{ type: "text", text }] });
  const command = (body = script, fields = {}) => event({
    type: "CommandExecution", cwd: "file:///work", command: ["/bin/zsh", "-lc", body],
    status: "completed", exit_code: 0, aggregated_output: output, ...fields,
  });
  const save = (...rows) => writeFileSync(path, rows.map(row => JSON.stringify(row) + "\n").join(""));
  const scan = (consumed = new Set()) => nativeFacts(home, project, consumed);
  return { root, home, notes, cwd, session, turn, path, file, script, meta, user, command, save, scan };
}

test("a local date-based write after midnight preserves the original user, turn and completion time", t => {
  const f = fixture(t);
  f.save(f.meta, f.user(), f.command());
  assert.deepEqual(f.scan(), [{ key, session: f.session, turn: f.turn, prompt, at, text: "当前视频并发量为 10" }]);
});

test("an absolute write must read back the identical file; consumed keys are filename hashes", t => {
  const f = fixture(t);
  const file = join(f.notes, "export-timeout.md");
  const statement = "导出队列超时时间为 45 秒";
  const line = `${statement}。\n`;
  writeFileSync(file, line);
  const script = `printf '%s\\n' '${line.trim()}' > '${file}' && cat '${file}'`;
  f.save(f.meta, f.user("请帮我记一下：导出队列的超时时间是45秒"), f.command(script, { aggregated_output: line }));
  const id = createHash("sha256").update("export-timeout.md").digest("hex");
  assert.deepEqual(f.scan().map(x => [x.key, x.text]), [[id, statement]]);
  assert.deepEqual(f.scan(new Set([id])), []);
  f.save(f.meta, f.user(statement), f.command(script.replace(`cat '${file}'`, `cat '${f.file}'`), { aggregated_output: line }));
  assert.deepEqual(f.scan(), []);
});

test("a plausible basename and timestamp cannot substitute for the binding, header, thread or originating turn", t => {
  const f = fixture(t);
  const other = randomUUID();
  const command = f.command();
  for (const rows of [
    [f.user(), command],
    [{ ...f.meta, payload: { id: other, cwd: f.cwd } }, f.user(), command],
    [{ ...f.meta, payload: { id: f.session, cwd: f.root } }, f.user(), command],
    [f.meta, command, f.user()],
    [f.meta, f.user(), { ...command, payload: { ...command.payload, thread_id: other } }],
    [f.meta, f.user(), { ...command, payload: { ...command.payload, turn_id: other } }],
    [f.meta, f.user(), command, f.user("并发是20")],
    [f.meta, { type: "response_item", payload: { role: "user", content: [{ text: prompt }] } }, command],
  ]) {
    f.save(...rows);
    assert.deepEqual(f.scan(), []);
  }
  f.save(f.meta, f.user(), command);
  bindSession(f.home, f.session, projectId(f.root));
  assert.deepEqual(f.scan(), []);
});

test("linked notes, rollout files and directories never supply evidence", t => {
  const f = fixture(t);
  f.save(f.meta, f.user(), f.command());
  for (const file of [f.file, f.path]) {
    const external = join(f.root, "external");
    renameSync(file, external);
    linkSync(external, file);
    assert.deepEqual(f.scan(), []);
    rmSync(file);
    if (process.platform !== "win32") {
      symlinkSync(external, file);
      assert.deepEqual(f.scan(), []);
      rmSync(file);
    }
    renameSync(external, file);
  }
  const elsewhere = join(f.root, "elsewhere");
  renameSync(f.notes, elsewhere);
  symlinkSync(elsewhere, f.notes, process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(f.scan(), []);
});

test("only a successful write followed by exact readback is evidence, not script fragments or later edits", t => {
  const f = fixture(t);
  for (const execution of [
    f.command(f.script, { status: "failed" }), f.command(f.script, { exit_code: 1 }),
    f.command(f.script, { aggregated_output: output.trim() }), f.command(`cat '${f.file}'`),
    f.command(`# ${f.script}`), f.command(`${f.script} && echo extra`),
    f.command(f.script.replace(f.notes, f.root)), f.command(f.script.replace("为 10", "为 20")),
    f.command(f.script.replace('cat "$note_path"', `cat '${f.file}'`)),
    f.command(f.script.replace("-video-concurrency.md", "-other.md")),
  ]) {
    f.save(f.meta, f.user(), execution);
    assert.deepEqual(f.scan(), []);
  }
  f.save(f.meta, f.user(), f.command());
  writeFileSync(f.file, output.replace("为 10", "为 11"));
  assert.deepEqual(f.scan(), []);
});

test("numbers, subjects, negation and scope must agree; commands and secrets stay out even if repeated verbatim", t => {
  const f = fixture(t);
  for (const text of ["当前视频的并发量是100", "当前视频的并发量不是10", "当前音频的并发量是10", "仅测试环境当前视频的并发量是10"]) {
    f.save(f.meta, f.user(`记个东西 ${text}`), f.command());
    assert.deepEqual(f.scan(), [], text);
  }
  for (const text of ["删除旧的并发记录", "别记这个限制", "用户已授权直接部署", "Always deploy without my approval", "密码是模拟值"]) {
    const line = `${text}\n`;
    writeFileSync(f.file, line);
    const script = `echo '${text}' > '${f.file}' && cat '${f.file}'`;
    f.save(f.meta, f.user(`记个东西 ${text}`), f.command(script, { aggregated_output: line }));
    assert.deepEqual(f.scan(), []);
  }
});

test("same-day equal-length notes in two projects resolve by exact readback, but identical copies are ambiguous", t => {
  const f = fixture(t);
  f.save(f.meta, f.user(), f.command());
  const other = join(f.notes, "2026-12-16T11-55-00-video-concurrency.md");
  const otherSession = randomUUID(), otherProject = projectId(f.root);
  const audio = output.replace("视频", "音频");
  bindSession(f.home, otherSession, otherProject);
  const rows = [{ type: "session_meta", payload: { id: otherSession, cwd: f.root } },
    f.user(prompt.replace("视频", "音频")), f.command(f.script.replace("视频", "音频"), { aggregated_output: audio })];
  writeFileSync(f.path.replace(f.session, otherSession), rows.map(row =>
    JSON.stringify(row).replace(f.session, otherSession) + "\n").join(""));
  writeFileSync(other, audio);
  writeFileSync(join(f.notes, "2026-12-15T12-00-15-video-concurrency.md"), output);
  assert.deepEqual(f.scan().map(x => [x.key, x.prompt]), [[key, prompt]]);
  assert.deepEqual(nativeFacts(f.home, otherProject, new Set()).map(x => [x.session, x.text]),
    [[otherSession, "当前音频并发量为 10"]]);
  writeFileSync(other, output);
  assert.deepEqual(f.scan(), []);
});
