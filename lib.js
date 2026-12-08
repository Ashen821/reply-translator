/**
 * reply-translator 纯逻辑层。
 *
 * 这里不引用 DOM、jQuery 或 SillyTavern 全局，方便在 Node 里直接做单元测试
 * （见 test/lib.test.mjs）。index.js 负责所有 UI 与运行时胶水。
 */

export const EXT_NAME = 'reply-translator';

/** 历史记录保留条数（需求：至少保留最近三次） */
export const HISTORY_LIMIT = 3;

/** 每次请求都追加的通用规则，优先级高于具体预设 */
export const BASE_RULES = [
    '通用规则（优先级最高，与上面的风格要求冲突时以本节为准）：',
    '1. 只输出译文本身。不要输出任何前言、后记、说明、标题或代码块围栏。',
    '2. 完整保留原文的 Markdown 语法（**加粗**、*斜体*、> 引用、列表、表格）、HTML 标签与换行结构。',
    '3. 形如 {{char}}、{{user}}、{{...}} 的模板宏必须原样保留：不要翻译，也不要替换成具体名字。',
    '4. 形如 [[BLOCK_0]]、[[BLOCK_1]] 的占位符代表不允许翻译的代码、HTML 或宏。必须原样照抄，数量和先后顺序都不能改变，也不能翻译或增删。',
    '5. 代码块、行内代码、命令行、URL、数字与骰点表达式（如 1d20+5、2d6+3）保持原样，不要计算结果。',
    '6. 如果原文已经是简体中文，原样返回，不要改写。',
].join('\n');

/** 占位符前缀，形如 [[BLOCK_3]] */
const PROTECT_TOKEN = 'BLOCK_';

/**
 * 把不该被翻译的片段挖出来换成占位符，避免模型改写它们。
 *
 * 处理顺序很关键：先整块（代码围栏、script/style、宏），再单个标签。
 * @param {string} text
 * @returns {{ masked: string, blocks: string[] }}
 */
export function maskProtected(text) {
    /** @type {string[]} */
    const blocks = [];
    const keep = (value) => {
        blocks.push(value);
        return `[[${PROTECT_TOKEN}${blocks.length - 1}]]`;
    };

    let masked = String(text ?? '');

    // 1. ``` 围栏代码
    masked = masked.replace(/```[\s\S]*?```/g, keep);
    // 2. script / style 整块
    masked = masked.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, keep);
    // 3. HTML 注释
    masked = masked.replace(/<!--[\s\S]*?-->/g, keep);
    // 4. SillyTavern 宏 {{...}}
    masked = masked.replace(/\{\{[\s\S]{0,300}?\}\}/g, keep);
    // 5. 剩下的 HTML 标签
    masked = masked.replace(/<\/?[a-zA-Z][^<>]{0,500}>/g, keep);

    // 上面是按「类别」依次挖的，占位符编号和它们在正文里的先后顺序不一致。
    // 这里按出现位置重新编号，保证 [[BLOCK_0]] 一定在最前面，还原时才能按顺序填回去。
    const provisional = blocks.map((_, index) => `[[${PROTECT_TOKEN}${index}]]`);
    const ordered = provisional
        .map((token, index) => ({ index, at: masked.indexOf(token) }))
        .filter((item) => item.at >= 0)
        .sort((a, b) => a.at - b.at);

    for (const [order, item] of ordered.entries()) {
        masked = masked.split(provisional[item.index]).join(`[[${PROTECT_TOKEN}TMP_${order}]]`);
    }
    for (const order of ordered.keys()) {
        masked = masked.split(`[[${PROTECT_TOKEN}TMP_${order}]]`).join(`[[${PROTECT_TOKEN}${order}]]`);
    }

    return { masked, blocks: ordered.map((item) => blocks[item.index]) };
}

/**
 * 把占位符换回原文。占位符被模型改动过就抛错——宁可这次不生效，也不能把状态栏写坏。
 * @param {string} text
 * @param {string[]} blocks
 * @returns {string}
 */
export function restoreProtected(text, blocks) {
    if (!Array.isArray(blocks) || blocks.length === 0) return String(text ?? '');

    let out = String(text ?? '');

    // 先确认每个占位符都恰好出现一次
    for (let index = 0; index < blocks.length; index++) {
        const token = `[[${PROTECT_TOKEN}${index}]]`;
        const occurrences = out.split(token).length - 1;
        if (occurrences !== 1) {
            throw new Error(
                `模型把占位符 ${token} 弄丢了或改动了（期望 1 处，实际 ${occurrences} 处）。为避免破坏状态栏/代码，本次翻译没有应用。可以重试一次，或在设置里关掉「保护代码块与标签」。`,
            );
        }
    }

    // 再按顺序替换，顺便验证顺序
    let cursor = 0;
    for (let index = 0; index < blocks.length; index++) {
        const token = `[[${PROTECT_TOKEN}${index}]]`;
        const at = out.indexOf(token, cursor);
        if (at === -1) {
            throw new Error(`占位符顺序被模型打乱了（${token}），本次翻译没有应用。`);
        }
        out = out.slice(0, at) + blocks[index] + out.slice(at + token.length);
        cursor = at + blocks[index].length;
    }

    return out;
}

export const DEFAULT_PRESETS = [
    {
        id: 'en-zh',
        name: '英文 → 中文（跑团 / DND）',
        system: [
            '你是一位资深的中文 TRPG 译者，长期翻译《龙与地下城》《克苏鲁的呼唤》等桌面角色扮演文本。请把下面这段英文翻译成简体中文。',
            '译文要求：',
            '- 术语使用跑团圈通行译法（advantage 优势、saving throw 豁免检定、Armor Class 护甲等级、difficulty class 难度等级、HP 生命值等；AC、DC、HP、d20 这类缩写可保留英文）。',
            '- 骰点写法原样保留，例如 1d20+5、2d6，不要换算成结果。',
            '- 对话、动作描写、心理描写保持原有的叙述视角与语气，不要改写成书面报告腔。',
            '- 不要添加原文没有的内容，不要解释，不要总结。',
        ].join('\n'),
    },
    {
        id: 'ja-zh',
        name: '日文 → 中文（轻小说 / 视觉小说）',
        system: [
            '你是一位专业的中日文学译者，长期翻译日本轻小说与视觉小说。请把下面这段日文翻译成简体中文。',
            '译文要求：',
            '- 保留原文的叙述节奏、段落切分和语气层次；敬语、亲疏关系用中文的自然表达体现，不要生硬直译成「我明白了的说」这类伪日式句式。',
            '- 拟声词、拟态词翻译成中文对应表达，不要保留片假名。',
            '- 人名、地名、专有名词按通行译法处理；没有通行译法时统一使用音译或保留日文原字，全篇保持一致。',
            '- 不要添加原文没有的内容，不要解释，不要总结。',
        ].join('\n'),
    },
    {
        id: 'auto',
        name: '通用 / 自动检测语言',
        system: [
            '你是一位专业的文学译者。请先识别下面这段文本的语言，再把它翻译成简体中文。',
            '译文要求：',
            '- 忠实传达原意，保留原有段落结构、换行和语气。',
            '- 人名、地名、专有名词前后译法保持一致。',
            '- 不要添加原文没有的内容，不要解释，不要总结。',
        ].join('\n'),
    },
];

/**
 * 连接方式：
 *   host   = 直接用酒馆当前选中的主 API（Vertex / Google / 其它任何配好的连接都自动沿用）
 *   custom = 自己填地址和 Key，走独立通道
 */
export const API_MODE = {
    HOST: 'host',
    CUSTOM: 'custom',
};

/**
 * 把任意输入归一成合法连接方式，非法值回落到 host。
 * @param {unknown} raw
 * @returns {'host'|'custom'}
 */
export function normalizeApiMode(raw) {
    return String(raw ?? '').trim().toLowerCase() === API_MODE.CUSTOM ? API_MODE.CUSTOM : API_MODE.HOST;
}

/** 可用的思考强度档位（和酒馆 reasoning_effort 的取值一致） */
export const REASONING_LEVELS = ['auto', 'min', 'low', 'medium', 'high', 'max'];

/** custom 模式下的思考参数兼容协议 */
export const REASONING_PROTOCOLS = [
    'auto',
    'openai',
    'thinking',
    'enable_thinking',
    'nested_reasoning',
    'none',
];

/**
 * 归一化思考强度。空值表示「跟聊天保持一致 / 不单独设置」。
 * @param {unknown} raw
 * @returns {string} '' 或 REASONING_LEVELS 里的一个
 */
export function normalizeReasoningLevel(raw) {
    const value = String(raw ?? '').trim().toLowerCase();
    return REASONING_LEVELS.includes(value) ? value : '';
}

/**
 * 归一化思考协议兼容模式。非法值回落到 auto。
 * @param {unknown} raw
 * @returns {'auto'|'openai'|'thinking'|'enable_thinking'|'nested_reasoning'|'none'}
 */
export function normalizeReasoningProtocol(raw) {
    const value = String(raw ?? '').trim().toLowerCase();
    return REASONING_PROTOCOLS.includes(value) ? /** @type {any} */ (value) : 'auto';
}

/**
 * 判断模型是不是 Gemini 4 系。
 *
 * 4 系在思考强度上的限制和别的模型不一样：只认 low / medium / high，
 * 发 minimal 或者老的「思考预算」数字，Vertex 会直接返回 400。
 * @param {unknown} model
 * @returns {boolean}
 */
export function isGemini4(model) {
    return /gemini[-_]?4/i.test(String(model ?? ''));
}

/**
 * 把用户选的档位换算成这个模型实际能接受的档位。
 *
 * 目前只处理 Gemini 4：min / auto 之外一律夹到 low~high 区间，
 * min 映射成 low（4 系没有更低的档），避免直接 400。
 * @param {string} level 已归一化的档位，空串表示跟随聊天
 * @param {unknown} model 目标模型名
 * @returns {{ level: string, adjusted: boolean, note: string }}
 */
export function resolveReasoningForModel(level, model) {
    const normalized = normalizeReasoningLevel(level);
    if (!normalized) {
        return { level: '', adjusted: false, note: '' };
    }

    if (!isGemini4(model)) {
        return { level: normalized, adjusted: false, note: '' };
    }

    if (normalized === 'auto') {
        return { level: 'auto', adjusted: false, note: '' };
    }

    if (normalized === 'min') {
        return {
            level: 'low',
            adjusted: true,
            note: 'Gemini 4 没有「最小」档，已自动按「低」发送。',
        };
    }

    if (normalized === 'max') {
        return {
            level: 'high',
            adjusted: true,
            note: 'Gemini 4 最高只有「高」档，已自动按「高」发送。',
        };
    }

    return { level: normalized, adjusted: false, note: '' };
}

/**
 * 按指定协议生成单次请求的思考参数补丁。
 * @param {string} protocol
 * @param {string} level
 * @param {unknown} model
 * @returns {Record<string, any>}
 */
export function buildReasoningPatch(protocol, level, model) {
    const normalizedLevel = normalizeReasoningLevel(level);
    const normalizedProtocol = normalizeReasoningProtocol(protocol);
    if (!normalizedLevel || normalizedProtocol === 'none') {
        return {};
    }

    // auto 档位表示交给模型自行判断，不强制注入参数
    if (normalizedLevel === 'auto') {
        return {};
    }

    if (normalizedProtocol === 'openai') {
        if (isGemini4(model)) {
            const resolved = resolveReasoningForModel(normalizedLevel, model);
            return resolved.level ? { reasoning_effort: resolved.level } : {};
        }
        const effortMap = {
            min: 'minimal',
            low: 'low',
            medium: 'medium',
            high: 'high',
            max: 'high',
        };
        return { reasoning_effort: effortMap[normalizedLevel] ?? normalizedLevel };
    }

    if (normalizedProtocol === 'thinking') {
        return {
            thinking: {
                type: normalizedLevel === 'min' ? 'disabled' : 'enabled',
            },
        };
    }

    if (normalizedProtocol === 'enable_thinking') {
        return {
            enable_thinking: normalizedLevel !== 'min',
        };
    }

    if (normalizedProtocol === 'nested_reasoning') {
        if (normalizedLevel === 'min') {
            return { reasoning: { enabled: false } };
        }
        const effort = normalizedLevel === 'max' ? 'high' : normalizedLevel;
        return { reasoning: { effort } };
    }

    return {};
}

/**
 * 为 custom 模式生成按优先级排序的思考参数尝试序列（含保底降级）。
 *
 * auto 模式下优先发送标准 reasoning_effort；若上游 400 拒绝或静默忽略，
 * 按模型家族依次尝试 thinking / enable_thinking / nested_reasoning，最终保底剥离思考参数。
 *
 * @param {{ level?: string, protocol?: string, model?: string }} options
 * @returns {Array<{ protocol: string, patch: Record<string, any>, label: string, isFallback: boolean }>}
 */
export function buildCustomReasoningAttempts({ level, protocol, model }) {
    const normalizedLevel = normalizeReasoningLevel(level);
    const normalizedProtocol = normalizeReasoningProtocol(protocol);
    const modelName = String(model ?? '');

    if (!normalizedLevel || normalizedLevel === 'auto' || normalizedProtocol === 'none') {
        return [{ protocol: 'none', patch: {}, label: '不传思考参数', isFallback: false }];
    }

    const labelMap = {
        openai: 'OpenAI (reasoning_effort)',
        thinking: 'GLM/DeepSeek (thinking)',
        enable_thinking: 'Qwen (enable_thinking)',
        nested_reasoning: '嵌套对象 (reasoning)',
        none: '无思考参数（保底）',
    };

    const makeAttempt = (proto, isFallback) => ({
        protocol: proto,
        patch: buildReasoningPatch(proto, normalizedLevel, modelName),
        label: labelMap[proto] ?? proto,
        isFallback,
    });

    if (normalizedProtocol !== 'auto') {
        return [
            makeAttempt(normalizedProtocol, false),
            makeAttempt('none', true),
        ];
    }

    // auto 模式：优先发 reasoning_effort，再按模型特征准备备选协议，最后无参数保底
    const order = ['openai'];
    if (/qwen|qwq/i.test(modelName)) {
        order.push('enable_thinking', 'thinking', 'nested_reasoning');
    } else {
        order.push('thinking', 'nested_reasoning', 'enable_thinking');
    }

    const attempts = [];
    const seenJson = new Set();
    for (let i = 0; i < order.length; i += 1) {
        const attempt = makeAttempt(order[i], i > 0);
        const key = JSON.stringify(attempt.patch);
        if (key === '{}' || seenJson.has(key)) continue;
        seenJson.add(key);
        attempts.push(attempt);
    }
    attempts.push(makeAttempt('none', true));
    return attempts;
}

/**
 * 判断 HTTP 错误响应是否由思考参数不被支持/格式不兼容引起。
 * @param {number} status HTTP 状态码
 * @param {unknown} rawText 响应正文或错误信息
 * @returns {boolean}
 */
export function isReasoningParamError(status, rawText) {
    if (status !== 400 && status !== 422) return false;
    const text = String(rawText ?? '');
    return /reasoning|thinking|enable_thinking|effort|unknown\s+(field|parameter|argument)|unrecognized|unsupported|extra\s+inputs?\s+are\s+not\s+permitted|invalid\s+parameter|unexpected\s+keyword/i.test(
        text,
    );
}

/**
 * 判断 200 响应是否属于「思考吃光 token 导致正文为空」（常见于思考关闭参数被静默忽略）。
 * @param {any} data
 * @returns {boolean}
 */
export function isSilentReasoningExhaustion(data) {
    if (!data || typeof data !== 'object') return false;
    if (extractCompletionText(data).trim()) return false;
    const choice = Array.isArray(data.choices) ? data.choices[0] : null;
    const message = choice?.message;
    return Boolean(
        message?.reasoning_content ||
            message?.reasoning ||
            choice?.reasoning_content ||
            choice?.reasoning,
    );
}

/** 默认的 custom API 预设模板 */
export const DEFAULT_API_PRESET = {
    id: 'default-custom',
    name: '默认接口',
    baseUrl: '',
    apiKey: '',
    model: '',
    reasoning: '',
    reasoningProtocol: 'auto',
    temperature: 0.3,
    maxTokens: 4096,
};

/** 默认设置。注意：这是一份模板，使用前必须深拷贝。 */
export const DEFAULT_SETTINGS = {
    api: {
        /** host = 沿用酒馆主 API；custom = 独立填写 */
        mode: API_MODE.HOST,
        /** host 模式下单独指定翻译用模型，留空 = 跟聊天用同一个 */
        hostModel: '',
        /**
         * host 模式下翻译用的思考强度，留空 = 跟聊天用同一个。
         * 取值：auto / min / low / medium / high / max
         * 注意 Gemini 4 系只认 low/medium/high，填 min 会被上游拒绝。
         */
        hostReasoning: '',
        /** custom 模式下的思考强度，留空 = 不传 */
        customReasoning: '',
        /** custom 模式下的思考参数兼容协议 */
        reasoningProtocol: 'auto',
        baseUrl: '',
        apiKey: '',
        model: '',
        temperature: 0.3,
        maxTokens: 4096,
        chunkChars: 8000,
    },
    apiPresets: [DEFAULT_API_PRESET],
    activeApiPresetId: DEFAULT_API_PRESET.id,
    presets: DEFAULT_PRESETS,
    activePresetId: 'en-zh',
    glossary: '',
    contextMessages: 0,
    /** display = 只改显示（原文仍进上下文）；rewrite = 直接改写消息内容 */
    applyMode: 'display',
    /** 代码块 / HTML 标签 / {{宏}} 不送去翻译 */
    protectCode: true,
    /** true = 不分段，整条一次性发出去 */
    noChunk: false,
    fabEnabled: true,
    fabPos: { right: 14, bottom: 140 },
    history: [],
};

// ---------------------------------------------------------------------------
// 数值与格式
// ---------------------------------------------------------------------------

/**
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
export function clampNumber(value, min, max, fallback) {
    const n = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

/**
 * @param {number} ms
 * @returns {string} 形如 "12.3s"
 */
export function formatDuration(ms) {
    const seconds = Math.max(0, Number(ms) || 0) / 1000;
    return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
}

// ---------------------------------------------------------------------------
// 端点与设置校验
// ---------------------------------------------------------------------------

/**
 * 把用户填写的地址规范成 base URL。
 * 接受 "api.example.com/v1"、"https://api.example.com/v1/"、
 * 以及误粘贴的完整端点 "https://api.example.com/v1/chat/completions"。
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeBaseUrl(raw) {
    let url = String(raw ?? '').trim();
    if (!url) return '';
    if (!/^https?:\/\//i.test(url)) {
        url = `https://${url}`;
    }
    url = url.replace(/\/+$/, '');
    url = url.replace(/\/chat\/completions$/i, '');
    return url.replace(/\/+$/, '');
}

/**
 * 校验 API 配置。连接方式为 host（沿用主 API）时不校验地址和模型——
 * 那些由酒馆的连接设置负责，扩展这层没必要重复拦一次。
 * @param {{ baseUrl?: string, model?: string, mode?: string }} api
 * @returns {string[]} 空数组表示配置可用
 */
export function validateApiConfig(api) {
    if (normalizeApiMode(api?.mode) === API_MODE.HOST) {
        return [];
    }

    const errors = [];
    const baseUrl = normalizeBaseUrl(api?.baseUrl);
    if (!baseUrl) {
        errors.push('还没有填写 API 地址');
    } else {
        try {
            const parsed = new URL(baseUrl);
            if (!parsed.hostname) errors.push(`API 地址不合法：${baseUrl}`);
        } catch {
            errors.push(`API 地址不合法：${baseUrl}`);
        }
    }
    if (!String(api?.model ?? '').trim()) {
        errors.push('还没有填写模型名');
    }
    return errors;
}

// ---------------------------------------------------------------------------
// 提示词组装
// ---------------------------------------------------------------------------

/** Markdown 表格的分隔行，例如 `| :--- | :--- | :--- |` */
const TABLE_SEPARATOR = /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$/;

/** 表头行里会出现的字样 */
const TABLE_HEADER_WORDS = /原文|译名|译法|变体|分类|备注/;

/**
 * 去掉 Markdown 的强调标记，术语表里的 **粗体** 不该进提示词。
 * @param {string} value
 * @returns {string}
 */
function stripEmphasis(value) {
    return String(value ?? '')
        .replace(/\*\*/g, '')
        .replace(/`/g, '')
        .trim();
}

/**
 * 把术语表原始文本切成条目。
 *
 * 支持两种写法，可以混用：
 *   1. 纯文本：每行一条 `原文 => 译文`
 *   2. Markdown 表格：`| 原文 | 译文 | 备注 |`，从聊天里直接粘过来的那种表格
 *
 * 表格里会被自动丢掉的行：分隔线（|---|---|）、表头、以及第二列为空的分类行
 * （比如 `| **【主角团与专属伴宠】** | | |`）。
 * 第三列如果有内容，会作为说明拼在译文后面。
 *
 * 空行和 # 开头的行一律忽略。
 * @param {unknown} raw
 * @returns {string[]}
 */
export function normalizeGlossary(raw) {
    /** @type {string[]} */
    const terms = [];

    for (const rawLine of String(raw ?? '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.startsWith('#')) continue;

        if (!line.includes('|')) {
            terms.push(line);
            continue;
        }

        if (TABLE_SEPARATOR.test(line)) continue;

        const cells = line
            .replace(/^\|/, '')
            .replace(/\|$/, '')
            .split('|')
            .map(stripEmphasis);

        const source = cells[0] ?? '';
        const target = cells[1] ?? '';
        // 分类行：只有第一格有字
        if (!source || !target) continue;
        // 表头行：两格都是「原文 / 译名 / 分类」这类字样
        if (TABLE_HEADER_WORDS.test(source) && TABLE_HEADER_WORDS.test(target)) continue;

        const note = cells[2] ?? '';
        terms.push(note ? `${source} => ${target}（${note}）` : `${source} => ${target}`);
    }

    return terms;
}

/**
 * @param {string[]} terms
 * @returns {string}
 */
export function formatGlossary(terms) {
    return [
        '术语表（`原文 => 指定译名`；括号里是该词的用途或禁忌说明，只帮你理解语境，不要写进译文）：',
        ...terms.map((term) => `- ${term}`),
    ].join('\n');
}

/**
 * 最终 system prompt = 预设正文 + 术语表 + 通用规则。
 * @param {{ system?: string } | null | undefined} preset
 * @param {unknown} glossary
 * @returns {string}
 */
export function buildSystemPrompt(preset, glossary) {
    const parts = [];
    const body = String(preset?.system ?? '').trim();
    if (body) parts.push(body);

    const terms = normalizeGlossary(glossary);
    if (terms.length > 0) parts.push(formatGlossary(terms));

    parts.push(BASE_RULES);
    return parts.join('\n\n');
}

/**
 * 组装 user 消息。没有上文时直接给原文，避免多余的标签被模型照抄。
 * @param {string} text
 * @param {string[]} [contextBlocks] 已经格式化好的上文行
 * @returns {string}
 */
export function buildUserContent(text, contextBlocks = []) {
    const body = String(text ?? '');
    const blocks = Array.isArray(contextBlocks)
        ? contextBlocks.filter((block) => typeof block === 'string' && block.trim())
        : [];
    if (blocks.length === 0) return body;

    return [
        '【以下是对话上文，仅供理解语境，不要翻译】',
        ...blocks,
        '',
        '【以下是需要翻译的内容】',
        body,
    ].join('\n');
}

// ---------------------------------------------------------------------------
// 分段
// ---------------------------------------------------------------------------

/**
 * 在句读/空格处硬切，保证返回的每段拼接起来与输入完全一致。
 * @param {string} text
 * @param {number} max
 * @returns {string[]}
 */
function hardSplit(text, max) {
    const out = [];
    let rest = text;

    while (rest.length > max) {
        let cut = max;
        for (const sep of ['\n', '。', '！', '？', '. ', '! ', '? ', '; ', ', ', ' ']) {
            const at = rest.lastIndexOf(sep, max - 1);
            if (at > max * 0.5) {
                cut = Math.min(max, at + sep.length);
                break;
            }
        }
        out.push(rest.slice(0, cut));
        rest = rest.slice(cut);
    }

    if (rest) out.push(rest);
    return out;
}

/**
 * 按空行分段后装箱；超长段落再硬切。不变式：chunks.join('') === text。
 * @param {string} text
 * @param {number} maxChars
 * @returns {string[]}
 */
export function splitIntoChunks(text, maxChars) {
    const src = String(text ?? '');
    const max = Math.max(200, Math.round(Number(maxChars)) || 8000);
    if (!src) return [];
    if (src.length <= max) return [src];

    const parts = src.split(/(\n{2,})/);
    const chunks = [];
    let buffer = '';

    for (const part of parts) {
        if (!part) continue;

        if (buffer.length + part.length <= max) {
            buffer += part;
            continue;
        }

        if (buffer) {
            chunks.push(buffer);
            buffer = '';
        }

        if (part.length <= max) {
            buffer = part;
            continue;
        }

        for (const piece of hardSplit(part, max)) {
            if (buffer.length + piece.length > max) {
                chunks.push(buffer);
                buffer = '';
            }
            buffer += piece;
        }
    }

    if (buffer) chunks.push(buffer);
    return chunks;
}

// ---------------------------------------------------------------------------
// 响应解析
// ---------------------------------------------------------------------------

/**
 * TauriTavern 生成失败时会用 `tauritavern-error-*` 开头的 id 包一层假 completion，
 * 这里把它识别出来，避免把错误文本当成译文写进聊天记录。
 * @param {any} data
 * @returns {boolean}
 */
export function isErrorCompletion(data) {
    if (!data || typeof data !== 'object') return false;
    const id = String(data.id ?? '');
    if (id.startsWith('tauritavern-error')) return true;
    if (data.error === true) return true;
    return typeof data.error === 'object' && data.error !== null;
}

/**
 * 从各种可能的 completion 形状里取出正文。
 * @param {any} data
 * @returns {string}
 */
export function extractCompletionText(data) {
    if (typeof data === 'string') return data;
    if (!data || typeof data !== 'object') return '';

    const choice = data.choices?.[0];
    const candidates = [
        choice?.message?.content,
        choice?.text,
        choice?.delta?.content,
        data.content,
        data.text,
    ];

    for (const candidate of candidates) {
        if (typeof candidate === 'string') return candidate;
        if (Array.isArray(candidate)) {
            return candidate
                .map((part) => (typeof part === 'string' ? part : String(part?.text ?? '')))
                .join('');
        }
    }

    return '';
}

/**
 * 把上游返回的错误内容压成一行可读文本。
 * @param {any} data
 * @returns {string}
 */
export function extractErrorMessage(data) {
    if (!data) return '';
    if (typeof data === 'string') return data;
    const nested = data.error;
    if (typeof nested === 'string') return nested;
    if (nested && typeof nested === 'object') {
        const message = nested.message ?? nested.error ?? '';
        if (message) return String(message);
    }
    const text = extractCompletionText(data).trim();
    if (text) return text;
    if (typeof data.message === 'string') return data.message;
    return '';
}

/**
 * 从宿主 /status 或上游 /v1/models 返回体中提取去重并排序后的模型 ID 列表。
 * 兼容 OpenAI `{ data: [{ id }] }`、ST `{ models: [...] }` 及纯字符串数组等常见结构。
 * @param {any} data
 * @returns {string[]}
 */
export function extractModelIds(data) {
    if (!data) return [];
    const list = Array.isArray(data)
        ? data
        : Array.isArray(data.data)
            ? data.data
            : Array.isArray(data.models)
                ? data.models
                : Array.isArray(data.data?.models)
                    ? data.data.models
                    : [];

    const seen = new Set();
    for (const item of list) {
        let id = '';
        if (typeof item === 'string') {
            id = item.trim();
        } else if (item && typeof item === 'object') {
            id = String(item.id ?? item.name ?? item.model ?? '').trim();
        }
        if (id) seen.add(id);
    }
    return Array.from(seen).sort((a, b) => a.localeCompare(b));
}

/**
 * 模型返回了 200 但正文是空的——这几乎总是这几种原因之一，
 * 这里把能看出来的线索直接写成中文，免得用户对着「空内容」发呆。
 * @param {any} data
 * @returns {string} 多行说明，第一行是结论
 */
export function describeEmptyCompletion(data) {
    const choice = data && typeof data === 'object' ? data.choices?.[0] : undefined;
    const finishReason = String(choice?.finish_reason ?? '');
    const hasReasoning = Boolean(choice?.message?.reasoning_content || data?.reasoning_content);
    const keys = data && typeof data === 'object' ? Object.keys(data) : [];
    const lines = ['模型返回了空内容'];

    if (finishReason) lines.push(`· finish_reason=${finishReason}`);
    if (finishReason === 'length') {
        lines.push('· 输出被「最大输出」截断了：把 max_tokens 调大（思考型模型尤其容易被截断）');
    }
    if (hasReasoning) {
        lines.push('· 返回里只有思考内容 reasoning_content，正文为空：换 deepseek-chat 这类非思考模型试试');
    }
    if (!keys.includes('choices')) {
        lines.push(`· 返回里没有 choices 字段，实际字段是：${keys.join(', ') || '(空对象)'}`);
    }
    if (lines.length === 1) {
        lines.push('· 返回结构和预期不符，请看下面「诊断」里的原始内容');
    }
    return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 聊天记录
// ---------------------------------------------------------------------------

/**
 * 读一条消息上缓存的译文状态。
 *
 * 译文会一直留在消息上（`extra.rt_translation`），切换原文/译文只是改显示，
 * 所以来回切不需要重新调用 API。
 *
 * 原文被编辑过就认为缓存作废，返回 null。
 * @param {any} message
 * @returns {{mode: 'display'|'rewrite', original: string, translation: string, shown: boolean} | null}
 */
export function readTranslationState(message) {
    const extra = message?.extra;
    if (!extra || typeof extra !== 'object') return null;

    const translation = extra.rt_translation;
    if (typeof translation !== 'string' || !translation) return null;

    const mode = extra.rt_mode === 'rewrite' ? 'rewrite' : 'display';
    const original = typeof extra.rt_original === 'string' ? extra.rt_original : '';
    const current = String(message.mes ?? '');

    if (mode === 'display') {
        if (original && current !== original) return null;
        return { mode, original: original || current, translation, shown: Boolean(extra.display_text) };
    }

    // rewrite 模式：mes 只会在「原文」和「译文」两种状态之间切换
    if (current !== translation && original && current !== original) return null;
    return { mode, original: original || current, translation, shown: current === translation };
}

/**
 * 找最后一条 AI 消息的下标：跳过用户消息、空消息。
 * @param {any[]} chat
 * @returns {number} 找不到返回 -1
 */
export function findLastAiMessageId(chat) {
    if (!Array.isArray(chat)) return -1;
    for (let i = chat.length - 1; i >= 0; i--) {
        const message = chat[i];
        if (!message || message.is_user) continue;
        if (typeof message.mes !== 'string') continue;
        if (!message.mes.trim()) continue;
        if (message.mes.trim() === '...') continue;
        return i;
    }
    return -1;
}

/**
 * 收集上文消息（从 messageId 往前数，跳过用户消息）。
 * @param {any[]} chat
 * @param {number} messageId
 * @param {number} count
 * @param {number} [maxCharsPerMessage]
 * @returns {string[]}
 */
export function collectContextBlocks(chat, messageId, count, maxCharsPerMessage = 1200) {
    const limit = Math.max(0, Math.round(Number(count)) || 0);
    if (limit === 0 || !Array.isArray(chat)) return [];

    const blocks = [];
    for (let i = messageId - 1; i >= 0 && blocks.length < limit; i--) {
        const message = chat[i];
        if (!message || typeof message.mes !== 'string' || !message.mes.trim()) continue;
        // 上文按「谁说的」标注，给模型一点说话人线索
        const speaker = message.is_user ? '用户' : String(message.name || 'AI');
        let text = message.mes.trim();
        if (text.length > maxCharsPerMessage) {
            text = `${text.slice(0, maxCharsPerMessage)}…（截断）`;
        }
        blocks.unshift(`${speaker}：${text}`);
    }
    return blocks;
}

// ---------------------------------------------------------------------------
// 设置归一化
// ---------------------------------------------------------------------------

/**
 * 把持久化读出来的设置补齐成完整、可用的结构（容忍旧版本残缺数据）。
 * @param {any} raw
 * @returns {any}
 */
export function normalizeSettings(raw) {
    const defaults = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
    const source = raw && typeof raw === 'object' ? raw : {};
    const settings = { ...defaults, ...source };

    const api = source.api && typeof source.api === 'object' ? source.api : {};
    settings.api = {
        mode: normalizeApiMode(api.mode ?? defaults.api.mode),
        hostModel: String(api.hostModel ?? defaults.api.hostModel).trim(),
        hostReasoning: normalizeReasoningLevel(api.hostReasoning),
        customReasoning: normalizeReasoningLevel(api.customReasoning),
        reasoningProtocol: normalizeReasoningProtocol(api.reasoningProtocol),
        baseUrl: String(api.baseUrl ?? defaults.api.baseUrl).trim(),
        apiKey: String(api.apiKey ?? defaults.api.apiKey),
        model: String(api.model ?? defaults.api.model).trim(),
        temperature: clampNumber(api.temperature, 0, 2, defaults.api.temperature),
        maxTokens: Math.round(clampNumber(api.maxTokens, 16, 32000, defaults.api.maxTokens)),
        chunkChars: Math.round(clampNumber(api.chunkChars, 500, 200000, defaults.api.chunkChars)),
    };

    const rawApiPresets = Array.isArray(source.apiPresets)
        ? source.apiPresets
            .filter((preset) => preset && typeof preset === 'object' && typeof preset.id === 'string' && preset.id)
            .map((preset) => ({
                id: preset.id,
                name: String(preset.name ?? preset.id),
                baseUrl: String(preset.baseUrl ?? '').trim(),
                apiKey: String(preset.apiKey ?? ''),
                model: String(preset.model ?? '').trim(),
                reasoning: normalizeReasoningLevel(preset.reasoning),
                reasoningProtocol: normalizeReasoningProtocol(preset.reasoningProtocol),
                temperature: clampNumber(preset.temperature, 0, 2, settings.api.temperature),
                maxTokens: Math.round(clampNumber(preset.maxTokens, 16, 32000, settings.api.maxTokens)),
            }))
        : [];

    settings.apiPresets = rawApiPresets.length > 0
        ? rawApiPresets
        : [{
            id: DEFAULT_API_PRESET.id,
            name: DEFAULT_API_PRESET.name,
            baseUrl: settings.api.baseUrl,
            apiKey: settings.api.apiKey,
            model: settings.api.model,
            reasoning: settings.api.customReasoning,
            reasoningProtocol: settings.api.reasoningProtocol,
            temperature: settings.api.temperature,
            maxTokens: settings.api.maxTokens,
        }];

    const activeApiPreset = settings.apiPresets.find((preset) => preset.id === source.activeApiPresetId)
        ?? settings.apiPresets[0];
    settings.activeApiPresetId = activeApiPreset.id;

    // 当用户已有显式 apiPresets 时，把当前激活预设同步到 settings.api，保证校验与请求读取一致
    if (rawApiPresets.length > 0) {
        settings.api.baseUrl = activeApiPreset.baseUrl;
        settings.api.apiKey = activeApiPreset.apiKey;
        settings.api.model = activeApiPreset.model;
        settings.api.customReasoning = activeApiPreset.reasoning;
        settings.api.reasoningProtocol = activeApiPreset.reasoningProtocol;
        settings.api.temperature = activeApiPreset.temperature;
        settings.api.maxTokens = activeApiPreset.maxTokens;
    }

    const presets = Array.isArray(source.presets)
        ? source.presets
            .filter((preset) => preset && typeof preset === 'object' && typeof preset.id === 'string' && preset.id)
            .map((preset) => ({
                id: preset.id,
                name: String(preset.name ?? preset.id),
                system: String(preset.system ?? ''),
            }))
        : [];
    settings.presets = presets.length > 0 ? presets : defaults.presets;

    const activeExists = settings.presets.some((preset) => preset.id === source.activePresetId);
    settings.activePresetId = activeExists ? source.activePresetId : settings.presets[0].id;

    settings.glossary = String(source.glossary ?? '');
    settings.contextMessages = Math.round(clampNumber(source.contextMessages, 0, 20, 0));
    settings.applyMode = source.applyMode === 'rewrite' ? 'rewrite' : 'display';
    settings.protectCode = source.protectCode !== false;
    settings.noChunk = source.noChunk === true;
    settings.fabEnabled = source.fabEnabled !== false;

    const pos = source.fabPos && typeof source.fabPos === 'object' ? source.fabPos : {};
    settings.fabPos = {
        right: Math.round(clampNumber(pos.right, 4, 4000, defaults.fabPos.right)),
        bottom: Math.round(clampNumber(pos.bottom, 4, 4000, defaults.fabPos.bottom)),
    };

    settings.history = Array.isArray(source.history)
        ? source.history
            .filter((entry) => entry && typeof entry.translated === 'string')
            .slice(0, HISTORY_LIMIT)
            .map((entry) => ({
                translated: entry.translated,
                original: String(entry.original ?? ''),
                preset: String(entry.preset ?? ''),
                at: Number(entry.at) || 0,
                messageId: Number(entry.messageId) || 0,
            }))
        : [];

    return settings;
}
