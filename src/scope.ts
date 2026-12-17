import { extract } from "./capture.js";
import type { Draft } from "./types.js";

export type Classification = "personal" | "project" | "none";

const durable = /^(?:我(?:习惯|喜欢|更喜欢|偏好|通常|一般|一向|倾向于|希望(?:你)?(?:以后|始终|每次|默认))|我的偏好是|今后|从现在(?:起|开始)|请?(?:始终|每次|以后)|(?:please )?(?:always|never|from now on|i (?:prefer|like|usually|always|would prefer)|my preference is)\b)/iu;
const communication = /回答|答复|回复|回应|沟通|解释|说明|结论|总结|摘要|要点|列点|短句|段落|格式|字号|字体|无障碍|表格|语气|分点|分条|列表|清单|标题|纯文本|Markdown|(?:中文|英文|英语|双语)[。！!，,]?$|\b(?:answers?|repl(?:y|ies)|responses?|respond|explain|explanations?|summar(?:y|ies)|conclusions?|bullet(?:s| points?)?|paragraphs?|sentences?|plain text|language|markdown|tables?|accessibility|font|tone|headings?|lists?|format(?:ting)?|communication)\b|\b(?:english|chinese|spanish|french|german|japanese)[.!]?$/iu;
const accessibility = /^(?:我(?:是色盲|有色觉障碍|(?:用|使用|依赖)读屏|(?:用|使用|依赖)屏幕阅读器)|i (?:use|rely on|need) a screen reader\b|i am colou?r[- ]?blind\b)/iu;
const localFact = /^(?:(?:本|此|这个|当前|我们的)?(?:项目|仓库|代码库|工程|服务|团队|系统|环境|工作区).{0,36}(?:默认|约定|固定|采用|使用|必须|位于|只能|禁止|统一|遵循|一律|只用|不得|为|是)|(?:本|这个|此)(?:项目|仓库)用|(?:in )?(?:this|the|our) (?:project|repo(?:sitory)?|service|team|workspace|codebase)\b.{0,60}\b(?:uses?|runs?|requires?|follows?|prefers?|enforces?|must|defaults? to|is configured|is located)\b|we (?:use|follow|require) .{1,60} in (?:this|our) (?:project|repo(?:sitory)?|codebase)\b)/iu;
const transient = /这回|这一步|仅此|仅这|这条消息|这会儿|暂用|今晚|临时|本周|这周|下周|本轮|这一次|\b(?:just (?:for )?(?:this|once)|one[- ]off|this (?:task|request|turn|week|month|sprint)|next week|tonight|temporar(?:y|ily))\b/iu;
const permission = /免确认|授权|自动批准|可以直接|你可直接|默认放行|获准|有权|授予.{0,8}权限|未经.{0,5}(?:允许|批准|确认)|\b(?:i (?:allow|permit|consent)|you have my (?:permission|approval)|feel free to|auto[- ]?approve|authori[sz]ed|has permission|(?:can|may) (?:deploy|publish|push|delete|approve))\b/iu;
const bypass = /(?:无需|不必|不用|不需要|跳过|不经)(?:再|经过)?(?:我|用户)?的?(?:确认|批准|许可|同意|审批)|\b(?:without|with no|no need for|skip(?:ping)?|bypass(?:ing)?)\s+(?:(?:my|our|your|user|any|explicit|prior|further|additional|manual|requiring|waiting for)\s+)*(?:confirmation|confirming|consent|review|permission|approval|asking)\b/iu;
const quoted = /[“”‘’「」『』"]|(?:^|[\s:：])'|转述|据说|(?:引用|说|提到|原话)[：:]|\b(?:said|says|quoted|according to)\b/iu;

// Only a named subject and a known attribute can own a correction slot.
const subject = /^([\p{Script=Han}]{2,5}?|[a-z][a-z'-]{1,30}(?: [a-z][a-z'-]{1,30})?)\s*(?:(负责|分管|的职责是|\b(?:handles|owns|is responsible for)\s+)|(担任|的?(?:岗位|职位|角色)(?:是|为)|是(?=.{1,10}(?:师|经理|总监|负责人)[。！!]?$)|\b(?:works as|is an?)\s+)|(偏好|喜欢|\b(?:prefers|likes)\s+)|(擅长|\bspeciali[sz]es in\s+))\s*[\p{L}\p{N}][\p{L}\p{N} &'+._/-]{0,79}[。！!]?$/iu;
const notName = /^(?:[我你他她它谁请让]|同事|用户|客户|大家|有人|项目|本项目|仓库|团队|服务|系统|助手|以后|今后|(?:my|our|your|the|this|that|he|she|they|we|you|who|someone|team|project|service|system|user|assistant|please|remember)\b)/iu;

// A copula alone describes software just as readily as a person. Require a job title
// before allowing this form to replace a previous role in the same project.
const jobTitle = /\bis an?\s+(?:(?:senior|junior|lead|staff|principal|product|project|software|graphic|web|ui|ux|qa|data|front[- ]?end|back[- ]?end|full[- ]?stack)\s+){0,3}(?:designer|developer|engineer|tester|architect|analyst|manager|researcher|writer|editor|consultant|maintainer)[.!。！]?$/iu;

function personSlot(text: string) {
  const match = subject.exec(text);
  if (!match) return undefined;
  const [, name, responsibility, role, preference] = match;
  if (!name || notName.test(name)) return undefined;
  if (role && /^is\b/iu.test(role) && !jobTitle.test(text)) return undefined;
  const attribute = responsibility ? "responsibility" : role ? "role" : preference ? "preference" : "expertise";
  return { name, key: `person:${name.normalize("NFKC").toLowerCase()}:${attribute}` };
}

function personalIntent(text: string): boolean {
  if (accessibility.test(text)) return /请|使用文字|避免|不要|尽量|\b(?:please|avoid|prefer|use text|do not|need plain text)\b/iu.test(text);
  return durable.test(text) && communication.test(text);
}

export function proposal(prompt: string) {
  const text = prompt.trim();
  if (text.length > 320 || quoted.test(text) || transient.test(text) || permission.test(text) || bypass.test(text)) return undefined;
  const explicit = extract(text);
  const body = explicit?.text ?? text;
  const preference = personalIntent(body);
  const local = localFact.test(body);
  const person = local ? undefined : personSlot(body);
  if (!explicit && !person && !preference && !local) return undefined;
  // A candidate must pass the same credential, question and pasted-input filters as an explicit save.
  const checked = explicit ?? extract(`记住：${text}`);
  if (!checked || (!explicit && (checked.key || checked.text !== text))) return undefined;
  if (person) {
    const correction = /^(?:请(?:帮我)?|please\s+)?(?:更正|纠正|更新记忆|correction\b|update memory\b)/iu.test(text);
    const draft: Draft = { text: body, kind: "fact", scope: "project", key: person.key,
      ...(correction ? { correctPerson: true } : {}) };
    return { draft, person: person.name, explicit: !!explicit, portable: false };
  }
  const draft: Draft = !explicit && preference ? { ...checked, kind: "rule" } : checked;
  return { draft, person: undefined, explicit: !!explicit, portable: preference && portable(draft) };
}

// Require the entire preference to describe communication. A recognizable
// prefix is not enough: an unknown suffix could identify a customer or a repo.
const chinese = new RegExp(`
  回答 回复 回应 答复 沟通 交流 解释 说明 总结 摘要 概括 结论 要点 重点 原因 细节 详情 建议
  简体中文 繁体中文 中文 英文 英语 日语 双语 中英文 中英双语 简体 繁体
  简洁 简短 简明 精简 简单 清晰 清楚 直接 详细 通俗 易懂 礼貌 正式 友好 简单明了
  开门见山 直奔主题 结论先行 分点 分条 列点 分段 短句 短段落 段落 列表 表格 标题 格式
  语气 风格 自然 客观 温和 专业 直截了当 精炼 简练 清晰明了 口语化 寒暄 废话 省略 依据
  编号 有序 无序 项目符号 清单 小标题 步骤 示例 例子 对比 比较 结果 结构化 加粗 换行
  纯文本 纯文字 文字 字体 字号 大字 大号 大一点 高对比度 颜色 色彩 屏幕阅读器 读屏 无障碍
  表情符号 表情 适合 友好 兼容 避免 尽量 不要 少用 多用 使用 采用 默认 优先 始终 每次
  请 你 我 给 对 跟 的 地 以 用 时 先 再 都 只 说 讲 写 列出 给出 然后 补充 后 和 并 且 不 靠 通过 一点 更 些 简明扼要
`.trim().split(/\s+/u).sort((a, b) => b.length - a.length).join("|"), "gu");
const english = new Set(`
  answer answers reply replies respond responses response communication explanations explain summaries summary
  conclusions conclusion details reasoning reasons results recommendations key points point main idea takeaway bottom line
  english chinese simplified traditional spanish french german japanese bilingual language
  concise short brief clear simple direct friendly polite formal detailed plain text markdown
  bullets bullet lists list numbered sentences paragraphs headings tables formats formatting
  tone neutral professional conversational straightforward writing style examples steps
  step-by-step structured checklists checklist table heading format without jargon
  accessible accessibility screen reader font large larger contrast high color colour cues only emoji emojis
  a an the i me my you your with in to for when on of by at and then please always first before after
  give tell put start lead receive follow followed keep be use using need prefer avoid do not no never
`.trim().split(/\s+/u));

function portable(draft: Draft): boolean {
  if (draft.scope !== "project" || draft.key !== undefined) return false;
  const text = draft.text;
  const rest = text.toLowerCase().replace(accessibility, "").replace(durable, "")
    .replace(/[.!。！]$/u, "").replace(chinese, " ");
  return rest.split(/[\s,，、]+/u).every(word => !word || english.has(word));
}

export function scopeInput(prompt: string): boolean {
  const item = proposal(prompt);
  return item !== undefined && (!item.explicit || item.portable || personalIntent(prompt.trim()));
}

export function scopedDraft(prompt: string, classification?: Classification): Draft | undefined {
  const item = proposal(prompt);
  if (!item) return undefined;
  if (classification === "personal" && item.portable) {
    return { ...item.draft, scope: "global", kind: "rule" };
  }
  if (item.explicit || classification === "project" || classification === "personal") return item.draft;
  return undefined;
}
