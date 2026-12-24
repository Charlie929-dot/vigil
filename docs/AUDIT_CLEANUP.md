# 2026-12-24 审计清理与兼容性决策

本记录对应 2026-12-24 工作区审计的逐项处理结果，供后续安全审查、发布和排障对照。

## 已直接修复

- **Relay 队列与已读编号落盘权限**：新增 `server/atomic-file.mjs`，统一使用临时文件 + 原子重命名，临时文件和回退写均使用 `0o600`，失败向上抛出。`server/store.mjs` 与 `server/relay.mjs` 共用该模块；Relay 在持久化边界捕获并记录错误，保留内存队列，不再静默吞掉写入失败。加载 Relay 时会修正已有队列/已读文件权限。
- **外发请求重定向检查**：`scripts/check-hygiene.mjs` 的 `redirectChecks` 覆盖 `electron/sync.ts`、`electron/localServer.ts`、`server/companion.mjs`、`server/companion-mcp.mjs`、`server/service-control.mjs`、`server/mcp.mjs`、`server/bridge.mjs`；受检文件缺失现在直接报错。同步补齐 `electron/sync.ts` 健康检查/配对请求、`server/mcp.mjs` 所有请求和 `server/bridge.mjs` 本地回调的 `redirect: 'error'`。
- **引导提示词入口调整**：不再把这些提示词作为只有测试能调用的死代码，而是附在对应配置旁：
  - 「偏好设置 → 外部助手」增加可展开的「部署、升级与手动接入提示词」，提供部署、升级、PA 接入、Bridge 接入/启动命令和 MCP 配置提示词复制按钮；不自动发送，不包含本机管理员令牌。
  - 「偏好设置 → 浏览器扩展」提供「复制扩展安装提示词」。
  - 「偏好设置 → 外观与基础」在非本机 Guardian 模式下提供折叠的「72 小时密钥接续」，包含挑战生成、接续包校验、确认冷静期、撤回及对应命令/提示词复制。
  - `buildMcpSetupPrompt` 中不存在的 `vigil_get_state` 修正为 `vigil_get_status`。移除不再使用的 `getUrlOrigin`、`buildServerDeployCommands`。
- **版本兼容提示接入界面**：保留并展示服务端/PA Bridge 版本兼容状态。聊天页在服务端或 Bridge 落后时显示摘要条，提供「复制升级指令」与「查看接入配置」；设置页提示词区同时显示摘要与升级指令复制。`createPreviewSnapshot` 改用当前客户端版本和协议能力；客户端所需能力列表从 `server/version.mjs` 的 `VIGIL_CAPABILITIES` 读取，不再手工维护第二份。
- **旧版 handover 格式删除**：移除 Web 与服务端 3 段式 `parseHandoverPackage`、客户端 `generateHandoverPackage` 和 `allowLegacyPreview` 分支；只保留 5 段式 ECDSA 签名校验。测试改用服务端 `createSignedHandoverPackage`，继续覆盖未签名旧包被拒绝。
- **旧 `status.txt` 解析器删除**：移除 `parseStatusTxt` 和 `ParsedStatusSnapshot` 及对应测试。
- **死代码清理**：移除 `server/index.mjs` 的 `sameOrigin`、`server/policy.js` 的 `POLICY_PRESETS`、`store.mjs` 的未使用常量/辅助函数、`electron/securityHelpers.ts` 的 `isLoopbackHttpUrl`、`electron/main.ts` 的 `getTrayQuitPolicy` 重导出、`OnboardingWizard` 未使用的 `onSaveLocalGuardianConfig` prop。保留 `SettingsDrawer` 的同名 prop（真实使用中）。
- **常量单一来源**：新增浏览器安全的 `server/limits.js` 统一 `MAX_CHAT_TEXT_LENGTH` 与 `PROPOSAL_TTL_MS`；`VIGIL_REPO_URL` 只保留在 `server/version.mjs`；客户端从服务端版本模块读取能力列表。
- **Rust watcher 清理**：删除 `native/vigil-win-watcher/src/evidence.rs`、`--guardian-window` 分支及 `Win32_Storage_Xps` 依赖；保留其他模块仍在使用的 GDI/窗口 API。
- **版本号统一**：服务端启动横幅使用 `VIGIL_VERSION`，本地预览使用 `CLIENT_VIGIL_VERSION`，功能演示的 Firefox 版本使用 `import.meta.env.VIGIL_EXTENSION_VERSION`。
- **联网探测回退**：`probeInternetConnectivity` 保持 DNS 优先，DNS 全部失败时并行尝试 `223.5.5.5:53` 与 `1.1.1.1:53` 的 TCP 连接，总预算遵循 `timeoutMs`；新增失败/成功/不触发回退测试。
- **分支整合**：合并 `t3/enhance-dev-desktop-simulation`，并应用 `t3/fix-postpone-date-picker-click` 工作区中的日期选择器样式与 smoke 断言；合并时同步清理开发模拟层中已删除的内置 LLM/Webhook 字段，使预览模拟符合当前本机外部助手模型。

## 产品/兼容决策结果

- **服务端与 Bridge 升级提示**：选择在界面展示，位置为聊天页提示条与设置页提示词区；区分 `server_outdated` / `bridge_outdated` / `both_outdated`，均通过可复制的 Agent 升级指令引导修复。
- **`legacy_unlock` 旧令牌链**：确认不再兼容，整条删除：
  - 移除 `server/index.mjs` 的 `unlock1:` 处理、`/api/admin/signed-unlock` 路由和重置逻辑；
  - 移除 `store.mjs` 的 `applySignedLegacyUnlock`、`issueServerLegacyUnlock`、状态字段与到期/撤销分支；
  - 移除 `server/pa-signer.mjs` 的 `signLegacyUnlock`；
  - 移除 `server/policy.js` 的 `legacyUnlocked` 放行分支；
  - 移除策略输入、快照、桌面同步、远程快照和预览中的 `legacyUnlocked` / `legacyUnlockUntil` / `legacyUnlockToken`；
  - 移除 `revoke1` 的 `legacy` 作用域；
  - 保留 `legacy` 应用共享池与旧配对共享凭证的既有含义，不混淆。
- **联网探测**：选择实现真实直连 IP TCP 回退；仍不发送 HTTP 载荷，超时共享总预算。

## 后续补齐（本轮）

- **RulesView 职责拆分**：`src/components/RulesView.tsx` 保留页面组装与分类导航，状态、派生数据和操作集中到 `src/components/rules/useRulesController.ts`；时间安排、应用分组、网站访问、顶部状态栏及右键菜单/新建应用组弹窗/拖拽浮层分别拆到 `src/components/rules/` 下的独立组件，纯解析与拖拽辅助函数集中到 `rulesModel.ts`。界面结构与交互保持不变。
- **服务端路由表重构**：`server/index.mjs` 的请求处理改为基于 `server/http-router.mjs` 的声明式路由表，公开、管理端、设备端与 Guardian 专用路由分别拆分到 `public-routes.mjs`、`admin-routes.mjs`、`device-routes.mjs`、`guardian-routes.mjs`，通过 `server/route-table.mjs` 统一组装。Guardian 模式允许列表直接来自路由的 `guardianAllowed` 标记，保持默认拒绝。配对限流、CORS/请求体/启动横幅等辅助逻辑移至 `server/pair-limiter.mjs` 与 `server/http-helpers.mjs`。
- **路由/权限契约测试**：新增 `server/route-contract.test.mjs`，覆盖路由表唯一性、Access 分类、Guardian 允许列表白名单、管理端/设备端 401 与 404 分区行为，以及 Guardian 模式下非白名单路由返回 403 的默认拒绝行为。
- **常量单一来源**：`server/crypto.mjs` 中 `revoke1` 注释移除已删除的 `legacy` 作用域，与 `server/policy.js` 的实际校验一致。

## 暂缓事项

- `docs/` 中未涉及的内部重建（如更大范围的 UI 演示截图）不包含在本记录中。
