/**
 * reply-translator — 用外部 LLM API 把酒馆里最新一条 AI 回复翻译成中文。
 *
 * 运行环境：TauriTavern（Tauri v2 + Rust 后端的 SillyTavern 移植版）。
 * 纯前端第三方扩展，没有 Node 服务端，所以是「页面层」扩展：
 *   - 网络请求走宿主已有的 /api/backends/chat-completions/generate 代理（由 Rust 发出，不受 CORS 限制）
 *   - 译文默认只改显示（message.extra.display_text），原文继续进上下文
 *
 * 入口由 manifest.json 的 hooks.activate 指定，模块顶层不放任何副作用，
 * 因为同一个 URL 可能既被作为 <script type="module"> 注入、又被 import() 一次。
 */

import {
    API_MODE,
    EXT_NAME,
    HISTORY_LIMIT,
    buildCustomReasoningAttempts,
    buildSystemPrompt,
    buildUserContent,
    clampNumber,
    collectContextBlocks,
    describeEmptyCompletion,
    extractCompletionText,
    extractErrorMessage,
    extractModelIds,
    findLastAiMessageId,
    formatDuration,
    isErrorCompletion,
    isReasoningParamError,
    isSilentReasoningExhaustion,
    maskProtected,
    normalizeApiMode,
    normalizeBaseUrl,
    normalizeGlossary,
    normalizeReasoningLevel,
    normalizeReasoningProtocol,
    normalizeSettings,
    readTranslationState,
    resolveReasoningForModel,
    restoreProtected,
    splitIntoChunks,
    validateApiConfig,
} from './lib.js';

const LOG = '[reply-translator]';
const PANEL_ID = 'rt_panel';
const FAB_ID = 'rt_fab';
const GENERATE_ENDPOINT = '/api/backends/chat-completions/generate';
const STATUS_ENDPOINT = '/api/backends/chat-completions/status';

/** @type {any} */
let ctx = null;
let initialized = false;

/** 运行态：同一时刻只允许一次翻译 */
let busy = false;
/** @type {AbortController | null} */
let abortController = null;
let elapsedTimer = 0;
let startedAt = 0;
let progressText = '';
/** 最近一次失败的原始返回，只放在内存里，不写进设置 */
let lastRawResponse = '';

const toast = {
    success: (msg) => (globalThis.toastr?.success?.(msg) ?? console.log(LOG, msg)),
    error: (msg) => (globalThis.toastr?.error?.(msg) ?? console.error(LOG, msg)),
    info: (msg) => (globalThis.toastr?.info?.(msg) ?? console.log(LOG, msg)),
};

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

/** @param {string} selector @param {ParentNode} [root] */
const qs = (selector, root = document) => root.querySelector(selector);

/**
 * @param {string} text
 * @param {number} limit
 * @returns {string}
 */
function truncate(text, limit = 200) {
    const value = String(text ?? '').replace(/\s+/g, ' ').trim();
    return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

/**
 * @param {() => void} fn
 * @param {number} wait
 */
function debounce(fn, wait = 400) {
    let timer = 0;
    return () => {
        clearTimeout(timer);
        timer = setTimeout(fn, wait);
    };
}

/**
 * 多行说明压成一行，便于放进 toast / 状态栏。
 * @param {unknown} value
 * @param {number} limit
 * @returns {string}
 */
function flattenMessage(value, limit = 180) {
    const text = String(value ?? '')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .join(' · ');
    return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

// ---------------------------------------------------------------------------
// 设置
// ---------------------------------------------------------------------------

/** @returns {any} 已归一化、且与 extensionSettings 共享引用的设置对象 */
function getSettings() {
    const store = ctx.extensionSettings;
    const settings = normalizeSettings(store[EXT_NAME]);
    store[EXT_NAME] = settings;
    return settings;
}

function saveSettings() {
    ctx.saveSettingsDebounced();
}

function getActivePreset(settings = getSettings()) {
    return (
        settings.presets.find((preset) => preset.id === settings.activePresetId) ??
        settings.presets[0] ??
        { id: 'fallback', name: '默认', system: '' }
    );
}

function getActiveApiPreset(settings = getSettings()) {
    return (
        settings.apiPresets.find((preset) => preset.id === settings.activeApiPresetId) ??
        settings.apiPresets[0]
    );
}

/**
 * 把选中的 API 预设字段同步到 settings.api，保证请求与校验读取一致。
 * @param {any} settings
 * @param {any} preset
 */
function applyApiPresetToSettings(settings, preset) {
    if (!settings?.api || !preset) return;
    settings.api.baseUrl = String(preset.baseUrl ?? '').trim();
    settings.api.apiKey = String(preset.apiKey ?? '');
    settings.api.model = String(preset.model ?? '').trim();
    settings.api.customReasoning = normalizeReasoningLevel(preset.reasoning);
    settings.api.reasoningProtocol = normalizeReasoningProtocol(preset.reasoningProtocol);
    settings.api.temperature = clampNumber(preset.temperature, 0, 2, 0.3);
    settings.api.maxTokens = Math.round(clampNumber(preset.maxTokens, 16, 32000, 4096));
}

// ---------------------------------------------------------------------------
// 网络：两种通道
//   1. host   —— 直接借酒馆当前选中的主 API（generateRaw 走的就是这条线，
//                Vertex / Google / 任意已配好的连接都自动生效，无需再填 Key）
//   2. custom —— 借宿主的 chat-completions 代理，用用户自己填的 base URL 和 key
// ---------------------------------------------------------------------------

/**
 * 取宿主的 generateRaw。它是酒馆官方的「用当前主 API 生成一段文本」入口，
 * 会把当前连接、模型、代理、Vertex 凭证全部沿用上。
 * @returns {((options: any) => Promise<any>) | null}
 */
function getHostGenerator() {
    const fn =
        ctx?.generateRaw ??
        globalThis.SillyTavern?.getContext?.()?.generateRaw ??
        null;
    return typeof fn === 'function' ? fn : null;
}

/** 当前主 API 的可读描述，用于状态栏和面板提示 */
function describeHostConnection() {
    try {
        const host = globalThis.SillyTavern?.getContext?.() ?? ctx ?? {};
        const source = host.oai_settings?.chat_completion_source;
        const model = host.getChatCompletionModel?.() ?? '';
        const api = host.main_api ?? '';
        const parts = [];
        if (api) parts.push(String(api));
        if (source) parts.push(String(source));
        if (model) parts.push(String(model));
        return parts.join(' / ');
    } catch {
        return '';
    }
}

/**
 * 用酒馆当前的主 API 生成一次。
 *
 * 想「同一个连接、换个模型」时不能只传 model 参数——generateRaw 只认设置里的模型。
 * 这里采用的做法是：临时把当前源的模型名换掉，发完立刻换回来。
 * 连接方式、API 地址、Vertex 凭证、区域、项目全都不动，所以不会影响正常聊天。
 *
 * @param {{ systemPrompt: string, userContent: string, maxTokens?: number, temperature?: number, signal?: AbortSignal }} options
 * @returns {Promise<string>}
 */
async function requestViaHost({ systemPrompt, userContent, maxTokens, temperature, signal }) {
    const generateRaw = getHostGenerator();
    if (!generateRaw) {
        throw new Error(
            '当前宿主没有提供 generateRaw，无法沿用主 API。请把「连接方式」改成「自己填 API 地址」，或在酒馆设置里更新版本。',
        );
    }

    if (signal?.aborted) {
        const aborted = new Error('已取消');
        aborted.name = 'AbortError';
        throw aborted;
    }

    const settings = getSettings();
    const options = {
        systemPrompt,
        prompt: userContent,
        // 让译文尽可能完整：温度压低，减少自由发挥
        temperature: clampNumber(temperature ?? settings.api.temperature, 0, 2, 0.3),
    };

    // 不同宿主的参数名不完全一致，只在明确需要时才传，避免把托管方不认识的字段带过去
    const limit = Math.round(clampNumber(maxTokens ?? settings.api.maxTokens, 1, 32000, 4096));
    if (limit > 0) options.responseLength = limit;

    // 临时换模型：只动「当前源的模型名」这一个字段，连接和凭证一律不碰
    const override = String(settings.api.hostModel ?? '').trim();
    const targetModel = override || getHostModel();

    // 翻译用的思考强度：留空就跟随聊天，填了就临时压/抬一档
    const reasoningPlan = resolveReasoningForModel(settings.api.hostReasoning, targetModel);

    const restoreModel = override ? applyTemporaryModel(targetModel) : null;
    const restoreReasoning = reasoningPlan.level
        ? applyTemporaryReasoning(reasoningPlan.level)
        : null;

    let result;
    try {
        result = await generateRaw(options);
    } catch (error) {
        if (signal?.aborted) {
            const aborted = new Error('已取消');
            aborted.name = 'AbortError';
            throw aborted;
        }
        throw attachRaw(new Error(`主 API 调用失败：${flattenMessage(error?.message ?? error)}`), error);
    } finally {
        // 无论成功失败都要换回来，否则会把聊天用的模型和强度改掉
        restoreReasoning?.();
        restoreModel?.();
    }

    // generateRaw 正常返回字符串；部分版本会返回 { content } 之类的结构
    const text =
        typeof result === 'string'
            ? result
            : extractCompletionText(result) || String(result?.content ?? result?.text ?? '');

    const trimmed = String(text ?? '').trim();
    if (!trimmed) {
        throw attachRaw(new Error('主 API 返回了空内容。可以在酒馆的连接设置里确认模型是否可用。'), result);
    }
    return trimmed;
}

/**
 * 临时把当前连接源的模型名改成指定值，返回一个「换回去」的函数。
 * 只改内存里的设置对象，不写盘、不动其他字段；失败时静默跳过，
 * 让请求照常按原模型发出，而不是把整次翻译搞崩。
 *
 * @param {string} model 目标模型名
 * @returns {(() => void) | null}
 */
function applyTemporaryModel(model) {
    try {
        const host = globalThis.SillyTavern?.getContext?.() ?? ctx ?? {};
        const settings = host.oai_settings;
        if (!settings || typeof settings !== 'object') return null;

        const source = String(settings.chat_completion_source ?? '');
        if (!source) return null;

        // 每个来源的模型字段名不一样，例如 vertexai -> vertexai_model
        const key = `${source}_model`;
        const hasKey = Object.hasOwn(settings, key) || key in settings;
        if (!hasKey) return null;

        const previous = settings[key];
        if (previous === model) return null;

        settings[key] = model;

        // 切回去之后要让界面上的模型下拉框也跟着回位
        return () => {
            settings[key] = previous;
            try {
                const selector = host.SETTINGS_TO_UPDATE?.[key];
                if (Array.isArray(selector) && selector[0]) {
                    const element = document.querySelector(selector[0]);
                    if (element && 'value' in element) element.value = String(previous ?? '');
                }
            } catch {
                // 界面没刷新不影响功能
            }
        };
    } catch {
        return null;
    }
}

/** 当前主 API 用的是什么模型（读取当前源的模型字段） */
function getHostModel() {
    try {
        const host = globalThis.SillyTavern?.getContext?.() ?? ctx ?? {};
        const settings = host.oai_settings;
        if (!settings) return '';
        const source = String(settings.chat_completion_source ?? '');
        if (source && settings[`${source}_model`]) return String(settings[`${source}_model`]);
        return String(host.getChatCompletionModel?.() ?? '');
    } catch {
        return '';
    }
}

/** 当前主 API 的思考强度设置 */
function getHostReasoning() {
    try {
        const host = globalThis.SillyTavern?.getContext?.() ?? ctx ?? {};
        return String(host.oai_settings?.reasoning_effort ?? '');
    } catch {
        return '';
    }
}

/**
 * 临时把思考强度改成指定档位，返回一个「换回去」的函数。
 *
 * 和改模型同理：只动 reasoning_effort 这一个内存字段，不写盘、不碰其他设置，
 * 发完立刻还原，所以不会影响正常聊天。
 * @param {string} level 已经过 resolveReasoningForModel 处理的档位
 * @returns {(() => void) | null}
 */
function applyTemporaryReasoning(level) {
    try {
        const host = globalThis.SillyTavern?.getContext?.() ?? ctx ?? {};
        const settings = host.oai_settings;
        if (!settings || typeof settings !== 'object') return null;

        const previous = settings.reasoning_effort;
        if (previous === level) return null;

        settings.reasoning_effort = level;

        return () => {
            settings.reasoning_effort = previous;
            try {
                const element = document.querySelector('#openai_reasoning_effort');
                if (element && 'value' in element) element.value = String(previous ?? '');
            } catch {
                // 界面没刷新不影响功能
            }
        };
    } catch {
        return null;
    }
}

/**
 * 发一次 chat completion。
 *
 * host 模式：交给酒馆的 generateRaw，天然沿用主 API（含 Vertex 凭证）。
 * custom 模式：用 custom 源 + reverse_proxy 携带用户自己的 base URL 和 key，
 *              这样不需要改动酒馆的「连接」配置，也不用担心 WebView 的 CORS。
 *
 * @param {{
 *   systemPrompt: string,
 *   userContent: string,
 *   signal?: AbortSignal,
 *   maxTokens?: number,
 *   temperature?: number,
 * }} options
 * @returns {Promise<string>}
 */
async function requestCompletion({ systemPrompt, userContent, signal, maxTokens, temperature }) {
    const settings = getSettings();
    const errors = validateApiConfig(settings.api);
    if (errors.length > 0) {
        throw new Error(errors.join('；'));
    }

    if (normalizeApiMode(settings.api.mode) === API_MODE.HOST) {
        return requestViaHost({ systemPrompt, userContent, maxTokens, temperature, signal });
    }

    const baseUrl = normalizeBaseUrl(settings.api.baseUrl);
    const attempts = buildCustomReasoningAttempts({
        level: settings.api.customReasoning,
        protocol: settings.api.reasoningProtocol,
        model: settings.api.model,
    });

    const basePayload = {
        chat_completion_source: 'custom',
        custom_url: '',
        reverse_proxy: baseUrl,
        proxy_password: settings.api.apiKey,
        model: settings.api.model,
        messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userContent },
        ],
        temperature: clampNumber(temperature ?? settings.api.temperature, 0, 2, 0.3),
        max_tokens: Math.round(clampNumber(maxTokens ?? settings.api.maxTokens, 1, 32000, 4096)),
        stream: false,
    };

    for (let i = 0; i < attempts.length; i += 1) {
        const attempt = attempts[i];
        const hasNext = i < attempts.length - 1;
        const payload = { ...basePayload, ...attempt.patch };

        const response = await fetch(GENERATE_ENDPOINT, {
            method: 'POST',
            headers: ctx.getRequestHeaders(),
            body: JSON.stringify(payload),
            signal,
        });

        const raw = await response.text();
        if (!response.ok) {
            if (hasNext && isReasoningParamError(response.status, raw)) {
                console.warn(LOG, `思考参数 [${attempt.label}] 被拒绝 (HTTP ${response.status})，尝试降级`, truncate(raw, 160));
                continue;
            }
            throw attachRaw(new Error(`接口返回 HTTP ${response.status}：${truncate(raw, 300)}`), raw);
        }

        let data;
        try {
            data = JSON.parse(raw);
        } catch {
            throw attachRaw(new Error(`接口返回的不是 JSON：${truncate(raw, 300)}`), raw);
        }

        if (isErrorCompletion(data)) {
            const detail = extractErrorMessage(data);
            if (hasNext && isReasoningParamError(400, detail || raw)) {
                console.warn(LOG, `思考参数 [${attempt.label}] 返回错误，尝试降级`, detail);
                continue;
            }
            throw attachRaw(new Error(detail || '生成失败，宿主没有返回错误详情'), data);
        }

        const text = extractCompletionText(data).trim();
        if (!text) {
            if (hasNext && isSilentReasoningExhaustion(data)) {
                console.warn(LOG, `思考参数 [${attempt.label}] 可能未生效（只有 reasoning_content），尝试备选协议`);
                continue;
            }
            throw attachRaw(new Error(describeEmptyCompletion(data)), data);
        }

        if (attempt.isFallback) {
            console.info(LOG, `思考参数已自动降级为：${attempt.label}`);
        }
        return text;
    }

    throw new Error('思考参数兼容降级耗尽，未能拿到有效译文');
}

/**
 * 把原始返回挂到错误上，好让面板里的「诊断」能显示出来。
 * @param {Error} error
 * @param {unknown} raw
 * @returns {Error}
 */
function attachRaw(error, raw) {
    error.rawResponse = raw;
    return error;
}

// ---------------------------------------------------------------------------
// 翻译主流程
// ---------------------------------------------------------------------------

/**
 * 翻译指定消息。
 * @param {number} messageId
 * @param {{ force?: boolean }} [options] force = 忽略已有译文，重新翻译
 */
async function translateMessage(messageId, { force = false } = {}) {
    if (busy) {
        toast.info('上一次翻译还没结束，先等它完成');
        return;
    }

    const settings = getSettings();
    const configErrors = validateApiConfig(settings.api);
    if (configErrors.length > 0) {
        toast.error(`翻译未配置：${configErrors.join('；')}`);
        expandPanel();
        return;
    }

    const message = ctx.chat?.[messageId];
    if (!message) {
        toast.error('找不到这条消息');
        return;
    }

    const original = String(message.mes ?? '');
    if (!original.trim()) {
        toast.error('这条消息没有内容可翻译');
        return;
    }

    if (force) {
        clearTranslation(message);
    }

    const preset = getActivePreset(settings);
    const systemPrompt = buildSystemPrompt(preset, settings.glossary);
    const contextBlocks = collectContextBlocks(ctx.chat, messageId, settings.contextMessages);

    // 把代码块 / HTML 标签 / {{宏}} 先挖出来换成占位符，翻译完再原样填回去。
    // 状态栏、前端渲染被翻译成「一堆代码」就是这里没保护住导致的。
    const protectedParts = settings.protectCode
        ? maskProtected(original)
        : { masked: original, blocks: [] };
    const chunks = settings.noChunk
        ? protectedParts.masked
            ? [protectedParts.masked]
            : []
        : splitIntoChunks(protectedParts.masked, settings.api.chunkChars);

    abortController = new AbortController();
    setBusy(true);
    progressText = chunks.length > 1 ? `1/${chunks.length}` : '';
    setStatus(
        `翻译中…（${preset.name}${protectedParts.blocks.length > 0 ? `，已保护 ${protectedParts.blocks.length} 段代码/标签` : ''}）`,
    );

    try {
        let translated = '';
        for (let index = 0; index < chunks.length; index++) {
            progressText = chunks.length > 1 ? `${index + 1}/${chunks.length}` : '';
            // 上文只挂到第一段，避免分段时把同一段上文重复发送
            const userContent = buildUserContent(chunks[index], index === 0 ? contextBlocks : []);
            translated += await requestCompletion({
                systemPrompt,
                userContent,
                signal: abortController.signal,
            });
        }

        translated = translated.trim();
        if (!translated) {
            throw new Error('模型返回了空内容');
        }

        if (protectedParts.blocks.length > 0) {
            translated = restoreProtected(translated, protectedParts.blocks);
        }

        applyTranslation(message, original, translated);
        pushHistory({
            original,
            translated,
            preset: preset.name,
            at: Date.now(),
            messageId,
        });

        await ctx.updateMessageBlock(messageId, message);
        await ctx.saveChat();

        const elapsed = formatDuration(Date.now() - startedAt);
        setStatus(`完成 · ${preset.name} · ${elapsed} · ${translated.length} 字`);
        toast.success(
            settings.applyMode === 'rewrite' ? '已改写为中文' : '已显示中文译文（原文仍进上下文）',
        );
    } catch (error) {
        if (error?.name === 'AbortError') {
            setStatus('已取消');
            toast.info('已取消翻译');
        } else {
            console.error(LOG, '翻译失败', error);
            publishRawResponse(error?.rawResponse);
            const detail = flattenMessage(error?.message ?? error);
            setStatus(`失败：${detail}`);
            toast.error(`翻译失败：${detail}`);
        }
    } finally {
        abortController = null;
        setBusy(false);
        progressText = '';
    }
}

/**
 * 把译文落到消息上，并把原文和译文都缓存到 extra.rt_* 里。
 * display 模式只覆盖显示层，原文留在 message.mes 里，后续生成仍然把原文发给模型；
 * rewrite 模式直接改写 message.mes，原文留在 rt_original 里。
 *
 * @param {any} message
 * @param {string} original
 * @param {string} translated
 */
function applyTranslation(message, original, translated) {
    const settings = getSettings();
    if (!message.extra || typeof message.extra !== 'object') {
        message.extra = {};
    }

    message.extra.rt_original = original;
    message.extra.rt_translation = translated;
    message.extra.rt_mode = settings.applyMode;

    if (settings.applyMode === 'rewrite') {
        delete message.extra.display_text;
        setMessageText(message, translated);
        return;
    }

    message.extra.display_text = translated;
}

/**
 * 同时改写 mes 和当前这条 swipe，保持数据一致。
 * @param {any} message
 * @param {string} text
 */
function setMessageText(message, text) {
    message.mes = text;
    if (
        Array.isArray(message.swipes) &&
        Number.isInteger(message.swipe_id) &&
        typeof message.swipes[message.swipe_id] === 'string'
    ) {
        message.swipes[message.swipe_id] = text;
    }
}

/**
 * 切换「显示译文 / 显示原文」。只改显示，不重新调用 API。
 * @param {any} message
 * @param {boolean} visible
 * @returns {boolean} 是否切换成功
 */
function setTranslationVisible(message, visible) {
    const state = readTranslationState(message);
    if (!state) return false;

    if (state.mode === 'rewrite') {
        setMessageText(message, visible ? state.translation : state.original);
        return true;
    }

    if (visible) {
        message.extra.display_text = state.translation;
    } else {
        delete message.extra.display_text;
    }
    return true;
}

/**
 * 丢掉缓存的译文（重新翻译前调用）。
 * rewrite 模式下会先把原文写回去，避免拿译文当原文再翻一次。
 * @param {any} message
 */
function clearTranslation(message) {
    const state = readTranslationState(message);
    if (state && state.mode === 'rewrite' && message.mes === state.translation) {
        setMessageText(message, state.original);
    }

    if (!message.extra || typeof message.extra !== 'object') return;
    delete message.extra.display_text;
    delete message.extra.rt_translation;
    delete message.extra.rt_original;
    delete message.extra.rt_mode;
}

/**
 * 还原成原文（保留译文缓存，方便再切回来）。
 * @param {number} messageId
 */
async function restoreMessage(messageId) {
    const message = ctx.chat?.[messageId];
    if (!message) {
        toast.error('找不到这条消息');
        return;
    }

    if (!setTranslationVisible(message, false)) {
        toast.info('这条消息没有译文可以还原');
        return;
    }

    await ctx.updateMessageBlock(messageId, message);
    await ctx.saveChat();
    setStatus('已回到原文（译文还在，点悬浮按钮可以切回来）');
    toast.success('已回到原文');
}

/** 翻译当前聊天里最后一条 AI 回复 */
async function translateLast(options = {}) {
    const messageId = findLastAiMessageId(ctx.chat);
    if (messageId < 0) {
        toast.info('当前聊天里没有可翻译的 AI 回复');
        return;
    }
    await translateMessage(messageId, options);
}

/** 还原最后一条 AI 回复的原文 */
async function restoreLast() {
    const messageId = findLastAiMessageId(ctx.chat);
    if (messageId < 0) {
        toast.info('当前聊天里没有可还原的 AI 回复');
        return;
    }
    await restoreMessage(messageId);
}

// ---------------------------------------------------------------------------
// 历史记录
// ---------------------------------------------------------------------------

/** @param {{original: string, translated: string, preset: string, at: number, messageId: number}} entry */
function pushHistory(entry) {
    const settings = getSettings();
    settings.history.unshift(entry);
    settings.history = settings.history.slice(0, HISTORY_LIMIT);
    saveSettings();
    renderHistory();
}

function renderHistory() {
    const box = qs('#rt_history');
    if (!box) return;

    const settings = getSettings();
    box.textContent = '';

    if (settings.history.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'rt-muted';
        empty.textContent = `暂无记录（只保留最近 ${HISTORY_LIMIT} 次）`;
        box.append(empty);
        return;
    }

    settings.history.forEach((entry, index) => {
        const row = document.createElement('div');
        row.className = 'rt-history-item';

        const head = document.createElement('div');
        head.className = 'rt-history-head';
        const time = entry.at ? new Date(entry.at).toLocaleTimeString() : '';
        head.textContent = `${index + 1}. ${entry.preset || '未命名'}${time ? ` · ${time}` : ''}`;
        row.append(head);

        const body = document.createElement('div');
        body.className = 'rt-history-body';
        body.textContent = truncate(entry.translated, 160);
        body.title = entry.translated;
        row.append(body);

        const actions = document.createElement('div');
        actions.className = 'rt-history-actions';

        const copyButton = document.createElement('button');
        copyButton.type = 'button';
        copyButton.className = 'menu_button rt-small';
        copyButton.textContent = '复制';
        copyButton.addEventListener('click', async () => {
            try {
                await navigator.clipboard.writeText(entry.translated);
                toast.success('已复制译文');
            } catch {
                toast.error('复制失败，浏览器拒绝了剪贴板访问');
            }
        });
        actions.append(copyButton);

        const viewButton = document.createElement('button');
        viewButton.type = 'button';
        viewButton.className = 'menu_button rt-small';
        viewButton.textContent = '全文';
        viewButton.addEventListener('click', () => {
            const expanded = body.classList.toggle('rt-expanded');
            body.textContent = expanded ? entry.translated : truncate(entry.translated, 160);
            viewButton.textContent = expanded ? '收起' : '全文';
        });
        actions.append(viewButton);

        row.append(actions);
        box.append(row);
    });
}

// ---------------------------------------------------------------------------
// 设置面板
// ---------------------------------------------------------------------------

/** 静态骨架：不含任何用户数据，所有值插入后再由 JS 填入 */
function panelMarkup() {
    return `
<div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
        <b>回复翻译器</b>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
        <div class="rt-section">
            <div class="rt-section-title">接口</div>
            <label class="rt-field">
                <span>连接方式</span>
                <select id="rt_api_mode" class="text_pole">
                    <option value="host">沿用酒馆主 API（推荐，当前用什么就用什么）</option>
                    <option value="custom">自己填地址和 Key（独立通道）</option>
                </select>
            </label>
            <div class="rt-muted" id="rt_host_hint"></div>

            <label class="rt-field" id="rt_host_model_row">
                <span>翻译用模型</span>
                <input id="rt_host_model" class="text_pole" type="text" placeholder="留空 = 和聊天用同一个模型" />
            </label>
            <div class="rt-muted" id="rt_host_model_hint"></div>

            <label class="rt-field" id="rt_host_reasoning_row">
                <span>翻译用思考强度</span>
                <select id="rt_host_reasoning" class="text_pole">
                    <option value="">跟随聊天（不单独设置）</option>
                    <option value="auto">自动（交给模型判断）</option>
                    <option value="min">最小 / 关闭思考</option>
                    <option value="low">低</option>
                    <option value="medium">中</option>
                    <option value="high">高</option>
                    <option value="max">最大</option>
                </select>
            </label>
            <div class="rt-muted" id="rt_host_reasoning_hint"></div>

            <div id="rt_custom_fields">
                <div class="rt-field">
                    <span>接口预设方案（自动保存当前配置）</span>
                    <div id="rt_api_preset_chips" class="rt-chips"></div>
                    <div class="rt-inline">
                        <input id="rt_new_api_preset_name" class="text_pole rt-grow" type="text" placeholder="新接口方案名称" />
                        <button id="rt_new_api_preset" type="button" class="menu_button">新建</button>
                        <button id="rt_save_as_api_preset" type="button" class="menu_button">另存为</button>
                        <button id="rt_delete_api_preset" type="button" class="menu_button">删除当前</button>
                    </div>
                </div>
                <label class="rt-field">
                    <span>API 地址</span>
                    <input id="rt_base_url" class="text_pole" type="text" placeholder="https://api.example.com/v1" />
                </label>
                <label class="rt-field">
                    <span>API Key</span>
                    <input id="rt_api_key" class="text_pole" type="password" placeholder="sk-..." autocomplete="off" />
                </label>
                <label class="rt-field">
                    <span>模型</span>
                    <div class="rt-inline">
                        <input id="rt_model" class="text_pole rt-grow" type="text" placeholder="gpt-4o-mini" />
                        <button id="rt_fetch_models" type="button" class="menu_button">拉取列表</button>
                    </div>
                    <select id="rt_model_select" class="text_pole" hidden></select>
                </label>
                <div class="rt-inline">
                    <label class="rt-field rt-field-mini">
                        <span>思考强度</span>
                        <select id="rt_custom_reasoning" class="text_pole">
                            <option value="">不单独设置（跟随服务商）</option>
                            <option value="auto">自动（交给模型判断）</option>
                            <option value="min">最小 / 关闭思考</option>
                            <option value="low">低</option>
                            <option value="medium">中</option>
                            <option value="high">高</option>
                            <option value="max">最大</option>
                        </select>
                    </label>
                    <label class="rt-field rt-field-mini">
                        <span>思考参数兼容</span>
                        <select id="rt_reasoning_protocol" class="text_pole">
                            <option value="auto">自动兼容（优先标准，失败保底）</option>
                            <option value="openai">OpenAI (reasoning_effort)</option>
                            <option value="thinking">GLM / DeepSeek (thinking)</option>
                            <option value="enable_thinking">Qwen (enable_thinking)</option>
                            <option value="nested_reasoning">嵌套对象 (reasoning)</option>
                            <option value="none">不发送思考参数</option>
                        </select>
                    </label>
                </div>
                <div class="rt-muted" id="rt_custom_reasoning_hint"></div>
            </div>

            <div class="rt-inline">
                <label class="rt-field rt-field-mini">
                    <span>温度</span>
                    <input id="rt_temperature" class="text_pole" type="number" min="0" max="2" step="0.1" />
                </label>
                <label class="rt-field rt-field-mini">
                    <span>最大输出</span>
                    <input id="rt_max_tokens" class="text_pole" type="number" min="16" max="32000" step="256" />
                </label>
                <label class="rt-field rt-field-mini">
                    <span>分段长度</span>
                    <input id="rt_chunk_chars" class="text_pole" type="number" min="500" max="200000" step="500" />
                </label>
            </div>
            <label class="rt-checkbox">
                <input id="rt_no_chunk" type="checkbox" />
                <span>一次翻译完（不分段）</span>
            </label>
            <label class="rt-checkbox">
                <input id="rt_protect_code" type="checkbox" />
                <span>保护代码块 / HTML 标签 / {{宏}}（不送去翻译，原样保留）</span>
            </label>
            <div class="rt-muted">状态栏、前端渲染这类内容必须开着保护，否则模型会把标签当正文改写，显示成一堆代码。</div>
            <div class="rt-inline">
                <button id="rt_test_connection" type="button" class="menu_button">测试连接</button>
                <span class="rt-muted" id="rt_test_hint"></span>
            </div>
        </div>

        <div class="rt-section">
            <div class="rt-section-title">提示词预设</div>
            <div id="rt_preset_chips" class="rt-chips"></div>
            <textarea id="rt_preset_system" class="text_pole rt-textarea" rows="8" placeholder="选中预设的系统提示词"></textarea>
            <div class="rt-inline">
                <input id="rt_new_preset_name" class="text_pole rt-grow" type="text" placeholder="新预设名称" />
                <button id="rt_new_preset" type="button" class="menu_button">新建</button>
                <button id="rt_delete_preset" type="button" class="menu_button">删除当前</button>
            </div>
        </div>

        <div class="rt-section">
            <div class="rt-section-title">术语表</div>
            <textarea id="rt_glossary" class="text_pole rt-textarea" rows="6" placeholder="两种写法都能用：&#10;1) 每行一条：Astarion => 阿斯代伦&#10;2) 直接粘表格：&#10;| Hornet | 霍妮特 | 维尔·苏斯王储 |&#10;| Adamantine | 精金 | 严禁译为秘银 |"></textarea>
            <div id="rt_glossary_count" class="rt-muted"></div>
            <div class="rt-muted">空行和 # 开头的行会忽略；表格的分隔线、表头、只有第一格的分类行会自动跳过。内容会追加到每次请求的系统提示词里。</div>
        </div>

        <div class="rt-section">
            <div class="rt-section-title">行为</div>
            <label class="rt-field">
                <span>替换方式</span>
                <select id="rt_apply_mode" class="text_pole">
                    <option value="display">只显示译文（原文仍进上下文，推荐）</option>
                    <option value="rewrite">直接改写原文（聊天记录变中文）</option>
                </select>
            </label>
            <label class="rt-field">
                <span>上文条数</span>
                <input id="rt_context_messages" class="text_pole" type="number" min="0" max="20" step="1" />
            </label>
            <div class="rt-muted">默认 0：每次翻译完全独立，不受上一次影响。设成 1~3 可以把前几条消息当语境参考。</div>
            <label class="rt-checkbox">
                <input id="rt_fab_enabled" type="checkbox" />
                <span>显示悬浮按钮（可拖动，点一下翻译最新回复，再点一下还原）</span>
            </label>
        </div>

        <div class="rt-section">
            <div class="rt-inline">
                <button id="rt_translate_last" type="button" class="menu_button">翻译最新回复</button>
                <button id="rt_restore_last" type="button" class="menu_button">还原原文</button>
            </div>
            <div id="rt_status" class="rt-status"></div>
        </div>

        <div class="rt-section">
            <div class="rt-section-title">最近翻译</div>
            <div id="rt_history" class="rt-history"></div>
            <button id="rt_clear_history" type="button" class="menu_button rt-small">清空记录</button>
        </div>

        <div class="rt-section">
            <div class="rt-section-title">诊断</div>
            <div class="rt-muted">翻译或测试连接失败时，这里会留下最近一次的原始返回。排查问题时把里面的内容复制出来就行。</div>
            <textarea id="rt_raw" class="text_pole rt-textarea" rows="5" readonly placeholder="（还没有记录）"></textarea>
            <div class="rt-inline">
                <button id="rt_copy_raw" type="button" class="menu_button rt-small">复制</button>
                <button id="rt_clear_raw" type="button" class="menu_button rt-small">清空</button>
            </div>
        </div>
    </div>
</div>`;
}

function mountPanel() {
    if (document.getElementById(PANEL_ID)) return;

    const container =
        document.getElementById('extensions_settings2') ?? document.getElementById('extensions_settings');
    if (!container) {
        console.error(LOG, '找不到扩展设置面板容器');
        return;
    }

    const wrapper = document.createElement('div');
    wrapper.id = PANEL_ID;
    wrapper.className = 'reply-translator';
    wrapper.innerHTML = panelMarkup();
    container.append(wrapper);

    wirePanel();
    syncInputs();
    renderApiPresetChips();
    renderPresetChips();
    renderHistory();
}

function wirePanel() {
    const settings = getSettings;

    const saveDebounced = debounce(saveSettings, 400);

    const bindText = (selector, apply) => {
        const element = qs(selector);
        if (!element) return;
        element.addEventListener('input', () => {
            apply(element.value);
            saveDebounced();
        });
    };

    bindText('#rt_api_mode', (value) => {
        settings().api.mode = normalizeApiMode(value);
        syncApiModeUi();
    });
    bindText('#rt_host_model', (value) => {
        settings().api.hostModel = value;
        syncApiModeUi();
    });
    bindText('#rt_host_reasoning', (value) => {
        settings().api.hostReasoning = normalizeReasoningLevel(value);
        syncApiModeUi();
    });
    bindText('#rt_base_url', (value) => {
        const current = settings();
        current.api.baseUrl = value;
        const preset = getActiveApiPreset(current);
        if (preset) preset.baseUrl = value.trim();
        const modelSelect = qs('#rt_model_select');
        if (modelSelect) modelSelect.hidden = true;
    });
    bindText('#rt_api_key', (value) => {
        const current = settings();
        current.api.apiKey = value;
        const preset = getActiveApiPreset(current);
        if (preset) preset.apiKey = value;
    });
    bindText('#rt_model', (value) => {
        const current = settings();
        current.api.model = value;
        const preset = getActiveApiPreset(current);
        if (preset) preset.model = value.trim();
        const modelSelect = qs('#rt_model_select');
        if (modelSelect instanceof HTMLSelectElement && !modelSelect.hidden) {
            modelSelect.value = value.trim();
        }
        syncApiModeUi();
    });
    qs('#rt_model_select')?.addEventListener('change', (event) => {
        const value = event.target instanceof HTMLSelectElement ? event.target.value : '';
        if (!value) return;
        const current = settings();
        current.api.model = value;
        const preset = getActiveApiPreset(current);
        if (preset) preset.model = value;
        const input = qs('#rt_model');
        if (input instanceof HTMLInputElement) input.value = value;
        saveSettings();
        syncApiModeUi();
    });
    qs('#rt_fetch_models')?.addEventListener('click', () => {
        void fetchCustomModels();
    });
    bindText('#rt_custom_reasoning', (value) => {
        const current = settings();
        const level = normalizeReasoningLevel(value);
        current.api.customReasoning = level;
        const preset = getActiveApiPreset(current);
        if (preset) preset.reasoning = level;
        syncApiModeUi();
    });
    bindText('#rt_reasoning_protocol', (value) => {
        const current = settings();
        const protocol = normalizeReasoningProtocol(value);
        current.api.reasoningProtocol = protocol;
        const preset = getActiveApiPreset(current);
        if (preset) preset.reasoningProtocol = protocol;
        syncApiModeUi();
    });
    bindText('#rt_glossary', (value) => {
        settings().glossary = value;
        updateGlossaryCount(value);
    });

    bindText('#rt_temperature', (value) => {
        const current = settings();
        const val = clampNumber(value, 0, 2, 0.3);
        current.api.temperature = val;
        if (normalizeApiMode(current.api.mode) === API_MODE.CUSTOM) {
            const preset = getActiveApiPreset(current);
            if (preset) preset.temperature = val;
        }
    });
    bindText('#rt_max_tokens', (value) => {
        const current = settings();
        const val = Math.round(clampNumber(value, 16, 32000, 4096));
        current.api.maxTokens = val;
        if (normalizeApiMode(current.api.mode) === API_MODE.CUSTOM) {
            const preset = getActiveApiPreset(current);
            if (preset) preset.maxTokens = val;
        }
    });

    qs('#rt_new_api_preset')?.addEventListener('click', () => {
        const nameInput = qs('#rt_new_api_preset_name');
        const name = String(nameInput?.value ?? '').trim();
        if (!name) {
            toast.info('先给新接口方案起个名字');
            return;
        }
        const current = settings();
        const id = `api-${Date.now()}`;
        const created = {
            id,
            name,
            baseUrl: '',
            apiKey: '',
            model: '',
            reasoning: '',
            reasoningProtocol: 'auto',
            temperature: 0.3,
            maxTokens: 4096,
        };
        current.apiPresets.push(created);
        current.activeApiPresetId = id;
        applyApiPresetToSettings(current, created);
        if (nameInput) nameInput.value = '';
        saveSettings();
        renderApiPresetChips();
        syncInputs();
        toast.success(`已新建接口方案「${name}」`);
    });

    qs('#rt_save_as_api_preset')?.addEventListener('click', () => {
        const nameInput = qs('#rt_new_api_preset_name');
        const name = String(nameInput?.value ?? '').trim();
        if (!name) {
            toast.info('在左侧输入框填上新方案名称，再点另存为');
            return;
        }
        const current = settings();
        const active = getActiveApiPreset(current);
        const id = `api-${Date.now()}`;
        const cloned = {
            id,
            name,
            baseUrl: active?.baseUrl ?? current.api.baseUrl,
            apiKey: active?.apiKey ?? current.api.apiKey,
            model: active?.model ?? current.api.model,
            reasoning: active?.reasoning ?? current.api.customReasoning,
            reasoningProtocol: active?.reasoningProtocol ?? current.api.reasoningProtocol,
            temperature: active?.temperature ?? current.api.temperature,
            maxTokens: active?.maxTokens ?? current.api.maxTokens,
        };
        current.apiPresets.push(cloned);
        current.activeApiPresetId = id;
        applyApiPresetToSettings(current, cloned);
        if (nameInput) nameInput.value = '';
        saveSettings();
        renderApiPresetChips();
        syncInputs();
        toast.success(`已另存为接口方案「${name}」`);
    });

    qs('#rt_delete_api_preset')?.addEventListener('click', () => {
        const current = settings();
        if (current.apiPresets.length <= 1) {
            toast.info('至少保留一个接口方案');
            return;
        }
        const active = getActiveApiPreset(current);
        current.apiPresets = current.apiPresets.filter((item) => item.id !== active.id);
        current.activeApiPresetId = current.apiPresets[0].id;
        applyApiPresetToSettings(current, current.apiPresets[0]);
        saveSettings();
        renderApiPresetChips();
        syncInputs();
        toast.success(`已删除接口方案「${active.name}」`);
    });
    bindText('#rt_chunk_chars', (value) => {
        settings().api.chunkChars = Math.round(clampNumber(value, 500, 200000, 8000));
    });
    bindText('#rt_context_messages', (value) => {
        settings().contextMessages = Math.round(clampNumber(value, 0, 20, 0));
    });

    qs('#rt_apply_mode')?.addEventListener('change', (event) => {
        const value = event.target instanceof HTMLSelectElement ? event.target.value : 'display';
        settings().applyMode = value === 'rewrite' ? 'rewrite' : 'display';
        saveSettings();
    });

    qs('#rt_fab_enabled')?.addEventListener('change', (event) => {
        const checked = event.target instanceof HTMLInputElement ? event.target.checked : true;
        settings().fabEnabled = checked;
        saveSettings();
        syncFabVisibility();
    });

    qs('#rt_no_chunk')?.addEventListener('change', (event) => {
        const checked = event.target instanceof HTMLInputElement ? event.target.checked : false;
        settings().noChunk = checked;
        saveSettings();
    });

    qs('#rt_protect_code')?.addEventListener('change', (event) => {
        const checked = event.target instanceof HTMLInputElement ? event.target.checked : true;
        settings().protectCode = checked;
        saveSettings();
    });

    qs('#rt_preset_system')?.addEventListener(
        'input',
        debounce(() => {
            const preset = getActivePreset();
            preset.system = qs('#rt_preset_system')?.value ?? '';
            saveSettings();
        }, 400),
    );

    qs('#rt_new_preset')?.addEventListener('click', () => {
        const nameInput = qs('#rt_new_preset_name');
        const name = String(nameInput?.value ?? '').trim();
        if (!name) {
            toast.info('先给新预设起个名字');
            return;
        }
        const current = settings();
        const id = `preset-${Date.now()}`;
        current.presets.push({ id, name, system: '' });
        current.activePresetId = id;
        if (nameInput) nameInput.value = '';
        saveSettings();
        renderPresetChips();
        syncPresetEditor();
        toast.success(`已新建预设「${name}」`);
    });

    qs('#rt_delete_preset')?.addEventListener('click', () => {
        const current = settings();
        if (current.presets.length <= 1) {
            toast.info('至少保留一个预设');
            return;
        }
        const preset = getActivePreset(current);
        current.presets = current.presets.filter((item) => item.id !== preset.id);
        current.activePresetId = current.presets[0].id;
        saveSettings();
        renderPresetChips();
        syncPresetEditor();
        toast.success(`已删除预设「${preset.name}」`);
    });

    qs('#rt_translate_last')?.addEventListener('click', () => {
        void translateLast({ force: true });
    });
    qs('#rt_restore_last')?.addEventListener('click', () => {
        void restoreLast();
    });
    qs('#rt_test_connection')?.addEventListener('click', () => {
        void testConnection();
    });
    qs('#rt_clear_history')?.addEventListener('click', () => {
        const current = settings();
        current.history = [];
        saveSettings();
        renderHistory();
        toast.success('已清空翻译记录');
    });

    qs('#rt_clear_raw')?.addEventListener('click', () => {
        lastRawResponse = '';
        const box = qs('#rt_raw');
        if (box) box.value = '';
    });

    qs('#rt_copy_raw')?.addEventListener('click', async () => {
        const box = qs('#rt_raw');
        const text = box?.value ?? lastRawResponse;
        if (!text) {
            toast.info('还没有可复制的诊断内容');
            return;
        }
        try {
            await navigator.clipboard.writeText(text);
            toast.success('已复制诊断内容');
        } catch {
            toast.error('复制失败，可以长按输入框手动选中');
        }
    });
}

/** 把设置里的值回填到控件（只在挂载时调用一次，避免打断用户输入） */
function syncInputs() {
    const settings = getSettings();
    const set = (selector, value) => {
        const element = qs(selector);
        if (element && 'value' in element) element.value = String(value ?? '');
    };

    set('#rt_api_mode', normalizeApiMode(settings.api.mode));
    set('#rt_host_model', settings.api.hostModel);
    set('#rt_host_reasoning', settings.api.hostReasoning);
    set('#rt_base_url', settings.api.baseUrl);
    set('#rt_api_key', settings.api.apiKey);
    set('#rt_model', settings.api.model);
    set('#rt_custom_reasoning', settings.api.customReasoning);
    set('#rt_reasoning_protocol', settings.api.reasoningProtocol);
    set('#rt_temperature', settings.api.temperature);
    set('#rt_max_tokens', settings.api.maxTokens);
    set('#rt_chunk_chars', settings.api.chunkChars);
    set('#rt_glossary', settings.glossary);
    set('#rt_context_messages', settings.contextMessages);
    updateGlossaryCount(settings.glossary);

    const mode = qs('#rt_apply_mode');
    if (mode) mode.value = settings.applyMode;

    const fabToggle = qs('#rt_fab_enabled');
    if (fabToggle instanceof HTMLInputElement) fabToggle.checked = settings.fabEnabled;

    const noChunkToggle = qs('#rt_no_chunk');
    if (noChunkToggle instanceof HTMLInputElement) noChunkToggle.checked = settings.noChunk;

    const protectToggle = qs('#rt_protect_code');
    if (protectToggle instanceof HTMLInputElement) protectToggle.checked = settings.protectCode;

    syncPresetEditor();
    syncApiModeUi();
}

/**
 * 按「连接方式」显示/隐藏字段，并把当前主 API 是什么写在提示里，
 * 免得用户改完不知道到底在用哪条线。
 */
function syncApiModeUi() {
    const settings = getSettings();
    const isHost = normalizeApiMode(settings.api.mode) === API_MODE.HOST;

    const customFields = qs('#rt_custom_fields');
    if (customFields) customFields.hidden = isHost;

    // 「翻译用模型」只有沿用主 API 时才有意义
    const modelRow = qs('#rt_host_model_row');
    if (modelRow) modelRow.hidden = !isHost;

    const reasoningRow = qs('#rt_host_reasoning_row');
    if (reasoningRow) reasoningRow.hidden = !isHost;

    const hostModelHint = qs('#rt_host_model_hint');
    if (hostModelHint) {
        hostModelHint.hidden = !isHost;
        if (isHost) {
            const current = getHostModel();
            const override = String(settings.api.hostModel ?? '').trim();
            if (!override) {
                hostModelHint.textContent = current
                    ? `留空时跟聊天用同一个模型（现在是 ${current}）。想换个便宜/快的模型只干翻译，就在上面填名字。`
                    : '留空时跟聊天用同一个模型。想换个便宜/快的模型只干翻译，就在上面填名字。';
            } else {
                hostModelHint.textContent = `翻译固定用 ${override}，聊天仍然是原来的${current ? ` ${current}` : '模型'}；连接、API 地址、Vertex 凭证都不用改。模型名要跟服务商提供的写法完全一致。`;
            }
        }
    }

    const reasoningHint = qs('#rt_host_reasoning_hint');
    if (reasoningHint) {
        reasoningHint.hidden = !isHost;
        if (isHost) {
            const chosen = String(settings.api.hostReasoning ?? '');
            const targetModel = String(settings.api.hostModel ?? '').trim() || getHostModel();
            const plan = resolveReasoningForModel(chosen, targetModel);

            if (!chosen) {
                const hostLevel = getHostReasoning();
                reasoningHint.textContent = hostLevel
                    ? `留空时跟随聊天的思考强度（现在是「${hostLevel}」）。翻译想省点，可以单独设成「低」。`
                    : '留空时跟随聊天的思考强度。翻译想省点，可以单独设成「低」。';
            } else {
                const labelMap = {
                    auto: '自动',
                    min: '最小 / 关闭思考',
                    low: '低',
                    medium: '中',
                    high: '高',
                    max: '最大',
                };
                let text = `翻译用「${labelMap[plan.level] ?? plan.level}」，聊天不受影响。`;
                if (plan.note) text += ` ${plan.note}`;
                reasoningHint.textContent = text;
            }
        }
    }

    const hostHint = qs('#rt_host_hint');
    if (hostHint) {
        if (isHost) {
            const desc = describeHostConnection();
            hostHint.textContent = desc
                ? `正在沿用酒馆当前的主 API：${desc}。翻译请求和聊天走同一条连接，Vertex 的服务账号配置会自动带上，不需要再填 Key。`
                : '正在沿用酒馆当前的主 API。翻译请求和聊天走同一条连接，Vertex 的服务账号配置会自动带上，不需要再填 Key。';
        } else {
            hostHint.textContent = '使用下面单独填写的地址和 Key，和酒馆的「连接」设置互不影响。';
        }
    }

    const testHint = qs('#rt_test_hint');
    if (testHint) {
        testHint.textContent = isHost
            ? '测的就是主 API（会按上面的「翻译用模型」发），能正常聊天一般就能正常翻译。'
            : '第一次会让 App 弹窗询问是否允许访问该域名，同意即可。';
    }

    const customReasoningHint = qs('#rt_custom_reasoning_hint');
    if (customReasoningHint) {
        if (isHost) {
            customReasoningHint.hidden = true;
        } else {
            customReasoningHint.hidden = false;
            const level = settings.api.customReasoning;
            if (!level || level === 'auto') {
                customReasoningHint.textContent = '当前不强制干预思考参数，由服务商和模型自行决定。';
            } else {
                const attempts = buildCustomReasoningAttempts({
                    level,
                    protocol: settings.api.reasoningProtocol,
                    model: settings.api.model,
                });
                const first = attempts[0];
                const fallbackNote = attempts.length > 1 ? '；若接口不认会自动降级或剥离参数保底' : '';
                customReasoningHint.textContent = `首选按 ${first.label} 发送${fallbackNote}。`;
            }
        }
    }
}

function renderApiPresetChips() {
    const box = qs('#rt_api_preset_chips');
    if (!box) return;

    const settings = getSettings();
    box.textContent = '';

    for (const preset of settings.apiPresets) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'menu_button rt-chip';
        chip.textContent = preset.name;
        chip.title = preset.model ? `${preset.name} (${preset.model})` : preset.name;
        if (preset.id === settings.activeApiPresetId) chip.classList.add('rt-chip-active');
        chip.addEventListener('click', () => {
            const current = getSettings();
            current.activeApiPresetId = preset.id;
            applyApiPresetToSettings(current, preset);
            saveSettings();
            renderApiPresetChips();
            syncInputs();
        });
        box.append(chip);
    }
}

function syncPresetEditor() {
    const preset = getActivePreset();
    const textarea = qs('#rt_preset_system');
    if (textarea) textarea.value = preset.system;
}

function renderPresetChips() {
    const box = qs('#rt_preset_chips');
    if (!box) return;

    const settings = getSettings();
    box.textContent = '';

    for (const preset of settings.presets) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'menu_button rt-chip';
        chip.textContent = preset.name;
        chip.title = preset.name;
        if (preset.id === settings.activePresetId) chip.classList.add('rt-chip-active');
        chip.addEventListener('click', () => {
            const current = getSettings();
            current.activePresetId = preset.id;
            saveSettings();
            renderPresetChips();
            syncPresetEditor();
        });
        box.append(chip);
    }
}

function setStatus(text) {
    const element = qs('#rt_status');
    if (element) element.textContent = text;
}

/**
 * 术语表条数提示，顺带证明表格被正确解析了。
 * @param {unknown} raw
 */
function updateGlossaryCount(raw) {
    const element = qs('#rt_glossary_count');
    if (!element) return;
    const count = normalizeGlossary(raw).length;
    element.textContent = count > 0 ? `已识别 ${count} 条术语` : '还没有术语';
}

/**
 * 把原始返回写进「诊断」框，方便排查（也方便直接把内容发给我看）。
 * @param {unknown} data
 */
function publishRawResponse(data) {
    if (data === undefined || data === null || data === '') return;
    lastRawResponse = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
    const box = qs('#rt_raw');
    if (box) box.value = lastRawResponse;
}

function expandPanel() {
    const drawer = qs(`#${PANEL_ID} .inline-drawer`);
    if (!drawer) return;
    drawer.classList.remove('closedDrawer');
    const icon = qs(`#${PANEL_ID} .inline-drawer-icon`);
    icon?.classList.remove('down');
}

async function testConnection() {
    const settings = getSettings();
    const errors = validateApiConfig(settings.api);
    if (errors.length > 0) {
        toast.error(errors.join('；'));
        return;
    }

    setStatus('测试连接中…');
    try {
        const reply = await requestCompletion({
            systemPrompt: 'You are a connectivity test. Reply with exactly: OK',
            userContent: 'ping',
            maxTokens: 128,
            temperature: 0,
        });
        setStatus(`连接正常：${truncate(reply, 60) || '(空回复)'}`);
        toast.success('连接正常');
    } catch (error) {
        console.error(LOG, '测试连接失败', error);
        publishRawResponse(error?.rawResponse);
        const detail = flattenMessage(error?.message ?? error, 200);
        setStatus(`连接失败：${detail}`);
        toast.error(`连接失败：${detail}`);
    }
}

/**
 * 拉取 custom 供应商的模型列表并填充到下拉选择框。
 * 优先走宿主代理 /api/backends/chat-completions/status（无 CORS 限制），
 * 若宿主未实现该端点（404/405）再尝试直接请求 baseUrl/models。
 */
async function fetchCustomModels() {
    const settings = getSettings();
    const baseUrl = normalizeBaseUrl(settings.api.baseUrl);
    if (!baseUrl) {
        toast.error('请先填写 API 地址');
        return;
    }
    try {
        new URL(baseUrl);
    } catch {
        toast.error(`API 地址不合法：${baseUrl}`);
        return;
    }

    const button = qs('#rt_fetch_models');
    const prevLabel = button?.textContent ?? '拉取列表';
    if (button) {
        button.textContent = '拉取中…';
        button.disabled = true;
    }
    setStatus('正在拉取模型列表…');

    try {
        let response = await fetch(STATUS_ENDPOINT, {
            method: 'POST',
            headers: ctx.getRequestHeaders(),
            body: JSON.stringify({
                chat_completion_source: 'custom',
                custom_url: '',
                reverse_proxy: baseUrl,
                proxy_password: settings.api.apiKey,
            }),
        });

        // 少数精简版宿主未提供 /status 时，兜底直连 /models
        if (response.status === 404 || response.status === 405) {
            const headers = settings.api.apiKey
                ? { Authorization: `Bearer ${settings.api.apiKey}` }
                : {};
            response = await fetch(`${baseUrl}/models`, { method: 'GET', headers });
        }

        const raw = await response.text();
        if (!response.ok) {
            throw attachRaw(new Error(`接口返回 HTTP ${response.status}：${truncate(raw, 200)}`), raw);
        }

        let data;
        try {
            data = JSON.parse(raw);
        } catch {
            throw attachRaw(new Error(`返回的不是 JSON：${truncate(raw, 200)}`), raw);
        }

        const models = extractModelIds(data);
        if (models.length === 0) {
            throw attachRaw(new Error('接口成功返回，但没有找到可用模型列表'), data);
        }

        const select = qs('#rt_model_select');
        if (select instanceof HTMLSelectElement) {
            select.textContent = '';
            const placeholder = document.createElement('option');
            placeholder.value = '';
            placeholder.textContent = `— 已拉取 ${models.length} 个模型，点此选择 —`;
            select.append(placeholder);

            for (const id of models) {
                const option = document.createElement('option');
                option.value = id;
                option.textContent = id;
                select.append(option);
            }

            const currentModel = String(settings.api.model ?? '').trim();
            if (currentModel && models.includes(currentModel)) {
                select.value = currentModel;
            } else {
                select.value = '';
            }
            select.hidden = false;
        }

        setStatus(`已拉取 ${models.length} 个模型`);
        toast.success(`已拉取 ${models.length} 个模型`);
    } catch (error) {
        console.error(LOG, '拉取模型列表失败', error);
        publishRawResponse(error?.rawResponse);
        const detail = flattenMessage(error?.message ?? error, 200);
        setStatus(`拉取模型失败：${detail}`);
        toast.error(`拉取模型失败：${detail}`);
    } finally {
        if (button) {
            button.textContent = prevLabel;
            button.disabled = false;
        }
    }
}

// ---------------------------------------------------------------------------
// 悬浮按钮
// ---------------------------------------------------------------------------

function mountFab() {
    let fab = document.getElementById(FAB_ID);
    if (!fab) {
        fab = document.createElement('div');
        fab.id = FAB_ID;
        fab.className = 'rt-fab';
        fab.setAttribute('role', 'button');
        fab.setAttribute('aria-label', '翻译最新回复（长按更多操作）');
        fab.title = '点一下：翻译 / 切换原文与译文；长按：更多操作';
        fab.innerHTML =
            '<i class="fa-solid fa-language rt-fab-icon"></i><span class="rt-fab-badge" hidden></span>';
        document.body.append(fab);
        wireFabDrag(fab);
    }
    syncFabPosition();
    syncFabVisibility();
}

function wireFabDrag(fab) {
    let dragging = false;
    let moved = false;
    let startX = 0;
    let startY = 0;
    let originRight = 0;
    let originBottom = 0;
    let pressTimer = 0;
    let longPressFired = false;

    const cancelPress = () => {
        clearTimeout(pressTimer);
        pressTimer = 0;
    };

    fab.addEventListener('pointerdown', (event) => {
        if (event.button !== undefined && event.button !== 0) return;

        // 菜单开着的时候，这一下只用来关菜单
        if (document.getElementById(MENU_ID)) {
            closeFabMenu();
            dragging = false;
            longPressFired = false;
            cancelPress();
            return;
        }

        dragging = true;
        moved = false;
        longPressFired = false;
        startX = event.clientX;
        startY = event.clientY;
        const settings = getSettings();
        originRight = settings.fabPos.right;
        originBottom = settings.fabPos.bottom;
        fab.setPointerCapture?.(event.pointerId);
        event.preventDefault();

        cancelPress();
        pressTimer = setTimeout(() => {
            pressTimer = 0;
            if (moved || !dragging) return;
            longPressFired = true;
            dragging = false;
            fab.releasePointerCapture?.(event.pointerId);
            openFabMenu();
        }, LONG_PRESS_MS);
    });

    fab.addEventListener('pointermove', (event) => {
        if (!dragging) return;
        const dx = event.clientX - startX;
        const dy = event.clientY - startY;
        if (!moved && Math.hypot(dx, dy) < 8) return;
        moved = true;
        cancelPress();

        const size = fab.offsetWidth || 52;
        const right = clampNumber(originRight - dx, 4, window.innerWidth - size - 4, originRight);
        const bottom = clampNumber(originBottom - dy, 4, window.innerHeight - size - 4, originBottom);
        fab.style.right = `${right}px`;
        fab.style.bottom = `${bottom}px`;
        fab.dataset.rtRight = String(Math.round(right));
        fab.dataset.rtBottom = String(Math.round(bottom));
    });

    const endDrag = (event) => {
        cancelPress();
        if (!dragging) return;
        dragging = false;
        fab.releasePointerCapture?.(event?.pointerId);

        if (longPressFired) return; // 长按已经处理过了

        if (!moved) {
            void onFabTap();
            return;
        }

        const settings = getSettings();
        settings.fabPos = {
            right: Number(fab.dataset.rtRight) || settings.fabPos.right,
            bottom: Number(fab.dataset.rtBottom) || settings.fabPos.bottom,
        };
        saveSettings();
    };

    fab.addEventListener('pointerup', endDrag);
    fab.addEventListener('pointercancel', () => {
        cancelPress();
        dragging = false;
    });

    // 桌面端右键也能出菜单
    fab.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        openFabMenu();
    });
}

function syncFabPosition() {
    const fab = document.getElementById(FAB_ID);
    if (!fab) return;
    const settings = getSettings();
    fab.style.right = `${settings.fabPos.right}px`;
    fab.style.bottom = `${settings.fabPos.bottom}px`;
}

function syncFabVisibility() {
    const fab = document.getElementById(FAB_ID);
    if (!fab) return;
    fab.hidden = !getSettings().fabEnabled;
}

function setBusy(next) {
    busy = next;
    const fab = document.getElementById(FAB_ID);
    const badge = fab?.querySelector('.rt-fab-badge');

    if (!next) {
        clearInterval(elapsedTimer);
        elapsedTimer = 0;
        fab?.classList.remove('rt-busy');
        if (badge) {
            badge.hidden = true;
            badge.textContent = '';
        }
        return;
    }

    startedAt = Date.now();
    fab?.classList.add('rt-busy');
    if (badge) {
        badge.hidden = false;
        badge.textContent = '0.0s';
    }
    clearInterval(elapsedTimer);
    elapsedTimer = setInterval(() => {
        if (!badge) return;
        const elapsed = formatDuration(Date.now() - startedAt);
        badge.textContent = progressText ? `${progressText} ${elapsed}` : elapsed;
    }, 200);
}

/**
 * 点悬浮按钮：
 *   - 有缓存译文 → 原文 / 译文来回切（不重新调用 API）
 *   - 没有译文 → 翻译
 *   - 翻译进行中 → 取消
 * 长按出小菜单，可以强制重新翻译。
 */
async function onFabTap() {
    if (busy) {
        abortController?.abort();
        return;
    }

    const messageId = findLastAiMessageId(ctx.chat);
    if (messageId < 0) {
        toast.info('当前聊天里没有可翻译的 AI 回复');
        return;
    }

    const message = ctx.chat[messageId];
    const state = readTranslationState(message);

    if (state) {
        setTranslationVisible(message, !state.shown);
        await ctx.updateMessageBlock(messageId, message);
        await ctx.saveChat();
        setStatus(state.shown ? '已回到原文（译文还在）' : '已显示译文');
        return;
    }

    await translateMessage(messageId);
}

// ---------------------------------------------------------------------------
// 长按菜单
// ---------------------------------------------------------------------------

const MENU_ID = 'rt_fab_menu';
const LONG_PRESS_MS = 520;

/**
 * 长按悬浮按钮弹出的小菜单。内容按当前状态动态生成：
 * 有译文时提供「重新翻译 / 切回原文或译文」，没有译文时只有「翻译」。
 */
function openFabMenu() {
    closeFabMenu();
    try {
        navigator.vibrate?.(12);
    } catch {
        // 震动失败无所谓
    }

    const messageId = findLastAiMessageId(ctx.chat);
    const message = messageId >= 0 ? ctx.chat[messageId] : null;
    const state = message ? readTranslationState(message) : null;

    const menu = document.createElement('div');
    menu.id = MENU_ID;
    menu.className = 'rt-menu';

    const addItem = (label, onClick) => {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'rt-menu-item';
        item.textContent = label;
        item.addEventListener('click', () => {
            closeFabMenu();
            onClick();
        });
        menu.append(item);
    };

    if (state) {
        addItem('重新翻译（调用 API）', () => {
            void translateMessage(messageId, { force: true });
        });
        addItem(state.shown ? '回到原文' : '显示译文', () => {
            void toggleLastTranslation();
        });
    } else {
        addItem('翻译最新回复', () => {
            void translateMessage(messageId);
        });
    }

    addItem('打开扩展设置', () => {
        openExtensionSettings();
    });

    document.body.append(menu);
    positionFabMenu(menu);

    // 点别处 / 按 Esc 关掉
    setTimeout(() => {
        document.addEventListener('pointerdown', onDocumentPointerDown, true);
        document.addEventListener('keydown', onMenuKeyDown, true);
    }, 0);
}

function positionFabMenu(menu) {
    const fab = document.getElementById(FAB_ID);
    const rect = fab?.getBoundingClientRect();
    const width = menu.offsetWidth || 180;
    const height = menu.offsetHeight || 120;

    let right = rect ? window.innerWidth - rect.right : 14;
    let bottom = rect ? window.innerHeight - rect.top + 8 : 200;

    right = Math.min(Math.max(8, right), Math.max(8, window.innerWidth - width - 8));
    if (bottom + height > window.innerHeight - 8) {
        bottom = Math.max(8, window.innerHeight - height - 8);
    }

    menu.style.right = `${right}px`;
    menu.style.bottom = `${bottom}px`;
}

function closeFabMenu() {
    document.getElementById(MENU_ID)?.remove();
    document.removeEventListener('pointerdown', onDocumentPointerDown, true);
    document.removeEventListener('keydown', onMenuKeyDown, true);
}

function onDocumentPointerDown(event) {
    const menu = document.getElementById(MENU_ID);
    if (!menu) return;
    if (menu.contains(/** @type {Node} */ (event.target))) return;
    if (document.getElementById(FAB_ID)?.contains(/** @type {Node} */ (event.target))) return;
    closeFabMenu();
}

function onMenuKeyDown(event) {
    if (event.key === 'Escape') closeFabMenu();
}

/** 切一下最后一条 AI 回复的译文显示 */
async function toggleLastTranslation() {
    const messageId = findLastAiMessageId(ctx.chat);
    if (messageId < 0) {
        toast.info('当前聊天里没有 AI 回复');
        return;
    }
    const message = ctx.chat[messageId];
    const state = readTranslationState(message);
    if (!state) {
        toast.info('这条回复还没有译文');
        return;
    }
    setTranslationVisible(message, !state.shown);
    await ctx.updateMessageBlock(messageId, message);
    await ctx.saveChat();
    setStatus(state.shown ? '已回到原文（译文还在）' : '已显示译文');
}

/** 打开酒馆的扩展设置抽屉，并展开、定位到本扩展的面板 */
function openExtensionSettings() {
    const drawer = document.getElementById('extensions-settings-button');
    const content = drawer?.querySelector('.drawer-content');
    const isClosed = content?.classList.contains('closedDrawer') ?? true;

    if (drawer && isClosed) {
        // 用酒馆自己的开关，避免和它的状态管理打架
        drawer.querySelector('.drawer-toggle')?.dispatchEvent(
            new MouseEvent('click', { bubbles: true, cancelable: true }),
        );
    }

    expandPanel();

    setTimeout(() => {
        const panel = document.getElementById(PANEL_ID);
        try {
            panel?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
        } catch {
            // 某些 WebView 没有 scrollIntoView，忽略即可
        }
    }, 150);
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

export async function activate() {
    if (initialized) return;
    initialized = true;

    ctx = globalThis.SillyTavern?.getContext?.();
    if (!ctx) {
        console.error(LOG, '拿不到 SillyTavern.getContext()，扩展无法启动');
        return;
    }

    mountPanel();
    mountFab();

    // 聊天切换后历史记录仍属于这个扩展，不需要清空；只刷新一次展示即可。
    try {
        ctx.eventSource?.on?.('chat_id_changed', () => renderHistory());
    } catch (error) {
        console.warn(LOG, '订阅 chat_id_changed 失败', error);
    }

    console.log(LOG, '已加载');
}
