# AGENTS.md — 接手与开发指南

本文件面向后续接手该仓库的开发者与 AI 编码代理，提供项目约束、模块边界、验证方式与常见陷阱。

## 1. 项目定位

- **名称**：`reply-translator`（回复翻译器 LLM）
- **运行宿主**：TauriTavern（Tauri v2 + Rust 后端的 SillyTavern 移植版）及兼容的 SillyTavern 前端环境。
- **形态**：纯前端第三方扩展，无 Node 服务端、无构建步骤、无第三方运行时依赖（原生 ES Modules）。

## 2. 目录与核心文件

| 文件 / 目录 | 职责 |
|---|---|
| `manifest.json` | 扩展清单，通过 `hooks.activate` 指定入口 `index.js` |
| `lib.js` | **纯函数层**：设置归一化/迁移、提示词与术语表组装、无损分段、占位符保护/还原、响应解析、思考参数多协议映射与降级序列（不碰 DOM / 宿主全局对象） |
| `index.js` | **UI 与运行时胶水层**：设置面板、悬浮按钮（FAB）、消息缓存读写、`host` / `custom` 双通道请求与自动降级重试 |
| `style.css` | 面板与悬浮按钮样式，复用酒馆 `--SmartTheme*` CSS 变量 |
| `test/lib.test.mjs` | `lib.js` 单元测试（Node 原生 `assert/strict`，无外部测试框架） |
| `docs/ARCHITECTURE.md` | 架构设计、数据模型、双通道与思考参数兼容策略详解 |
| `CHANGELOG.md` | 版本变更记录 |
| `README.md` | 面向最终用户的安装与使用说明 |

## 3. 关键工程约束（必读）

1. **禁止引入运行时 npm 依赖或打包器**：宿主直接加载 `index.js` 与 `lib.js`，保持零构建、零 `node_modules`。
2. **模块顶层无副作用**：`index.js` 可能既被作为 `<script type="module">` 注入又被动态 `import()`，所有初始化必须放在 `activate()` 内并用 `initialized` 幂等保护。
3. **禁止浏览器直连外部 API**：WebView 受 CORS 与 Tauri 出网权限限制，`custom` 模式必须统一请求宿主代理 `/api/backends/chat-completions/generate`（`chat_completion_source: 'custom'`）。
4. **纯逻辑下沉到 `lib.js`**：任何新增的数据校验、协议映射、文本处理逻辑都应放在 `lib.js` 并补充 `test/lib.test.mjs` 单元测试。
5. **向后兼容用户设置**：修改 `DEFAULT_SETTINGS` 时必须在 `normalizeSettings()` 中妥善迁移旧版结构，不得丢失用户已填的 API Key、提示词预设或术语表。

## 4. 验证命令

```bash
node --check lib.js
node --check index.js
node --test test/lib.test.mjs
```

所有修改提交前必须确保上述命令退出码为 `0` 且全部测试通过。
