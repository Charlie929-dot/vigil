# 专注时长与目标关系：统一实时归因与展示设计

## 背景与目标

当前 VIGIL 的专注时长与目标存在五个痛点：
1. **轮中时长易丢失**：归因只在 `App.tsx` 内存 ref 中暂存，仅在倒计时自然结束且满 1 分钟时才写入。中途完成目标后重置/跳过/切换模式/关闭窗口，或定时专注边界情况下，已投入的专注时长容易被丢弃。
2. **双轨数据割裂**：本地 IndexedDB `GoalState` 记录秒级 `totals` 与 `rounds`（含 `goalId` 分段 `credits`），服务端 `sessions` 仅存分钟级纯文本 `taskName`，无 `goalId`，导致目标改名不同步、轮中移出目标仍残留在名称中、回顾页无法按目标聚合。
3. **展示断层**：目标累计投入仅藏在「••• 更多 → 历史」菜单项旁小字，目标列表行、目标历史弹窗和「回顾」页均不可见。
4. **遗留死字段**：`FocusTask.estimatedRounds` 与 `completedRounds` 从未读写展示。

## 方案对比

- **方案 A（仅实时展示，结束落盘）**：运行中只计算展示，结束满 1 分钟才落盘。优点是无碎片记录；缺点是中途完成/终止/关窗仍会丢弃已专注时长，与用户核心诉求冲突。
- **方案 B（已采用）：一套统一计算逻辑，实时计算 + 实时幂等落盘**
  - 为每轮专注分配唯一 `roundId`，UI 实时展示与持久化共用同一套分段归因计算（`computeLiveRound`）。
  - 通过 `roundId` 幂等 upsert 更新 `GoalState.rounds` 与 `GoalState.totals`（仅累加 `nextCredit - prevCredit` 差值），杜绝重复计账。
  - 运行中每 15 秒自动 checkpoint 落盘，并在手动暂停、自动暂停、轮中增删/完成目标、跳过、重置、切换模式、正常结束以及 `pagehide` 时立即落盘。
  - 凡结束/中止时有效专注满 60 秒（且该 `roundId` 尚未上报服务端），同步上报服务端 `/api/focus/complete`（含 `minutes`、`taskName` 与可选 `goalIds`），确保定时专注、提前完成或中止都不丢时长。

## 核心设计

### 1. 统一实时专注账本（`src/engine/focusLedger.ts`）
- 维护活跃轮次状态：`roundId`、`startedAt`、已切段冻结的 `segments: Map<string, number>`、当前段起点 `segmentStart`、当前段归因目标链 `activeIds: string[]`、当前轮次成员快照。
- `computeLiveCredits(ledger, elapsedSeconds)`：纯函数，返回 `{ seconds, ids, credits }`（合并已冻结分段 + 当前运行段 `elapsed - segmentStart` 到 `activeIds`，共享祖先在每段内只计一次）。
- `deriveRoundTaskName(credits, tasks, fallback)`：优先按实际获得 `> 0` 秒投入的目标生成名称（取最新名称），解决移出目标仍残留名称的问题。
- `GoalState.rounds` 条目新增可选字段 `id?: string`（`roundId`）、`inProgress?: boolean`、`updatedAt?: number`。
- `changeTree` 的 `op: 'round'` 支持按 `roundId` 幂等 upsert：若 `rounds` 中已存在同 `roundId`，计算每个 `goalId` 的增量 `delta = Math.max(0, nextSec - prevSec)` 累加到 `s.totals` 并原地更新该条记录；否则新增条目并累加。
- 外部助手查询 `vigil_focus_history` 仅返回已结束轮次（`!r.inProgress`），保持隐私文档与既有契约不变；`vigil_list_goals` 的 `focusSeconds` 直接反映 `s.totals` 最新累计。

### 2. 服务端 `sessions` 关联 `goalIds`
- `FocusSessionRecord` 增加可选 `goalIds?: string[]`（最多 32 个，严格校验 `^[A-Za-z0-9:_-]+$` 且单条长度 `<= GOAL_ID_MAX_LENGTH`）。
- `POST /api/focus/complete`、`SyncEngine.completeFocusRound`、Electron IPC 及 Web/Desktop client 透传可选 `goalIds`（向后兼容旧调用）。
- 隐私模式下仅对 `taskName` 剥离 URL，`goalIds` 为不透明本地 ID，不新增任何用户文本外发。

### 3. 清理遗留字段
- 从 `FocusTask`（`src/types.ts`）及各初始化处移除 `estimatedRounds` 与 `completedRounds`。历史 IndexedDB 中的旧字段自然忽略。

### 4. UI 展示升级
- **目标列表行（`GoalBoard.tsx`）**：有投入或正在本轮专注的目标在行内元信息区显示紧凑时长胶囊（如 `25m` / `1h 10m`，进行中实时更新并高亮如 `专注中 12m`），点击直接打开该目标历史弹窗。
- **目标历史弹窗（`GoalChanges.tsx`）**：顶部新增「专注投入」区块，展示累计投入时长（含本轮实时增量）与该目标关联的最近专注轮次（时间、本目标贡献时长/轮次总时长、备注）。
- **回顾页（`ReviewView.tsx`）**：
  - 新增「目标投入分布」卡片（支持切换 `近 7 天` / `近 28 天` / `累计`，基于本地 `rounds` + `goals` 最新名称聚合，支持自由专注项，已删除目标平滑回退历史名）。
  - 选中某日明细时，优先结合本地 `rounds` 与 `goalIds` 展示每轮关联目标的最新名称与分项时长，旧服务端记录平滑回退。

## 安全与可靠性不变量
- 幂等性：同一 `roundId` 多次实时落盘只累加正差值，服务端上报以 `submittedRoundIds` 去重，确保零重复记账。
- 边界校验：服务端对 `goalIds` 做类型、数量（≤ 32）、字符集与长度校验，非法输入 Fail-Closed 忽略或拒绝。
- 性能：IndexedDB checkpoint 节流 15 秒一次，UI 实时秒级增量在内存中用纯函数叠加展示，不阻塞主线程。
