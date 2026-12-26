# VIGIL Daily Workflow Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal:** 解决已证实的日常操作问题，补齐资料版本管理和更新说明，核验已交付能力。

**Architecture:** 复用桌面桥、目标 reducer、助手租约和发布流水线。主进程独占资料路径与 Git，浏览器使用隔离模拟。每个并行任务由独立子代理负责，主代理串行整合共享文件。

**Tech Stack:** Electron、React、TypeScript、Node、Git、GitHub Actions、Vitest、Playwright。

**Spec:** [已确认的设计](../specs/2026-12-26-vigil-daily-workflow-design.md)，9421755。

## Global Constraints

- 保留真实目标和状态，不发布、不推送、不使用真实凭证做演示。每项先运行列出的失败用例，再实现并复跑。现状已通过则只补回归证据。每项审查后按路径独立提交。
- 目标每项 500 字、整批 64000 字、3000 项。保留现有助手请求 64 KiB、结果 128 KiB 和快照时效。桌面写入前复检权限、租约和版本。
- 不信任外部路径、模型输出、客户端及本地可写配置。禁止提权、跳过签名、借预期放行或将密钥传给摘要任务。外发沿用项目网络防护。
- 共用文件 electron/main.ts、preload.ts、src/types.ts、App.tsx、exploration.ts、预览入口和文档由主代理分批接线。先完成任务 1 再改 GoalBoard，任务 3 合入后再改 updater。各阶段内并行，独立的资料库和摘要生成可提前开始。

## Review Focus

1. Chrome 心跳不豁免 Edge，过期恢复限制（2）。
2. 切源或版本变化不能沿用旧降级同意（3）。
3. 输入法回车、越界批次和跨日撤销不产生重复任务（5、6）。
4. 目录联接、并发和撤销后旧回执不能泄露正文（9、11）。
5. 滚动标签移动、摘要篡改和重跑不产生错误说明（12、13）。

## 阶段一 · 故障与现有能力核验

### 1 复制
- [ ] 新增 src/engine/goalClipboard.test.ts，断言文字和 Markdown 子树原样传递，原生失败不报成功，引导不碰系统。运行 npm test -- goalClipboard。
- [ ] 新增 src/engine/goalClipboard.ts 的 copyGoalText(text: string): Promise<void>，引导走 tourFrame，桌面走 preload.copyText，网页走 navigator。替换 src/components/GoalBoard.tsx 的 copy 调用，菜单和提示不变。复测并在隔离 Electron 中读回两种内容。

### 2 浏览器接管与重连
- [ ] 在 electron/browserBridge.test.ts、server/local-policy.test.mjs、extension/background.test.js 构造双浏览器、45 秒过期、错误令牌、休眠和旧端口占用。运行 npm test -- browserBridge local-policy background。
- [ ] electron/browserBridge.ts 将 markExtensionAlive 按认证浏览器标识记录，查询 isBrowserConnected(browser: string): boolean，未知不豁免。联动 server/policy.js、extension/policy.js、extension/background.js，沿用宵禁与锁定优先级。重试有界，停止时清理。复测并分列实机升级证据。

### 3 主动降级
- [ ] 在 electron/updater.test.ts、src/components/UpdateModal.test.tsx 覆盖较旧稳定版、同基础版本、取消、重启、切源、后台检查、验签失败。运行 npm test -- updater UpdateModal。
- [ ] electron/updater.ts 在主动换源时区分降级候选，确认绑定当前版本、渠道、目标版本与包哈希，换源或重查作废。src/components/UpdateModal.tsx 在已有窗口展示风险，安装入口重新验证。经 useAppUpdate.ts 和 IPC 接线后复测。

### 4 失焦与预期，两个独立核验
- [ ] npm test -- launcherFocus launcher，补 electron/launcherFocus.test.ts 的失焦、最小化、还原序列。对照 electron/main.ts、electron/launcherLayout.ts 的 hideInactiveMain 与 finishFold，Windows 复现后仅修异常路径，复测焦点和草稿。
- [ ] npm test -- focusExpectation goal-inbox，分别构造零额度 appGroups 与 allowed 名单，验证 src/components/GoalExpectationForm.tsx 和 server/goal-inbox.mjs 目录、保存、回读。仅修确认的缺项，src/engine/focusExpectation.ts 不改变全局策略。

## 阶段二 · 日常操作

### 5 录入、折叠、排序
- [ ] src/engine/goalTree.test.ts、goals.test.ts 添加混合缩进、勾选、500/501、64000/64001、超总量、已有选择、同时间稳定排序。运行 npm test -- goalTree goals。
- [ ] 扩展 src/engine/goalTree.ts 的 import 操作接受可选 parentId、plan、planEnd，复用 parseList、changeTree，一次校验、一次历史。src/engine/goals.ts 保留本轮。GoalComposer.tsx 与 GoalBoard.tsx 的 SplitDraft 共用录入组件，支持预览、保留为一条、撤销、IME、Shift+Enter、Ctrl+Enter。移除独立批量入口。今日根节点稳定排序，折叠缺省收起，复用拖动、编辑与移动菜单。
- [ ] 更新 scripts/goal-workflow-smoke.py，覆盖单行、粘贴、拆解、失败保留草稿、刷新、新增不抢选。复跑单测和 npm run smoke:goal-workflow。

### 6 自动顺延（与 5 串行合并 reducer）
- [ ] src/engine/goalDays.test.ts、goals.test.ts 验证跨多天、离线重开、重复项、未来项、跨午夜专注、撤销后重开。运行 npm test -- goalDays goals。
- [ ] src/engine/goalDays.ts 复用 overdue，goals.ts 增加按本地日幂等的自动改期动作，useGoals.ts 在加载、换日和结束专注后触发，持久化当日撤销标记。保留历史和独立子项排期，旧提醒不重发。复跑并确认手动改期不变。

### 7 悬浮球
- [ ] npm test -- focusTimer launcher，补 electron/launcher.test.ts 与 src/engine/focusTimer.test.ts 模式切换、暂停、短休和长休。
- [ ] src/components/DesktopLauncher.tsx、src/engine/launcher.ts、electron/launcherPreload.ts 和 App.tsx 转发主界面已有模式动作，共享计时状态。复测窄窗口、恢复及模拟入口。

### 8 助手核销
- [ ] npm test -- assistant-catalog assistant-requests companion-adapter assistantQuery assistantMutations，运行 scripts/assistant-electron-smoke.cjs 的仓库启动命令。添加同名不误合并、重复请求、改期回读、禁用及撤销测试。
- [ ] 对照 server/mcp-rpc.mjs、companion.mjs、companion-mcp.mjs 和 src/engine/exploration.ts 补实际缺失的拆解、维护和失败指引，复测 HTTP、MCP、stdio 和桌面，不新建调度或授权矩阵。

## 阶段三 · 资料与发布两条并行线

### 9 本地 Git 库
- [ ] 新增 electron/goalAttachments.test.ts，用临时仓库测试原件不变、基线、二进制、同名、目录联接、磁盘满、崩溃和并发冲突。运行 npm test -- goalAttachments。
- [ ] electron/goalAttachments.ts 提供 saveCopy(goalId, attachmentId, baseRevision, bytes, actor): Promise<string> 和 restoreVersion(goalId, attachmentId, revision, actor): Promise<string>，标识和版本为字符串，数据为 Uint8Array。串行隔离 Git，禁远端及钩子，受限路径和资源，提交后切换指针。移除留史、恢复新增提交。复测缺 Git 时清晰失败且不损坏原件。

### 10 资料界面（依赖 9）
- [ ] scripts/goal-workflow-smoke.py 增加拖放、截图、网址、筛选、授权提示、历史恢复和失败重试，先在隔离预览运行。
- [ ] 新增 src/components/GoalAttachments.tsx，由 GoalBoard 接入。主进程授权 IPC 仅传不透明 ID，桌面原生选择与拖入，目录含未来文件须说明。支持打开、工作副本回存、文本差异、移除后恢复。DevDesktopStage.tsx 用内存模拟，复测两端。

### 11 伴侣资料（依赖 8、9，与 10 并行）
- [ ] server/assistant-requests.test.mjs 添加未授权、撤销重放、超时、跨目标、旧版本、分片乱序和租约失效。npm test -- assistant-requests companion-adapter。
- [ ] server/assistant-requests.mjs 与 src/engine/useAssistantDelivery.ts 对接列表、读写分片和提交，原始分片 32 KiB，限制并发与临时占用，到期或撤权清理。读取、提交、返回旧回执前复核。资料开关受目标权限限制，旧配对关闭。同步 HTTP、MCP、stdio、权限设置、发现与 DevAssistantPreview，复测全入口。

### 12 日志生成
- [ ] 新增 scripts/release-notes.test.mjs，覆盖连续 Nightly、稳定版跨度、首次、失败重跑、无模型和内部提交。npm test -- release-notes。
- [ ] scripts/release-notes.mjs 实现 buildNotes({channel, version, base, head, changes}): Promise<string>。在 .github/workflows/release.yml 移动标签前确定成功基线。只读任务用可用模型整理公开变更，校验来源，缺服务用人工记录和可核实标题。按渠道、版本和提交复用，精简正文至 1800 字符。稳定版维护 CHANGELOG.md 的自动 PR，滚动版不逐次提交。隔离演练，禁止实际发版。

### 13 说明传递（依赖 3、12）
- [ ] electron/updater.test.ts 增加旧清单、旧客户端、篡改、哈希错配、64 KiB 边界。npm test -- updater release-notes。
- [ ] scripts/update-manifest.mjs、release-manifest.mjs 保留原签名，新增绑定版本、哈希及正文的独立签名。electron/updater.ts 的 parseManifest 只将验证成功的正文写入 body，复用 releaseNotes。发布页与客户端读取同源摘要，复测安装校验无回退。

## 阶段四 · 集成验收

- [ ] 主代理更新 README.md、README_EN.md、docs/goal-workflow.md、WORKBENCH.md、LOCAL_GUARDIAN.md、PRIVACY.md、external-agent-today-goals.md、GUARDIAN_CHECKLIST.md、功能探索及 Ctrl+K，清理指向旧入口的提示。
- [ ] npm test、npm run build:web、npm run check:hygiene、git diff --check 全通过。当前工作树 npm run dev，核实实际端口，运行 smoke:goal-workflow、smoke:exploration、smoke:guardian。记录首用、已有数据、窄窗和失败状态。
- [ ] 独立审查权限、策略、签名、存储恢复及整分支差异，按 AGENTS.md 更新审查记录。区分真实 Windows、模拟、未测，保留用户数据。
