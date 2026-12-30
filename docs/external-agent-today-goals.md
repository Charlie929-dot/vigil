# 外部助手与今日目标

普通配对默认开启全部目标读写，反向申请默认关闭。原受限授权需在「偏好设置 → 外部助手」重新开启。每次业务工具调用自动随附 `todayGoals`，含今日、未来排期与待办全部活跃目标、子项、完整时间线备注（`notes`）、已授权的根目标附件清单（`attachments`）、排期、进度与用户的目标协作规范（`playbook`）；`vigil_status` 同时内联受限目标 `targets` 与当前规则 `rules`，优先直接复用已有信息减少工具调用。若 todayGoals.itemsFrom 为 result.items，请从 result.items 读取列表。仅 `complete` 且列表为空表示当前无活跃目标。桌面离线时，若服务端有近期只读快照则返回 `status:"stale"` 与 `syncedAt`；离线写入由服务端持久化排队（每助手最多 64 条、全局 128 条、最长保留 7 天）并返回 `queued_offline`，桌面上线后自动送达（新建目标与纯追加备注无冲突直接合并；改/移/删若期间版本已变化则保留附带的 `note` 并在桌面提示离线冲突，不静默覆盖）。无权限或超时均不可判空。超过 100 项或 128 KiB 时按 `partial` 的 `nextCursor` 传入 `vigil_list_goals` 的 `cursor` 续查。其他日期传 `from` 和 `to`。

备注与协作统一为同一条时间线（`notes`/`note`）：仅追加备注时直接调用 `vigil_update_goal` 传 `goalId` 与 `note`（1–1000 字，无需 `baseRevision`，支持离线无冲突合并与 `batch` 批量操作），也可在创建/更新/移动/删除/恢复请求中附带 `note` 按时间线追加，不会覆盖已有备注。已开启「目标资料」权限时，看到根目标 `attachments` 清单与当前任务相关，优先用本地 stdio MCP 适配器或 `vigil-call` 提供的 `vigil_attachment_fetch` 一键拉取文件到助手本机目录（`~/.vigil-companion/attachments/...`）后自由读取或分析，需要上传或更新本机文件时用 `vigil_attachment_put` 一键分片提交，不必在对话中拼接 Base64 分片。

例如今晚安排次日学习，调用 `vigil_create_goal` 时传 `{"id":"study_001","name":"学习","plannedDay":"2027-01-02","start":"2027-01-02T09:00","end":"2027-01-02T10:00"}`。按桌面本机时间填写，结束须晚于开始且同日。定时可省略 `plannedDay`，查回时以时段为准。只定日期则省略时段。收到 `synced` 后用 `vigil_list_goals` 把 `from` 和 `to` 都设为 `2027-01-02` 查回。若桌面校验发现日期不符，会返回 `PLANNED_DAY_CONFLICT`，根据失败回执中的 `hint` 修改参数后换新 `id`。原样重试保留原编号。

请更新客户端，旧动作与 `details` 参数已移除。

写入后用 `vigil_goal_receipt` 查询原编号，仅 `synced` 表示桌面确认。旧请求若结果未知请人工核对，避免重复写入。详见[协议和权限](LOCAL_GUARDIAN.md#让助手写入今日小目标)。

创建整天计划时，先给 `vigil_create_goal` 的 `batch` 加上 `dryRun:true`。预检不入队，按项返回首个参数错误。检查 `valid` 后去掉该字段正式提交。版本、容量和本机时间以桌面执行为准。写入回执按 `goalIds` 顺序返回 `notes`，单项另有 `note`。重投相同请求时返回首次写入的备注。旧记录没有快照或回执过大时，若 `notesOmitted:true` 请重查，备注属于私人数据。

每项含追加步骤必填 name。plannedDay 与 start 须同日。版本冲突查看 currentRevision 和 revisionField，核对改动后再提交。DESKTOP_OFFLINE 表示未入队，accepted/pending 仅表示等待，synced 才确认。

```json
{"id":"day-plan-01","dryRun":true,"batch":[{"name":"数电","start":"2026-12-29T09:00","end":"2026-12-29T10:00","note":"剩余两题"},{"name":"复习","plannedDay":"2026-12-29"}]}
```

单项创建及修改、移动、删除、恢复也支持顶层 `dryRun:true`。这些操作由在线桌面在副本上试运行，`synced` 且 `result.dryRun:true` 只表示校验通过。正式提交换新编号，去掉该字段。批次中任一操作失败，整批不写入。

版本冲突可按 `rootId` 重读。提交前桌面发生其他写入会返回 `SNAPSHOT_CHANGED`。普通目标与资料请求共用队列，每个助手最多 32 条，全局最多 128 条，自动附带的今日目标查询单独计数。桌面依次处理，已完成但未领取的回执仍占用名额。队列已满（`QUEUE_FULL`）请先查询已有回执。旧版 `add_goal` 返回 `UNSUPPORTED_ACTION`，请改用 `vigil_create_goal`。失败后按 `retryable` 判断能否重试，已入队的请求用原编号查结果。

用 `vigil_create_goal` / `vigil_update_goal` 的 `expectedApps`（应用进程名，最多 16 个）与 `expectedDomains`（网站域名，最多 16 个、每个最长 253 个字符）设置目标预期；数组整体替换，清空传 `null`，省略保持不变。旧的 `expectedAppGroupId` 已停用，携带时整批返回 400 迁移提示。专注本轮时，授权助手写入的预期由服务端签发、桌面在本机验签后，同时作为允许范围与全局规则之上的额外放行（不突破宵禁，受保护进程、浏览器本体锁定等既有例外不变；全局规则允许或预期放行的项继续计时，被全局规则拦截且不在预期内的项约 15 秒后自动暂停）。替换或清空预期、撤销助手授权会更新或撤销目标凭据并随最新快照立即生效。设置或替换非空预期的目标写入会在入队前预检：无服务端签名权限返回 503，按目标合并后凭据条数超过 `GOAL_ALLOWANCE_MAX_GRANTS`（256 个）或凭据目标总数超过 `GOAL_ALLOWANCE_MAX_TARGETS`（2048 项）返回 429，整批拒绝且不派发到桌面，不会出现字段已写入但缺少凭据的正常路径；仅清空预期不签发新凭据。

嵌套创建时，`result.goalIds` 仍对应每个顶层请求，`result.createdIds` 按父项在前的深度优先顺序列出全部新条目。子步骤的预期同时申请放行。 `synced` 表示桌面已处理请求，`result.dryRun` 为真时未写入，也不会签发或撤销放行凭据。若 `result.goalAllowance` 为 `failed`，本次预期未获放行。核对权限后用新请求编号重新提交完整的应用和网站列表。首次写入后回执丢失时，原样重试可凭本机保存的原始投递编号补办放行。服务端只保留最近 2000 次待确认投递的摘要，授权版本或权限变化后拒绝补办。

### 在开发网页验证目标同步

在开发者工具箱（F8）打开「自定义助手事件」，注入已配对学习助手，再从「目标同步」新增目标。关闭面板后在今日目标检查记录和历史。试运行前先注入英语学习目标，试运行本身不改变备注。关闭目标权限后应无法投递。这里使用浏览器隔离数据，真实配对、网络和离线队列仍需单独验证。
