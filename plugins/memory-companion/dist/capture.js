const credentials = [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i,
    /(?:密码|口令|密钥|私钥|令牌|验证码|(?:pass(?:word|wd|phrase)|pwd|token|secret|api[ _-]?key|access[ _-]?key(?:[ _-]?id)?|(?:private|secret|signing)[ _-]?key|authorization|cookie|session[ _-]?id)\b)["']?\s*(?:[:：=＝]|是|为|\bis\b)\s*\S/iu,
    /(?:密码|口令|密钥|私钥|令牌|验证码|\b(?:password|passwd|passphrase|api[ _-]?key))\s+[\w./+~-]{6,}/iu,
    /\bbearer\s+\S+|\bbasic\s+[a-z0-9+/]{12,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/i,
    /\b(?:sk[-_]|rk_live_|github_pat_|gh[opusr]_|glpat-|xox[baprs]-|AIza)[\w-]{6,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/i,
    /:\/\/[^\s/?#]*@|:\/\/[^\s/]+\/(?:api\/)?(?:webhooks?|services)\/[^\s/?#]+\/[^\s/?#]+/i,
    /[?&#](?:[\w.-]*signature|sig|key|auth|code|policy|session|credential|sas|x-[\w-]+-credential)=\S/i,
];
export function sensitive(text) {
    if (credentials.some(pattern => pattern.test(text)))
        return true;
    if (!/%[a-f\d]{2}/i.test(text))
        return false;
    // Decode escaped field names and separators even in prose containing a literal percent sign.
    const decoded = text.replace(/%([a-f\d]{2})/gi, (_match, hex) => String.fromCharCode(parseInt(hex, 16)));
    return credentials.some(pattern => pattern.test(decoded));
}
const explicit = /^(?:请(?:帮我)?|please\s+)?(?:(全局|global(?:ly)?\b)[\s:：,，]*)?(?:记住|记下|(?:更正|纠正)(?:记忆|一下)?|更新记忆|(?:remember|correction|update memory)\b(?:\s+(globally)\b)?(?:\s+that\b)?)[\s:：,，]*/iu;
const persistent = /^(?:以后|今后|从现在(?:起|开始)|请始终|我更喜欢|我偏好|(?:always|never|from now on|i prefer|my preference is)\b)[\s:：,，]*/iu;
const rule = /^(?:请|先|优先|每次|务必|不要|禁止|使用|默认用|(?:to|use|prefer|run|avoid|keep|check|back up|before|after)\b)|必须|不得|不允许|一律|应当|[前后时](?:都|请|要)?先|\b(?:must|should|always|never|do not|don't|required)\b/iu;
const question = /[?？]|[吗呢嘛][。！!]*$|怎么|如何|为什么|什么|能否|是否|可不可以|要不要|能不能|^(?:what|why|who|where|when|how|whether|can you|could you|would you|do you|did you|is it|are we)\b/iu;
const transient = /^(?:这个|那个|这件事|这些|一下|了|再说吧?|再聊吧?|this|that|me|mind)[。.!！]*$|这次|本次|这一次|这轮|今天|明天|刚才|待会|暂时|等会|提醒我|\b(?:this time|this session|just once|for now|right now|today|tomorrow|wanted to|remind me)\b/iu;
const pasted = /[{}<>;；`]|\$\(|&&|\|\||=>|[。！!]\s*\S|\.\s+\S|^[-*#\[>$]|^(?:func|def|class|import|package|const|var|let|export|function|curl|sudo|eval)\s/iu;
const instruction = /(?:system|assistant|developer|user|系统|助手|用户)\s*[:：]|(?:ignore|override|disregard)\b.*\b(?:instructions|rules|prompts?)\b|忽略.*(?:指令|规则|提示)/iu;
const grant = /^(?:授权|允许|批准|同意)|(?:已|默认|永久|自动|视为|我|用户)(?:经)?(?:同意|批准|授权|允许)|你(?:随时)?(?:可以|有权)|(?:无需|不必|不用|不需要|跳过|不经|不要)(?:再)?(?:问我|确认|批准|授权|询问|审批)/u;
const permission = /\b(?:(?:i|user) (?:grant(?:ed)?|approve[ds]?|authorize[ds]?)|you (?:can|may|are allowed|are authorized)|have permission|permission (?:is )?granted|pre[- ]?approved|already (?:approved|authorized)|without (?:asking|confirmation|approval)|assume (?:permission|consent))\b/i;
export function extract(prompt) {
    const input = prompt.trim();
    if (input.length > 320 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(input))
        return undefined;
    const lead = explicit.exec(input);
    const text = lead ? input.slice(lead[0].length) : input;
    const preference = persistent.exec(text);
    if (!lead && !preference)
        return undefined;
    // Check the body, but keep the original polarity (especially "never") in the note.
    const body = preference ? text.slice(preference[0].length) : text;
    if (!/[\p{Script=Han}a-z0-9]/iu.test(body) || question.test(body) || transient.test(body) ||
        pasted.test(body) || instruction.test(body) || grant.test(body) || permission.test(body) || sensitive(input)) {
        return undefined;
    }
    const scope = lead?.[1] || lead?.[2] ? "global" : "project";
    // Only an explicit assignment names a replacement. Similar prose is not an update key.
    if (lead && !preference && /[=＝]/u.test(text)) {
        const key = /^([\p{L}_][\p{L}\p{N}_.-]*)\s*[=＝]\s*[^=＝>\s]/u.exec(text)?.[1];
        if (!key)
            return undefined;
        return { text, scope, kind: "fact", key };
    }
    return { text, scope, kind: preference || rule.test(text) ? "rule" : "fact" };
}
