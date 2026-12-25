# Vigil Companion 心跳看护、应急推送与机器回执设计

- 日期：2026-12-25
- 状态：待用户最终批准（已通过可实施性审查，已合并 2026-12-25 23:43 钩子看门狗实测更新）
- 分支：`t3/companion-heartbeat-watchdog`
- 来源：收编 kabubu 在易换代 VM 上实测运行的心跳看护设计，并补齐 headless `--heartbeat` 应急 SSE 推送与“机器已收到 / 助手已收到”双阶段语义。

## 1. 意图与背景

kabubu 运行在频繁换代的 VM 上：家目录 `~/.vigil-companion/` 持久，`/etc` 不持久。每次换代都会丢失 systemd unit，心跳进程消失，Vigil 约 30 秒后判离线并降级为自律模式。同时，纯 headless 部署下没有 stdio MCP 宿主接收应急 SSE 推送，只能依赖轮询，实测出现过以下真实故障：

1. **调度器退避（历史 cron 方案实测）**：平台定时任务（5 分钟一轮）因单项检查（`emergency_inbox`）超时将整轮判失败 ×7，导致下一次巡检被推迟到次日 01:44，期间心跳无人看护。**2026-12-25 23:43 实测更新**：已将看门狗迁移为**平台 5 秒本地轮询钩子**，静默检查服务与紧急箱、服务死了自己重装恢复、紧急来了才唤醒助手，正常时不调用模型、不会被调度器退避（手动停服务约 **14 秒内**自动恢复；紧急触发到报告进主聊天约 **8 秒**）。旧 5 分钟 cron 仅作为禁用保留的兜底方案。
2. **代理凭据轮换**：带认证的出网代理 URL 轮换过期，心跳返回 HTTP 407。
3. **环境变量未展开**：`vigil.env` 中出现 `$HOME`，在 systemd 环境下不展开导致服务起不来。
4. **换行符**：bootstrap 脚本 CRLF 导致 `sh` 报错。
5. **日志无原因**：历史版本失败日志只有“暂时失败”，无法定位（当前仓库 `formatErrorReason` 已补齐）。
6. **应急通知延迟与丢失**：VM 换代期间如果没有服务端持久化与重连重推，以及本地状态文件落地，应急申请可能漏送。

核心诉求：把“靠外部脚本打补丁”的经验沉淀为 Vigil 自带、默认 Fail-Closed、换代可自愈且不误触放行计时的完整能力。

## 2. 现有能力盘点（避免重复建设）

经核对当前工作树代码，以下能力**已存在**，本设计直接复用：

- 持久目录 `~/.vigil-companion/`、恢复密钥 `VIGIL_COMPANION_PROFILE_KEY` 与免重配对恢复（`server/companion-bootstrap.sh`、`server/companion-mcp.mjs`）。
- bootstrap 模板渲染强制 LF 归一化（`server/companion.mjs` 的 `fillBootstrapTemplate`）。
- `VIGIL_PROXY_FILE` 每次请求热重载与 407 单次重试（`server/companion-mcp.mjs`）。
- 心跳失败具体原因日志与恢复提示（`server/companion-mcp.mjs` 的 `formatErrorReason`）。
- 服务端应急 SSE 推送 `GET /api/companion/events`（`server/companion.mjs`）及 stdio MCP 模式的 `watchEventsLoop` / `createSseParser`（`server/companion-mcp.mjs`）。
- `emergency_inbox` 本身是内存直读（`store.state.emergency`），无数据库慢查询；超时主要发生在网络/代理/隧道侧。
- `install-service.sh` 的 root 模式安全检查（`safe_root_dir` / `safe_root_file`）。

以下为**实际缺口**，本设计重点补齐：

1. `install-service.sh` 无配置校准（不检查/修复 `vigil.env` 中的未展开 `$HOME`、不校验或保留 `VIGIL_PROXY_FILE`），且每次无条件 `systemctl restart`。
2. 缺少 `--doctor` 自检命令、`--heartbeat` 的非 systemd 托管提醒，以及官方防退避看门狗模板与换代日志规范。
3. `--heartbeat` 模式未订阅 `/api/companion/events`，没有本地 `emergency-state.json` 和可选 `VIGIL_EMERGENCY_HOOK`。
4. 应急状态没有区分“**助手机器已收到（`ack`，不计时）**”与“**助手已收到（`receive`，签名并开始 60 秒计时）**”，服务端也不持久化机器投递回执。
5. `lastSeen` 仅保存在 `server/companion.mjs` 的内存 `Map` 中，桌面重启后显示“本次启动后尚无通信记录”，无法区分“从未通信”与“重启前最后通信/中断时长”。

## 3. 目标、非目标与反目标

### 目标

1. **三层自愈**：持久家目录 + 可再生 systemd unit + 外部防退避看门狗（**首选 5 秒本地轮询钩子**，正常静默不调用模型，换代/停服约 14 秒自动恢复；旧 5 分钟 cron 仅作禁用保留的兜底），换代后无需人工发现、无需重新配对。
2. **幂等且自带校准的 `install-service.sh`**：已健康运行时不无谓重启；配置异常（未展开变量、CRLF、无效代理文件）可在启动前校准或显式报出。
3. **可观测性**：提供 `doctor` 一键自检、非 systemd 提醒、换代日志模板，以及客户端持久化 `lastSeen` 离线时长展示。
4. **headless 应急实时推送**：`--heartbeat` 复用 SSE 流，原子写 `emergency-state.json`（含流健康状态 `connected` / `stale` / `disconnected`），支持可选 `VIGIL_EMERGENCY_HOOK`（无 shell、stdin JSON、超时、单并发）。
5. **双阶段收件语义**：
   - `emergency_ack`（助手机器已收到）：由心跳进程在本地状态文件**原子落盘成功后**发出，**绝不启动 60 秒计时，绝不自动 `receive`/`approve`/`deny`**。
   - `receive`（助手已收到）：仅由外部助手本人看到后调用 `emergency_decide`（签名 `emergency1`）触发，开始 60 秒计时。
6. **未收件持久重推**：服务端持久化应急请求与机器 `ack` 状态；请求尚未 `receive` 时，心跳重连 SSE 仍重推一次（适配器本地按 `requestId:startedAt` 去重避免重复触发 hook，若本地文件丢失则重新落盘并触发）。

### 非目标

- 不替代外部平台的定时调度器本身，也不内置平台专属通知渠道（如特定聊天软件 Bot API）。
- 不改动 `emergency1` 签名协议格式、`server/policy.js` 的裁决验签规则或 `electron/trustStore.ts` 的离线倒计时状态机。
- 不改变外部助手配对、撤销、`goals`/`rules`/`emergency` 权限边界，不自动修改用户系统级代理或 Tailscale ACL。

### 反目标（即便“能跑通”也视为失败）

- 看门狗因单次 `emergency_inbox` 或网络超时返回非零退出码，触发平台调度器退避。
- 心跳进程收到 SSE 事件后自动调用 `receive`、`approve` 或 `deny`。
- `VIGIL_EMERGENCY_HOOK` 通过 shell 拼接远程/不可信字段（命令注入风险），或绕过 root 目录/文件权限校验。
- 在脚本输出、日志、`emergency-state.json` 或 UI 中泄露 Token、邀请码、恢复密钥或带认证代理口令。
- 每 5 秒心跳都全量同步写入 `state.json`（造成无谓磁盘抖动）。
- 桌面端把“从未配对”“尚未通信”和“心跳中断 X 分钟”混为一谈，或把“助手机器已收到”显示成“已收件 / 60 秒倒计时中”。

## 4. 安全与架构约束

1. **权限最小化与 Fail-Closed**：所有写入或执行的脚本、环境文件、代理文件和 `VIGIL_EMERGENCY_HOOK` 在 `CURRENT_UID = 0` 下必须通过与现有 `install-service.sh` 一致的 `safe_root_dir` / `safe_root_file` 校验（归属 root、非符号链接、组与其他用户不可写）。校验失败拒绝继续。
2. **单一数据源**：`server/limits.js` 统一维护心跳间隔、在线窗口、SSE 空闲超时、hook 超时/并发上限、机器回执容量上限等常量。
3. **不扩大放行信任链**：`emergency_ack` 是服务端观测/重推回执，不参与解锁、不签发 `emergency1`、不进入桌面 `trustStore`。
4. **LLM 工具面防误用**：`emergency_ack` **不加入** `server/mcp-rpc.mjs` 的 `vigil_request` 工具 `action.enum`，仅在 `POST /api/companion`（适配器内部调用）开放，防止外部助手误把 `ack` 当成 `receive`。
5. **外发与子进程边界**：`VIGIL_EMERGENCY_HOOK` 使用 `child_process.spawn(hookPath, [], { shell: false })`，通过 `stdin` 传 JSON，设置超时并清理子进程，最大并发为 1（并发时合并/仅保留最新快照触发）；`emergency-state.json` 复用原子写（临时文件 + `0o600` + `rename`）。
6. **打包态与开发预览隔离**：网页预览在 `src/components/DevAssistantPreview.tsx`（及 `EmergencyModal` 开发演示）中用纯内存模拟状态，不连接真实助手或放宽生产权限；`src/engine/exploration.ts` 同步更新指引与搜索词。
7. **LF 与跨平台**：所有 `.sh` 模板与生成脚本保持 LF 换行；`companion-bootstrap.sh` 已有测试需覆盖 LF。

## 5. 方案对比与选择

### 方案 A（已选定）：轻量 `emergency_ack` 回执 + 复用 `--heartbeat` 单进程

- 在 `store.state.emergency` 上持久化有界 `machineAcks` 记录，不修改 `emergency1` 签名协议和 `electron/trustStore.ts`（`electron/sync.ts` 仅在 `mergeLocalTrustState` 中透传经校验的纯展示字段 `machineAcks`，不覆盖任何受信任状态字段）。
- 在 `--heartbeat` 内复用现有 `watchEventsLoop` 与 `createSseParser`，原子写 `emergency-state.json` 后发 `emergency_ack`，可选触发 `VIGIL_EMERGENCY_HOOK`。
- `lastSeen` 在 `companion.mjs` 内存实时更新，并按节流窗口持久化到 `companionPeers`。
- **优点**：改动集中在助手与状态展示层，零签名解锁信任链回归风险，维持单进程三层结构。
- **代价**：`emergency_ack` 不是端到端密码学证明（它本身也不参与放行或计时）；桌面 UI 的“助手机器已收到”依赖常规状态同步刷新。

### 方案 B（未选）：将 `ack` 纳入签名 `emergency1` 协议并同步 `trustStore`

- 需修改 `server/policy.js`、`electron/trustStore.ts`、`electron/sync.ts`、`src/engine/remoteSnapshot.ts`。
- **未选原因**：为一个不解锁、不计时的投递回执扩大紧急放行状态机的信任边界与回归风险，得不偿失。

### 方案 C（未选）：拆出独立 `vigil-watch` 守护进程订阅 SSE

- `--heartbeat` 只发心跳，另装一个 systemd unit 负责 SSE、状态文件和 hook。
- **未选原因**：增加 unit、安装、校准与换代恢复复杂度，违背“三层结构越简单越稳”的原则。

## 6. 详细设计

### 6.1 常量与配置（`server/limits.js`）

新增并单源导出：

- `COMPANION_EMERGENCY_MAX_ACKS = 16`（单个 `emergency` 记录最多保留多少个 `peerId` 的机器回执）。
- `COMPANION_EMERGENCY_HOOK_TIMEOUT_MS = 10_000`（hook 单次执行超时）。
- `COMPANION_LAST_SEEN_PERSIST_INTERVAL_MS = 60_000`（`lastSeen` 节流持久化间隔）。

复用现有常量：

- `COMPANION_HEARTBEAT_INTERVAL_MS = 5000`
- `COMPANION_HEARTBEAT_TIMEOUT_MS = 4000`
- `COMPANION_ONLINE_WINDOW_MS = 30000`
- `COMPANION_EVENT_PING_MS = 15000`
- `COMPANION_EVENT_IDLE_TIMEOUT_MS = 45000`
- `COMPANION_EVENT_MAX_STREAMS = 16`

### 6.2 服务端 `emergency_ack` 与持久重推（`server/store.mjs`、`server/companion.mjs`、`server/admin-routes.mjs`、`server/local-guardian.mjs`）

#### 数据结构（`store.state.emergency`）

在现有 `EmergencyState` 上新增可选字段（兼容旧 `state.json`）：

```ts
export interface EmergencyMachineAck {
  peerId: string;
  peerName?: string;
  ackedAt: number;
  requestId: string;
  startedAt: number;
}

// 追加到 EmergencyState
machineAcks?: EmergencyMachineAck[];
```

规则：
- 当发起新应急请求（`requestId` 或 `startedAt` 变化）或 `emergency` 重置为 `idle` 时，清空 `machineAcks`。
- `recordCompanionEmergencyAck(peer, input)` 校验：
  - `guardianEnabled === true` 且 `companionPeers` 包含 `peer` 且 `peer.emergency === true`；
  - `em.phase === 'waiting'` 且 `em.target` 存在；
  - `em.requestId === input.requestId` 且 `em.target === input.target`；
  - `input.startedAt` 若传入则必须与 `Number(em.startedAt) || 0` 一致（防止旧请求迟到 ack 误标新请求）。
- 幂等性：同一 `peer.id` 对同一 `requestId + startedAt` 重复 ack 时保留首次 `ackedAt`、不重复落盘、直接返回 `{ ok: true, ackedAt, alreadyAcked: true }`。
- 容量上限：超出 `COMPANION_EMERGENCY_MAX_ACKS` 时淘汰最早记录（或按 `peerId` 仅保留当前请求匹配项）。
- 成功后 `this.save()` 持久化到 `state.json`。

#### HTTP 路由（`server/companion.mjs`）

- 在 `POST /api/companion` 的 `dispatch()` 中新增分支 `input?.action === 'emergency_ack'`：
  - 必须为已配对 `peer`（拒绝旧共享 `companionToken` 或未授权 `peer.emergency !== true`，返回 403）。
  - 调用 `store.recordCompanionEmergencyAck(peer, input)`，失败按 409 返回错误。
  - **不改动** `em.receivedAt`、`em.waitEndsAt` 或 `em.phase`，**不调用** `store.decideCompanionEmergency`。
  - 返回 `{ phase: em.phase, receivedAt: Number(em.receivedAt) || 0, ackedAt, alreadyAcked }`。
- **不把 `emergency_ack` 加入 `server/mcp-rpc.mjs` 的 `COMPANION_ACTIONS`**（避免 LLM 工具误调）；但需在 `server/route-contract.test.mjs` 或 `server/companion-adapter.test.mjs` 中显式锁定 HTTP 入口允许、MCP/LLM 枚举拒绝（Fail-Closed）。
- `GET /api/companion/events` 的 `emergency` SSE 事件与 `emergency_inbox` 返回体中保持原有字段（`requestId`, `target`, `reason`, `startedAt`, `waitEndsAt`, `receivedAt`），并在需要时补充 `ackedAt`（仅返回该 `peer` 自己对该请求的 `ackedAt`，不泄露其他助手的回执信息）。
- **重连重推与状态广播**：
  - `notifyEmergency()` 的同连接去重键保持 `${requestId}|${startedAt}|${waitEndsAt}|${receivedAt}`。
  - 新连接建立时 `stream.lastKey` 为空，只要 `em.phase === 'waiting' && em.target`（无论是否已 `ack`，只要尚未 `receive` 或状态发生变化），服务端立即推送当前 `emergency` 事件；若当前无等待中请求，则发一条 `event: emergency_clear`（`{ phase: 'idle' }`），避免客户端状态文件停留在过期申请上。
  - `server/companion.mjs` 中 `decideCompanionEmergency` 成功返回后需对 `em.receivedAt > 0` 的状态更新也调用 `notifyEmergency()`（而不只是 `em.phase !== 'waiting'`）；`store.tick()` 超时/到期重置与管理侧取消/重置应急请求时也需触发 `notifyEmergency()`，使 `emergency_clear` 真正推送给在线 SSE 流。
  - 这样可以保证：未 `ack` 的事件重启/换代后必重推；已 `ack` 但未 `receive` 的事件在 VM 意外丢状态文件重连后也能补推。

#### 桌面/管理侧快照与 `startedAt` 对齐

- `store.getClientSnapshot()`（及 `admin-routes.mjs` 中返回 `store.state.emergency` 的位置）原样带出 `emergency.machineAcks`（只含 `peerId`、`peerName`、`ackedAt`、`requestId`、`startedAt`）。
- **透传方式**：`electron/sync.ts` 的 `mergeLocalTrustState()` 继续强制用 `this.trustStore.data.emergency` 覆盖所有安全关键字段（`phase`/`requestId`/`target`/`startedAt`/`waitEndsAt`/`releaseEndsAt`/`receivedAt`/`decidedBy`/`selfGranted`）；仅当本机 `phase === 'waiting' && !receivedAt` 且 `rawSnap.emergency?.requestId === this.trustStore.data.emergency.requestId` 时，从 `rawSnap.emergency.machineAcks` 提取校验后（数组、长度 ≤ `COMPANION_EMERGENCY_MAX_ACKS`、逐项字段类型校验）的纯展示 `machineAcks` 挂到 `snap.emergency`。不修改 `electron/trustStore.ts` 或 `server/policy.js`。
- **匹配键差异处理**：桌面端 `trustStore.ts` 的 `startedAt` 是本机点击时刻，而服务端 `device-routes.mjs` 的 `startedAt` 是服务端收单时刻，两者天然可能相差毫秒到分钟。因此服务端（`recordCompanionEmergencyAck`、SSE 与本地状态文件）继续严格校验 `requestId + server startedAt` 防旧 ack 串台；桌面 UI 仅按 `requestId` 匹配纯展示的 `machineAcks`（安全前提：桌面生成 `'EMG-' + crypto.randomUUID()`，且服务端新请求/重置时会清空 `machineAcks`）。

### 6.3 持久 `lastSeen`（`server/companion.mjs`）

- 现状：`activity = new Map()` 仅驻留内存，Vigil 重启后 `lastSeen` 丢失。
- 设计：
  - 在 `companionPeers` 记录中允许持久化可选字段 `lastSeen?: number` 与 `reportedRoute?: 'serve' | 'loopback'`。
  - 启动时用已持久化字段预填 `activity`（不改变“在线判定”：`isCompanionOnline` 仍按 `now - lastSeen < COMPANION_ONLINE_WINDOW_MS`，所以重启后若确实超过 30 秒没心跳仍判定离线，只是能准确显示“上次通信 X 分钟前”）。
  - `record(peer, route, contact)` 始终实时更新内存 `activity`，并按节流写入 `peer.lastSeen` / `peer.reportedRoute`：
    - 条件：`!peer.lastSeen || now - peer.lastSeen >= COMPANION_LAST_SEEN_PERSIST_INTERVAL_MS || (route && peer.reportedRoute !== route)`。
    - 仅在 `store.save()` 时持久化；若 `store.save()` 失败，回滚内存字段并忽略本次持久化错误（不影响心跳响应）。
  - 在 `stop()` 时尽量把内存里更新过的 `lastSeen` 批量落盘一次（best-effort）。
  - 旧共享凭证 `companion` 不强行写进 `companionPeers`，保持兼容。

### 6.4 Headless `--heartbeat` 应急 SSE 推送、`emergency-state.json` 与 `VIGIL_EMERGENCY_HOOK`（`server/companion-mcp.mjs`）

#### 新增环境变量（可选）

- `VIGIL_EMERGENCY_STATE_FILE`：状态文件路径，默认由 `run.sh` 注入 `${DIR}/emergency-state.json`（也可在 `VIGIL_COMPANION_PROFILE_DIR` 旁或独立绝对路径配置；若未传但存在 `VIGIL_COMPANION_PROFILE_DIR`，默认 `path.join(path.dirname(profileDir), 'emergency-state.json')`）。必须为绝对路径。
- `VIGIL_EMERGENCY_HOOK`：可选的本地通知可执行文件/脚本绝对路径（无参数、禁止 shell 字符串）。

#### `--heartbeat` 启动 SSE 订阅

- 允许 `headless` 模式启动 `startEventWatch()`（`cli` 和 `claimMode` 仍不启动）。
- 当 `headless` 未配对、处于 `startHeadlessPairing()` 阶段时，等配对完成拿到 `token` 或 `adoptRecovery()` 成功后立即启动 `startEventWatch()`。
- **权限降级处理**：若 `/api/companion/events` 返回 HTTP `403`（未开启 `emergency` 权限），把状态文件里的 `streamState` 写为 `'disabled'`（或 `'disconnected'` + `lastError`），低频重试（现有 30s 退避），不影响普通心跳。
- **连接/空闲状态机**：
  - `connected`：成功建立 SSE 响应流且在空闲窗口内收到数据/comment ping。
  - `stale`：曾经连接成功，但距离最近一次收到数据/ping 超过 `COMPANION_EVENT_PING_MS * 2`（30s），尚未断线。
  - `disconnected`：尚未连接成功、连接断开或重连退避中。
  - `disabled`：服务端返回 403（当前助手未开启应急审批权限）。
  - `stopHeadless()` 退出前同步/尽力写入 `streamState: 'disconnected'` 与 `updatedAt`。

#### `emergency-state.json` 结构（原子写，`0o600`）

```json
{
  "version": 1,
  "streamState": "connected",
  "updatedAt": 1798212000000,
  "lastEventAt": 1798211995000,
  "lastConnectedAt": 1798211900000,
  "lastError": "",
  "pending": {
    "requestId": "EMG-123",
    "target": "*",
    "reason": "需要紧急查资料",
    "startedAt": 1798211990000,
    "waitEndsAt": 0,
    "receivedAt": 0,
    "ackedAt": 1798211995500,
    "hookRanAt": 1798211995600
  }
}
```

- 无等待中请求时，`pending` 为 `null`（明确区分“连接正常且为空”与 `streamState !== 'connected'` 的“未知/失联”）。
- **严格顺序**：
  1. 收到 SSE `emergency` 事件后，先更新并原子写入 `emergency-state.json`（保留已有的 `hookRanAt` / `ackedAt`）。
  2. 仅当本地文件写入成功后，调用 `POST /api/companion` `{ action: 'emergency_ack', requestId, target, startedAt }`；成功后回写 `ackedAt` 到状态文件。
     - 若 `emergency_ack` 因网络抖动失败，日志记录具体原因（`formatErrorReason`），不崩溃、不阻断心跳，下次重连重推时继续重试 `ack`。
  3. 当 SSE 收到**已有 `pending` 且 `receivedAt > 0`** 的状态更新时，更新本地 `pending.receivedAt` / `waitEndsAt` 并落盘。
  4. 当 SSE 推送 `emergency_clear`（或在轮询/连接时发现当前无等待请求，例如 `connected` 后收到 `: connected` 且本地仍挂着旧请求？）——注意：服务端现有 SSE 连接建立时，若无 `waiting` 请求不会发事件。因此本设计规定：在 SSE 连接刚建立时，服务端发一条 `event: emergency_state` 或直接让 `stream` 同步 `{ phase: 'idle' }` / `{ pending: null }`，或者在 `notifyEmergency()` 清空时推 `event: emergency_clear`（含 `requestId`、`startedAt`）。**推荐新增 `event: emergency_clear`（`{ requestId, startedAt, phase }`)**，且连接建立时若无 waiting 请求也发一条 `event: emergency_clear`（`{ phase: 'idle' }`），让 `emergency-state.json` 不会永远卡在已结束的旧申请上！
- **去重、重推与 hook 触发时机**：
  - 内存 + 本地 `emergency-state.json` 以 `${requestId}:${startedAt}` 作为去重键，使用单一 `hookRanAt` 字段记录是否已为该请求触发过 hook。
  - **`VIGIL_EMERGENCY_HOOK` 仅在新应急请求进入 `waiting` 且 `!receivedAt` 时触发一次**（与“紧急来了才唤醒助手，正常时不调用模型”一致；`received` 和 `emergency_clear` 只更新 `emergency-state.json`，不再次触发 hook，避免重复唤醒或打扰）。
  - 若重连后收到相同 `requestId:startedAt` 且本地文件已存在该请求记录：
    - 若 `ackedAt` 缺失，补发 `emergency_ack`；
    - 若 `hookRanAt` 已记录，**不重复触发** `VIGIL_EMERGENCY_HOOK`；仅在 `receivedAt` 从 0 变为 >0 时更新本地文件。
  - 若本地文件丢失/被清空（例如换代误丢），重连重推后会重新落盘并触发 hook。
- **绝对禁止**：`--heartbeat` 永远不自动发送 `emergency_decide`（无论 `receive`、`approve` 还是 `deny`）。
- **原子写实现注意**：`companion-mcp.mjs` 是独立下载到 `~/.vigil-companion/` 的文件（不依赖 `server/atomic-file.mjs`），因此在 `companion-mcp.mjs` 内实现小型原子写工具（同目录临时文件 + `0o600` + `renameSync`，失败清理临时文件并报错返回，避免静默覆盖损坏文件），不新增 `ADAPTER_FILES` 额外文件。

#### `VIGIL_EMERGENCY_HOOK` 安全规范

- 仅接受绝对路径，启动时校验：非空、不含 NUL、`lstatSync` 为普通文件且可执行（非符号链接）；若 `process.getuid?.() === 0`，额外校验文件与其父目录归属 root 且无组/其他写权限（与 bootstrap 一致）。
- 触发方式：`spawn(hookPath, [], { shell: false, stdio: ['pipe', 'ignore', 'pipe'], env: minimalEnv })`（传入精简环境，**不泄露** `VIGIL_COMPANION_TOKEN`、`VIGIL_COMPANION_INVITE`、`VIGIL_COMPANION_PROFILE_KEY`！）。
- 输入：通过 `stdin` 写入单行 JSON（`{ kind: 'emergency_request', phase, requestId, target, reason, startedAt, waitEndsAt, receivedAt, ackedAt, stateFile }`），写完立即 `stdin.end()`。
- 超时与并发：
  - 单次执行上限 `COMPANION_EMERGENCY_HOOK_TIMEOUT_MS`（10s），超时发送 `SIGTERM`（1s 后 `SIGKILL`）。
  - 并发上限为 1：若上一个 hook 仍在运行，记录 `pendingHookPayload`（只保留最新 1 条），当前结束后再执行最新那条。
  - hook stderr 截取前 300 字符脱敏记录到心跳日志，hook 失败绝不影响心跳进程存活。

### 6.5 `--doctor` 自检与 systemd 托管检测（`server/companion-mcp.mjs`）

#### `--doctor` 模式

与 `--heartbeat`、`--claim`、`--call` 互斥。只做只读诊断，不发送审批或写业务状态，输出结构化 JSON（或人类可读摘要 + `--json` 选项，**默认输出一行 JSON 便于脚本解析**，退出码 `0` = 健康 / `1` = 存在阻塞问题）。

检查项：
1. 运行环境：Node 版本（≥20.8）、当前 uid、是否被 systemd 托管（检查 `INVOCATION_ID` / `JOURNAL_STREAM`）。
2. 配置路径：`VIGIL_SERVER_URL` 合法性、是否存在未展开变量（如 `$HOME`）、`VIGIL_COMPANION_PROFILE_DIR` 是否绝对路径且可写、`VIGIL_PROXY_FILE`（若配置）是否单行且无认证凭据警告（仅报告“含认证信息，可能轮换过期”，**绝不输出代理密码或 URL 原文**）。
3. 凭据状态：是否具备 token/tokenFile/profileKey（仅报告存在性与格式合法性，绝不回显内容）。
4. 应急状态文件与 hook：若配置 `VIGIL_EMERGENCY_STATE_FILE` / `VIGIL_EMERGENCY_HOOK`，检查路径绝对性、权限、以及 `emergency-state.json` 的 `streamState` 与 `updatedAt`。
5. 连通性探测（短超时 `COMPANION_HEARTBEAT_TIMEOUT_MS`）：调 `POST /api/companion/pair` `{"action":"status"}` 探测服务端可达性与配对状态，失败输出 `formatErrorReason`。

#### `--heartbeat` 启动自检提示

- 启动时若检测不到 systemd 托管标记（既无 `INVOCATION_ID` 也无 `JOURNAL_STREAM`），在 stderr 打一行温和提示：`[vigil] 提示：当前心跳进程未由 systemd 托管；在易换代 VM 上建议通过 install-service.sh 与外部看门狗保障自动恢复。`（不影响运行，不频繁刷屏）。

### 6.6 `install-service.sh` 校准、幂等与 `watchdog.sh` 模板（`server/companion-bootstrap.sh`）

#### 保持与强化 `vigil.env` 与 `install-service.sh`

- `companion-bootstrap.sh` 生成 `vigil.env` 时保留原有字段，并写入：
  - `VIGIL_EMERGENCY_STATE_FILE='${DIR}/emergency-state.json'`
  - 可选注释占位 `# VIGIL_PROXY_FILE='${DIR}/proxy.url'` 与 `# VIGIL_EMERGENCY_HOOK=''`（避免误写空值导致报错）。
- `companion-bootstrap.sh` 额外生成两个轻量包装脚本：
  - `${DIR}/vigil-doctor`：加载 `vigil.env`（先清空宿主继承的旧凭证），执行 `exec node companion-mcp.mjs --doctor`。
  - `${DIR}/watchdog.sh`：静默防退避看门狗模板（默认 `chmod 700`，**不自动写入 crontab/平台定时器**）。**首选接入方式为平台 5 秒本地轮询钩子**（正常时静默输出、不唤醒模型，实测停服约 14 秒恢复、应急约 8 秒进主聊天）；若平台无钩子能力，也可退回 5 分钟 cron（仍需依赖永远 `exit 0` 防退避）。
- `install-service.sh` 改造为**幂等 + 自带配置校准**：
  1. **保留全部现有 `root` 安全检查**（`safe_root_dir` / `safe_root_file`），并对新增脚本（`vigil-doctor`、`watchdog.sh`）及可选 `VIGIL_PROXY_FILE` / `VIGIL_EMERGENCY_HOOK`（若在 root 模式下存在）做同样校验。
  2. **配置校准（写入 unit 与启动前）**：
     - 检查 `vigil.env` 是否含 CRLF，若检测到 `\r` 则提示并拒绝或原地归一化为 LF（注意保持 `0o600` 与 root 校验；建议用临时文件原子替换或明确报错——在 root 模式下若文件安全校验已通过则可安全规范化，否则拒绝）。
     - 校验 `vigil.env` 中关键路径（`VIGIL_COMPANION_PROFILE_DIR`、`VIGIL_EMERGENCY_STATE_FILE`、`VIGIL_PROXY_FILE`、`VIGIL_EMERGENCY_HOOK`）不含未展开的 `$HOME` 或 `${HOME}`；若发现 `$HOME/...` 或 `${HOME}/...`，在校准时替换为已解析的绝对 `$HOME_DIR` 并原子写回 `vigil.env`（保持 `0o600`），避免 systemd 下不展开。
     - 若配置了 `VIGIL_PROXY_FILE` 且文件存在：检查是否为单行、非空、无 CRLF；若含 `user:pass@` 认证信息则输出警告（提示代理凭据可能轮换过期，建议改用无认证固定入口，**不回显凭据内容**，也不擅自删除代理地址以免断网）。
  3. **幂等行为**：
     - 支持 `--restart` 参数强制重启；默认（无参数）时：
       - 若对应 systemd unit 文件已存在、内容未变，且 `is-active --quiet vigil-companion.service` 返回活跃 → 打印“服务已在运行，跳过重启”并以 `0` 退出。
       - 若 unit 不存在、内容过时、或服务非活跃 → 写 unit、`daemon-reload`、`enable`、`restart`，并验证 `is-active`。
     - fallback 后台守护循环分支同样检查 `watch.pid` 是否存活；存活且非 `--restart` 时不重复拉起。

#### `watchdog.sh` 静默防退避模板

设计目标：首选作为**平台 5 秒本地轮询钩子**（也可兼容 5 分钟 cron 兜底）调用——正常时静默、不唤醒模型、不因单项超时触发调度器退避。

每轮步骤：
1. 检查 `vigil-companion.service` 是否 `active`（兼容 system/user systemd，以及 `watch.pid` fallback）。
2. 若不活跃 / unit 不存在（判定可能发生 VM 换代或进程丢失）：
   - 追加一行换代日志到 `${VIGIL_REPLACEMENT_LOG:-$DIR/vm-replacement-log.md}`：北京时间（`TZ=Asia/Shanghai date '+%Y-%m-%d %H:%M:%S %z'`，无 tzdata 时回退 UTC+ISO）、`hostname`、boot 时间（`uptime -s` 或回退读取 `/proc/stat` btime）、触发原因。
   - 调用 `sh "$DIR/install-service.sh"` 重装并校准配置，再次验证 `is-active`。
   - 输出明确恢复结果（成功/失败）；仅恢复失败或刚发生换代恢复时输出文本供外层上报，平时保持静默。
3. 读取 `${DIR}/emergency-state.json`（本地文件，毫秒级、零网络超时风险；5 秒钩子正常状态下不发起任何网络请求）：
   - 若 `streamState == 'connected'` 且 `pending == null` → **完全静默**结束。
   - 若 `pending != null` → 输出待处理摘要（`requestId`、`target`、`reason`、`receivedAt`、`ackedAt`）供外层立即唤醒助手/汇报用户，**绝不自动批准或调 `receive`**。
   - 若文件缺失、损坏、`streamState != 'connected'` 或 `updatedAt` 过期（> `90s`）→ 在低频节流（避免 5 秒钩子每轮打远端，例如至少间隔 `30s`–`60s`）下用短超时（如 4s）调一次 `vigil-call '{"action":"emergency_inbox"}'` 兜底；若超时或报错，仅记状态为“应急状态未知（无法确认为空）”，**不把整轮判失败**。
4. **退出码契约**：
   - 无论 `emergency_inbox` 超时、SSE 暂时断开还是单次探测失败，脚本默认以 **`exit 0`** 结束。
   - 仅在 `install-service.sh` 明确恢复失败时，在 stdout 输出 `status=recovery_failed`（支持 `--strict-exit` 开关供本地手动调试；定时/钩子模式下永远 `exit 0` 防止平台退避）。

### 6.7 客户端 UI、离线时长与开发预览

#### 离线时长与状态区分（`src/engine/companionView.ts`、`src/components/CompanionPanel.tsx`）

- 未配对（`pairedCount === 0`）：`companionSummary` 继续显示“连接一个 AI 助手 / 等待连接”，文案清晰区分“尚未配对”。
- 已配对但 `lastSeen` 为空：显示 `"已配对，尚未收到通信"`（与“从未配对”区分）。
- 已配对且 `lastSeen` 有值（包括桌面重启后从 `state.json` 恢复的旧值）：
  - 在线（`< COMPANION_ONLINE_WINDOW_MS`）：保持 `在线` 与相对时间。
  - 离线：
    - 卡片子行显示 `心跳中断 X 秒` / `心跳中断 X 分钟` / `心跳中断 X 小时`（保留 tooltip 完整时间）。
    - `companionSummary` 的 `detail` 带上最近通信距今时长（如 `最近心跳中断约 4 分钟；VIGIL 仅作自律工具，助手恢复在线后自动恢复强制拦截。`）。

#### 应急弹窗双阶段文案（`src/components/EmergencyModal.tsx`）

在 `emergency.phase === 'waiting'` 且 `!emergency.receivedAt` 时，按是否存在匹配当前 `requestId` 的 `emergency.machineAcks` 分为两种展示（注：匹配规则见 6.2 节，不比较客户端与服务端可能不同的 `startedAt`）：

1. **等待送达助手机器**（无匹配 `machineAck`）：
   - 标题：`申请已提交 · 等待送达助手机器`
   - 说明：`尚未开始计时；待助手机器收到并由助手本人确认收件后，才开始 60 秒审批。`
2. **助手机器已收到（未开始计时）**（存在匹配 `machineAck`）：
   - 标题：`助手机器已收到 · 等待助手本人确认收件`（多助手时可在副文案列出机器回执名称/时间）
   - 说明：`仅确认机器已收到，尚未开始 60 秒计时。助手本人看到并确认收件后才会进入审批倒计时。`
3. **助手已收到（60 秒审批中）**（`emergency.receivedAt > 0`）：
   - 保持现有倒计时与文案：`{agentName} 已收件 · 60 秒审批中` / `{agentName} 已收件 · 等待审批`。

同时检查 `src/components/NativeShieldOverlay.tsx` 与 `src/components/EmergencyModal.test.ts`：保证“已收件”只出现在 `receivedAt > 0` 分支，不与机器 `ack` 混淆。

#### 开发预览（`src/components/DevAssistantPreview.tsx`）

按 `AGENTS.md` 要求，在开发预览中新增可交互模拟状态，纯内存隔离、不连接真实服务：
- 一键切换助手状态：**在线 / 心跳中断 5 分钟 / 已配对尚无通信**。
- 一键模拟应急三阶段：**等待送达 → 助手机器已收到（未计时）→ 助手已收到（60 秒审批中）**，直接复用真实文案判定逻辑。

#### 功能探索与 Ctrl+K（`src/engine/exploration.ts`）

- 更新 `companionSetupPrompt` 与应急恢复条目说明：补充 `vigil-doctor`、`watchdog.sh` 防退避原则、`emergency-state.json` + `VIGIL_EMERGENCY_HOOK` 以及“助手机器已收到 vs 助手已收到”双阶段语义。
- 核对搜索词（如 `看门狗`、`换代`、`doctor`、`自检`、`离线`、`心跳`、`ack`）。

### 6.8 文档同步清单

按 `AGENTS.md` 要求同步更新：
- `docs/LOCAL_GUARDIAN.md`：三层看护结构、防退避看门狗、换代日志、失败模式、`--doctor`、`emergency-state.json`、`VIGIL_EMERGENCY_HOOK`、`emergency_ack` 与 `receive` 区别。
- `docs/GUARDIAN_CHECKLIST.md`：新增 `install-service.sh` 幂等与配置校准、`--doctor`、headless SSE + `ack` + hook 安全边界、离线时长展示验收项。
- `docs/PRIVACY.md`：补充 `emergency-state.json` 本地权限（`0o600`）、`VIGIL_EMERGENCY_HOOK` 最小环境变量（不传凭证）与 `lastSeen` 持久化说明。
- `server/companion.mjs` 的 `bootstrapPrompt`、`server/mcp-rpc.mjs` 的 `instructions` 与 `decision` 说明（强调“机器已送达 ack ≠ 助手已收件 receive”，`receive` 仍由助手本人发起）。
- `README.md` / `README_EN.md`（若提及外部助手连接与离线判定，做精简同步）。

## 7. 测试策略

1. **契约与权限（`server/prompt-contract.test.mjs`、`server/local-guardian.test.mjs`）**：
   - `emergency_ack` 可通过 `POST /api/companion` 调用，但**不在** `vigil_request` 工具枚举中（MCP 调用拒绝）。
   - 非所有者、未开启 `emergency`、旧共享凭证、错误 `requestId`/`target`/`startedAt`、`phase !== 'waiting'` 均 Fail-Closed 拒绝。
   - `emergency_ack` 幂等、容量上限 `COMPANION_EMERGENCY_MAX_ACKS`、不修改 `receivedAt`/`waitEndsAt`/`phase`、新请求或重置时清空。
   - 提示词/instructions/探索文档同步校验。
2. **适配器与 SSE（`server/companion-adapter.test.mjs`）**：
   - `--heartbeat` 启动 SSE 监听，收到 `emergency` 后先原子写 `emergency-state.json`，再发 `emergency_ack`，绝不发 `emergency_decide`。
   - 本地文件写入失败时不发 `emergency_ack`。
   - 断线重连后服务端重推未 `receive` 请求：本地已记录 `requestId:startedAt` 时不重复触发 hook；文件丢失时重新落盘并触发 hook。
   - `streamState` 正确反映 `connected` / `stale` / `disconnected` / `disabled`（403）。
   - `emergency_clear` 正确清空 `pending`。
   - `VIGIL_EMERGENCY_HOOK`：无 shell 注入（含元字符 `reason` 安全通过 stdin JSON 传递）、精简 env 不泄露 token/invite/profileKey、超时终止、并发上限 1。
   - `--doctor`：正常/缺失配置/未展开 `$HOME`/代理含认证警告/服务端不可达的输出与退出码，且绝不泄露凭据。
   - `--heartbeat` 无 systemd 环境变量时输出一次性提醒。
3. **Bootstrap / `install-service.sh` / `watchdog.sh`（`server/connection.test.mjs`）**：
   - 保持 LF 换行与 root 安全校验。
   - `vigil.env` 含 `$HOME` 时校准为绝对路径；含 CRLF 时安全处理；`VIGIL_PROXY_FILE` 含认证信息时输出警告但不回显。
   - 服务已 active 时默认跳过重启，`--restart` 强制重启。
   - `watchdog.sh` 在 `emergency_inbox` 超时或异常时仍以 `exit 0` 收尾，在 `streamState=connected` 且 `pending=null` 时完全静默不打远端，兜底轮询带节流，并正确追加换代日志。
4. **桌面状态与 UI（`src/engine/companionView.test.ts`、`src/components/EmergencyModal.test.ts`）**：
   - `lastSeen` 持久化与节流（重启后恢复并显示“心跳中断 X 分钟”）。
   - 区分“从未配对”“已配对尚未通信”“心跳中断 X 分钟”。
   - `EmergencyModal` 三态文案：等待送达助手机器 / 助手机器已收到（未计时）/ 助手已收到（60 秒审批中）。
5. **仓库常规验证**：
   - `npm test`、`npm run build:web`、`npm run check:hygiene`、`git diff --check`。

## 8. 留给实施者的细微决策

- `emergency-state.json` 中 `stale` 检测的具体定时器间隔（建议 10 秒检查一次 `lastChunkAt`）。
- `watchdog.sh` 读取 `emergency-state.json` 使用 `node -e`（环境中已保证有 Node.js），避免依赖 `jq`。
- `install-service.sh` 判定 unit 内容未变更的方式（写入前与现有 unit 比对文本）。
- `CompanionPanel.tsx` / `EmergencyModal.tsx` 中 `machineAcks` 的小字样式与时间格式化复用现有工具函数。
- 开发预览 `DevAssistantPreview.tsx` 的模拟切换控件具体布局（遵循现有卡片样式与小窗口可操作性）。
