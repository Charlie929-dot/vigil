# VIGIL UI/UX 与 Agent Interface / AX 全面优化实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 100% 保持旧版 `vigil_request` 与安全/契约不变量兼容的前提下，全面升级 VIGIL 的外部助手协议体验（结构化错误、`vigil_status` 总览、目标长轮询 `waitMs`、CLI 别名与提示词对齐）与桌面/网页 UI/UX（顶部导航层级与高频入口、设置抽屉分层降噪、今日专注页防误触、首次引导闭环、CSS 死样式清理与术语统一）。

**Architecture:** 后端以 `server/assistant-errors.mjs`、`server/assistant-catalog.mjs`、`server/assistant-requests.mjs`、`server/local-guardian.mjs` 和 `server/companion*.mjs` 为单一数据源，增量扩展结构化错误、`status` 动作和长轮询唤醒器；前端以现有 React + CSS token 体系为基础，在 `Orbit`、`Workbench`、`SettingsDrawer`/`CompanionPanel`、`TodayView`、`OnboardingWizard` 与 `DevAssistantPreview` 中收敛交互层级并保持所有契约测试与 `check-hygiene` 通过。

**Tech Stack:** Node.js ESM (`server/*.mjs`), React 19 + TypeScript + Vite (`src/`), Vitest (`npm test`), Python Playwright smoke tests (`scripts/*-smoke.py`), PowerShell 5.1.

**Spec:** `docs/superpowers/specs/2026-12-27-uiux-and-agent-experience-design.md`

## Global Constraints

- 保持 `vigil_request` 所有既有 action、参数、回执与指纹 100% 向后兼容；`emergency_ack` 严禁进入任何 MCP/LLM 工具 enum。
- 所有新增常数（如长轮询上限 `ASSISTANT_WAIT_MAX_MS = 10_000`）统一定义在 `server/limits.js`；所有新增 action 必须同步出现在 `COMPANION_ACTIONS`、工具描述/instructions、stdio 转发、本地路由和契约测试中。
- 不新增任何缺少 `redirect: 'error'` / `redirect: 'manual'` 的外发 `fetch`；不降低任何 Fail-Closed 校验或生产权限隔离。
- 不得让 `src/styles/app.css` 或其他大文件无节制膨胀（遵守 `scripts/check-hygiene.mjs` 规则）。
- 网页开发预览复用真实组件，对外部助手/桌面后台事件在 `DevAssistantPreview` 提供清晰标注的模拟入口，禁止连接真实服务或写入真实凭证。
- 所有验证必须在当前工作树执行：`npm test`、`npm run build:web`、`npm run check:hygiene`、`git diff --check`，以及浏览器实测与截图。

## Review Focus

1. **权限越界泄露（`vigil_status`）**：未授权 `emergency`、`rules` 或 `goals` 的已配对助手调用 `status` 时，绝不能返回对应领域的敏感数据（如应急详情、规则提案或目标条目），未配对或已撤销 peer 必须返回 401/403。→ 在 Task 2 测试固定。
2. **长轮询资源泄漏与中断（`waitMs`）**：客户端传入非法 `waitMs`（负数、超大数、NaN）或等待期间发生 `cancel(peerId)` / `stop()` 时，必须立即释放 waiter 且不抛出未捕获拒绝或泄漏定时器。→ 在 Task 3 测试固定。
3. **CLI `--call` 与 stdio 错误保真**：HTTP 返回带 `details` 的 400/409 错误时，stdio 适配器不得丢弃 `details`；`--call` 直接调用 `vigil_status` / `vigil_submit` 等语义别名必须与 HTTP 行为一致，未知 action 仍 Fail-Closed 拒绝。→ 在 Task 4 测试固定。
4. **模态与全屏门控回归**：调整 `TodayView` 纯享切换按钮、顶部栏主题/额度入口和 `SettingsDrawer` 分层后，不能破坏 `uiContracts.test.ts` 中的 `PlanReminder` 模态抑制、Zen 全屏 `inert` 隔离与 `PairedDevicesSection` 模拟态标注。→ 在 Task 6 & Task 7 测试固定。
5. **窄屏布局与任务栏遮挡**：≤740px 窄屏下顶部轨道图标、主题/额度快捷按钮及浮层提示不得重叠、不可达或缺少无障碍标签。→ 在 Task 6 与 Task 9 浏览器实测固定。

---

### Task 0: 准备当前工作树依赖并确认基线

**Files:**
- None (environment setup only)

- [ ] **Step 1: 安装工作树依赖**

Run: `npm ci`
Expected: `node_modules` 安装完成，退出码 0。

- [ ] **Step 2: 运行基线测试与卫生检查**

Run: `npm run check:hygiene; npm test`
Expected: 全部通过，确认改动前基线全绿。

---

### Task 1: 统一结构化错误原语与规则校验精准报错

**Files:**
- Create: `server/assistant-errors.mjs`
- Modify: `server/assistant-dispatch.mjs`
- Modify: `server/goal-inbox.mjs`
- Modify: `server/guardian-rules.mjs`
- Modify: `server/local-guardian.mjs`
- Modify: `server/companion.mjs`
- Test: `server/assistant-errors.test.mjs`

**Interfaces:**
- Produces (`server/assistant-errors.mjs`):
  - `assistantError(statusCode: number, code: string, message: string, extra?: { retryable?: boolean, field?: string, hint?: string, currentRevision?: number, currentDigest?: string, expected?: string, example?: string }): Error & { statusCode: number, details: object }`
  - `formatAssistantError(err: unknown): { error: string, details?: object }`

- [ ] **Step 1: 编写失败测试 `server/assistant-errors.test.mjs`**

覆盖：
- `assistantError(409, 'CONFLICT_REVISION', '目标版本已过期', { currentRevision: 7, retryable: true })` 生成的错误携带 `statusCode === 409` 与 `details: { code: 'CONFLICT_REVISION', message: '目标版本已过期', retryable: true, currentRevision: 7 }`。
- `goal-inbox.mjs` 触发 `baseRevision` 冲突时抛出的 409 错误包含 `details.code === 'CONFLICT_REVISION'` 和 `details.currentRevision`。
- `guardian-rules.mjs` 触发 `baseDigest` 冲突时抛出 `details.code === 'CONFLICT_DIGEST'` 和 `details.currentDigest`；应用组校验失败时 `details.field` 指明具体出错字段/索引（如 `patch.appGroups[0]`）。

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run server/assistant-errors.test.mjs`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `server/assistant-errors.mjs` 并接入冲突与校验报错**

- 创建 `server/assistant-errors.mjs`，实现 `assistantError` 和 `formatAssistantError`（默认 `retryable: statusCode === 429 || statusCode === 503`）。
- 在 `server/goal-inbox.mjs` 的 `baseRevision` / `targetRevision` 409 冲突处附带 `CONFLICT_REVISION` 与 `currentRevision`。
- 在 `server/guardian-rules.mjs` 的 `baseDigest` 409 冲突处附带 `CONFLICT_DIGEST` 与 `currentDigest`，并在应用组/字段校验失败时附带具体 `field`。
- 在 `server/local-guardian.mjs` 和 `server/companion.mjs` 的 HTTP 错误响应中透出 `details`（保持既有 `{ ok: false, error, details? }` 顶层字段不变）。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run server/assistant-errors.test.mjs server/goal-inbox.test.mjs server/local-guardian.test.mjs server/server.test.mjs`
Expected: PASS。

- [ ] **Step 5: Commit**

```powershell
git add server/assistant-errors.mjs server/assistant-errors.test.mjs server/assistant-dispatch.mjs server/goal-inbox.mjs server/guardian-rules.mjs server/local-guardian.mjs server/companion.mjs
git commit -m "feat(agent): add structured self-recoverable assistant errors"
```

---

### Task 2: 新增 `status` / `vigil_status` 统一总览动作（补齐待处理申请与生效放行盲区）

**Files:**
- Modify: `server/assistant-catalog.mjs`
- Modify: `server/assistant-discovery.mjs`
- Modify: `server/local-guardian.mjs`
- Modify: `server/companion.mjs`
- Modify: `server/mcp-rpc.mjs`
- Test: `server/assistant-status.test.mjs`
- Test: `server/prompt-contract.test.mjs`

**Interfaces:**
- Consumes: `server/assistant-errors.mjs` (`assistantError`), `server/assistant-requests.mjs` (`goalScope`, `online`).
- Produces:
  - `COMPANION_ACTIONS` 包含 `'status'`，`aliases` 包含 `'vigil_status'`。
  - `local-guardian.mjs` / `companion.mjs` 返回结构：
    `{ server: { version, protocolVersion, desktopOnline, disciplineMode }, permissions: { goalScope, attachments, ruleScope, emergency }, activeGrants: [...], pendingRequests: [...], pendingQuits: [...], pendingRules?: { count, baseDigest }, pendingEmergency?: [...] }`

- [ ] **Step 1: 编写失败测试 `server/assistant-status.test.mjs`**

覆盖：
- 已配对助手调用 `vigil_status` / `{"action":"status"}` 返回 `server`、`permissions`、`activeGrants`（含 `grantId`、`target`、`remainingMinutes`）、`pendingRequests`（含本机提交待确认申请的 `id`、`canConfirm`）、`pendingQuits`。
- 权限隔离（Review Focus #1）：当 `emergency: false` 时不返回 `pendingEmergency`；当 `ruleScope: 'off'` 时不返回 `pendingRules`；未配对或已撤销 peer 调用返回 401/403。
- `tools/list` 与 HTTP `/api/companion` 均可到达同一 `status` 逻辑。

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run server/assistant-status.test.mjs`
Expected: FAIL（未知 action `status`）。

- [ ] **Step 3: 同步接入 `status` 到目录、路由、权限裁剪与文案**

- `server/assistant-catalog.mjs`：将 `'status'` 加入 `COMPANION_ACTIONS`，在 `aliases` 新增 `vigil_status`，补齐 `baseCompanionTool.inputSchema.properties.id` 的 `description`，并在 `baseCompanionTool.description` 与 `server/mcp-rpc.mjs` `instructions` 中记录 `status` / `vigil_status`。
- `server/local-guardian.mjs`：实现 `guardianStatus(store, peer, options)`，从 store 提取未过期临时放行（`activeGrants`）、待确认本机申请（`pendingRequests`）和待处理退出（`pendingQuits`）。
- `server/companion.mjs`：在 `/api/companion` 路由中聚合 `server`、`permissions`、`guardianStatus` 以及按权限裁剪的 `pendingRules` / `pendingEmergency`。

- [ ] **Step 4: 运行测试与契约测试**

Run: `npx vitest run server/assistant-status.test.mjs server/assistant-catalog.test.mjs server/prompt-contract.test.mjs server/local-guardian.test.mjs server/mcp.test.mjs`
Expected: PASS。

- [ ] **Step 5: Commit**

```powershell
git add server/assistant-catalog.mjs server/assistant-discovery.mjs server/local-guardian.mjs server/companion.mjs server/mcp-rpc.mjs server/assistant-status.test.mjs
git commit -m "feat(agent): add vigil_status overview with active grants and pending requests"
```

---

### Task 3: 全量目标与附件服务端长轮询 (`waitMs`)

**Files:**
- Modify: `server/limits.js`
- Modify: `server/assistant-catalog.mjs`
- Modify: `server/assistant-requests.mjs`
- Modify: `server/companion.mjs`
- Test: `server/assistant-requests.test.mjs`

**Interfaces:**
- Produces (`server/limits.js`): `export const ASSISTANT_WAIT_MAX_MS = 10_000;`
- Produces (`server/assistant-requests.mjs`): `waitForReceipt(peer, id, waitMs): Promise<Receipt | { id, status: 'pending' }>`

- [ ] **Step 1: 在 `server/assistant-requests.test.mjs` 添加失败测试**

覆盖：
- `enqueue` 后调用 `waitForReceipt(peer, id, 2000)`，在 30ms 后桌面调用 `finish()`，Promise 立即 resolve 为 `{ id, status: 'synced', result }`（不需等满 2000ms）。
- 超时未完成时 resolve 为 `{ id, status: 'pending' }`。
- 负向与资源清理（Review Focus #2）：传入负数或 >10000 的 `waitMs` 抛出 400 `INVALID_ARGUMENT`；等待期间调用 `cancel(peer.id)` 或 `stop()` 立即释放 waiter 且无残留定时器。
- HTTP `/api/companion` 调用 `vigil_list_goals` 或 `vigil_goal_receipt` 带 `waitMs` 时单次请求直接拿到 `synced` 结果；不传 `waitMs` 保持原有同步返回 `{ id, status: 'accepted' }` 兼容。

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run server/assistant-requests.test.mjs`
Expected: FAIL（`waitForReceipt` 未定义 / `waitMs` 被 schema 拒绝）。

- [ ] **Step 3: 实现 `waitForReceipt` 并透传 `waitMs`**

- `server/limits.js`：导出 `ASSISTANT_WAIT_MAX_MS = 10_000`。
- `server/assistant-catalog.mjs`：在 `goal()` 工厂中为所有 `operationCatalog` 工具（含 `vigil_goal_receipt`）添加可选 `waitMs: { type: 'integer', minimum: 0, maximum: ASSISTANT_WAIT_MAX_MS, description: '...' }`。
- `server/assistant-requests.mjs`：维护 `waiters: Map<string, Set<() => void>>`，在 `finish()`、`cancel()`、`stop()` 时触发唤醒并清理 timer；`waitMs` 校验失败用 `assistantError(400, 'INVALID_ARGUMENT', ...)`。
- `server/companion.mjs`：处理 `ASSISTANT_ACTIONS` 时若 `waitMs > 0` 且当前未完成，则 `await assistantRequests.waitForReceipt(peer, input.id, waitMs)` 后返回。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run server/assistant-requests.test.mjs server/assistant-catalog.test.mjs server/route-a.test.mjs server/prompt-contract.test.mjs`
Expected: PASS。

- [ ] **Step 5: Commit**

```powershell
git add server/limits.js server/assistant-catalog.mjs server/assistant-requests.mjs server/companion.mjs server/assistant-requests.test.mjs
git commit -m "feat(agent): support waitMs long-polling for goal and attachment operations"
```

---

### Task 4: 修复 stdio/CLI 别名与错误保真 + 对齐提示词与 `instructions`

**Files:**
- Modify: `server/companion-mcp.mjs`
- Modify: `server/mcp-rpc.mjs`
- Modify: `server/companion.mjs`
- Modify: `src/engine/agentPrompts.ts`
- Test: `server/companion-adapter.test.mjs`
- Test: `src/engine/agentPrompts.test.ts`
- Test: `server/prompt-contract.test.mjs`

**Interfaces:**
- Consumes: `aliases`, `ASSISTANT_ACTIONS` from `server/assistant-catalog.mjs`; `details` from Task 1.
- Produces:
  - `server/companion-mcp.mjs` `--call` 接受 `vigil_*` 语义别名并透传到同一执行链路；`readHttpError` 保留 `parsed.details`。
  - `src/engine/agentPrompts.ts` 输出与当前运行时一致、优先语义工具名（同时兼容 `vigil_request`）的提示词。

- [ ] **Step 1: 在 `server/companion-adapter.test.mjs` 与 `src/engine/agentPrompts.test.ts` 补齐失败测试**

覆盖（含 Review Focus #3）：
- `companion-mcp.mjs` 的 HTTP 错误解析在响应包含 `{ ok: false, error: '...', details: { code: 'CONFLICT_DIGEST', currentDigest: 'abc' } }` 时保留 `details` 与 `code`。
- `--call` 接受语义别名（如 `{"action":"vigil_status"}`、`{"action":"vigil_targets"}`），并对未知 action 保持 Fail-Closed 拒绝。
- `agentPrompts.ts` 生成的退出/放行提示词不再包含过时的「内部审查驳回」误导文案，准确反映 `submit` 直接签发与 `approve_quit`/`confirm` 流程，并包含语义化工具提示。

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run server/companion-adapter.test.mjs src/engine/agentPrompts.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现修复与提示词更新**

- `server/companion-mcp.mjs`：更新 `readHttpError` 保留 `parsed.details` 并格式化输出；更新 `--call` 校验允许 `aliases` 名称（映射到真实 action，与 `companion.mjs` 一致）。
- `server/mcp-rpc.mjs`：在 `dispatchLine` 中为已配对会话附加简洁的语义工具优先建议（如 `vigil_status`、直接传 `waitMs`），保留全部契约 token。
- `server/companion.mjs`：修正 `bootstrapPrompt` 中关于 `request_quit` 与 `status` 的说明，保留所有 `prompt-contract.test.mjs` 要求的关键 token。
- `src/engine/agentPrompts.ts`：同步更新各 prompt builder 文案与对应测试。

- [ ] **Step 4: 运行全套服务端与提示词测试**

Run: `npx vitest run server/companion-adapter.test.mjs src/engine/agentPrompts.test.ts server/prompt-contract.test.mjs server/mcp.test.mjs`
Expected: PASS。

- [ ] **Step 5: Commit**

```powershell
git add server/companion-mcp.mjs server/mcp-rpc.mjs server/companion.mjs src/engine/agentPrompts.ts server/companion-adapter.test.mjs src/engine/agentPrompts.test.ts
git commit -m "fix(agent): preserve error details in stdio, align CLI aliases and agent prompts"
```

---

### Task 5: 清理 CSS 死样式与视觉一致性基础

**Files:**
- Modify: `src/styles/design-system.css`
- Modify: `src/styles/views-polish.css`
- Modify: `src/styles/finder.css`
- Test: `src/components/uiOverhaul.test.tsx`

**Interfaces:**
- Produces: 干净无孤儿类名的 `design-system.css`、`views-polish.css` 与 `finder.css`，消除 `.switch-input` 冲突定义，为后续导航与引导样式打底。

- [ ] **Step 1: 盘点并编写回归断言**

在 `src/components/uiOverhaul.test.tsx` 增补静态/渲染断言，确保不再残留 `.finder-search-bar`、`.onboarding-summary-grid`、`.satellite-badge` 等孤儿选择器。

- [ ] **Step 2: 运行测试确认当前存在死样式（失败）**

Run: `npx vitest run src/components/uiOverhaul.test.tsx`
Expected: FAIL。

- [ ] **Step 3: 清理孤儿样式并把有效视觉精修映射到真实类名**

- 删除 `design-system.css` 中失效的 `.finder-search-bar` / `.finder-group-title` / `.finder-item-icon` / `.finder-esc-kbd` / `.satellite-badge` 块，保留并把圆角/阴影/焦点环精修应用到 `finder.css` 的真实 `.finder-head` / `.finder-item` / `.finder-kbd`。
- 删除 `views-polish.css` 中失效的 `.onboarding-summary-grid` 等孤儿块，将卡片质感应用到真实的 `.onboarding-summary-card` / `.onboarding-summary-row`。
- 统一 `.switch-input` 单一定义，去掉重复冲突规则。

- [ ] **Step 4: 运行测试与构建**

Run: `npx vitest run src/components/uiOverhaul.test.tsx; npm run build:web`
Expected: PASS。

- [ ] **Step 5: Commit**

```powershell
git add src/styles/design-system.css src/styles/views-polish.css src/styles/finder.css src/components/uiOverhaul.test.tsx
git commit -m "style(ui): remove orphaned polish CSS and unify switch/palette styling"
```

---

### Task 6: 顶部轨道栏层级、高频入口（额度/主题）与全局术语统一

**Files:**
- Modify: `src/components/Orbit.tsx`
- Modify: `src/components/Workbench.tsx`
- Modify: `src/components/GuardianChatView.tsx`
- Modify: `src/components/GuardianRequests.tsx`
- Modify: `src/App.tsx`
- Modify: `src/styles/design-system.css`
- Modify: `src/styles/orbit.css`
- Test: `src/components/uiOverhaul.test.tsx`
- Test: `src/components/uiContracts.test.ts`

**Interfaces:**
- Consumes: `Workbench` props（新增 `theme`、`onToggleTheme`；复用现有 `onOpenQuota`）。
- Produces:
  - 顶部轨道栏区分「主视图（4）」与「工具操作（紧急恢复、偏好设置）」，为每个卫星补齐 `--dock-side`/`--dock-slot` 与窄屏 `title`/`aria-label`。
  - `.orbit-tools` 提供显式 **日/夜主题切换** 按钮与 **应用额度** 快捷入口。
  - 用户可见文案统一为「外部助手 / 助手设置」（替代残留的「数字家长 / 守护者设置」）。

- [ ] **Step 1: 在 `src/components/uiOverhaul.test.tsx` 编写失败测试**

覆盖：
- `Workbench` 渲染主题切换按钮（点击触发 `onToggleTheme`）与应用额度快捷入口（点击触发 `onOpenQuota`）。
- `Orbit` 卫星按钮携带 `title` 与 `data-kind="view" | "utility"` 属性，窄屏下仍可访问完整标签。
- `GuardianChatView` / `GuardianRequests` / `Workbench` 头部与无障碍标签统一使用「外部助手 / 助手设置」。

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run src/components/uiOverhaul.test.tsx`
Expected: FAIL。

- [ ] **Step 3: 实现导航层级、高频快捷按钮与术语统一**

- `src/components/Orbit.tsx`：为卫星补充 `data-kind`（view vs utility）、`--dock-side` / `--dock-slot` 变量以及完整的 `title` 与 `aria-label`；对齐键盘导航顺序与视觉顺序。
- `src/components/Workbench.tsx` & `src/App.tsx`：在 `.orbit-tools` 新增日/夜主题切换按钮与「应用额度」快捷入口；把 `.health-popover` 与 `GuardianRequests` 中的「守护者设置」统一为「助手设置」，把 `GuardianChatView` 中的「与数字家长的对话」统一为「与外部助手的对话」。
- `src/styles/design-system.css` & `src/styles/orbit.css`：为主视图 vs 工具卫星添加清晰视觉区分，优化 ≤740px 窄屏下的图标间距与工具区避让（Review Focus #5）。

- [ ] **Step 4: 运行前端测试与契约测试**

Run: `npx vitest run src/components/uiOverhaul.test.tsx src/components/uiContracts.test.ts`
Expected: PASS。

- [ ] **Step 5: Commit**

```powershell
git add src/components/Orbit.tsx src/components/Workbench.tsx src/components/GuardianChatView.tsx src/components/GuardianRequests.tsx src/App.tsx src/styles/design-system.css src/styles/orbit.css src/components/uiOverhaul.test.tsx
git commit -m "feat(ui): clarify orbit navigation hierarchy, add quick theme/quota controls, unify copy"
```

---

### Task 7: 设置抽屉与助手面板分层降噪 + 今日专注防误触 + 首次引导闭环

**Files:**
- Modify: `src/components/CompanionPanel.tsx`
- Modify: `src/components/SettingsDrawer.tsx`
- Modify: `src/components/TodayView.tsx`
- Modify: `src/components/OnboardingWizard.tsx`
- Modify: `src/App.tsx`
- Modify: `src/styles/views-polish.css`
- Test: `src/components/TodayView.test.tsx`
- Test: `src/components/uiOverhaul.test.tsx`
- Test: `src/components/uiContracts.test.ts`

**Interfaces:**
- Produces:
  - `CompanionPanel` 内置两段式子视图切换：`basic`（「连接与权限」）与 `network`（「网络与诊断」），消除 3 层嵌套 `<details>`。
  - `TodayView` 移除点击卡片空白处自动隐藏控件（`handleStageClick` 不再静默切换 `cardPure`），改为显式「纯享」按钮，并给可编辑时间增加清晰悬停提示；保持 `uiContracts.test.ts` 全屏 Zen 契约不变。
  - `OnboardingWizard` Step 2 增加完成后可选直达动作（「完成后连接外部助手」/「完成后安装浏览器扩展」），精简 Step 1 冗余重复按钮。

- [ ] **Step 1: 在 `src/components/TodayView.test.tsx` 与 `src/components/uiOverhaul.test.tsx` 编写失败测试**

覆盖（含 Review Focus #4）：
- `TodayView` 点击计时卡片空白区域不会隐藏控制栏；点击显式纯享按钮才会切换 `cardPure`；时间显示元素包含清晰的编辑提示 `title`。
- `CompanionPanel` 默认展示「连接与权限」子页（不把 Tailscale/SSH 诊断堆在首屏），点击「网络与诊断」切换到网络配置与排障视图。
- `OnboardingWizard` Step 2 展示已选规则摘要，并允许勾选或直接触发「立即开始」/「去连接外部助手」/「去安装扩展」。

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run src/components/TodayView.test.tsx src/components/uiOverhaul.test.tsx`
Expected: FAIL。

- [ ] **Step 3: 实现分层与交互优化**

- `src/components/CompanionPanel.tsx` & `src/components/SettingsDrawer.tsx`：引入 `subTab: 'basic' | 'network'` 分段切换，把日常配对/权限卡片与网络地址/Tailscale/SSH Relay/反向加入/迁移诊断清晰隔离。
- `src/components/TodayView.tsx`：移除卡片空白处触发 `cardPure` 的误触逻辑，提供明确的纯享切换按钮，强化倒计时数字可编辑的悬停视觉与提示。
- `src/components/OnboardingWizard.tsx` & `src/App.tsx`：精简 Step 1 重复入口，Step 2 接入 `onFinish(nextAction?: 'none' | 'companion' | 'extension')`，完成引导后可直接打开对应的设置页签。

- [ ] **Step 4: 运行测试与构建**

Run: `npx vitest run src/components/TodayView.test.tsx src/components/uiOverhaul.test.tsx src/components/uiContracts.test.ts src/components/PairedDevicesSection.test.tsx; npm run build:web`
Expected: PASS。

- [ ] **Step 5: Commit**

```powershell
git add src/components/CompanionPanel.tsx src/components/SettingsDrawer.tsx src/components/TodayView.tsx src/components/OnboardingWizard.tsx src/App.tsx src/styles/views-polish.css src/components/TodayView.test.tsx src/components/uiOverhaul.test.tsx
git commit -m "feat(ui): declutter companion settings, prevent accidental focus hide, connect onboarding"
```

---

### Task 8: 开发预览 (`DevAssistantPreview`)、功能探索 (`exploration.ts`) 与文档同步

**Files:**
- Modify: `src/components/DevAssistantPreview.tsx`
- Modify: `src/engine/exploration.ts`
- Modify: `docs/LOCAL_GUARDIAN.md`
- Modify: `docs/external-agent-today-goals.md`
- Modify: `docs/WORKBENCH.md`
- Modify: `README.md`
- Modify: `README_EN.md`
- Test: `src/engine/exploration.test.ts`
- Test: `server/prompt-contract.test.mjs`

**Interfaces:**
- Produces:
  - `DevAssistantPreview` 提供可交互的 `vigil_status` 总览模拟与结构化错误预览按钮（明确标注模拟态，隔离真实状态）。
  - `exploration.ts` 同步更新搜索词、入口路径（含顶部主题/额度按钮、设置抽屉「连接与权限 / 网络与诊断」分层）和提示词。
  - 文档与代码完全对齐，通过 `scripts/check-hygiene.mjs`。

- [ ] **Step 1: 在 `src/engine/exploration.test.ts` 补齐搜索词与目录断言**

验证新入口与 `vigil_status` 关键词可被功能探索与 Ctrl+K 命中，且不破坏既有提示词契约。

- [ ] **Step 2: 更新 `DevAssistantPreview.tsx`、`exploration.ts` 与文档**

- 在 `src/components/DevAssistantPreview.tsx` 新增 `vigil_status` 模拟总览卡片（展示模拟的活跃放行、待处理本机申请、桌面在线态与权限范围）。
- 在 `src/engine/exploration.ts` 补充「总览」「status」「网络诊断」「主题」「应用额度」等搜索词与准确入口步骤。
- 同步更新 `docs/LOCAL_GUARDIAN.md`、`docs/external-agent-today-goals.md`、`docs/WORKBENCH.md`、`README.md`、`README_EN.md`（不留过期承诺、不引入失效路径链接）。

- [ ] **Step 3: 运行测试与卫生检查**

Run: `npx vitest run src/engine/exploration.test.ts server/prompt-contract.test.mjs; npm run check:hygiene`
Expected: PASS。

- [ ] **Step 4: Commit**

```powershell
git add src/components/DevAssistantPreview.tsx src/engine/exploration.ts docs/LOCAL_GUARDIAN.md docs/external-agent-today-goals.md docs/WORKBENCH.md README.md README_EN.md src/engine/exploration.test.ts
git commit -m "docs(agent,ui): sync DevAssistantPreview, exploration catalog, and docs"
```

---

### Task 9: 全量验证、浏览器回归实测与窄屏截图检查

**Files:**
- None (verification & small-review fixes if any)

- [ ] **Step 1: 运行完整单元测试、构建、卫生检查与 diff 检查**

Run: `npm test; npm run build:web; npm run check:hygiene; git diff --check`
Expected: 全部通过，0 错误。

- [ ] **Step 2: 启动当前工作树 `npm run dev` 并运行仓库浏览器回归脚本**

Run:
```powershell
npm run smoke:exploration
npm run smoke:goal-workflow
npm run smoke:guardian
```
Expected: 全部通过（如环境缺少 Python Playwright 或浏览器，如实记录并说明原因）。

- [ ] **Step 3: 实际渲染截图与窄屏（≤740px）检查**

检查并保存关键状态截图（孤立样例、不含真实凭证）：
1. 首页与进入视图后的顶部轨道栏（含主题/额度入口）
2. 设置抽屉「外部助手」的「连接与权限」与「网络与诊断」两段式视图
3. 今日专注页（纯享按钮与时间悬停提示）与首次引导 Step 2
4. 窄屏（如 680×800）布局，确认任务栏与顶部/底部工具无遮挡

- [ ] **Step 4: 小审查（Small Review）**

对照 `AGENTS.md` 安全不变量、助手交互面清单和用户可见文案清单通审 `git diff`，修复任何遗留细节后提交最终整理提交。
