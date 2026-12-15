# Memory Companion · Codex 原生插件计划

本项目是独立的 TypeScript 插件，直接发布 Marketplace 目录与可执行 JS，Node 22.13+。参考 LazyCodex 的职责分层，不复制其实现、配置或记忆。没有平台二进制、额外常驻服务、自动放宽 Codex 权限或自动信任钩子。启动、脚本和工具都调用同一套组件；安装不需要编译。

## 关键决策

1. `SessionStart` 恢复少量有效规则。`UserPromptSubmit` 只从用户当前输入提取明确的决定，或按相关性提示。`PostToolUse` 异步观察工具名和目标文件，不保存原始调用、回复或对话。`PostCompact` 标记会话重新召回。`Stop` 整理重复信息和历史状态。记忆永远是参考，不是授权。
2. 默认本地检索；配置后由只读小模型在候选集合中选择 ID 或保持沉默，外部调用限时、无重试，不能创建内容、访问文件或写记忆。项目、显式全局偏好分开。同一 Git 仓库不同工作树共享；会话已提醒集合隔离。用带标识的明确更新替代过时事实。只在本机保存记忆，可查阅和删除。
3. 交付 `.agents/plugins/marketplace.json` 与 `plugins/memory-companion/`；`memory-companion@companion`。跟踪 `dist/`，源文件在根 `src/`，`tsc` 输出到 `plugins/memory-companion/dist/`，Node ESM，内部导入均用 `.js`。运行时仅 Node 内建模块，开发使用 TypeScript，strict、noUncheckedIndexedAccess、exactOptionalPropertyTypes、无 any/类型断言/非空断言。测试为 `node:test` 的 `test/*.test.mjs`，从 `../plugins/memory-companion/dist/...js` 导入。

## 组件职责

| 模块 | 边界 |
| --- | --- |
| `src/hook.ts`、`src/sessions.ts` | 同步事件绑定项目，异步事件不得改绑。工具输入只提取文件名，不读取工具返回内容。用 `additionalContext` 给主模型提示，无关则静默。 |
| `src/project.ts`、`src/store.ts` | 以 Git 公共目录或实际目录的哈希为项目标识。SQLite 负责并发、同键替换、会话内唯一认领、复盘引用和级联删除。 |
| `src/capture.ts`、`src/review.ts` | 区分事实和规则、显式全局和项目、本轮用户输入和跨会话历史。复盘展示来源，不复制已撤销内容。 |
| `src/rank.ts`、`src/advisor.ts` | 本地排序在先，模型选择在后；拒绝、伪造及无效内容不作为新事实。 |
| `src/mcp.ts`、`src/commands.ts`、`src/cli.ts` | 只读 MCP 使用 Codex 会话元数据，绝不根据最后打开的目录猜项目。用户可通过技能检查、保存及删除。 |
| `install.sh`、`install.ps1` | 只引导 Codex 添加或刷新本市场，插件与安装入口相互独立。`COMPANION_MARKETPLACE` 可指定本地绝对目录供开发使用。 |

## 验收

严格类型检查和 Node 测试必须在干净的 checkout 通过；重新编译不得产生 JS 差异。用真实 Codex CLI 和临时 `CODEX_HOME` 核对安装、重装和卸载，用户配置及记忆须保留。跨会话验收必须检查发送给回环模型的实际请求和 MCP 结果，不能只检查插件清单。Windows 与 macOS 各运行自己的脚本。同一套合成数据覆盖无关输入、跨项目、模型拒绝、并发、纠正和删除。
