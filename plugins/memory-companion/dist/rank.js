const chinese = new Intl.Segmenter("zh", { granularity: "word" });
const common = new Set(`
  一个 一下 什么 多少 如何 怎么 为什么 现在 这个 那个 这些 这里 我们 你们 今天 接下来
  是否 可以 能否 应该 需要 知道 帮忙 看看 记住 以后 每次 之前 之后 先要 必须 不要
  当前 项目 默认 相关 设置 配置 使用 规则 继续 处理 操作 执行 开始 进行 修改 更新
  检查 生成 任务 工作 代码 文件 内容 问题 信息 一些 还有 请问 告诉
  the and for from into with our your you this that these those have has are was its not will
  how why when what where which before after about now next first every always never should
  could would can must please help tell show find get set use using run check make change update
  project file code work current task remember rule default config configuration settings
`.trim().split(/\s+/u));
function terms(text) {
    const result = new Map();
    const normalized = text.normalize("NFKC").replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
    for (const token of normalized.match(/[\p{Script=Han}]+|[a-z0-9]+(?:[._-][a-z0-9]+)*/gu) ?? []) {
        if (/\p{Script=Han}/u.test(token)) {
            // Word boundaries avoid manufacturing a match across two unrelated phrases.
            for (const { segment } of chinese.segment(token)) {
                if (segment.length > 1 && !common.has(segment))
                    result.set(segment, 3);
            }
            continue;
        }
        const parts = token.split(/[._-]/);
        if (parts.length > 1 && /[a-z]/.test(token))
            result.set(token, 16);
        for (const word of parts) {
            if (word.length < 3 || common.has(word) || !/[a-z]/.test(word))
                continue;
            const stem = word.replace(/^(.{4,}?)(?:ments?|ing|ed|s)$/, "$1");
            if (!common.has(stem))
                result.set(stem, Math.max(result.get(stem) ?? 0, parts.length > 1 ? 1 : 3));
        }
    }
    return result;
}
export function rank(query, notes) {
    const wanted = terms(query);
    if (!wanted.size)
        return [];
    const matches = [];
    for (const note of notes) {
        let score = 0;
        for (const [term, weight] of terms(`${note.key ?? ""} ${note.text}`)) {
            const queryWeight = wanted.get(term);
            // Different identifiers can share several components without naming the same setting.
            if (queryWeight && (weight > 1 || queryWeight > 1))
                score += Math.max(weight, queryWeight);
        }
        if (score >= 3)
            matches.push({ note, score });
    }
    // Input is newest first; a tie must not prefer an older rule.
    return matches.sort((a, b) => b.score - a.score).slice(0, 5).map(({ note }) => note);
}
