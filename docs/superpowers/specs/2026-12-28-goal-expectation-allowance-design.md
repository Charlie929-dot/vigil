# 目标预期复用临时放行逻辑 — 设计

日期：2026-12-28
状态：待批准
分支：`t3/unify-task-allowance-rules`

## 意图与原因

目标上的「预期应用/网站」原本只用于专注计时校验（离开预期约 15 秒自动暂停），与守护规则的放行判定完全无关；其中「预期应用组」还要求直接引用「守护规则 → 应用分组」，整组会带入与当前任务无关的成员，且全局规则的分组时段/额度并不作用于预期。用户希望：

- 每个目标直接列出它需要的预期应用和预期网站（可以多个），不再引用规则应用组。
- 目标只处理「预期」：预期同时就是附带放行（在全局规则之上额外放行）和专注范围；专注计时在全局规则允许或预期放行的应用/网站上继续，只在被有效策略拦截时连续偏离约 15 秒暂停。
- 放行复用助手「临时放行」的签发、校验、审计、撤销与规则判定逻辑（助手侧的放行 API 保持独立）。
- 维持现有权限：预期只由有权限的助手写入，用户在目标里只读。

## 目标 / 非目标 / 反目标

### 目标

- 保留 `FocusTask.expectedApps`（进程名，最多 16 个）与 `expectedDomains`（域名，最多 16 个、每个最长 253 字符），删除 `expectedAppGroupId` 及规则组引用、校验、目录和入口。
- 目标预期集合 = 目标上的全部预期应用与预期网站；助手通过现有目标写入动作设置、替换或清空预期时，服务端复用临时放行的签名通道，为该目标的这份预期集合签发/更新/撤销一份内部签名凭据（无分钟数、不新增用户可见的许可概念或助手动作）；目标字段仍是预期的唯一配置来源和界面/计时依据。
- 桌面主进程只认验签通过的内部凭据（其 `goalId` 与内容对应目标当前预期）；仅当绑定目标属于当前专注轮次且本轮计时器处于运行或自动暂停状态时，预期附带的放行生效。
- 生效的预期放行与普通临时放行共用同一判定层与优先级：在宵禁之后生效，可放行规则内或规则外的有效应用/网站，不突破宵禁，不扩大浏览器本体/系统保护进程/本机地址/助手联络域名的既有例外。
- 保留约 15 秒偏离自动暂停：专注范围按「当前有效策略判定为允许（`ALLOW`）」计算（全局规则允许的项与目标预期放行的项都算在范围内），只有被全局规则拦截且没有有效预期放行的项连续偏离约 15 秒才暂停；没有有效预期时沿用现有不校验行为。
- 同步更新助手目录/提示词/契约、桌面主进程、浏览器桥、开发预览、功能探索、Ctrl+K、文档与测试。

### 非目标

- 不把预期改存为服务端放行记录，不新增助手独立动作，不改变临时放行的分钟数语义和 `submit`/`revoke_grant` 的既有契约。
- 不自动把旧 `expectedAppGroupId` 展开或迁移为预期应用；不把升级前已有的预期字段自动视为已授权放行。
- 不改变守护规则的额度、时段、宵禁、应急、分组预算或浏览器扩展的其它判定优先级。
- 不新增前台采集、逐应用/逐网站明细、截图或持久化统计；不改变三种计时模式、锁屏/休眠自动暂停和完成规则。
- 不新增签名密钥体系；内部签名凭据复用现有守护身份（与 `temp1:` 相同的公钥/私钥和验签方式）。

### 反目标

- 只修改本机目标数据或渲染进程就能放行任意应用/网站。
- 预期列表之外的应用/网站被错误放行，或宵禁、受保护进程、浏览器进程封锁被预期绕过。
- 预期超限、凭据缺失/验签失败、无已验证快照时仍部分放行。
- 破坏既有助手动作的请求指纹、回执、权限、所有权和版本冲突行为。

## 现状与约束

- **现有预期链路**：`src/engine/focusExpectation.ts` 的 `resolveExpectation` 从 `policy.appGroups` 展开 `expectedAppGroupId` 成员，合并 `expectedApps`/`expectedDomains`，供 `App.tsx` 注册到 `electron/focusMonitor.ts` 做 15 秒偏离判定；`GoalExpectationDetails.tsx`/`GoalBoard.tsx`/`GoalChanges.tsx`/`focusStatus.ts` 展示摘要与状态；`goals.ts` 拒绝本地修改预期（仅授权助手可写）。相关提交：`2135488`、`6449ed3`、`23bea68`、`abe9a56`。
- **助手目标写入现状**：助手经配对凭证调用服务端（HTTP/MCP/stdio），服务端校验身份、目标范围与字段后，把请求作为 `assistantRequest` 经 `manage({action:'list', includeGoals:true, assistantProtocol:1})` 交给桌面；渲染进程在 `useAssistantDelivery`/`applyGoalBatch` 中于 IndexedDB 执行并回执 `assistant_finish`。助手请求是服务端鉴权的，不是逐条携带助手签名的；桌面主进程不读取目标数据。
- **临时放行现状**：`server/local-guardian.mjs` 的 `submit`/`revoke_grant` → `server/store.mjs` 的 `#issueTemp`/`signTempGrant`（`server/crypto.mjs`，令牌 `temp1:`）→ `state.tempGrants`、`guardianRequests` 台账与审计；快照 `tempGrants` 在桌面主进程 `electron/sync.ts`/`trustStore.ts` 和渲染进程 `src/engine/remoteSnapshot.ts` 用权威公钥验签；`server/policy.js` 的普通临时放行在宵禁之后、`blockedApps`/黑名单/白名单/应用组/共享额度之前生效；`electron/browserBridge.ts` 把有效域名并入 `tempAllow` 下发扩展；`revoke1`（`id:` 范围）可提前收回。
- **目标投影**：`goalProjection.ts` 生成 `goal_versions` 行，`server/goal-inbox.mjs` 的 `syncGoalVersions` 校验保存 90 秒；`fitGoalVersionPayload` 在超 `GOAL_VERSIONS_MAX_BYTES` 时先省略预期字段并标 `expectationsComplete: false`。
- **约束**：`server/policy.js`、`electron/browserBridge.ts`、`extension/policy.js` 任一端的优先级或规则字段改动必须同步核对三端；`server/limits.js` 是上限常量的单一来源；用户可写目录（含本机 IndexedDB 目标数据）不可作为放行权限依据；桌面主进程与扩展的判定必须 Fail-Closed。

## 方案取舍

### 方案一：目标字段留作预期，服务端在助手写入时为完整预期集合签发内部签名凭据（已选）

预期的概念、字段、助手目标写入方式都不变：目标预期可以包含多个预期应用和多个预期网站，预期本身就是附带放行和专注范围。服务端在助手写入预期的成功回执上，用临时放行同一套签名通道为该目标的当前完整预期集合（apps + domains）签发一份内部签名凭据，随快照下发。主进程只按验签凭据决定放行，按本轮目标 ID 激活。计时、自动暂停与用户界面继续以目标字段和同一套有效策略判定为准。

- 符合「预期是针对目标的，放行复用助手单独 API 的既有逻辑」。
- 主进程不信任渲染进程传来的预期内容，只信验签凭据；保持 Fail-Closed。
- 不新增策略优先级：预期放行并入普通临时放行的判定通道与 `tempAllow`。
- 代价：要扩展 `temp1:` 之外的目标凭据令牌/快照字段/验签/撤销/审计，并处理助手请求完成后的签发时机。

### 方案二：主进程直接信任渲染进程注册的本轮预期作为放行例外（未选）

改动最小，但本机目标数据或渲染进程被改即可临时放行任意目标，弱化「改规则需助手授权」的边界，违反 Fail-Closed 约束。

### 方案三：把预期整体迁成服务端无分钟放行记录，目标不再保存字段（未选）

单一数据源更彻底，但改变「预期是目标字段」的概念、界面与助手写入模型，且需要额外处理目标创建时 ID 尚未生成的问题，改动远大于收益。

### 规则组选择的取消

`expectedAppGroupId` 与 `expectationGroups` 整组引用从 schema/校验/解析/界面/目录/探索/文档中删除：整组带入无关成员，且全局分组的时段/额度本就不参与预期，反而让用户误以为全局规则在预期里生效。预期的放行效果由内部凭据在全局规则之上生效，全局规则仍是基础。

## 行为决策

### 1. 目标字段、校验与迁移

- `FocusTask` 保留可选 `expectedApps?: string[]`、`expectedDomains?: string[]`；`server/limits.js` 保留 `GOAL_EXPECTED_MAX_APPS = 16`、`GOAL_EXPECTED_MAX_DOMAINS = 16`、`GOAL_EXPECTED_DOMAIN_MAX_LENGTH = 253`，移除 `GOAL_EXPECTED_APP_GROUP_MAX_LENGTH`。
- 删除 `expectedAppGroupId`：`server/goal-expectation.js` 删除 `cleanExpectedAppGroupId`/`expectationGroups`；`server/assistant-catalog.mjs` 的 `mutable` 删除该字段；`assistantMutations.ts` 的 `editable`/`parsePatch` 删除；`goalTree.ts`、`goals.ts`、`goalProjection.ts`、`goal-inbox.mjs`、`companion.mjs`（`checkGroup`）、`assistantQuery.ts`/`assistantMutations`、`list_goals` 的 `expectedAppGroups` 目录、`App.tsx` 的 `expectationPatch`、开发模拟与测试同步删除。
- 预期仍只有有权限的助手能写：沿用现有目标范围校验、所有权、`baseRevision` 冲突、请求编号幂等指纹与回执；本地 `goals.ts` 继续以「仅授权助手可修改预期」拒绝本地编辑。预计 `vigil_update_goal`/`vigil_create_goal`（含 batch）的合法请求指纹不变；携带 `expectedAppGroupId` 的新请求整批返回 400 迁移提示（如「预期应用组已停用，请改用 expectedApps 或 expectedDomains」），不静默忽略。
- 旧数据：不自动改写本机目标或历史版本；`expectedAppGroupId` 不再解析，详情里若仍存在则显示「旧版预期应用组已停用，请让助手重新设置预期应用或预期网站」；旧 `expectedApps`/`expectedDomains` 继续用于界面、启用专注范围判定与摘要，但没有附带放行，**不会自动获得放行凭据**，需助手重新写入触发签发后才放行。

### 2. 预期附带的内部签名凭据

- 概念上只有「预期」：目标上的 `expectedApps`（≤16）与 `expectedDomains`（≤16）一起构成该目标当前完整的预期集合（可以同时有多个应用和多个网站），预期同时就是附带放行和专注范围。「凭据/许可」只是服务端为让桌面主进程校验而签发的内部机制，不新增用户可见概念、界面状态或助手动作。
- 服务端状态新增（建议 `state.goalExpectationCredentials`），每个目标至多一份：
  `{ id, goalId, apps: string[], domains: string[], peerId, issuedAt, token, signature }`。
  `apps`/`domains` 分别为该目标当前规范化、去重、排序后的完整预期列表；两者都为空即撤销该目标凭据。`id` 满足现有撤销编号字符集（如 `[a-z0-9]{4,32}`）。
- 签名令牌复用临时放行的密钥与验签方式，新前缀（如 `goal1:`），无到期字段，载荷包含 `goalId`、`apps`、`domains`。目标 ID 可包含 `:`，令牌编码必须无歧义（例如 base64url 编码的 JSON 载荷 + 签名，或独立分隔符），并校验 `goalId` 允许字符与长度及目标数量。`server/crypto.mjs` 增加签发/验签函数，`server/policy.js` 增加解码函数，桌面与渲染进程按 `verifyTempGrantToken`/`verifyTempGrantWeb` 同方式用权威公钥验签（长度上限见下）。
- **签发时机**：只在已鉴权的助手目标写入成功后。服务端掌握助手请求内容与结果：
  - `vigil_update_goal`（含 batch）：目标 ID 与 `patch.expectedApps`/`patch.expectedDomains` 来自助手请求；省略字段保持该目标该类现有预期，传 `null` 清空，数组整体替换；由两类结果合成该目标完整预期集合后签一份凭据。
  - `vigil_create_goal`：新建条目的预期来自请求；用桌面 `assistant_finish` 回执返回的新建目标 ID 绑定。回执需能对应到带预期的目标（包括子步骤）；若实现选择不在创建回执里返回子步骤 ID，则子步骤的凭据在其后 `vigil_update_goal` 时签发（预期字段本身仍立即写入并参与计时与专注范围）。
  - 服务端维护自己的「每个目标当前已签发预期集合」用于计算完整替换，不依赖本机上报的目标内容。
  - 签发/更新（替换时撤销旧凭据并签新凭据）/撤销均写审计记录（如「目标预期放行已签发/更新/撤销」），复用临时放行的台账风格与有界记录。
  - 服务端无签名权、助手未授权/撤权、目标不在助手范围或校验失败时不签发（Fail-Closed）。
  - **入队前预检**：在 `enqueue` 前判断签名权可用，并按请求中带预期的目标数预估是否超出凭据总量上限；确定会超限或无法签名时整批拒绝（如 429/503 及明确错误码），不把请求下发桌面，避免「字段已写入但没有凭据」。签发在成功回执点与回执记录一并完成；只有极端中断导致字段已写入而凭据未签时才会出现未授权预期，界面按未授权标注（见界面节），不放行。
- **存储与边界**：`goalExpectationCredentials` 持久化到服务端状态；`server/limits.js` 新增共享上限：单份令牌字符上限 `GOAL_ALLOWANCE_TOKEN_MAX_LENGTH = 12288`（16 个 253 字符域名 + 16 个应用名加前缀/编码/签名仍在限内；`GOAL_EXPECTED_MAX_APPS`/`GOAL_EXPECTED_MAX_DOMAINS` 仍为 16/目标）、凭据条数 `GOAL_ALLOWANCE_MAX_GRANTS = 256`、总 target 数 `GOAL_ALLOWANCE_MAX_TARGETS = 2048`（最坏约 0.6 MiB 文本 + 签名，在现有快照/帧上限内）。文档、schema 与契约测试引用这些常量。快照包含 `goalExpectationCredentials`；渲染进程与主进程接收快照时逐条验签，验签失败、字段非法、超限一律丢弃；不认识的版本令牌拒绝。
- **撤销与回收**：
  - 目标预期被替换或清空时，撤销旧凭据（`revoke1` 的 `id:` 范围或等价服务端操作），旧凭据立即从快照消失、桌面移除。
  - 助手配对被撤销/解绑/其目标授权收回时，撤销该 `peerId` 签发且仍有效的目标凭据；`revoke all`（含重置、守卫切换）清空全部目标凭据。
  - 撤销记录沿用现有有界撤销集合；服务端重启后从状态恢复凭据与撤销状态（不恢复已撤销项）。
  - 助手侧的撤销入口仍是改写/清空预期（`vigil_update_goal` 传 `null`/空数组）；不新增助手动作。若 `revoke_grant` 收到目标凭据 ID，可按既有 `id:` 范围路径收回（可选实现），但不要求新增动作或文档承诺。

### 3. 生效条件与放行判定

- **激活窗口**：沿用本轮预期的注册时机——`focusing && 本轮存在有效预期 && (计时器运行中 || 自动暂停中)`；休息、未专注、手动暂停、重置、跳过、结束本轮、离开专注时注销。注册/注销与成员变化由 `App.tsx` 现有 effect 驱动。
- **本轮成员上报**：`setFocusExpectation` 的负载在 `{ processes, domains }` 基础上增加本轮成员目标 ID 列表 `goalIds`（有界、去重、字符/长度校验；现有 `sanitizeFocusExpectation` 同步扩展）。主进程只在本次注册有效期间保留 `goalIds`，注销即清空；`processes`/`domains` 仅用于计时提示与启用判断，不作为放行或范围判定依据。
- **主进程解析**：主进程从已验签快照的 `goalExpectationCredentials` 中筛出 `goalId ∈ goalIds` 的凭据，按其 `apps`/`domains` 合并并校验本轮并集上限（进程 ≤ 300、域名 ≤ 64，沿用 `FOCUS_EXPECTED_MAX_PROCESSES`/`FOCUS_EXPECTED_MAX_DOMAINS`）：
  - 生效集合始终是「最新已验签快照的凭据 ∩ 当前注册的 `goalIds`」，在快照更新（含撤销/替换/撤权/解绑/`revoke all`）或本轮注册变化时立即重算；不在注册时冻结。安全相关撤销随快照到达立即生效，即使该轮次仍在进行。
  - 超限或任一凭据非法时，本轮不放行任何目标预期（与自动暂停的上限熔断一致，Fail-Closed）。
  - 浏览器进程出现在 `apps` 时忽略（浏览器只按域名）；受保护系统进程/本机地址等按临时放行相同资格过滤。
  - 离线/重启沿用与临时放行相同的持久化语义：已验签的凭据保存在 `trustStore`，没有额外 TTL，直到被快照更新/撤销移除；守卫离线时已有的纯自律降级逻辑照常，此时不执行强制拦截。
- **放行判定复用**：把生效的 `apps`/`domains` 作为与普通临时放行同层的许可进入 `evaluatePolicy`（不设置 `bypassCurfew`）：
  - 应用：在宵禁判定之后、`blockedApps`/黑名单/白名单/应用组时段与额度/共享池之前生效（与 `server/policy.js` 现有普通 temp grant 的 `app` 分支一致）；不改变 `allowed`/收尾宽限等其它分支。
  - 网站：与临时放行域名同分支生效（命中 `blockedDomains` 时也可放行，受浏览器 `blockedApps` 约束时与临时放行域名一致）；会话/域名匹配仍用 `domainMatches`（含子域名）。
  - 宵禁、应急全局放行、`assistantDomains`、`allowedDomains`、宽限与配额逻辑保持既有优先顺序；出站/扩展侧的三端优先级不新增字段。
- **浏览器桥与扩展**：`electron/browserBridge.ts` 的 `effectiveTempDomains`/`tempAllow` 在现有 `activeTempDomains(snap.tempGrants)` 之外并入当前激活的预期域名（同样在 `curfewHit` 时不含、在浏览器本体被 `blockedApps` 锁定时按现有逻辑处理）；扩展 `extension/policy.js` 的 `tempAllow` 优先级与规则不变。主进程需在聚焦注册变化/注销时刷新下发给扩展的策略（沿用现有同步/推送机制）。
- **桌面应用拦截**：`electron/enforcer.ts`、`electron/policyEval.ts` 等 `evaluatePolicyDesktop` 调用点把生效的预期应用/域名作为许可输入（与 `snap.tempGrants` 同形或单独参数，由实现决定；必须共用 `activeTempGrants`/匹配逻辑），提示/判定文案可区分「目标预期放行生效中」与「临时放行生效中」，但不改变判定结果。
- **自动暂停范围**：保留约 15 秒偏离自动暂停，前提仍是本轮有有效预期。主进程判定当前前台是否在范围内时，用当前已验证快照 + 上述生效预期放行 + 与拦截器相同的上下文（`runtimePolicyInput`、前台进程、当前域名/窗口标题、`browserConnected`、宽限状态等）调用现有 `evaluatePolicyDesktop`：只有 `ALLOW` 算在范围内；`GRACE`、`SHIELD`、`CURFEW` 视为偏离（连续约 15 秒后暂停）。因此全局规则允许但未列入目标预期的应用/网站（例如全局允许的 Word）照常继续计时；被全局规则拦截且不在预期内（或没有有效凭据）的项才会暂停。受保护系统进程/VIGIL 自身仍为中性；检测不可用、锁屏/休眠、解锁恢复与现有处理一致；无法取得已验证快照或助手联系未确认时按检测不可用/不暂停处理。
- **渲染进程的解析**：`resolveExpectation` 不再读取 `policy.appGroups`，只用本轮成员的 `expectedApps` + `expectedDomains` 做摘要展示、启用条件与上限判断（单轮并集进程 ≤ 300、域名 ≤ 64，超限则本轮不校验也不放行）；主进程的放行与自动暂停范围判定只使用策略判定与已验签凭据，不采信渲染进程上报的预期内容。
- **隐私模式**：判定仍在本机；事件与状态不含具体进程/域名（沿用现有脱敏），预期摘要与警示仍只在本机界面显示。

### 4. 生命周期

- 预期是目标自身属性：把目标移出当前专注轮次只在本轮不生效，之后再加回包含它的专注轮次时自动生效（凭据与字段仍在）；不写永久失效墓碑。
- 目标完成、删除（移入回收站）后不在任何专注轮次成员中，因而不生效；恢复目标若保留了预期字段，再次进入专注轮次时继续按凭据生效。回滚/历史恢复对预期字段的现有保留逻辑不变。
- 助手替换/清空预期时，凭据随请求成功回执更新/撤销；放行与自动暂停范围按「最新已验签快照 + 生效凭据」的实时策略判定计算（安全撤销不等本轮结束）；进行中轮次的摘要、启用条件与上限检查仍沿用现有「本轮成员变化才重解析」规则。
- 永久清除回收站不通知服务端：遗留凭据仍受总量上限约束，目标 ID 不会复用，无法被激活；助手清空/替换预期、撤权或 `revoke all` 时回收。

### 5. 界面与文案

- 目标行「预期」标识与摘要（如「预期：VS Code · mooc.example」，应用名与域名，不再有组名）保持结构；专注面板状态行按「当前是否允许」调整：全局规则允许或预期放行时显示 ✓ 且不暂停，被全局规则拦截时显示偏离与剩余宽限秒数，约 15 秒后暂停并提示等待回到允许范围/预期；隐私模式沿用通用脱敏文案。
- 「预期应用与网站」详情（`GoalExpectationDetails.tsx`）：列出预期应用、预期网站、可修改助手；删除「预期应用组」行与按组提示；有旧 `expectedAppGroupId` 时显示停用提示。
- 详情增加「放行」状态一行：按已验签快照中该 `goalId` 的 `goalExpectationCredentials` 与当前预期字段比对（`apps`/`domains` 集合一致）——一致时显示「已授权：专注本轮时会在全局规则之上额外放行（宵禁仍生效）」；有预期字段但无匹配凭据（升级前旧字段、入队前被拒/签发失败等）时显示「未授权：不产生额外放行，专注计时只在全局规则允许时继续；需助手重新设置预期后才会放行」。不显示未验签的凭据。
- 用户仍不能编辑；`GoalChanges` 的变更摘要同步去掉组名与 `expectedAppGroupId`。
- 开发预览/模拟（`DevDesktopStage`、`DevAssistantPreview`、`devDesktopSim`、`devSimPresets`、`DevInjectPanel`）：隔离样例去掉规则组引用，用同一 `evaluatePolicy` 与模拟凭据模拟：全局允许但不在预期的应用继续计时；预期内但被全局规则拦截的应用/网站被放行并继续计时；被拦截且不在预期内的连续约 15 秒后暂停计时。演示不连接真实服务、不改生产权限。
- 功能探索与 Ctrl+K（`src/engine/exploration.ts`）更新「专注预期校验」条目：步骤、条件、提示词与搜索词去掉「预期应用组」，增加「预期放行」「预期应用」「预期网站」「允许范围」；相关契约测试同步。
- 文档：`README.md`、`README_EN.md`、`docs/goal-workflow.md`、`docs/WORKBENCH.md`、`docs/GUARDIAN_CHECKLIST.md`、`docs/PRIVACY.md`（如涉及本机保存与放行说明）、`docs/external-agent-today-goals.md` 与 `docs/LOCAL_GUARDIAN.md` 中预期与临时放行的关系、权限、限制和演示说明同步更新，删去过时的规则组引用。

### 6. 跨层同步清单（按 AGENTS.md 助手交互面）

| 层 | 位置 | 改动 |
| --- | --- | --- |
| 常量/校验 | `server/limits.js`、`server/goal-expectation.js`、`server/assistant-catalog.mjs` | 删组常量/函数/字段；新增凭据总量与令牌长度常量；schema 与描述更新；每个 enum/字段契约测试同步 |
| 助手入口 | `server/companion.mjs`、`server/assistant-requests.mjs`、`server/mcp-rpc.mjs`、`server/companion-mcp.mjs`、`server/local-guardian.mjs` | 去掉 `expectedAppGroupId` 校验/转发；在写入成功回执点签发/更新/撤销目标预期凭据；提示词/instructions 说明预期会在专注轮次额外放行及不再支持应用组 |
| 目标存储/投影 | `src/engine/assistantMutations.ts`、`goals.ts`、`goalTree.ts`、`goalProjection.ts`、`server/goal-inbox.mjs` | 删组字段；合法请求指纹不变；回执提供带预期目标 ID（如需要）；投影降级逻辑保留 |
| 服务端守卫 | `server/store.mjs`、`server/crypto.mjs`、`server/policy.js`、`server/local-guardian.mjs` | 目标预期凭据签发/验签/存储/上限/撤销/审计/快照；策略判定复用 temp grant 层 |
| 桌面主进程 | `electron/main.ts`、`electron/sync.ts`、`electron/trustStore.ts`、`electron/policyEval.ts`、`electron/enforcer.ts`、`electron/browserBridge.ts`、`electron/focusMonitor.ts` | 快照验签与保存 `goalExpectationCredentials`；`set-focus-expectation` 接收 `goalIds` 并解析生效预期放行；`FocusMonitor`/`focusPresence` 改用 `evaluatePolicyDesktop`（带生效预期放行）判定自动暂停范围；策略与 `tempAllow` 合并；注册变化时刷新扩展策略 |
| 浏览器扩展 | `extension/policy.js`、`extension/background.js` | 不新增优先级；核对 `tempAllow` 含目标预期域名后 DNR/会话规则刷新与测试 |
| 渲染/引擎 | `src/engine/focusExpectation.ts`、`focusPresence.ts`、`focusStatus.ts`、`remoteSnapshot.ts`、`App.tsx`、`devDesktopSim.ts`、`devSimSchema.ts`、`devSimPresets.ts`、`DevDesktopStage.tsx`、`DevAssistantPreview.tsx` | 去掉组解析与组参数；注册附带 `goalIds`；快照验签 `goalExpectationCredentials`；自动暂停范围改用策略判定；模拟场景更新 |
| 组件/探索/文档 | `GoalExpectationDetails.tsx`、`GoalChanges.tsx`、`GoalBoard.tsx`、`exploration.ts`、文档 | 文案、入口、搜索词、演示与文档同步 |

### 7. 安全与不变量

- **信任边界与单一来源**：目标预期字段保存在本机 IndexedDB，用于配置展示、摘要与计时启用；放行权限真值只来自服务端签发、权威公钥验签的 `goalExpectationCredentials`。主进程不直接采用渲染进程上报的 `processes`/`domains` 作为放行或自动暂停范围依据；渲染进程最多通过 `goalIds` 选择激活哪些已授权目标，无法凭空增加目标项。
- **Fail-Closed**：服务端无法签发/撤销、助手未授权、目标不在助手权限内、令牌验签失败、无已验证快照、凭据超限或本轮预期并集超限时，不产生放行效果（退回原全局规则）；`tooLarge`/解析失败时自动暂停校验与预期放行同时停用。根据 `server/limits.js` 的凭据总量常量，入队前预检超限/无法签名并整批拒绝；已验签快照与 `trustStore` 的离线/重启语义与临时放行一致，不额外引入 TTL。
- **优先级单源**：`server/policy.js`、`electron/browserBridge.ts`、`extension/policy.js` 三端保持普通临时放行与目标预期放行的优先级一致（宵禁 > 普通临时放行/目标预期 > `blockedApps`/黑名单/白名单/应用组/共享池等现有顺序），新增回归测试覆盖宵禁、`blockedApps`、`blockedDomains`、白名单未列项、应用组额度/时段、宽限期、浏览器本体锁定、受保护进程与助手域名。自动暂停的范围判定与拦截共用 `evaluatePolicyDesktop`/`evaluatePolicy` 与 `runtimePolicyInput` 上下文，不另立第二套允许规则。
- **有界与回收**：`goalExpectationCredentials` 条数（≤ `GOAL_ALLOWANCE_MAX_GRANTS`）、总 target 数（≤ `GOAL_ALLOWANCE_MAX_TARGETS`）、单份令牌长度（≤ `GOAL_ALLOWANCE_TOKEN_MAX_LENGTH`）、快照体积上限；撤销集合与凭据表有界，过期/撤销后回收；助手撤权/解绑/重置/`revoke all` 清理相关凭据；`await` 后状态复检沿用现有模式（签发/撤销写锁内完成）。
- **权限与所有权**：沿用目标范围 `goalScope`、助手所有权、目标版本冲突、请求幂等指纹和回执语义；旧动作与指纹对不含 `expectedAppGroupId` 的请求保持一致；撤销的助手不能继续签发/使用其目标凭据。
- **隐私**：不新增外发、日志或持久化逐应用/域名明细；隐私模式脱敏行为不变；服务端只保存目标凭据所需的最小字段（目标 ID、应用与网站列表、签发者与审计信息）。
- **模态/浮层**：本次不改全局弹层；详情浮窗沿用现有交互与 Esc/滚动行为。

### 8. 验证

- 单元与契约测试：
  - 预期解析：仅用 `expectedApps`/`expectedDomains`，浏览器只按域名，子域名匹配，多目标并集，无预期/仅一类预期，上限（单目标与并集超限熔断）；不再接受 `expectedAppGroupId`；旧字段展示提示。
  - 凭据生成与撤销：助手 `vigil_create_goal`/`vigil_update_goal` 写入/替换/清空预期分别签发/更新/撤销目标预期凭据，子项与 batch 处理；一份凭据覆盖该目标多个应用和多个网站；幂等重试不重复签发；旧请求指纹与合法回执不变；未授权/只读/版本冲突/超限拒绝；撤权/解绑/`revoke all` 清理；审计记录与有界上限；凭据条数/总 targets 达上限或签名权不可用时入队前整批拒绝（不产生「字段已写但无凭据」的正常路径）；16 个最长域名 + 16 个应用仍可签发且令牌不超过 `GOAL_ALLOWANCE_TOKEN_MAX_LENGTH`。
  - 令牌与快照：`goal1:` 签发/验签、伪造/篡改/错误 goalId（含子项 `root:hex` 中的冒号）/非法目标/超长拒绝；快照 `goalExpectationCredentials` 验签过滤；桌面 trustStore 持久化与移除；服务端重启恢复不复活已撤销项；最大凭据量下快照体积在现有帧/队列上限内。
  - 判定优先级：目标预期放行在专注轮次对白名单未列应用、黑名单命中、`blockedApps`、`blockedDomains`、应用组时段/额度耗尽、共享池耗尽时生效；宵禁期间不生效；受保护进程、浏览器本体（`blockedApps` 锁浏览器）不绕过；宽限期与应急/助手域名/学习站点既有行为不变；`tooLarge` 与无已验证快照时无放行。
  - 激活生命周期：仅在聚焦注册期间（运行或自动暂停）生效；休息、未专注、手动暂停、重置、跳过、结束、离开专注后失效；目标移出/加回轮次、目标完成/删除/恢复；助手更新预期或安全撤销在快照到达后立即重算（包括本轮进行中）；渲染进程上报的伪造 processes/domains 不产生放行，任意 `goalIds` 只能激活已授权目标。
  - 界面状态：有预期字段且凭据匹配时显示已授权说明；仅有旧字段或未签发凭据时显示未授权（不放行）；旧 `expectedAppGroupId` 显示停用提示；专注面板允许/偏离文案；变更摘要与探索搜索词契约更新。
  - 自动暂停范围：本轮有有效预期时，按有效策略判定——全局规则允许但未列入预期的 Word 继续计时；被全局规则拦截且不在预期内的项连续约 15 秒后暂停；预期内但被全局规则拦截的项经凭据放行后继续计时；`GRACE`/`SHIELD`/`CURFEW` 计为偏离；受保护进程/VIGIL 自身中性；检测不可用/无已验证快照/助手未确认时不暂停；锁屏休眠统一状态与解锁恢复、隐私脱敏全部回归；三种计时模式有效时长与完成规则不变。
  - 扩展/桥：`tempAllow` 含目标预期域名、宵禁/浏览器锁定时为空、注册变化后刷新；三端优先级对照测试。
  - 助手入口与契约：HTTP/MCP/stdio/本机守护各入口的字段转发、拒绝 `expectedAppGroupId`、提示词/描述 token 契约（`server/prompt-contract.test.mjs` 等）与助手工具目录校验。
  - 界面/探索/模拟：详情/变更摘要、开发模拟设置预期与放行/拦截/暂停状态、功能探索与 Ctrl+K 的步骤和搜索词契约。
- 手工/浏览器/桌面验证（按 AGENTS.md）：`npm test`、`npm run build:web`、`npm run check:hygiene`、`git diff --check`；在本工作树 `npm run dev` 走首次、已有数据、窄窗口确认入口与状态；Electron 另验真实 IPC 注册、主进程验签放行、扩展 `tempAllow`、助手经服务端写入与回执；无法实测部分在交接中写明。

## 我的默认选择（供审阅）

- 概念上只有目标的「预期」：一个目标可同时有多个预期应用和多个预期网站（各 ≤16），预期同时就是附带放行和专注范围；内部为每个目标的完整预期集合签发一份签名凭据（覆盖全部 apps + domains），不新增用户可见的许可概念/状态/助手动作；替换或清空时撤销旧凭据并签发新凭据；无到期时间；撤销由目标预期写入与撤权驱动。
- 服务端在助手目标写入的成功回执点签发；`vigil_update_goal` 直接按请求计算完整集合，`vigil_create_goal` 用回执里的新建目标 ID 绑定（子步骤若回执未带 ID，由后续 `vigil_update_goal` 签发）。
- 目标预期字段普通写入（如列表顺序）仍按原 fingerprint 规则；只在请求包含 `expectedAppGroupId` 时返回 400 迁移提示；旧字段不自动转换、不自动获得放行凭据。
- 预期附带放行在专注本轮「运行或自动暂停」期间生效；手动暂停、休息、未专注不生效；移出本轮不永久作废，目标和预期仍在时加回轮次即恢复。
- 预期放行与普通临时放行同优先级、不突破宵禁；不修改 `extension/policy.js` 的优先级，只通过既有 `tempAllow` 下发。
- 超限（单目标或本轮并集）时自动暂停校验与放行同时停用（Fail-Closed），不截断。
- 凭据总量上限 `GOAL_ALLOWANCE_MAX_GRANTS = 256`、`GOAL_ALLOWANCE_MAX_TARGETS = 2048`、令牌上限 `GOAL_ALLOWANCE_TOKEN_MAX_LENGTH = 12288`；入队前预检签名权与总量，不满足时整批拒绝。
- 生效集合始终由「最新已验签快照的凭据 ∩ 当前注册的本轮成员目标 ID」实时得出；安全撤销或预期更新随快照到达立即生效，不冻结到本轮结束。凭据与临时放行同样持久化在 `trustStore`、无额外 TTL。
- 永久清除回收站不通知服务端；遗留凭据受总量上限约束，目标 ID 不复用。
- 自动暂停范围：本轮有有效预期时，主进程用与拦截器相同的 `evaluatePolicyDesktop` 判定（带生效预期放行），只有 `ALLOW` 继续计时；`GRACE`/`SHIELD`/`CURFEW` 连续约 15 秒后暂停；全局规则允许但未列入目标的项不暂停。
- 详情显示放行状态（已授权/未授权不放行）；凭据与预期字段不匹配时按未授权处理且不放行。
- 凭据与快照字段命名、令牌编码/前缀具体格式、桌面回执中新增字段的结构，以及界面提示文案的具体措辞留给实现阶段决定。
