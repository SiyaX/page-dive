# Page Agent 项目架构与调用链路深度分析

> 本文基于当前仓库代码（`v1.7.1`）编写，系统梳理 **Page Agent** Monorepo 的整体架构、各子包职责、关键设计机制与端到端调用链路。

---

## 1. 项目概览与核心理念

**Page Agent** 是一个运行在浏览器前端的 GUI Agent 框架，目标是让 Web 应用只需引入前端脚本即可拥有自然语言驱动的界面自动化能力，并可通过可选的 Chrome 扩展与 MCP Server 将控制范围扩展到跨标签页及外部 AI 客户端（如 Claude Desktop、Cursor）。

### 核心设计理念

1. **纯文本 DOM 脱水（无截图、无多模态依赖）**
   将实时 DOM 提取、过滤、索引并脱水为紧凑的缩进文本树（如 `[35]<button aria-label=Submit>Submit />`），普通文本模型配合 Function Calling 即可理解并操作页面。
2. **严格分层与可替换边界**
   将 **DOM 控制（`page-controller`）**、**LLM 通信（`llms`）**、**Agent 决策循环（`core`）**、**UI 面板（`ui`）** 彻底解耦。所有 `PageController` 方法均设计为异步接口，使同一个 `PageAgentCore` 既可驱动当前页本地控制器，也可无缝切换到跨进程 RPC 代理控制器（Chrome Extension 多页模式）。
3. **Reflection-before-Action 宏工具模型**
   每一步将所有原子工具聚合为一个强制调用的 `AgentOutput` 宏工具，约束模型先输出反思状态（`evaluation_previous_goal`、`memory`、`next_goal`），再输出单个原子 `action`，提升执行可追踪性与可控性。
4. **双事件流分离（持久化记忆 vs 瞬态反馈）**
    - **`history`（`historychange`）**：持久化历史事件流，构成 Agent 跨步记忆并注入下一轮 Prompt，同时作为 UI 历史列表的唯一数据源。
    - **`activity`（`activity`）**：瞬态实时状态（`thinking`、`executing`、`executed`、`retrying`、`error`），仅用于 UI 实时展示，不污染 LLM 上下文。

---

## 2. Monorepo 架构与包依赖拓扑

项目采用轻量级 Monorepo 方案：**原生 npm workspaces（按拓扑序排列）+ TypeScript Project References + Vite Alias**：

- **开发态**（如 `website`、`demo` IIFE）：通过 Vite `resolve.alias` 直连各包 `src/` 源码，无需预构建。
- **库发布态**（ESM）：将内部 `@page-agent/*` 与第三方依赖标记为 `external`，使用 `unplugin-dts` 输出聚合 `.d.ts`，CSS 通过 `vite-plugin-css-injected-by-js` 内联注入。
- **独立分发态**（CDN IIFE / Extension / Website）：全量打包内联所有内部依赖。

### 2.1 包依赖拓扑图

```mermaid
graph TB
    subgraph External["外部调用方"]
        MCPClient["AI 客户端<br/>(Claude Desktop / Cursor)"]
        WebApp["宿主 Web 应用 / 书签脚本"]
    end

    subgraph Bridges["接入与分发层"]
        MCP["@page-agent/mcp<br/>(Node.js stdio MCP + HTTP/WS 桥)"]
        EXT["@page-agent/ext<br/>(Chrome Extension: SidePanel / Hub / Content / SW)"]
        PA["page-agent<br/>(主入口 PageAgent + CDN IIFE demo)"]
        WEB["@page-agent/website<br/>(官方文档与在线 Demo 站)"]
    end

    subgraph CoreLayer["核心编排层"]
        CORE["@page-agent/core<br/>(PageAgentCore ReAct 循环 / 工具 / 提示词 / AutoFixer)"]
    end

    subgraph BaseLayer["基础能力层"]
        PC["@page-agent/page-controller<br/>(DOM 提取脱水 / 动作仿真 / SimulatorMask)"]
        LLMS["@page-agent/llms<br/>(LLM 重试封装 / OpenAIClient / ModelPatch)"]
        UI["@page-agent/ui<br/>(悬浮控制 Panel / PanelAgentAdapter / I18n)"]
    end

    MCPClient -- "MCP (stdio)" --> MCP
    MCP -. "HTTP Launcher + WebSocket (localhost)" .-> EXT
    WebApp -- "ESM / IIFE" --> PA
    WebApp -. "postMessage + Token 鉴权" .-> EXT

    WEB --> PA
    PA --> CORE
    PA --> PC
    PA --> UI

    EXT --> CORE
    EXT --> PC
    EXT --> LLMS
    EXT --> UI

    CORE --> LLMS
    CORE --> PC
```

### 2.2 Workspace 子包一览

按根 `package.json` 中的拓扑顺序排列：

| 序号 | 目录                       | 包名                          | 发布性质       | 核心定位                                                                | 构建方式 / 产物                                   |
| ---- | -------------------------- | ----------------------------- | -------------- | ----------------------------------------------------------------------- | ------------------------------------------------- |
| 1    | `packages/page-controller` | `@page-agent/page-controller` | 公共 npm       | DOM 提取脱水、元素交互仿真、视觉遮罩与虚拟光标                          | Vite Lib (`dist/lib/page-controller.js`)          |
| 2    | `packages/ui`              | `@page-agent/ui`              | 公共 npm       | 与 Agent 解耦的悬浮控制面板与中英国际化                                 | Vite Lib (`dist/lib/page-agent-ui.js`)            |
| 3    | `packages/llms`            | `@page-agent/llms`            | 公共 npm       | OpenAI 兼容 LLM 客户端、重试机制、模型补丁与错误分级                    | Vite Lib (`dist/lib/page-agent-llms.js`)          |
| 4    | `packages/core`            | `@page-agent/core`            | 公共 npm       | 无头（Headless）核心 Agent 引擎、ReAct 循环、工具与提示词               | Vite Lib (`dist/esm/page-agent-core.js`)          |
| 5    | `packages/page-agent`      | `page-agent`                  | 公共 npm       | 面向 Web 开发的开箱即用入口（Core + PageController + Panel）及 CDN Demo | Vite ESM + IIFE (`dist/iife/page-agent.demo.js`)  |
| 6    | `packages/mcp`             | `@page-agent/mcp`             | 公共 npm (CLI) | 暴露 MCP 工具并通过本地 WebSocket 桥接 Chrome 扩展 Hub                  | 纯 JS ESM，无构建步骤 (`bin: page-agent-mcp`)     |
| 7    | `packages/extension`       | `@page-agent/ext`             | 私有 / 商店    | 基于 WXT + React 的 Manifest V3 扩展，提供跨标签页自动化与外部 API      | WXT (`wxt build` / `wxt zip`)                     |
| 8    | `packages/website`         | `@page-agent/website`         | 私有           | React + Tailwind + shadcn/ui 文档站与交互式体验页                       | Vite SPA (`dist/` + 静态路由复制 + `sitemap.xml`) |

---

## 3. 各模块功能深度解析

### 3.1 `@page-agent/page-controller` —— DOM 感知、交互仿真与视觉反馈

**职责**：独立于 LLM 与业务逻辑，负责“读懂页面”和“操作页面”，对外暴露全异步 API。

| 关键文件                           | 功能说明                                                                                                                                                                                                                                                        |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/PageController.ts`            | 核心控制器类（继承 `EventTarget`），管理 `flatTree`、`selectorMap`、`elementTextMap`、`simplifiedHTML` 及遮罩生命周期，触发 `beforeUpdate` / `afterUpdate` 事件                                                                                                 |
| `src/dom/dom_tree/index.js`        | 移植并定制自 `browser-use` 的 DOM 遍历与高亮引擎：带 `WeakMap` 缓存（rect/style）、支持可见性/顶层命中判定、可滚动容器检测、黑白名单与 `data-page-agent-ignore` 忽略标记、绘制交互元素编号高亮层                                                                |
| `src/dom/index.ts`                 | DOM 脱水核心：`getFlatTree`（含 `WeakMap` 驱动的新元素检测，为新出现元素打 `*[index]` 标记）、`flatTreeToString`（过滤冗余属性、保留语义标签开关、生成 `data-scrollable` 方向余量、缩进表示层级）、`getSelectorMap`、`getElementTextMap` 及路由变化自动清理高亮 |
| `src/dom/getPageInfo.ts`           | 计算视口尺寸、整页尺寸、当前滚动位置、上下/左右剩余像素与页数比例                                                                                                                                                                                               |
| `src/actions.ts`                   | 真实用户行为仿真引擎：点击、文本输入、下拉选择、垂直/水平滚动                                                                                                                                                                                                   |
| `src/mask/SimulatorMask.ts`        | 自动化期间的视觉遮罩与虚拟光标：集成 `ai-motion` 流体动效、通过 `checkDarkMode.ts` 适配深浅主题、拦截用户键鼠滚轮事件、通过 `requestAnimationFrame` 实现平滑插值虚拟光标与点击涟漪                                                                              |
| `src/patches/react.ts` / `antd.ts` | 框架兼容补丁：`patchReact` 为常见根容器（`#root`、`#app`、`[data-reactroot]` 等）自动打上 `data-page-agent-not-interactive` 防止事件代理导致的误识别；`patchAntd` 预留组件适配钩子                                                                              |
| `src/utils/index.ts`               | iframe 安全的节点类型守卫、`getIframeOffset` 坐标转换、`getNativeValueSetter` 绕过 React 受控组件 `value` 拦截、以及控制遮罩的 `window` 自定义事件派发器                                                                                                        |

#### 关键工程细节

- **W3C 完整点击事件序列**：`clickElement` 按规范依次触发 `blur(上一个元素)` → 滚入视口 → 虚拟光标移动并触发点击动画 → 临时开启遮罩穿透（`EnablePassThrough`）并用 `elementFromPoint` 定位最深层命中节点 → 依次派发 `pointerover` → `pointerenter` → `mouseover` → `mouseenter` → `pointerdown` → `mousedown` → `element.focus()` → `pointerup` → `mouseup` → `target.click()`。
- **表单与富文本输入双策略**：普通 `<input>`/`<textarea>` 通过原型链原生 `value` setter 赋值并派发 `input` 事件以兼容 React/Vue；`contenteditable` 富文本先尝试 Plan A（合成 `beforeinput` + DOM 修改 + `input`），校验文本未生效时自动降级 Plan B（`Selection`/`Range` + `document.execCommand`），兼容 Quill、Slate.js 等编辑器。
- **遮罩解耦通信**：`actions.ts` 不直接持有 `SimulatorMask` 实例，而是通过 `window.dispatchEvent` 派发 `PageAgent::MovePointerTo`、`PageAgent::ClickPointer`、`PageAgent::EnablePassThrough`、`PageAgent::DisablePassThrough` 实现零耦合联动。

---

### 3.2 `@page-agent/llms` —— 模型协议适配与容错重试

**职责**：封装 OpenAI 兼容的 Chat Completions Tool Calling 调用，处理模型差异、重试策略与错误分类。

| 关键文件              | 功能说明                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/index.ts`        | `LLM` 类（继承 `EventTarget`）与 `parseLLMConfig`、`withRetry`：默认 `maxRetries = 2`、`temperature = 0.7`，重试与异常时分别派发 `retry` 和 `error` 事件，支持 `AbortSignal` 立即中断                                                                                                                                                                                                                                |
| `src/OpenAIClient.ts` | 标准 HTTP 请求实现：用 `zodToOpenAITool`（基于 Zod v4 原生 `z.toJSONSchema(..., { target: 'openapi-3.0' })`）转换工具定义；默认设置 `parallel_tool_calls: false` 与强制 `tool_choice`（可通过 `disableNamedToolChoice` 关闭）；校验 `finish_reason`；支持调用前 `modelPatch` 与解析前 `normalizeResponse`；解析并校验参数后直接执行 `tool.execute(toolInput)` 并返回 `usage`（含 `cachedTokens`、`reasoningTokens`） |
| `src/utils.ts`        | `modelPatch` 异构模型补丁：按规范化模型名前缀自动调整参数（如 Qwen 提高温度并设 `enable_thinking: false`；Claude 关闭 `thinking` 并转换 `tool_choice` 为 `{ type: 'tool', name }`；Grok 移除 `tool_choice` 并禁用 reasoning；GPT-5 系列按细分型号调整 `verbosity`/`reasoning_effort`；Gemini 设 `reasoning_effort: 'minimal'`；MiniMax 钳制 `temperature ∈ (0, 1]` 并移除 `parallel_tool_calls`）                    |
| `src/errors.ts`       | `InvokeError` 与 `InvokeErrorType`：明确区分**可重试错误**（`NETWORK_ERROR`、`RATE_LIMIT`、`SERVER_ERROR`、`NO_TOOL_CALL`、`INVALID_TOOL_ARGS`、`TOOL_EXECUTION_ERROR`、`UNKNOWN`）与**不可重试错误**（`AUTH_ERROR`、`CONTEXT_LENGTH`、`CONTENT_FILTER` 及用户取消 `AbortError`）                                                                                                                                    |

---

### 3.3 `@page-agent/core` —— Headless Agent 决策核心

**职责**：驱动完整的 ReAct（Observe → Think → Act）任务循环，不绑定任何 UI，适用于无头运行、自定义 UI 或嵌入扩展。

| 关键文件                       | 功能说明                                                                                                                                                                          |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/PageAgentCore.ts`         | 核心引擎类（继承 `EventTarget`），管理任务状态机（`idle` / `running` / `completed` / `error`）、循环执行、MacroTool 打包、上下文 Prompt 拼装、系统观测注入与生命周期钩子          |
| `src/tools/index.ts`           | 内置工具注册表（`Map<string, PageAgentTool>`）及 `tool()` 工厂函数                                                                                                                |
| `src/prompts/system_prompt.md` | 源自 `browser-use` 的系统提示词模板，定义 `<browser_state>` 解析规范、`<browser_rules>`、`<capability>`、`<task_completion_rules>`、`<reasoning_rules>` 与输出格式                |
| `src/utils/autoFixer.ts`       | `normalizeResponse` 与 `validateAction`：面向弱遵循 Tool Calling 模型的响应自愈层                                                                                                 |
| `src/utils/index.ts`           | 通用工具函数及 `fetchLlmsTxt`（按 origin 缓存拉取站点 `/llms.txt` 并截断至 1000 字符）                                                                                            |
| `src/types.ts`                 | 完整配置类型（`AgentConfig`）、反射模型（`AgentReflection`）、宏工具结构（`MacroToolInput`/`MacroToolResult`）、事件类型（`HistoricalEvent`、`AgentActivity`、`ExecutionResult`） |

#### 内置工具清单（9 个）

| 工具名                   | 作用                                                | 底层委托 / 备注                                                  |
| ------------------------ | --------------------------------------------------- | ---------------------------------------------------------------- |
| `done`                   | 结束任务并返回 `success` 与最终回复 `text`          | 主循环捕获并终止                                                 |
| `wait`                   | 等待 1~10 秒（会自动扣除本次 LLM 响应已消耗的时间） | `pageController.getLastUpdateTime()`                             |
| `ask_user`               | 向用户提问并挂起等待回答                            | 依赖 `agent.onAskUser` 回调，未设置时自动从工具集移除            |
| `click_element_by_index` | 按索引点击可交互元素                                | `pageController.clickElement(index)`                             |
| `input_text`             | 点击并向输入框/富文本输入内容                       | `pageController.inputText(index, text)`                          |
| `select_dropdown_option` | 按选项文本选中原生 `<select>` 下拉项                | `pageController.selectOption(index, text)`                       |
| `scroll`                 | 垂直滚动页面或指定 `data-scrollable` 容器           | `pageController.scroll(...)`                                     |
| `scroll_horizontally`    | 水平滚动页面或指定容器                              | `pageController.scrollHorizontally(...)`                         |
| `execute_javascript`     | 在页面执行异步 JS 代码                              | **默认移除**，需显式开启 `experimentalScriptExecutionTool: true` |

> 通过 `config.customTools` 可自由新增工具、覆盖内置工具，或将值设为 `null` 以禁用指定内置工具。

#### 关键机制

- **MacroTool 打包（`#packMacroTool`）**：把 `this.tools` 中所有工具的 `inputSchema` 包装为 `{ [toolName]: tool.inputSchema }` 的联合类型 `actionSchema`，与 `evaluation_previous_goal`、`memory`、`next_goal` 组合成唯一工具 `AgentOutput`，迫使模型在单次 Tool Call 中同时完成反思和动作决策。
- **AutoFixer 响应自愈**：在 `OpenAIClient` 验证参数前介入修复 6 类常见问题：① 模型直接将动作名当作 tool name 而未包在 `AgentOutput` 内；② 未走 `tool_calls` 而是把 JSON 写在 `message.content`；③ 多层 `function`/`AgentOutput` 嵌套包裹；④ 双重 `JSON.stringify`；⑤ 单字段工具传入原始类型（如 `{"click_element_by_index": 2}` 自动装箱为 `{"click_element_by_index": {"index": 2}}`）；⑥ 缺失 `action` 时安全降级为 `wait(1s)`。
- **系统自观测（`#handleObservations`）**：每步自动检查累计等待时间（≥3s 警告勿盲等）、URL 导航变化（记录新 URL 并额外等待 0.5s 稳定）、剩余步数预警（剩余 5 步 / 2 步提醒尽快收尾调用 `done`）。
- **扩展与隐私钩子**：支持全局 `instructions.system`、按 URL 动态生成的 `instructions.getPageInstructions(url)`、可选 `/llms.txt` 注入，以及发送 LLM 前用于数据脱敏的 `transformPageContent(content)` 回调。

---

### 3.4 `@page-agent/ui` —— 解耦式交互面板与国际化

**职责**：提供开箱即用的网页底部悬浮控制面板，与 `PageAgentCore` 完全解耦。

| 关键文件                           | 功能说明                                                                                                                                                                                                                                                                                            |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/panel/types.ts`               | 定义 `PanelAgentAdapter` 最小适配接口（仅需 `status`、`history`、`task`、`onAskUser`、`execute`、`stop`、`dispose` 及 4 个 `EventTarget` 事件），任何遵循此契约的 Agent 均可挂载 `Panel`                                                                                                            |
| `src/panel/Panel.ts`               | 悬浮面板主类：挂载带 `data-page-agent-ignore="true"` 的 DOM 节点防止被 Agent 误索引；底部状态条以 450ms 定时器节流并带淡入淡出动画展示瞬态 `activity`；展开区域基于 `agent.history` 全量渲染卡片；运行态动作按钮为停止（`■`），空闲态为关闭销毁（`X`）；自动接管 `agent.onAskUser` 实现问答卡片交互 |
| `src/panel/cards.ts`               | 渲染任务、反思、动作执行/结果、系统观测、提问、重试与错误卡片                                                                                                                                                                                                                                       |
| `src/i18n/index.ts` & `locales.ts` | 轻量类型安全 `I18n` 类，支持 `en-US` 与 `zh-CN` 及 `{{var}}` 参数插值                                                                                                                                                                                                                               |

---

### 3.5 `page-agent` —— 标准集成主包与 CDN Demo

**职责**：面向最终用户的聚合入口包，将 `core`、`page-controller`、`ui` 组装成零配置即可运行的完整方案。

| 关键文件           | 功能说明                                                                                                                                                                                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/PageAgent.ts` | `PageAgent extends PageAgentCore`：在构造函数中创建 `PageController`（默认开启 `enableMask: true`），调用 `super({ ...config, pageController })`，并自动实例化 `this.panel = new Panel(this, ...)`；同时 re-export `@page-agent/core` 的全部类型与工具                    |
| `src/demo.ts`      | IIFE 独立入口（对应 `vite.iife.config.js`）：清理已有 `window.pageAgent` 防止书签重复注入，挂载 `window.PageAgent`，优先从 `<script src="...?model=&baseURL=&apiKey=&lang=">` 查询参数读取配置，缺省时回退到构建期 `.env` 或官方免费测试代理，自动实例化并 `panel.show()` |

---

### 3.6 `@page-agent/ext` —— Chrome 扩展（多页 Agent 与外部接入枢纽）

**职责**：突破单页同源与页面跳转限制，通过 Chrome Manifest V3 权限（`tabs`、`tabGroups`、`sidePanel`、`storage`、`<all_urls>`）实现跨标签页自动化，并提供 **Side Panel**、**Page JS API**、**Hub WebSocket** 三种入口。

| 目录 / 文件                                                            | 职责说明                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/agent/MultiPageAgent.ts`                                          | 继承 `PageAgentCore`，注入 `RemotePageController`、多标签工具（`tabTools.ts`）与多页专用 `system_prompt.md`；在 `onBeforeTask` 初始化 `TabsController` 并开启每秒写入 `chrome.storage.local.agentHeartbeat` 的心跳定时器；在 `onBeforeStep` 等待当前标签页加载完成                                                                                                                            |
| `src/agent/TabsController.ts` & `.background.ts`                       | 标签页状态管理器：通过 `TAB_CONTROL` 消息调用 SW 操作 Chrome Tabs / TabGroups API（自动创建 `PageAgent(task)` 彩色标签组隔离任务页，支持 `includeInitialTab` 与 `experimentalIncludeAllTabs`），并通过名为 `tab-events` 的 `chrome.runtime.Port` 长连接（带断线重连）实时接收 `onCreated`/`onRemoved`/`onUpdated` 事件；`summarizeTabs()` 生成 Markdown 表格注入每步 `browserState.header`    |
| `src/agent/RemotePageController.ts` & `.background.ts` & `.content.ts` | 远程页面控制器代理：Agent 侧将 `getBrowserState`/`clickElement` 等调用封装为 `PAGE_CONTROL` 消息发往 SW，SW 转发至 `targetTabId` 的 Content Script；Content Script 侧懒创建本地 `PageController` 执行实际 DOM 操作，并以 500ms 间隔轮询 `chrome.storage.local` 的 `isAgentRunning`、`agentHeartbeat`（2s 超时保护）与 `currentTabId`，自动控制当前激活目标页的 `SimulatorMask` 显隐与资源释放 |
| `src/agent/tabTools.ts`                                                | 为 `MultiPageAgent` 注入的 3 个跨标签工具：`open_new_tab`、`switch_to_tab`、`close_tab`（禁止关闭初始标签页）                                                                                                                                                                                                                                                                                 |
| `src/agent/useAgent.ts`                                                | React Hook：读写 `chrome.storage.local` 配置（含旧测试端点迁移），管理 `MultiPageAgent` 实例与 React 状态同步                                                                                                                                                                                                                                                                                 |
| `src/entrypoints/background.ts`                                        | Service Worker：启动 `tab-events` Port 广播、首次生成随机 UUID 作为 `PageAgentExtUserAuthToken`、路由 `TAB_CONTROL`/`PAGE_CONTROL` 消息、监听来自 `http://localhost/*` 的外部消息 `OPEN_HUB` 以打开或聚焦固定标签页 `hub.html?ws=PORT`                                                                                                                                                        |
| `src/entrypoints/content.ts` & `main-world.ts`                         | 注入所有网页：启动 `initPageController()`；校验 `chrome.storage.local` 与网页 `localStorage` 中的 `PageAgentExtUserAuthToken` 一致后，在隔离世界挂载 `MultiPageAgent` 监听器并向主世界注入 `main-world.js`，对外暴露 `window.PAGE_AGENT_EXT`（`execute` / `stop`）与 `window.PAGE_AGENT_EXT_VERSION`                                                                                          |
| `src/entrypoints/sidepanel/` & `src/lib/db.ts`                         | 侧边栏 React 应用：对话视图、配置面板（`ConfigPanel`）、基于 IndexedDB（`idb`）的本地会话持久化（`HistoryList` / `HistoryDetail` / JSON 导出）                                                                                                                                                                                                                                                |
| `src/entrypoints/hub/`                                                 | 固定 Hub 页面（`hub.html`）：通过 `HubWs` 反向连接 `ws://localhost:{port}`，接收 `execute`/`stop` 指令，经用户弹窗确认（或开启 `allowAllHubConnection` 免审批）后复用 `useAgent()` 执行任务并回传 `result`/`error`                                                                                                                                                                            |

---

### 3.7 `@page-agent/mcp` —— MCP Server 外部代理

**职责**：让桌面端或 IDE 中的 AI Agent（Claude Desktop、Cursor、Copilot 等）通过标准 Model Context Protocol 控制用户真实的 Chrome 浏览器。

| 关键文件            | 功能说明                                                                                                                                                                                                                                                                                          |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/index.js`      | CLI 入口：读取环境变量（`PORT` 默认 `38401`、`LLM_BASE_URL`、`LLM_MODEL_NAME`、`LLM_API_KEY`），启动 `HubBridge` 并通过系统命令（`open`/`start`/`xdg-open`）在浏览器打开引导页；注册 3 个 stdio MCP 工具：`execute_task`（阻塞等待结果）、`get_status`（返回 `{ connected, busy }`）、`stop_task` |
| `src/hub-bridge.js` | 同端口复用的 HTTP + WebSocket Server（仅监听 `localhost`）：HTTP 返回渲染后的 `launcher.html`；WS 维护单一活跃 Hub 连接，封装 `executeTask` / `stopTask` Promise 队列                                                                                                                             |
| `src/launcher.html` | 引导页：利用 Chrome 扩展 `externally_connectable` 能力直接调用 `chrome.runtime.sendMessage(EXT_ID, { type: 'OPEN_HUB', wsPort })` 唤起扩展打开 Hub 标签页；若检测未安装扩展或版本过旧，则展示中英文双语安装指引                                                                                   |

---

### 3.8 `@page-agent/website` —— 文档站与在线演练场

**职责**：基于 React + Vite + Tailwind CSS + shadcn/ui + Magic UI + wouter 构建的项目官网、在线交互 Demo 与完整文档站，部署于 GitHub Pages（`base: '/page-agent/'`）。开发与构建均通过 Vite alias 直连本地源码包，同时作为核心库的集成验证沙箱。

---

## 4. 整体调用链路分析

根据使用场景的不同，Page Agent 存在 **4 条核心端到端调用链路**。

### 链路一：单页内嵌模式 —— `PageAgent` ReAct 完整执行链路

这是最核心的基础链路，描述从用户下达自然语言任务到 DOM 动作执行并更新 UI 的单步闭环。

```mermaid
sequenceDiagram
    actor User as 用户 / 宿主业务代码
    participant Panel as Panel (@page-agent/ui)
    participant Core as PageAgentCore (@page-agent/core)
    participant PC as PageController (@page-agent/page-controller)
    participant DOM as DOM 引擎 & actions.ts & Mask
    participant LLM as LLM / OpenAIClient (@page-agent/llms)
    participant API as OpenAI 兼容模型服务

    User->>Panel: 输入任务并回车（或代码调用 agent.execute(task)）
    Panel->>Core: agent.execute(task)
    Core->>PC: showMask()
    PC->>DOM: SimulatorMask.show()（开启遮罩与虚拟光标）
    Core-->>Panel: emit statuschange("running") & historychange

    loop Step 0 .. maxSteps
        Note over Core,DOM: 1. Observe（环境感知）
        Core->>PC: getBrowserState()
        PC->>DOM: 暂时 pointerEvents=none → domTree() 遍历高亮 → flatTreeToString() 脱水 → 恢复遮罩
        DOM-->>PC: FlatDomTree + simplifiedHTML + selectorMap + PageInfo
        PC-->>Core: BrowserState { url, title, header, content, footer }
        Core->>Core: #handleObservations()（等待/跳页/步数预警）
        Core->>Core: #assembleUserPrompt()（指令 + llms.txt + history + 脱敏后 browser_state）
        Core->>Core: #packMacroTool()（聚合工具为 AgentOutput Schema）

        Note over Core,API: 2. Think（大模型推理与反思）
        Core-->>Panel: emit activity("thinking")
        Core->>LLM: llm.invoke(messages, { AgentOutput }, signal, { normalizeResponse })
        LLM->>LLM: withRetry() + zodToOpenAITool() + modelPatch()
        LLM->>API: POST /chat/completions
        API-->>LLM: JSON Response
        LLM->>Core: autoFixer.normalizeResponse() & validateAction()（格式自愈 + Zod 校验）

        Note over LLM,DOM: 3. Act（动作执行）
        LLM->>Core: MacroTool.execute(input)
        Core-->>Panel: emit activity("executing", tool, input)
        Core->>PC: 调用对应工具（如 clickElement(index) / inputText(index, text)）
        PC->>DOM: 查 selectorMap → 移动虚拟光标 → 穿透 hit-test → 派发 W3C 事件流 / 输入 / 滚动
        DOM-->>PC: ActionResult { success, message }
        PC-->>Core: 返回执行结果字符串
        Core-->>Panel: emit activity("executed", output, duration)
        LLM-->>Core: InvokeResult { toolCall, toolResult, usage, rawRequest, rawResponse }

        Note over Core,Panel: 4. Record & Loop Control（状态记录与终止判断）
        Core->>Core: history.push(AgentStepEvent)
        Core-->>Panel: emit historychange（Panel 重渲染历史卡片）
        alt actionName === "done" 或超过 maxSteps 或异常/中止
            Core->>PC: cleanUpHighlights() & hideMask()
            Core-->>Panel: emit statuschange("completed" | "error")
            Core-->>User: 返回 ExecutionResult { success, data, history }
        else 继续下一步
            Core->>Core: waitFor(stepDelay ?? 0.4s)
        end
    end
```

> **人机协作分支（`ask_user`）**：当 LLM 选择 `ask_user` 工具时，`Core` 调用 `this.onAskUser(question)` → `Panel.#askUser` 展开面板、插入临时问题卡片并唤起输入框 → 用户提交答案后 resolve Promise → 结果作为该步 `Action Results` 写回历史，下一轮 Prompt 自动携带用户回答继续推理。

---

### 链路二：Chrome 扩展多页模式 —— 跨进程 / 跨标签页代理链路

当通过扩展 Side Panel（或 Content Script / Hub）运行 `MultiPageAgent` 时，**Core 决策循环本身完全不变**，只是把 `PageController` 替换为 `RemotePageController`，通过 Service Worker 中转至当前活动标签页的 Content Script 执行。

```mermaid
sequenceDiagram
    participant UI as SidePanel / Hub UI (useAgent)
    participant MPA as MultiPageAgent (extends PageAgentCore)
    participant TC as TabsController
    participant RPC as RemotePageController
    participant SW as Background Service Worker
    participant CS as 目标 Tab Content Script
    participant LocalPC as 目标页本地 PageController

    UI->>MPA: execute(task)
    MPA->>TC: onBeforeTask → tabsController.init(task)
    TC->>SW: TAB_CONTROL (get_active_tab / create_tab_group)
    TC->>SW: chrome.runtime.connect({ name: 'tab-events' })
    MPA->>MPA: 启动 1s 心跳写入 chrome.storage.local (isAgentRunning, agentHeartbeat)
    TC->>TC: updateCurrentTabId(tabId) 写入 chrome.storage.local

    par 遮罩心跳同步（每 500ms）
        CS->>CS: 轮询 storage: isAgentRunning && 心跳<2s && currentTabId===myTabId
        CS->>LocalPC: 自动 showMask() 或 hideMask() / dispose()
    and 单步执行链路
        MPA->>TC: onBeforeStep → waitUntilTabLoaded(currentTabId)
        MPA->>RPC: getBrowserState()
        RPC->>SW: runtime.sendMessage(PAGE_CONTROL, targetTabId)
        SW->>CS: chrome.tabs.sendMessage(targetTabId, PAGE_CONTROL)
        CS->>LocalPC: getBrowserState()
        LocalPC-->>CS: BrowserState
        CS-->>SW: sendResponse(BrowserState)
        SW-->>RPC: BrowserState
        RPC->>TC: summarizeTabs()（拼接所有受管标签页表格到 header）
        RPC-->>MPA: 含多标签上下文的 BrowserState

        Note over MPA: LLM 决策（可选择页面操作工具或标签管理工具）

        alt 选择页面操作（如 click_element_by_index）
            MPA->>RPC: clickElement(index)
            RPC->>SW: PAGE_CONTROL (click_element, targetTabId)
            SW->>CS: tabs.sendMessage → LocalPC.clickElement(index)
            LocalPC-->>MPA: ActionResult（click 后额外等 1s 兼容导航）
        else 选择标签操作（如 open_new_tab / switch_to_tab / close_tab）
            MPA->>TC: openNewTab(url)
            TC->>SW: TAB_CONTROL (open_new_tab + add_tab_to_group)
            SW-->>TC: tabId（同时 tab-events Port 推送 created/updated）
            TC->>TC: switchToTab(tabId) & waitUntilTabLoaded(tabId)
            TC-->>MPA: 操作结果字符串
        end
    end
```

---

### 链路三：外部网页调用扩展 API 链路（`window.PAGE_AGENT_EXT`）

允许受信任的第三方 Web 应用在无需自建扩展的情况下，借用已安装的 Page Agent 扩展执行跨站点、多标签页任务。

```mermaid
sequenceDiagram
    participant Page as 宿主网页 (Main World)
    participant MW as main-world.js (Main World)
    participant CS as content.ts (Isolated World)
    participant MPA as MultiPageAgent (运行于 Isolated World)
    participant SW as Background SW & 目标 Tabs

    Note over Page,CS: 1. 启动鉴权与注入阶段
    CS->>CS: 读取 chrome.storage.local.PageAgentExtUserAuthToken
    CS->>Page: 读取 localStorage.PageAgentExtUserAuthToken
    alt 两端 Token 严格匹配
        CS->>CS: exposeAgentToPage()（监听 window.message）
        CS->>MW: injectScript('/main-world.js')
        MW->>Page: 挂载 window.PAGE_AGENT_EXT & PAGE_AGENT_EXT_VERSION
    end

    Note over Page,SW: 2. 跨世界调用与事件回流阶段
    Page->>MW: window.PAGE_AGENT_EXT.execute(task, config)
    MW->>CS: window.postMessage({ channel: 'PAGE_AGENT_EXT_REQUEST', id, action: 'execute', payload })
    CS->>MPA: new MultiPageAgent(config) & 绑定事件监听
    CS->>MPA: multiPageAgent.execute(task)
    MPA->>SW: 通过 TabsController / RemotePageController 跨标签执行

    loop 执行期间实时事件回流
        MPA-->>CS: statuschange / activity / historychange
        CS-->>MW: postMessage({ channel: 'PAGE_AGENT_EXT_RESPONSE', id, action: '*_event', payload })
        MW-->>Page: 触发 config.onStatusChange / onActivity / onHistoryUpdate
    end

    MPA-->>CS: ExecutionResult
    CS-->>MW: postMessage({ channel: 'PAGE_AGENT_EXT_RESPONSE', id, action: 'execute_result', payload })
    MW-->>Page: Promise resolve(ExecutionResult)
```

---

### 链路四：MCP 客户端控制浏览器全链路（`@page-agent/mcp` ↔ Extension Hub）

将外部桌面 AI 工具（stdio MCP）通过本地回环 HTTP/WebSocket 与浏览器内固定 Hub 标签页打通。

```mermaid
sequenceDiagram
    participant Client as MCP Client<br/>(Claude / Cursor)
    participant MCP as @page-agent/mcp<br/>(index.js + HubBridge)
    participant Launcher as launcher.html<br/>(http://localhost:38401)
    participant SW as Extension Background SW
    participant Hub as Hub Tab<br/>(hub.html?ws=38401)
    participant MPA as MultiPageAgent (useAgent)

    Note over Client,Hub: 阶段 1：启动与双向通道握手
    Client->>MCP: 通过 stdio 启动 npx @page-agent/mcp
    MCP->>MCP: HubBridge.start()（同端口监听 HTTP + WS on localhost:38401）
    MCP->>Launcher: 系统默认浏览器打开 http://localhost:38401
    Launcher->>SW: chrome.runtime.sendMessage(EXT_ID, { type: 'OPEN_HUB', wsPort })<br/>（依赖 manifest externally_connectable）
    SW->>Hub: openOrFocusHubTab(wsPort)（打开/聚焦 pinned hub.html?ws=38401）
    SW->>Launcher: chrome.tabs.remove(launcherTabId)（自动关闭引导页）
    Hub->>MCP: new WebSocket('ws://localhost:38401')
    Hub->>MCP: WS send { type: 'ready' }

    Note over Client,MPA: 阶段 2：MCP 工具调用与任务执行
    Client->>MCP: tools/call execute_task({ task })
    MCP->>Hub: WS send { type: 'execute', task, config: llmConfig }
    Hub->>Hub: #checkApproval()（检查 allowAllHubConnection 或弹窗用户确认）
    Hub->>MPA: useHubWs → configure(合并配置) → execute(task)
    Note over MPA: 复用“链路二”执行跨标签页自动化任务
    MPA-->>Hub: ExecutionResult { success, data }
    Hub-->>MCP: WS send { type: 'result', success, data }
    MCP-->>Client: MCP Tool Response (text content)
```

---

## 5. 架构亮点与安全/工程权衡总结

1. **同一核心，多形态复用**
   `PageAgentCore` 不感知 UI 也不感知运行环境：
    - 搭配 `PageController` + `Panel` = 嵌入式页面 Copilot（`page-agent`）；
    - 搭配 `RemotePageController` + `TabsController` + React UI = 跨标签浏览器代理（`@page-agent/ext`）；
    - 外部叠加 `HubWs` + `HubBridge` = 标准 MCP 浏览器执行器（`@page-agent/mcp`）。
2. **面向异构 LLM 的高鲁棒性适配**
   通过 `modelPatch`（请求侧适配各厂商协议差异）+ `MacroTool`（强约束结构化反思）+ `autoFixer`（响应侧多模式自愈）+ `withRetry`（分级错误重试），显著降低开源模型与不同兼容接口的调用失败率。
3. **纵深安全边界设计**
    - **页面调用扩展**：必须手工从扩展面板复制随机 UUID Token 写入页面 `localStorage` 后才注入 `window.PAGE_AGENT_EXT`，防止任意网页窃取多标签权限。
    - **本地桥接限域**：`HubBridge` 仅绑定 `localhost`，扩展 `externally_connectable` 仅放行 `http://localhost/*`，且 Hub 默认对每次外部会话弹出用户确认框。
    - **高危能力默认隔离**：`execute_javascript` 工具默认禁用；提供 `transformPageContent` 钩子用于在 DOM 文本离开浏览器前执行敏感数据脱敏；扩展中屏蔽 `chrome://`、`file://` 等受限协议页并默认仅操作受管 Tab Group。
4. **可维护的工程约束**
    - 显式暴露错误而非静默吞错（保留 `rawRequest`/`rawResponse`、结构化 `InvokeErrorType`、历史流完整记录每步 reflection/action/usage）。
    - 无重型 Monorepo 工具链依赖，仅依靠 npm workspace + Vite alias + TS references 实现轻量快速的本地开发与独立发包。
