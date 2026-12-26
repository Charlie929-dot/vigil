# VIGIL 助手交互 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让已授权伴侣发现当前工具，直接整理手写目标并按真实投入复盘。

**Architecture:** 服务端维护操作目录，传输层只做协议映射，执行时重新鉴权。目标和专注事实由本机桌面按需读取和事务写入。旧客户端保留原契约。

**Tech Stack:** Node.js ESM、Electron、React、TypeScript、IndexedDB、Vitest、Python Playwright。

**Spec:** [已确认设计](../specs/2026-12-26-assistant-interaction-design.md)

## 实施记录

2026-12-26 在独立工作树并行实施。下列清单保留原始计划。实际按关联接口合并提交，内置工具维持原处理器并共用目录检查与 RPC 层，原共享凭证入口维持兼容模式。自动化验证覆盖 83 套测试、Web 构建、三项浏览器回归和临时 Electron 实例。真实外部助手、远端中继、打包升级和完整原生 IPC 仍待发布前验证。

## Global Constraints

- 旧 action 指纹、回执、审批、信任锚和外发防护不变。先兼容读取，服务端和桌面都支持后才启用新写入。降级清除待交付数据。
- 3000 项总量，300 项/批，32 层，items 64 KiB，投影 256 KiB，沿用更严的入口限制。5 秒兜底刷新、30 秒发布、90 秒快照失效。
- 查询 100 项/页且不超过 128 KiB，每助手 4 个、全局 32 个含未领取结果，90 秒过期。最近 2000 轮，删除保留 30 天。
- 变更摘要最多 10 条，事件流 16 连接、15 秒心跳、45 秒空闲超时。复用 server/limits.js。每次异步返回复核授权和生命周期，停用清理资源。
- 每项依次执行红灯、实现、绿灯、检查与按路径提交。新模块用 + 标记。接口名为本计划的实现约定。

## Review Focus

1. 旧授权迁移或反向配对不能获得全量权限（2）。
2. 发现缓存滞后不能绕过撤权，通知不能重复审批（3、4）。
3. 混合所有者树移动后通过旧投影泄露内容（5）。
4. 旧轮次、隐藏目标和重叠计时造成复盘错误（6）。
5. 桌面提交后确认丢失，重试不能重复应用（8）。

---

### Task 1 · 固化旧协议与角色映射

**Files** +server/assistant-catalog.mjs server/mcp-rpc.mjs server/mcp.mjs

**Tests** server/mcp.test.mjs

**Interfaces** 从 COMPANION_ACTIONS、adapterTools 和内置 TOOLS 提取 operationCatalog，提供 catalogFor(context) → Tool[]

- [ ] 添加失败用例，锁定所有旧名称、参数、角色、pair 差异和回执。重复别名、未映射内部操作或缺少说明须失败。
- [ ] 执行 `npm test -- server/mcp.test.mjs`，确认新契约尚未满足。
- [ ] 按业务意图区分读、写和审批。目录为 schema、提示、权限、转发字段的来源。保留原工具执行器。
- [ ] 重跑上述测试，确认新旧用例通过。
- [ ] 审查 diff，运行 git diff --check，仅提交本项文件。

### Task 2 · 按助手授权和迁移

**Files** +server/assistant-access.mjs server/companion.mjs server/local-guardian.mjs server/store.mjs src/types.ts

**Tests** server/local-guardian.test.mjs

**Interfaces** goalScope(peer) → off | own | all，accessRevision(peer) → string，供 catalogFor 和执行器使用

- [ ] 添加失败用例，覆盖旧开启、旧关闭、反向配对、损坏授权、过期凭证及缩权后重放。
- [ ] 执行 `npm test -- server/local-guardian.test.mjs`，确认新契约尚未满足。
- [ ] 管理通道显式保存范围与授权版本。新普通配对确认时默认 all，旧开启仅 own。绑定可信授权证明，无效拒绝，撤权使旧请求失效。
- [ ] 重跑上述测试，确认新旧用例通过。
- [ ] 审查 diff，运行 git diff --check，仅提交本项文件。

### Task 3 · 能力发现和刷新

**Files** +server/assistant-discovery.mjs server/mcp-rpc.mjs server/companion.mjs server/companion-mcp.mjs server/mcp.mjs

**Tests** server/companion-adapter.test.mjs server/mcp.test.mjs

**Interfaces** discover(context) → {apiVersion,catalogRevision,accessRevision,tools,changes}，调用 catalogFor(context)

- [ ] 添加失败用例，验证旧 initialize、现代 server/discover、tools/list、HTTP discover、CLI、未认证探测、权限切换、断流重连、通知合并。
- [ ] 执行 `npm test -- server/companion-adapter.test.mjs server/mcp.test.mjs`，确认新契约尚未满足。
- [ ] 保留邀请核对。按版本校验元数据和订阅，按双方支持的交集列工具。HTTP 修订头和调用时刷新兜底，避免自动重发写请求。
- [ ] 重跑上述测试，确认新旧用例通过。
- [ ] 审查 diff，运行 git diff --check，仅提交本项文件。

### Task 4 · 统一非目标领域执行

**Files** +server/assistant-dispatch.mjs server/guardian-rules.mjs server/local-guardian.mjs server/index.mjs server/relay.mjs server/mcp.mjs server/companion.mjs server/companion-mcp.mjs electron/relayClient.ts

**Tests** server/local-guardian.test.mjs server/desktop-relay.test.mjs server/mcp.test.mjs

**Interfaces** dispatchOperation(context,name,args) → Promise<Result>，从目录映射旧处理器，失败含 code、field、expected、example、retryable

- [ ] 添加失败用例，按角色遍历别名，测试禁用、未知字段、超大正文、缩权、重复审批、伪造内部动作、断线后再确认。
- [ ] 执行 `npm test -- server/local-guardian.test.mjs server/desktop-relay.test.mjs server/mcp.test.mjs`，确认新契约尚未满足。
- [ ] 逐项接入状态、心跳、规则、应用、网站、额度、宵禁、紧急、退出、恢复、消息、活动和信任管理。保留提案与审批隔离、旧错误及独立签名校验。
- [ ] 重跑上述测试，确认新旧用例通过。
- [ ] 审查 diff，运行 git diff --check，仅提交本项文件。

### Task 5 · 树权限与兼容投影

**Files** src/engine/goalProjection.ts src/engine/goals.ts server/goal-inbox.mjs

**Tests** src/engine/goalProjection.test.ts server/goal-inbox.test.mjs

**Interfaces** visibleGoalIds(state,peerId,scope) → Set<string>，按真实父链确定可见性

- [ ] 添加失败用例，移动到手写父项后缩权，断链、循环、隐藏后代、旧缓存及排队动作均不能泄露或修改他人内容。
- [ ] 执行 `npm test -- src/engine/goalProjection.test.ts server/goal-inbox.test.mjs`，确认新契约尚未满足。
- [ ] 桌面重算树投影，服务端同步淘汰旧映射。旧动作维持 own 限制，拒绝涉及隐藏后代的一切整树写入。
- [ ] 重跑上述测试，确认新旧用例通过。
- [ ] 审查 diff，运行 git diff --check，仅提交本项文件。

### Task 6 · 记录实际投入并查询

**Files** src/engine/goalTree.ts src/engine/goals.ts +src/engine/assistantQuery.ts src/App.tsx

**Tests** src/engine/goalTree.test.ts +src/engine/assistantQuery.test.ts

**Interfaces** readGoalPage(state,query,access) → Page，依赖 visibleGoalIds。round.credits 保存各目标秒数

- [ ] 添加失败用例，多目标分时、父项重叠、旧明细未知、自由专注、混合隐藏轮次、空页和超大单项。
- [ ] 执行 `npm test -- src/engine/goalTree.test.ts src/engine/assistantQuery.test.ts`，确认新契约尚未满足。
- [ ] 支持目标摘要、详情、子树、回收站和按日期查历史。游标绑定查询和数据版本，过滤隐私后分页，超限显式报告。
- [ ] 重跑上述测试，确认新旧用例通过。
- [ ] 审查 diff，运行 git diff --check，仅提交本项文件。

### Task 7 · 事务化目标编辑

**Files** +src/engine/assistantMutations.ts src/engine/goals.ts src/engine/goalTree.ts src/engine/useGoals.ts

**Tests** +src/engine/assistantMutations.test.ts src/engine/goals.test.ts

**Interfaces** applyGoalBatch(state,command,now) → GoalState，沿用 updateGoals、树操作和历史

- [ ] 添加失败用例，覆盖冲突、跨日、双根版本、同批失败回滚、删除恢复、重复日程、选中态、缺失父项和所有数量边界。
- [ ] 执行 `npm test -- src/engine/assistantMutations.test.ts src/engine/goals.test.ts`，确认新契约尚未满足。
- [ ] 支持创建、追加、局部修改、移动、删除和恢复。合并 patch 后校验，保留创建者和编号。单次 IndexedDB 事务保存整批与去重回执。
- [ ] 重跑上述测试，确认新旧用例通过。
- [ ] 审查 diff，运行 git diff --check，仅提交本项文件。

### Task 8 · 接通本机请求与确认

**Files** +server/assistant-requests.mjs server/goal-inbox.mjs server/local-guardian.mjs electron/main.ts electron/preload.ts electron/sync.ts src/engine/guardianDesk.ts src/engine/useGoals.ts

**Tests** server/goal-inbox.test.mjs src/engine/guardianDesk.test.ts

**Interfaces** enqueueRequest(context,command) → Receipt，readReceipt(context,id) → Receipt，桌面调用 readGoalPage 或 applyGoalBatch

- [ ] 添加失败用例，测试并发限额、断线、缺失快照、重启重放、同号异内容、跨设备领取、撤权后迟到结果和确认丢失。
- [ ] 执行 `npm test -- server/goal-inbox.test.mjs src/engine/guardianDesk.test.ts`，确认新契约尚未满足。
- [ ] 绑定设备、身份、授权版本和请求编号。按需读取结果仅存内存。区分 accepted、pending、synced 与失败终态。写入提交前再次鉴权，过期查询清理。
- [ ] 重跑上述测试，确认新旧用例通过。
- [ ] 审查 diff，运行 git diff --check，仅提交本项文件。

### Task 9 · 开放新工具与兼容验证

**Files** server/assistant-catalog.mjs server/assistant-dispatch.mjs server/mcp-rpc.mjs server/companion-mcp.mjs server/limits.js

**Tests** server/companion-adapter.test.mjs server/local-guardian.test.mjs server/mcp.test.mjs

**Interfaces** 将 vigil_list_goals、vigil_create_goal、vigil_update_goal、vigil_move_goal、vigil_delete_goal、vigil_restore_goal、vigil_focus_history 接入 enqueueRequest，状态查询接 readReceipt

- [ ] 添加失败用例，同一组请求经 HTTP、MCP、stdio 验证字段、错误路径、全部权限、旧客户端和降级拒绝。
- [ ] 执行 `npm test -- server/companion-adapter.test.mjs server/local-guardian.test.mjs server/mcp.test.mjs`，确认新契约尚未满足。
- [ ] 仅在全量授权且桌面支持时开放新工具。schema 明确本机时间、可空字段、版本及幂等要求，保留旧 vigil_request。
- [ ] 重跑上述测试，确认新旧用例通过。
- [ ] 审查 diff，运行 git diff --check，仅提交本项文件。

### Task 10 · 设置、预览与指引

**Files** src/components/CompanionPanel.tsx src/components/GoalExpectationForm.tsx src/components/DevDesktopStage.tsx src/components/DevAssistantPreview.tsx src/engine/exploration.ts src/engine/companionView.ts

**Tests** src/engine/exploration.test.ts src/engine/companionView.test.ts

**Interfaces** 消费 goalScope、发现摘要和 Receipt，共用桌面与预览展示组件

- [ ] 添加失败用例，覆盖首次确认、老用户缩权、无限制组、离线、冲突、审批和已探索后重看。复制提示词不算成功。
- [ ] 执行 `npm test -- src/engine/exploration.test.ts src/engine/companionView.test.ts`，确认新契约尚未满足。
- [ ] 原设置行切换权限，说明实际外发范围。模拟助手整理手写目标、拆分、调整、复盘和修订刷新，隔离真实服务。更新 Ctrl+K、邀请及配置示例。
- [ ] 重跑上述测试，确认新旧用例通过。
- [ ] 审查 diff，运行 git diff --check，仅提交本项文件。

### Task 11 · 交付与回归

**Files** README.md README_EN.md docs/LOCAL_GUARDIAN.md docs/PRIVACY.md docs/external-agent-today-goals.md docs/goal-workflow.md docs/WORKBENCH.md docs/GUARDIAN_CHECKLIST.md scripts/check-hygiene.mjs docs/AUDIT_STATE.md

**Tests** src/engine/exploration.test.ts server/mcp.test.mjs

**Interfaces** 消费 operationCatalog 和发现摘要，核对所有公开示例

- [ ] 添加失败用例，契约检查枚举、描述、限制、权限、提示词和错误示例，移除旧授权承诺。
- [ ] 执行 `npm test -- src/engine/exploration.test.ts server/mcp.test.mjs`，确认新契约尚未满足。
- [ ] 同步双语文档和隐私说明。运行下方整体验收及跨边界大审查，记录证据和未覆盖范围。
- [ ] 重跑上述测试，确认新旧用例通过。
- [ ] 审查 diff，运行 git diff --check，仅提交本项文件。

## 整体验收

- [ ] 运行 npm test、npm run build:web、npm run check:hygiene、git diff --check。
- [ ] 当前工作树 npm run dev，检查 .vigil-dev-server.json 与实际源码。干净浏览器和窄窗口从设置、探索和 Ctrl+K 实测，运行 smoke:exploration、smoke:goal-workflow、smoke:guardian。
- [ ] 独立 Electron 测试配置下验证配对、调用、撤权、重启、断线和升级兼容。禁止使用真实助手、真实消息或生产凭证进行演示。
