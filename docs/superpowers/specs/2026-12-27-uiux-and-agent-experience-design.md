# VIGIL UI/UX 与 Agent Interface / AX 全面优化设计

**日期**：2026-12-27
**分支**：`t3/improve-uiux-agent-experience`
**版本基线**：`2.13.0`

## 1. 目标与背景

同时对 VIGIL 的 **用户界面体验（UI/UX）** 与 **外部助手协议体验（Agent Interface & AX）** 进行系统性优化，解决当前在日常使用与 AI 助手协作中的核心摩擦点：

- **Agent Interface & AX**：消除工具目录膨胀与长轮询缺失、补齐待处理请求/生效放行/总览盲区、统一结构化可自愈错误、修复 CLI/HTTP 行为不一致以及提示词与真实运行时的矛盾，同时 **100% 保持既有 `vigil_request` 动作、回执指纹与契约向后兼容**。
- **UI/UX**：理顺顶部轨道栏的主视图与工具层级、补齐窄屏提示与高频入口（应用额度、日/夜主题）、降低助手设置抽屉的嵌套复杂度、消除今日专注页的空白误触、打通首次引导闭环、统一「外部助手」术语并清理脱节 CSS。

### 非目标（Non-Goals）
- 不改动 Electron 原生保护机制、Rust 守护进程、浏览器扩展规则优先级或 DPAPI 信任锚。
- 不删除或破坏旧版 `vigil_request` 复合工具的调用兼容性，也不改变 `emergency_ack` 的 HTTP 专用安全边界。
- 不在开发预览中连接真实外部服务、写入真实凭证或放宽生产权限。

### 反目标（Anti-Goals）
- 不为了精简工具而导致旧助手脚本或既有提示词契约测试大面积失效。
- 不在设置抽屉或顶部栏堆砌更多信息密度，也不让窄屏下任务栏遮挡入口。

---

## 2. 方案对比（Approaches）

### 方案 A：渐进兼容升级（推荐，已采用）
- **Agent 侧**：保留 `vigil_request` 与所有既有 action/指纹兼容，但为现代与语义工具补齐核心能力：新增 `vigil_status`（统一总览，含待处理本机申请、待处理退出、待收件应急、当前生效放行、权限与桌面在线态）、为 `vigil_goal_receipt` 及全量目标读写工具新增 `waitMs` 服务端长轮询、统一领域错误结构 `{ code, message, retryable, hint?, currentRevision?, currentDigest? }`、修复 stdio 适配器丢弃 `details` 与 `--call` 拒绝语义别名的问题、按权限动态裁剪精简 `instructions` 并对齐 `agentPrompts.ts` / `bootstrapPrompt`。
- **UI/UX 侧**：在现有「轨道（Orbit）+ 温暖纸感/深松林」视觉体系内做结构性提纯——顶部栏语义分组与高频快捷入口（额度/主题）、设置抽屉拆分为「快速配对与权限」+「网络与高级诊断」二级标签、今日专注页显式切换纯享模式并强化时间可编辑提示、首次引导第 2 步直达扩展/助手接入、清理 `design-system.css` / `views-polish.css` 孤儿规则与重复样式、统一术语为「外部助手」。
- **取舍**：零破坏性升级，兼容所有现有已配对助手和回归测试，增量交付风险低。

### 方案 B：破坏性 v3 协议与全新侧边栏重构
- 彻底移除 `vigil_request` 仅保留独立 MCP 工具，并把 Orbit 轨道壳层重写为传统左侧固定导航栏。
- **不采用原因**：会破坏所有已配对外部助手与现有引导/契约体系，且丢掉 VIGIL 独特的「静谧轨道」产品辨识度。

---

## 3. 安全与可靠性不变量（Preflight Design）

1. **信任边界与 Fail-Closed**：
   - 新增 `status` 动作与 `waitMs` 长轮询仅在已认证且未撤销的 peer 上执行；按 `peer` 权限严格过滤返回字段（无 `emergency` 权限不返回应急详情，无 `rules` 权限不返回规则提案，无 `goals` 权限不返回目标摘要）。
   - 未知 action / 越权工具调用继续 Fail-Closed 拒绝；`emergency_ack` 继续严禁进入任何 MCP/LLM 工具 enum。
   - 不新增任何无 `redirect: 'error'` 的外发 `fetch`。
2. **单一数据源（SSOT）**：
   - `server/limits.js` 作为时长、容量、长轮询上限（`ASSISTANT_WAIT_MAX_MS = 10_000`）的唯一来源。
   - `server/assistant-catalog.mjs` 作为 action 列表、语义别名、schema 字段与 `id` 描述的唯一来源。
   - `server/assistant-errors.mjs` 作为结构化领域错误的统一构造原语。
3. **资源与状态机上限**：
   - `assistant-requests.mjs` 的 `waitMs` 长轮询严格限制在 `0..10_000ms`（与 `query` 一致），使用事件回调唤醒并在超时、撤销（`cancel`）或 `stop()` 时立即释放 waiter，禁止泄漏定时器或悬挂 Promise。
   - `status` 返回列表有界（活跃放行/待处理申请均复用现有 store 上限且只返回摘要字段）。
4. **负向与契约测试**：
   - 覆盖未配对/已撤销/权限关闭时调用 `status`、无效 `waitMs`、并发 `cancel`/`stop` 中断长轮询、409 冲突返回 `currentRevision`/`currentDigest`、stdio 保留 `details`、CLI `--call` 支持语义别名、提示词契约、以及前端窄屏/模态门控/术语回归测试。

---

## 4. 详细设计

### 4.1 Agent Interface & AX 升级

1. **统一结构化错误原语 (`server/assistant-errors.mjs`)**
   - 导出 `assistantError(statusCode, code, message, extra?)`，生成同时携带 `error.statusCode` 与 `error.details = { code, message, retryable, ...extra }` 的 `Error`。
   - 覆盖核心错误码：`INVALID_ARGUMENT`、`UNAUTHORIZED`、`FORBIDDEN`、`NOT_FOUND`、`CONFLICT_REVISION`（附 `currentRevision`）、`CONFLICT_DIGEST`（附 `currentDigest`）、`IDEMPOTENCY_CONFLICT`、`DESKTOP_OFFLINE`（`retryable: true`）、`RATE_LIMITED`（`retryable: true`）、`PAYLOAD_TOO_LARGE`。
   - 修复 `server/companion-mcp.mjs` 的 `readHttpError`：保留 HTTP 返回体中的 `details`，在 MCP `isError` 文本中输出结构化 JSON（或包含错误码与提示的可读文本），不再丢失字段级诊断。

2. **统一总览与盲区补齐 (`status` / `vigil_status`)**
   - 在 `COMPANION_ACTIONS` 与 `aliases` 中新增 `status` / `vigil_status`（无必填参数，支持可选 `include` 数组过滤或默认返回紧凑总览）。
   - 返回内容严格按当前 peer 权限裁剪：
     - `server`: `{ version, protocolVersion, desktopOnline, disciplineMode }`
     - `permissions`: `{ goalScope, attachments, ruleScope, emergency }`
     - `activeGrants`: 当前未过期的临时放行列表 `[{ grantId, id, target, kind, expiresAt, remainingMinutes, reason }]`（解决 `revoke_grant` 盲区）
     - `pendingRequests`: 当前等待审批/确认的本机申请列表 `[{ id, target, kind, minutes, reason, canConfirm, createdAt }]`（解决 `query` 必须手动复制单号的盲区）
     - `pendingQuits`: 待处理退出申请摘要（复用 `quit_requests`）
     - `pendingRules`: 若 `ruleScope !== 'off'`，返回待处理规则提案数量与 `baseDigest`
     - `pendingEmergency`: 若 `emergency === true`，返回待处理应急申请摘要
   - 同步接入 `server/local-guardian.mjs`、`server/companion.mjs`、`server/companion-mcp.mjs`、`server/mcp-rpc.mjs`、`src/components/DevAssistantPreview.tsx`、`src/engine/exploration.ts` 及相关文档。

3. **全量目标/附件服务端长轮询 (`waitMs`)**
   - 为 `server/assistant-requests.mjs` 的 `enqueue` 和 `vigil_goal_receipt` 增加事件唤醒机制（`waitForReceipt(peer, id, waitMs)`，`waitMs` 范围 `0..10000`）。
   - 当调用任意 `operationCatalog` 工具（如 `vigil_list_goals`、`vigil_create_goal`、`vigil_goal_receipt`）传入 `waitMs > 0`（默认 `0` 保持 100% 兼容）时，服务端在 `finish()` 到达后立即返回 `{ id, status: 'synced', result }` 或 `{ id, status: 'failed', error }`；超时则返回当前 `{ id, status: 'pending' }`。
   - 在 `cancel(peerId)` 与 `stop()` 时立即唤醒并清理所有挂起的 waiter。
   - 为 `assistant-catalog.mjs` 中缺失描述的 `id` 字段补齐清晰 `description`，并在所有 `operationCatalog` 工具中暴露可选 `waitMs` 字段。

4. **CLI 与 HTTP 别名对齐 + 动态精简 `instructions` + 提示词对齐**
   - 修复 `server/companion-mcp.mjs` `--call` 模式：支持直接调用 `vigil_*` 语义别名（与 HTTP `/api/companion` 一致）。
   - 优化 `server/mcp-rpc.mjs` 的 `dispatchLine`：静态 `instructions` 保留全部契约要求（不破坏既有契约测试），并在运行时根据当前 `tools` 列表自动补充推荐工具引导（如优先使用 `vigil_status` 与语义化 `vigil_*` 工具，避免重复摸索 `vigil_request`）。
   - 更新 `src/engine/agentPrompts.ts`：
     - 修正 `buildQuitPromptForAgent` 与 `buildAccessPromptForAgent` 中与运行时矛盾的描述（去除过时的内部审查驳回文案，准确说明 `submit` 直接签发、`request_quit` 需 `approve_quit`/`confirm` 或直接响应本机单号，并优先推荐语义化工具名，同时兼容 `vigil_request`）。
   - 优化 `server/guardian-rules.mjs` 规则校验报错：指明具体出错字段/应用组索引，方便助手精准修正。

### 4.2 UI/UX 全面优化

1. **顶部轨道栏层级与高频入口 (`src/components/Orbit.tsx`, `src/components/Workbench.tsx`, `src/styles/design-system.css`)**
   - 修复 `Orbit.tsx` 中 `--dock-side` / `--dock-slot` CSS 变量缺失及 `dockedOrder` 与视觉位置不一致的问题，明确区分「4 个主视图」与「2 个快捷工具（紧急恢复、偏好设置）」（增加视觉分隔与语义区分）。
   - 窄屏（≤740px）图标态补齐 `title` / `aria-label` 与悬停/聚焦文字提示，避免无文字盲点。
   - 在右上角工具区（`.orbit-tools`）新增一键 **日/夜主题切换** 按钮，并在顶部状态栏旁或今日专注页提供清晰的 **应用额度（Quota）** 快捷入口，不再把高频操作隐藏在被动状态胶囊内。
   - 全局统一用户可见术语：把残留的「数字家长」「守护者设置」统一收敛为「外部助手 / 助手设置」（保留历史记录说明与必要隐私/安全提示）。

2. **助手设置抽屉降噪分层 (`src/components/SettingsDrawer.tsx`, `src/components/CompanionPanel.tsx`)**
   - 在 `SettingsDrawer` 的「外部助手」页签内拆分清晰的两段式子视图切换：**「连接与权限」**（启停、一键配对、已配对助手权限与额度管理）与 **「网络与诊断」**（连接地址、Tailscale、端口、SSH Relay、反向加入、多路径与迁移升级），彻底消除 3 层嵌套 `<details>`。
   - 保持 `SettingsDrawer` 所有现有 props 与契约（含本机桌面 vs 模拟/只读 `PairedDevicesSection` 标注）。

3. **今日专注页与首次引导打磨 (`src/components/TodayView.tsx`, `src/components/OnboardingWizard.tsx`)**
   - `TodayView.tsx`：移除点击卡片空白处自动进入 `cardPure` 隐藏所有控件的误触行为，改为显式的「专注纯享」切换按钮（保留全屏 Zen 模式及 `uiContracts.test.ts` 全部不变量）；给可点击编辑的倒计时数字增加清晰的悬停底纹与 `title` 提示。
   - `OnboardingWizard.tsx`：精简 Step 1 冗余的「稍后配置，直接开始」重复路径，将 Step 2 升级为真正可行动的「开始守护与可选连接」页（展示已选规则摘要，并提供一键「完成后打开浏览器扩展指南」或「完成后连接外部助手」的选项，不强制阻断立即开始）。

4. **CSS 债务清理与视觉一致性 (`src/styles/design-system.css`, `src/styles/views-polish.css`, `src/styles/finder.css`)**
   - 清理 `design-system.css` 和 `views-polish.css` 中指向已不存在 DOM 类名（旧版 `.finder-search-bar`、`.onboarding-summary-grid`、`.satellite-badge`）的死样式，消除 `.switch-input` 冲突定义，并同步优化 `CommandPalette` 与 `OnboardingWizard` 的真实样式。

5. **开发预览、功能探索、Ctrl+K 与文档同步**
   - 在 `src/components/DevAssistantPreview.tsx` 中补齐 `vigil_status` 总览模拟与长轮询/结构化错误预览入口（清晰标注模拟态，不连接真实服务）。
   - 同步更新 `src/engine/exploration.ts` 搜索词、入口指引和提示词（不破坏已有契约测试）。
   - 同步更新 `docs/LOCAL_GUARDIAN.md`、`docs/external-agent-today-goals.md`、`docs/WORKBENCH.md`、`README.md`、`README_EN.md`。
