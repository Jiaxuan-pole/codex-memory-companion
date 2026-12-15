# Codex Memory Companion

让 Codex 在需要时想起项目决定，而不是在每一轮重复整份历史。

这是一个原生 Codex 插件。TypeScript 编写，仓库随附可运行的 JavaScript。默认本地工作，不需要模型密钥、独立服务器或编译工具。不同项目分开记忆，同一个 Git 仓库的多个工作树共享项目记忆。

## 安装

需要 **Codex CLI、Git 和 Node.js 22.13+**，三者均应在 PATH 中。建议使用 Node.js 24 LTS。验证用的 Codex CLI 版本为 `0.173.0`。

**macOS** · 在终端粘贴：

```sh
curl -fsSL https://raw.githubusercontent.com/Jiaxuan-pole/codex-memory-companion/main/install.sh | sh
```

**Windows** · 在 PowerShell 粘贴：

```powershell
irm https://raw.githubusercontent.com/Jiaxuan-pole/codex-memory-companion/main/install.ps1 | iex
```

**安装后打开新的 Codex 会话，输入 `/hooks`，查看并信任 Memory Companion 的钩子。** 安装不会替你批准代码执行，也不会改变模型、沙箱或其他插件的权限。更新后如 Codex 提示变更，请重新审阅。

不想通过管道运行脚本？可以先查看 [macOS 脚本](install.sh) 或 [Windows 脚本](install.ps1)，也可以直接用 Codex 原生命令：

```sh
codex plugin marketplace add https://github.com/Jiaxuan-pole/codex-memory-companion
codex plugin add memory-companion@companion
```

## 一分钟体验

在项目里直接对 Codex 说：

> 记住：视频生成并发为 10

在同一项目另开会话，问：

> 视频生成并发是多少？

插件把相关记录、来源和时间提供给模型。同一会话里，同一条提醒通常只出现一次。换到另一项目，项目记忆不会跟过去。

| 想做什么 | 对 Codex 说 |
| --- | --- |
| 给决定命名，便于日后替换 | `记住：worker_limit = 10` |
| 替换同一作用域的旧值 | `更正：worker_limit = 12` |
| 记录跨项目偏好 | `全局记住：每次先说明验证结果` |
| 查看项目决定与最近复盘 | `$memory 回顾这个项目的记忆` |
| 检索、遗忘 | `$memory 查找 worker_limit`，确认 ID 后 `$memory 忘记 ID` |
| 查看状态 | `$memory 检查本地记忆状态` |

只有明确的 `键 = 值` 会按键覆盖旧值。普通叙述不靠相似度自动覆盖；可先查 ID 再删除。旧记忆不是当前授权。凭据识别是启发式的，不要把秘密交给记忆插件。

## 工作方式

| 触发点 | 行为 |
| --- | --- |
| `SessionStart` | 绑定当前项目，最多还原三条有效规则。 |
| `UserPromptSubmit` | 从用户输入识别明确的长期约定和更正，否则只提示一条相关记忆。连续 12 轮未保存且没有命中时，提示主模型检查是否有遗漏。 |
| `PostToolUse` | 异步检查文件名线索，不保存工具正文，不阻塞操作。提醒到达时操作可能已经完成。 |
| `PostCompact` | 重置本会话的提醒去重状态，相关记忆可再次出现。 |
| `Stop` | 保存最近使用的至多六条记忆引用，复盘中显示 ★；清理 30 天未活跃的提醒状态，不清空长期记忆。 |

自动复盘是基于已记录事实的整理，不是对整份对话再做一次模型总结。更正或删除后，复盘不会保留旧值副本。MCP 工具 `memory_search`、`memory_review` 只读，依靠宿主会话绑定项目；没有绑定就不猜最近的项目。写入和删除通过用户输入或 `$memory` 技能完成。

## 可选：让小模型判断值不值得提醒

默认使用本地中英文排序，不向网络发请求。若要增加语义判断，请在启动 Codex 前提供以下环境变量：

| 环境变量 | 内容 |
| --- | --- |
| `COMPANION_MODEL_URL` | 兼容 Chat Completions 的完整 HTTPS 地址，或本地回环地址，例如 `http://127.0.0.1:11434/v1/chat/completions` |
| `COMPANION_MODEL` | 该服务可用的模型名 |
| `COMPANION_API_KEY` | 可选，独立于 Codex 登录 |

只有同时设置地址、模型，且检索命中时，才会把**本轮查询或工具文件名线索及最多五条候选记忆**发往指定端点。小模型只能选择已有 ID 或不提醒，不能增删记忆、调用工具或生成提醒正文。网络超时（1.8 秒）或服务不可用时使用本地排序。移除地址或模型即可回到离线模式。

## 更新、诊断与卸载

重复运行安装脚本即可更新。检查启用状态：

```sh
codex plugin list --marketplace companion --json
```

若插件已启用却没有提醒，检查 `/hooks`、`node --version`，以及新会话是否位于同一个 Git 仓库。插件使用 Git 公共目录标识项目；无 Git 时按实际工作目录区分。

```sh
codex plugin remove memory-companion@companion
codex plugin marketplace remove companion
```

卸载保留本地记忆。SQLite 和会话绑定放在 `$CODEX_HOME/memory-companion/`，未设置时为 `~/.codex/memory-companion/`。这是本机数据，不在项目里，不随插件发布。需要清空时先退出相关会话，确认并备份这个目录。

## 开发与验证

```sh
npm ci --ignore-scripts
npm run check
node qa/accept.mjs install
node qa/accept.mjs recall
node qa/accept.mjs advisor
node qa/accept.mjs codex
```

构建后请同时提交 `plugins/memory-companion/dist/`。验收使用临时 `CODEX_HOME`、合成数据和本地回环模型端点；`codex` 用例仅在一次性测试配置里允许受检的插件钩子执行。它检查真实 Codex 发出的消息和 MCP 工具回执，不是线上大模型质量测试。见 [设计与验收计划](step/plan.md) 和 [验证记录](evidence/)。
