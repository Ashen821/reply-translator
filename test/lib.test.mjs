/**
 * lib.js 的单元测试。不依赖浏览器环境，直接 `node test/lib.test.mjs`。
 */

import assert from 'node:assert/strict';

import {
    BASE_RULES,
    DEFAULT_SETTINGS,
    buildCustomReasoningAttempts,
    buildReasoningPatch,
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
    isGemini4,
    isReasoningParamError,
    isSilentReasoningExhaustion,
    maskProtected,
    normalizeApiMode,
    normalizeBaseUrl,
    normalizeReasoningLevel,
    normalizeReasoningProtocol,
    resolveReasoningForModel,
    normalizeGlossary,
    normalizeSettings,
    readTranslationState,
    restoreProtected,
    splitIntoChunks,
    validateApiConfig,
} from '../lib.js';

/** 用户真实使用的术语表形态：带表头、分类行、备注列的 Markdown 表格 */
const GLOSSARY_TABLE = [
    '| 英文原文 / 常见变体 | 指定中文译名 / 译法 | 所属分类 / 备注 |',
    '| :--- | :--- | :--- |',
    '| **【主角团与专属伴宠】** | | |',
    '| Hornet | 霍妮特 | 维尔·苏斯王储 / 银月公主 |',
    '| Xiaomi | 小米 | 仅限霍妮特私下对米耶尔的昵称 |',
    '| **【霍妮特的武器、防具与随身宝物】** | | |',
    '| Adamantine / Adamantite | 精金 | 极度坚硬沉重的黑色/暗色稀有金属（**严禁译为秘银、金刚石或黑铁**） |',
    '| Mithral / Mithril | 秘银 | 轻盈如羽、导魔性极佳的银白色稀有金属（**严禁译为精金或白银**） |',
].join('\n');

let failed = 0;
let passed = 0;

/** @param {string} name @param {() => void} fn */
function test(name, fn) {
    try {
        fn();
        passed += 1;
        console.log(`  ok   ${name}`);
    } catch (error) {
        failed += 1;
        console.error(`  FAIL ${name}\n       ${error.message}`);
    }
}

console.log('\nnormalizeBaseUrl');

test('去尾斜杠并补协议', () => {
    assert.equal(normalizeBaseUrl('api.example.com/v1/'), 'https://api.example.com/v1');
});

test('保留完整 origin', () => {
    assert.equal(normalizeBaseUrl('https://api.dfy.com/v1'), 'https://api.dfy.com/v1');
});

test('误粘贴完整端点时剥掉 /chat/completions', () => {
    assert.equal(
        normalizeBaseUrl('https://api.dfy.com/v1/chat/completions'),
        'https://api.dfy.com/v1',
    );
});

test('空值返回空串', () => {
    assert.equal(normalizeBaseUrl('   '), '');
    assert.equal(normalizeBaseUrl(undefined), '');
});

console.log('\nvalidateApiConfig');

test('host 模式不校验地址和模型（交给酒馆连接设置）', () => {
    assert.deepEqual(validateApiConfig({ mode: 'host', baseUrl: '', model: '' }), []);
});

test('custom 模式缺地址和模型时各报一条', () => {
    const errors = validateApiConfig({ mode: 'custom', baseUrl: '', model: '' });
    assert.equal(errors.length, 2);
});

test('合法配置无错误', () => {
    assert.deepEqual(validateApiConfig({ mode: 'custom', baseUrl: 'https://x.test/v1', model: 'm' }), []);
});

test('非法地址被拦下', () => {
    assert.equal(validateApiConfig({ mode: 'custom', baseUrl: 'http://', model: 'm' }).length, 1);
});

console.log('\nnormalizeApiMode');

test('缺省与非法值都回落到 host', () => {
    assert.equal(normalizeApiMode(undefined), 'host');
    assert.equal(normalizeApiMode(''), 'host');
    assert.equal(normalizeApiMode('whatever'), 'host');
});

test('custom 大小写不敏感且被识别', () => {
    assert.equal(normalizeApiMode('custom'), 'custom');
    assert.equal(normalizeApiMode('  CUSTOM '), 'custom');
});

console.log('\nclampNumber / formatDuration');

test('clampNumber 处理越界与非数字', () => {
    assert.equal(clampNumber(5, 0, 2, 0.3), 2);
    assert.equal(clampNumber(-1, 0, 2, 0.3), 0);
    assert.equal(clampNumber('0.7', 0, 2, 0.3), 0.7);
    assert.equal(clampNumber('abc', 0, 2, 0.3), 0.3);
});

test('formatDuration 秒级精度', () => {
    assert.equal(formatDuration(1234), '1.2s');
    assert.equal(formatDuration(45600), '46s');
});

console.log('\nsplitIntoChunks');

test('短文本不分段', () => {
    assert.deepEqual(splitIntoChunks('hello', 100), ['hello']);
});

test('空文本返回空数组', () => {
    assert.deepEqual(splitIntoChunks('', 100), []);
    assert.deepEqual(splitIntoChunks(null, 100), []);
});

test('分段无损：拼接后与原文完全一致（段落）', () => {
    const paragraph = '这是第一段内容，用来测试分段逻辑是否正确。'.repeat(20);
    const text = [paragraph, paragraph, paragraph, paragraph].join('\n\n');
    const chunks = splitIntoChunks(text, 500);
    assert.ok(chunks.length > 1, '应当分成多段');
    assert.equal(chunks.join(''), text);
});

test('分段无损：无空行的超长中文', () => {
    const text = '甲乙丙丁戊己庚辛壬癸'.repeat(400);
    const chunks = splitIntoChunks(text, 300);
    assert.ok(chunks.length > 1);
    assert.equal(chunks.join(''), text);
});

test('每段长度不超过上限', () => {
    const text = ('段落一。'.repeat(50) + '\n\n' + 'Paragraph two. '.repeat(50) + '\n\n').repeat(5);
    const max = 260;
    for (const chunk of splitIntoChunks(text, max)) {
        assert.ok(chunk.length <= max, `chunk 超长: ${chunk.length} > ${max}`);
    }
});

test('下限保护：maxChars 过小回落到 200', () => {
    const text = 'a'.repeat(500);
    const chunks = splitIntoChunks(text, 10);
    assert.equal(chunks.join(''), text);
    assert.ok(chunks.every((chunk) => chunk.length <= 200));
});

console.log('\n提示词组装');

test('术语表按行解析并忽略注释与空行', () => {
    const terms = normalizeGlossary('A => 甲\n\n# 注释\n B => 乙 ');
    assert.deepEqual(terms, ['A => 甲', 'B => 乙']);
});

test('术语表：Markdown 表格被正确拆成条目', () => {
    const terms = normalizeGlossary(GLOSSARY_TABLE);
    assert.deepEqual(terms, [
        'Hornet => 霍妮特（维尔·苏斯王储 / 银月公主）',
        'Xiaomi => 小米（仅限霍妮特私下对米耶尔的昵称）',
        'Adamantine / Adamantite => 精金（极度坚硬沉重的黑色/暗色稀有金属（严禁译为秘银、金刚石或黑铁））',
        'Mithral / Mithril => 秘银（轻盈如羽、导魔性极佳的银白色稀有金属（严禁译为精金或白银））',
    ]);
});

test('术语表：表格的表头、分隔线、分类行都不进条目', () => {
    const terms = normalizeGlossary(GLOSSARY_TABLE);
    const joined = terms.join('\n');
    assert.equal(terms.length, 4);
    assert.ok(!joined.includes('|---'), '分隔线漏进来了');
    assert.ok(!joined.includes('英文原文'), '表头漏进来了');
    assert.ok(!joined.includes('主角团与专属伴宠'), '分类行漏进来了');
});

test('术语表：表格里的 ** 强调标记被去掉', () => {
    const terms = normalizeGlossary(GLOSSARY_TABLE);
    assert.ok(!terms.join('').includes('**'));
});

test('术语表：纯文本和表格可以混用', () => {
    const terms = normalizeGlossary('Sneak Attack => 偷袭\n| A | 甲 | 备注 |');
    assert.deepEqual(terms, ['Sneak Attack => 偷袭', 'A => 甲（备注）']);
});

test('术语表：只有一列的表格行被当成分类行丢掉', () => {
    assert.deepEqual(normalizeGlossary('| 只有一格 |\n'), []);
});

test('系统提示词包含预设正文、术语表与通用规则', () => {
    const prompt = buildSystemPrompt({ system: '把英文翻成中文。' }, 'Astarion => 阿斯代伦');
    assert.ok(prompt.includes('把英文翻成中文。'));
    assert.ok(prompt.includes('Astarion => 阿斯代伦'));
    assert.ok(prompt.includes(BASE_RULES));
});

test('没有预设正文和术语表时仍保留通用规则', () => {
    const prompt = buildSystemPrompt({ system: '   ' }, '   ');
    assert.equal(prompt, BASE_RULES);
});

test('无上文时 user 内容就是原文', () => {
    assert.equal(buildUserContent('原文', []), '原文');
    assert.equal(buildUserContent('原文'), '原文');
});

test('有上文时包上标记', () => {
    const content = buildUserContent('原文', ['用户：你好']);
    assert.ok(content.includes('用户：你好'));
    assert.ok(content.includes('【以下是需要翻译的内容】'));
    assert.ok(content.trimEnd().endsWith('原文'));
});

console.log('\n响应解析');

test('OpenAI chat completion 取 choices[0].message.content', () => {
    assert.equal(
        extractCompletionText({ choices: [{ message: { content: '译文' } }] }),
        '译文',
    );
});

test('兼容 choices[0].text 与顶层 content', () => {
    assert.equal(extractCompletionText({ choices: [{ text: 'A' }] }), 'A');
    assert.equal(extractCompletionText({ content: 'B' }), 'B');
});

test('兼容数组形式的内容', () => {
    assert.equal(
        extractCompletionText({ choices: [{ message: { content: [{ type: 'text', text: '甲' }, { text: '乙' }] } }] }),
        '甲乙',
    );
});

test('无法识别时返回空串', () => {
    assert.equal(extractCompletionText({ nope: 1 }), '');
    assert.equal(extractCompletionText(null), '');
});

test('识别宿主包装的错误 completion', () => {
    assert.equal(isErrorCompletion({ id: 'tauritavern-error-1700000000' }), true);
    assert.equal(isErrorCompletion({ id: 'chatcmpl-1', choices: [] }), false);
    assert.equal(isErrorCompletion({ error: { message: 'x' } }), true);
});

test('提取错误信息', () => {
    assert.equal(extractErrorMessage({ error: 'boom' }), 'boom');
    assert.equal(extractErrorMessage({ error: { message: 'boom2' } }), 'boom2');
    assert.equal(
        extractErrorMessage({ id: 'tauritavern-error-1', choices: [{ message: { content: '上游 401' } }] }),
        '上游 401',
    );
});

console.log('\n空内容的诊断');

test('finish_reason=length 时提示调大 max_tokens', () => {
    const text = describeEmptyCompletion({
        id: 'x',
        choices: [{ message: { content: '' }, finish_reason: 'length' }],
    });
    assert.ok(text.startsWith('模型返回了空内容'));
    assert.ok(text.includes('length'));
    assert.ok(text.includes('max_tokens'));
});

test('只有 reasoning_content 时提示换非思考模型', () => {
    const text = describeEmptyCompletion({
        id: 'x',
        choices: [{ message: { content: '', reasoning_content: '让我想想…' }, finish_reason: 'stop' }],
    });
    assert.ok(text.includes('reasoning_content'));
    assert.ok(text.includes('deepseek-chat'));
});

test('没有 choices 字段时把实际字段列出来', () => {
    const text = describeEmptyCompletion({ code: 'invalid_api_key', message: 'bad key' });
    assert.ok(text.includes('choices'));
    assert.ok(text.includes('code'));
});

test('空对象也说明白', () => {
    const text = describeEmptyCompletion({});
    assert.ok(text.startsWith('模型返回了空内容'));
    assert.ok(text.includes('(空对象)'));
});

console.log('\n聊天记录');

const chat = [
    { is_user: true, mes: '用户第一句', name: 'User' },
    { is_user: false, mes: 'AI 第一句', name: 'Aria' },
    { is_user: true, mes: '用户第二句', name: 'User' },
    { is_user: false, mes: '  ', name: 'Aria' },
    { is_user: false, mes: 'AI 第二句', name: 'Aria' },
    { is_user: false, mes: '...', name: 'Aria' },
];

test('找到最后一条非空 AI 消息', () => {
    assert.equal(findLastAiMessageId(chat), 4);
});

test('没有 AI 消息时返回 -1', () => {
    assert.equal(findLastAiMessageId([{ is_user: true, mes: 'x' }]), -1);
    assert.equal(findLastAiMessageId(null), -1);
});

test('上文按时间正序返回且受条数限制', () => {
    const blocks = collectContextBlocks(chat, 4, 2);
    assert.equal(blocks.length, 2);
    // 时间正序：最早的一条在前，空消息被跳过
    assert.ok(blocks[0].endsWith('AI 第一句'));
    assert.ok(blocks[1].endsWith('用户第二句'));
});

test('上文条数为 0 时不返回任何内容', () => {
    assert.deepEqual(collectContextBlocks(chat, 4, 0), []);
});

test('超长上文被截断', () => {
    const blocks = collectContextBlocks([{ is_user: false, mes: 'x'.repeat(50), name: 'A' }], 1, 1, 10);
    assert.ok(blocks[0].includes('（截断）'));
});

console.log('\n译文缓存状态');

test('没有缓存时返回 null', () => {
    assert.equal(readTranslationState({ mes: 'x' }), null);
    assert.equal(readTranslationState({ mes: 'x', extra: {} }), null);
    assert.equal(readTranslationState(null), null);
});

test('display 模式：显示中与已隐藏都能读出来', () => {
    const shown = readTranslationState({
        mes: 'Hello',
        extra: { rt_original: 'Hello', rt_translation: '你好', rt_mode: 'display', display_text: '你好' },
    });
    assert.equal(shown.shown, true);
    assert.equal(shown.mode, 'display');
    assert.equal(shown.translation, '你好');

    const hidden = readTranslationState({
        mes: 'Hello',
        extra: { rt_original: 'Hello', rt_translation: '你好', rt_mode: 'display' },
    });
    assert.equal(hidden.shown, false);
    assert.equal(hidden.translation, '你好');
});

test('原文被编辑过，缓存作废', () => {
    assert.equal(
        readTranslationState({
            mes: 'Hello, edited',
            extra: { rt_original: 'Hello', rt_translation: '你好', rt_mode: 'display', display_text: '你好' },
        }),
        null,
    );
});

test('rewrite 模式：显示中与已切回原文', () => {
    const showing = readTranslationState({
        mes: '你好',
        extra: { rt_original: 'Hello', rt_translation: '你好', rt_mode: 'rewrite' },
    });
    assert.equal(showing.shown, true);

    const back = readTranslationState({
        mes: 'Hello',
        extra: { rt_original: 'Hello', rt_translation: '你好', rt_mode: 'rewrite' },
    });
    assert.equal(back.shown, false);
    assert.equal(back.original, 'Hello');
});

test('rewrite 模式下出现第三种内容，缓存作废', () => {
    assert.equal(
        readTranslationState({
            mes: '别的',
            extra: { rt_original: 'Hello', rt_translation: '你好', rt_mode: 'rewrite' },
        }),
        null,
    );
});

console.log('\n代码 / 标签保护');

test('HTML 标签被换成占位符，正文留下', () => {
    const { masked, blocks } = maskProtected('<div class="status">HP 100</div>');
    assert.equal(blocks.length, 2);
    assert.ok(masked.includes('HP 100'));
    assert.ok(!masked.includes('<div'));
});

test('{{宏}} 和代码围栏整块保护', () => {
    const { masked, blocks } = maskProtected('{{char}} 说：\n```js\nconsole.log(1)\n```');
    assert.equal(blocks.length, 2);
    assert.ok(!masked.includes('{{char}}'));
    assert.ok(!masked.includes('console.log'));
});

test('script 整块算一段（内部的 <div> 不再单独拆）', () => {
    const { blocks } = maskProtected('<script>var a = "<div>";</script>');
    assert.equal(blocks.length, 1);
});

test('还原后与原文逐字一致', () => {
    const text = '你好<div class="x">世界</div>，{{user}} 请看 <span>这里</span>';
    const { masked, blocks } = maskProtected(text);
    assert.equal(restoreProtected(masked, blocks), text);
});

test('占位符丢了就报错，不静默写坏消息', () => {
    const { blocks } = maskProtected('<div>a</div>');
    assert.throws(() => restoreProtected('译文里没有占位符', blocks), /弄丢|改动|顺序/);
});

test('占位符顺序被打乱就报错', () => {
    const { blocks } = maskProtected('<div>a</div>');
    assert.throws(() => restoreProtected('[[BLOCK_1]] x [[BLOCK_0]]', blocks), /顺序|弄丢|改动/);
});

test('没有占位符时原样返回', () => {
    assert.equal(restoreProtected('纯文本', []), '纯文本');
    assert.equal(restoreProtected('纯文本', undefined), '纯文本');
});

test('纯文本不会被改动', () => {
    const { masked, blocks } = maskProtected('只是普通的一句话，没有任何标签。');
    assert.equal(blocks.length, 0);
    assert.equal(masked, '只是普通的一句话，没有任何标签。');
});

console.log('\nnormalizeSettings');

test('空设置补全默认值', () => {
    const settings = normalizeSettings(undefined);
    assert.equal(settings.presets.length, DEFAULT_SETTINGS.presets.length);
    assert.equal(settings.activePresetId, DEFAULT_SETTINGS.presets[0].id);
    assert.equal(settings.applyMode, 'display');
    assert.equal(settings.contextMessages, 0);
    assert.deepEqual(settings.history, []);
});

test('越界数值被夹紧', () => {
    const settings = normalizeSettings({ api: { temperature: 9, maxTokens: -5, chunkChars: 1 }, contextMessages: 99 });
    assert.equal(settings.api.temperature, 2);
    assert.equal(settings.api.maxTokens, 16);
    assert.equal(settings.api.chunkChars, 500);
    assert.equal(settings.contextMessages, 20);
});

test('失效的 activePresetId 回落到第一个预设', () => {
    const settings = normalizeSettings({ presets: [{ id: 'a', name: 'A', system: '' }], activePresetId: 'ghost' });
    assert.equal(settings.activePresetId, 'a');
});

test('历史记录被裁剪到上限', () => {
    const history = Array.from({ length: 10 }, (_, i) => ({ translated: `t${i}`, original: 'o', preset: 'p', at: i }));
    const settings = normalizeSettings({ history });
    assert.equal(settings.history.length, 3);
    assert.equal(settings.history[0].translated, 't0');
});

test('未知 applyMode 回落到 display', () => {
    assert.equal(normalizeSettings({ applyMode: 'wat' }).applyMode, 'display');
    assert.equal(normalizeSettings({ applyMode: 'rewrite' }).applyMode, 'rewrite');
});

test('保护默认开着，分段默认开着', () => {
    const settings = normalizeSettings({});
    assert.equal(settings.protectCode, true);
    assert.equal(settings.noChunk, false);
});

test('保护可以关掉，不分段可以打开', () => {
    const settings = normalizeSettings({ protectCode: false, noChunk: true });
    assert.equal(settings.protectCode, false);
    assert.equal(settings.noChunk, true);
});

test('连接方式默认沿用主 API', () => {
    assert.equal(normalizeSettings(undefined).api.mode, 'host');
    assert.equal(normalizeSettings({ api: {} }).api.mode, 'host');
});

test('连接方式能从设置里读回，非法值回落到 host', () => {
    assert.equal(normalizeSettings({ api: { mode: 'custom' } }).api.mode, 'custom');
    assert.equal(normalizeSettings({ api: { mode: 'nonsense' } }).api.mode, 'host');
});

test('旧版本设置没有 mode 字段时仍默认沿用主 API', () => {
    const legacy = normalizeSettings({ api: { baseUrl: 'https://a.example/v1', apiKey: 'k', model: 'm' } });
    assert.equal(legacy.api.mode, 'host');
    assert.equal(legacy.api.baseUrl, 'https://a.example/v1');
});

test('翻译用模型默认留空（跟随聊天模型）', () => {
    assert.equal(normalizeSettings(undefined).api.hostModel, '');
    assert.equal(normalizeSettings({ api: {} }).api.hostModel, '');
});

test('翻译用模型能保存并去掉首尾空格', () => {
    const settings = normalizeSettings({ api: { hostModel: '  gemini-2.5-flash  ' } });
    assert.equal(settings.api.hostModel, 'gemini-2.5-flash');
});

test('思考强度默认跟随聊天（空串）', () => {
    assert.equal(normalizeSettings(undefined).api.hostReasoning, '');
    assert.equal(normalizeSettings({ api: { hostReasoning: '' } }).api.hostReasoning, '');
});

test('思考强度只接受合法档位，非法值回落到跟随', () => {
    assert.equal(normalizeSettings({ api: { hostReasoning: 'low' } }).api.hostReasoning, 'low');
    assert.equal(normalizeSettings({ api: { hostReasoning: ' HIGH ' } }).api.hostReasoning, 'high');
    assert.equal(normalizeSettings({ api: { hostReasoning: 'nonsense' } }).api.hostReasoning, '');
});

console.log('\nGemini 4 档位换算');

test('识别 Gemini 4 系模型', () => {
    assert.equal(isGemini4('gemini-4-carbon'), true);
    assert.equal(isGemini4('gemini-4-argon'), true);
    assert.equal(isGemini4('gemini-4-neon'), true);
    assert.equal(isGemini4('gemini_4_hydrogen'), true);
    assert.equal(isGemini4('gemini-3.8-flash'), false);
    assert.equal(isGemini4('gemini-2.5-pro'), false);
    assert.equal(isGemini4(''), false);
});

test('Gemini 4 没有最小档：min 自动降级成 low', () => {
    const result = resolveReasoningForModel('min', 'gemini-4-carbon');
    assert.equal(result.level, 'low');
    assert.equal(result.adjusted, true);
    assert.ok(result.note.includes('最小'));
});

test('Gemini 4 没有最高档：max 自动降级成 high', () => {
    const result = resolveReasoningForModel('max', 'gemini-4-carbon');
    assert.equal(result.level, 'high');
    assert.equal(result.adjusted, true);
});

test('Gemini 4 支持的 low/medium/high 原样通过', () => {
    for (const level of ['low', 'medium', 'high']) {
        const result = resolveReasoningForModel(level, 'gemini-4-carbon');
        assert.equal(result.level, level);
        assert.equal(result.adjusted, false);
    }
});

test('Gemini 3.x 不受 4 系规则影响：min 保持 min', () => {
    const result = resolveReasoningForModel('min', 'gemini-3.8-flash');
    assert.equal(result.level, 'min');
    assert.equal(result.adjusted, false);
});

test('空档位表示跟随聊天，不做任何换算', () => {
    const result = resolveReasoningForModel('', 'gemini-4-carbon');
    assert.equal(result.level, '');
    assert.equal(result.adjusted, false);
});

test('auto 在 4 系上保持 auto（交给模型判断）', () => {
    const result = resolveReasoningForModel('auto', 'gemini-4-carbon');
    assert.equal(result.level, 'auto');
    assert.equal(result.adjusted, false);
});

console.log('\nAPI 预设与迁移');

test('旧版设置没有 apiPresets 时，自动用 api 字段迁移出默认预设', () => {
    const settings = normalizeSettings({
        api: {
            mode: 'custom',
            baseUrl: 'https://open.example.com/v1',
            apiKey: 'sk-old',
            model: 'glm-5.2',
            temperature: 0.4,
            maxTokens: 8192,
        },
    });
    assert.equal(settings.apiPresets.length, 1);
    assert.equal(settings.activeApiPresetId, settings.apiPresets[0].id);
    assert.equal(settings.apiPresets[0].baseUrl, 'https://open.example.com/v1');
    assert.equal(settings.apiPresets[0].apiKey, 'sk-old');
    assert.equal(settings.apiPresets[0].model, 'glm-5.2');
    assert.equal(settings.apiPresets[0].maxTokens, 8192);
});

test('存在多个 apiPresets 时，activeApiPresetId 对应的配置会同步到 settings.api', () => {
    const settings = normalizeSettings({
        apiPresets: [
            { id: 'p1', name: 'OpenCodeGo', baseUrl: 'https://a.example/v1', apiKey: 'k1', model: 'glm-5.2', reasoning: 'min', reasoningProtocol: 'thinking', temperature: 0.2, maxTokens: 4096 },
            { id: 'p2', name: 'CommandCode', baseUrl: 'https://b.example/v1', apiKey: 'k2', model: 'deepseek-v4.1', reasoning: 'low', reasoningProtocol: 'auto', temperature: 0.5, maxTokens: 8192 },
        ],
        activeApiPresetId: 'p2',
    });
    assert.equal(settings.activeApiPresetId, 'p2');
    assert.equal(settings.api.baseUrl, 'https://b.example/v1');
    assert.equal(settings.api.apiKey, 'k2');
    assert.equal(settings.api.model, 'deepseek-v4.1');
    assert.equal(settings.api.customReasoning, 'low');
    assert.equal(settings.api.reasoningProtocol, 'auto');
    assert.equal(settings.api.maxTokens, 8192);
});

test('失效的 activeApiPresetId 会回落到第一个 API 预设', () => {
    const settings = normalizeSettings({
        apiPresets: [
            { id: 'p1', name: 'A', baseUrl: 'https://a/v1', model: 'm1' },
        ],
        activeApiPresetId: 'not-exists',
    });
    assert.equal(settings.activeApiPresetId, 'p1');
    assert.equal(settings.api.model, 'm1');
});

console.log('\nCustom 思考强度与多协议兼容');

test('normalizeReasoningProtocol 识别合法协议并回落非法值到 auto', () => {
    assert.equal(normalizeReasoningProtocol('THINKING'), 'thinking');
    assert.equal(normalizeReasoningProtocol('enable_thinking'), 'enable_thinking');
    assert.equal(normalizeReasoningProtocol('nested_reasoning'), 'nested_reasoning');
    assert.equal(normalizeReasoningProtocol('none'), 'none');
    assert.equal(normalizeReasoningProtocol('unknown'), 'auto');
});

test('buildReasoningPatch 按不同协议生成对应请求体字段', () => {
    assert.deepEqual(buildReasoningPatch('openai', 'min', 'deepseek-v4.1'), { reasoning_effort: 'minimal' });
    assert.deepEqual(buildReasoningPatch('openai', 'min', 'gemini-4-carbon'), { reasoning_effort: 'low' });
    assert.deepEqual(buildReasoningPatch('thinking', 'min', 'glm-5.2'), { thinking: { type: 'disabled' } });
    assert.deepEqual(buildReasoningPatch('thinking', 'high', 'glm-5.2'), { thinking: { type: 'enabled' } });
    assert.deepEqual(buildReasoningPatch('enable_thinking', 'min', 'qwen3-235b'), { enable_thinking: false });
    assert.deepEqual(buildReasoningPatch('nested_reasoning', 'low', 'glm-5.2'), { reasoning: { effort: 'low' } });
    assert.deepEqual(buildReasoningPatch('nested_reasoning', 'min', 'glm-5.2'), { reasoning: { enabled: false } });
    assert.deepEqual(buildReasoningPatch('openai', '', 'glm-5.2'), {});
    assert.deepEqual(buildReasoningPatch('openai', 'auto', 'glm-5.2'), {});
});

test('auto 模式下优先发 reasoning_effort，失败后按模型备选并最终无参数保底', () => {
    const glmAttempts = buildCustomReasoningAttempts({ level: 'min', protocol: 'auto', model: 'glm-5.2' });
    assert.equal(glmAttempts[0].protocol, 'openai');
    assert.deepEqual(glmAttempts[0].patch, { reasoning_effort: 'minimal' });
    assert.equal(glmAttempts[1].protocol, 'thinking');
    assert.equal(glmAttempts.at(-1).protocol, 'none');
    assert.deepEqual(glmAttempts.at(-1).patch, {});

    const qwenAttempts = buildCustomReasoningAttempts({ level: 'min', protocol: 'auto', model: 'qwen3-32b' });
    assert.equal(qwenAttempts[0].protocol, 'openai');
    assert.equal(qwenAttempts[1].protocol, 'enable_thinking');
    assert.equal(qwenAttempts.at(-1).protocol, 'none');
});

test('显式指定协议时只尝试该协议与无参数保底', () => {
    const attempts = buildCustomReasoningAttempts({ level: 'low', protocol: 'thinking', model: 'deepseek-v4.1' });
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].protocol, 'thinking');
    assert.equal(attempts[1].protocol, 'none');
});

test('isReasoningParamError 识别 400/422 思考参数报错，不误伤普通错误', () => {
    assert.equal(isReasoningParamError(400, '{"error":"Unknown field: reasoning_effort"}'), true);
    assert.equal(isReasoningParamError(422, 'Extra inputs are not permitted: thinking'), true);
    assert.equal(isReasoningParamError(401, 'invalid api key'), false);
    assert.equal(isReasoningParamError(400, 'context_length_exceeded'), false);
});

test('isSilentReasoningExhaustion 识别空正文且存在 reasoning_content', () => {
    assert.equal(
        isSilentReasoningExhaustion({
            choices: [{ message: { content: '', reasoning_content: 'thinking...' } }],
        }),
        true,
    );
    assert.equal(
        isSilentReasoningExhaustion({
            choices: [{ message: { content: '翻译结果', reasoning_content: 'thinking...' } }],
        }),
        false,
    );
});

console.log('\n模型列表解析');

test('extractModelIds 兼容 OpenAI data、models 与字符串数组并去重排序', () => {
    assert.deepEqual(
        extractModelIds({
            data: [{ id: 'glm-5.2' }, { id: 'deepseek-v4.1' }, { id: 'glm-5.2' }, { id: '' }],
        }),
        ['deepseek-v4.1', 'glm-5.2'],
    );
    assert.deepEqual(
        extractModelIds({
            models: [{ name: 'qwen3-32b' }, 'gpt-4o-mini'],
        }),
        ['gpt-4o-mini', 'qwen3-32b'],
    );
    assert.deepEqual(extractModelIds(null), []);
});

// ---------------------------------------------------------------------------

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) {
    process.exitCode = 1;
}
