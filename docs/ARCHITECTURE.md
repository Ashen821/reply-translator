# 系统架构说明（Architecture）

## 1. 分层设计

```text
+-------------------------------------------------------+
|  TauriTavern / SillyTavern 宿主环境                    |
|  - SillyTavern.getContext()                           |
|  - generateRaw() (主 API 通道)                         |
|  - POST /api/backends/chat-completions/generate       |
+---------------------------+---------------------------+
                            |
                            v
+-------------------------------------------------------+
|  index.js (UI & 运行时编排层)                          |
|  - 扩展设置面板 (#rt_panel) + 悬浮按钮 (#rt_fab)       |
|  - API 预设 / 提示词预设管理与实时保存                  |
|  - 翻译主流程：保护 -> 分段 -> 请求(含降级) -> 还原     |
|  - 译文缓存 (display_text / rewrite)                  |
+---------------------------+---------------------------+
                            |
                            v
+-------------------------------------------------------+
|  lib.js (纯函数核心层，可独立 Node 单测)                |
|  - normalizeSettings / 旧版迁移                        |
|  - maskProtected / restoreProtected                   |
|  - splitIntoChunks / buildSystemPrompt                |
|  - buildCustomReasoningAttempts / 报错识别             |
|  - extractCompletionText / describeEmptyCompletion    |
+-------------------------------------------------------+
```

## 2. 双通道请求模型

### 2.1 `host` 模式（沿用酒馆主 API）
- 调用宿主 `generateRaw()`，自动继承酒馆当前的连接、代理及 Vertex AI 服务账号凭证。
- 支持「同连接换模型」（`applyTemporaryModel`）与「单独思考强度」（`applyTemporaryReasoning`），仅在内存中临时修改 `oai_settings` 并在 `finally` 中还原。
- 对 Gemini 4 系通过 `resolveReasoningForModel()` 做档位约束（`min -> low`、`max -> high`）。

### 2.2 `custom` 模式（独立接口 + API 预设）
- 通过宿主代理 `/api/backends/chat-completions/generate` 发出请求（`chat_completion_source: 'custom'`），携带 `reverse_proxy` 与 `proxy_password`。
- 连接配置由 `settings.apiPresets` 管理，与 `settings.presets`（提示词预设）完全解耦。
- 每个 API 预设保存：`{ id, name, baseUrl, apiKey, model, reasoning, reasoningProtocol, temperature, maxTokens }`。
- 旧版本（0.2.0 及之前）没有 `apiPresets` 时，`normalizeSettings()` 会自动从 `settings.api` 迁移生成默认预设，不丢失任何已有配置。

## 3. Custom 模式思考强度与多协议保底机制

由于不同第三方订阅网关（如 OpenCodeGo、CommandCode、OneAPI/NewAPI 等）及不同模型家族（OpenAI、Gemini、GLM-5.x、DeepSeek-V4.x、Qwen3 等）对思考参数的支持差异极大，`requestCompletion` 采用三层兼容策略：

1. **首选发送（`buildCustomReasoningAttempts`）**：
   - `auto`（默认）：优先发送标准 `reasoning_effort`（非 Gemini 4 系将 `min` 映射为 `minimal`、`max` 映射为 `high`）。
   - 同时支持用户按渠道手动锁定协议：`openai`（`reasoning_effort`）、`thinking`（`thinking: { type: 'enabled' | 'disabled' }`）、`enable_thinking`（`enable_thinking: boolean`）、`nested_reasoning`（`reasoning: { effort | enabled }`）或 `none`。
2. **400/422 参数拒绝降级（`isReasoningParamError`）**：
   - 若上游返回 HTTP 400/422 或宿主包装错误且错误信息命中参数拒绝关键词（如 `reasoning`、`thinking`、`unknown field`、`extra inputs` 等），自动按模型特征依次尝试备选协议（如 `thinking` / `enable_thinking` / `nested_reasoning`）。
   - 若所有备选协议均不被接受，最终**剥离全部思考参数**保底重发，保证翻译链路可用。
3. **200 静默忽略保底（`isSilentReasoningExhaustion`）**：
   - 若上游返回 HTTP 200 但正文为空且存在 `reasoning_content` / `reasoning`（常见于关闭思考参数被网关静默忽略导致 token 耗尽），自动继续尝试序列中的下一个备选协议。

## 4. 占位符保护与译文缓存

- **保护机制**：翻译前使用 `maskProtected()` 将代码块、`<script>`/`<style>`、HTML 标签及 `{{宏}}` 替换为 `[[BLOCK_n]]`；翻译返回后使用 `restoreProtected()` 严格校验占位符数量与顺序，任何丢失或错序均拒绝应用并报错。
- **译文缓存**：`display` 模式下译文保存在 `message.extra.display_text`，原文 `mes` 不变；`rewrite` 模式下通过 `extra.rt_original` 与 `extra.rt_translated` 记录双版本，支持本地秒切原文/译文而不消耗 token。
