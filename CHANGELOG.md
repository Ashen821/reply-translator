# Changelog

All notable changes to this project will be documented in this file.

## [0.3.0] - 2026-12-08

### Added
- **Custom 模式 API 预设方案**：支持在「自己填地址和 Key」模式下保存、切换、新建、另存为、删除多套接口配置（芯片按钮交互），每套预设独立保存 `baseUrl`、`apiKey`、`model`、`reasoning`、`reasoningProtocol`、`temperature`、`maxTokens`，与提示词预设完全解耦。
- **Custom 模式思考强度与多协议保底兼容**：
  - 支持在自填 API 模式下选择思考强度与思考参数兼容协议（`auto` / `openai` / `thinking` / `enable_thinking` / `nested_reasoning` / `none`）。
  - `auto` 模式下优先发送标准 `reasoning_effort`，当遇到第三方订阅（如 OpenCodeGo、CommandCode 等）或不同模型（如 GLM-5.2、DeepSeek-V4.1、Qwen3）返回 400/422 参数错误或静默忽略导致空正文时，自动按序列降级备选协议并最终剥离参数保底完成翻译。
- **标准化工程文档**：新增 `AGENTS.md`、`docs/ARCHITECTURE.md`、`CHANGELOG.md`。

### Changed
- `normalizeSettings()` 自动兼容迁移旧版（0.1.x / 0.2.0）的 `settings.api` 为默认 API 预设。

## [0.2.0] - 2026-12-06

### Added
- 新增「连接方式」开关，默认沿用酒馆主 API（`generateRaw`），自动继承 Vertex AI 服务账号凭证。
- 新增「翻译用模型」与「翻译用思考强度」（host 模式），发完自动还原，不影响正常聊天；支持 Gemini 4 系思考档位自动兼容。

## [0.1.0] - 2026-12-05

### Added
- 初始版本：悬浮按钮、译文缓存、多套提示词预设、术语表（纯文本 & Markdown 表格）、长文本分段、代码块/HTML/宏占位符保护与诊断面板。
