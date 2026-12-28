# 外部助手与今日目标

普通配对默认开启全部目标读写，反向申请默认关闭。原受限授权需在「偏好设置 → 外部助手」重新开启。每次业务工具调用随附 `todayGoals`，含今日目标、子项、完整备注、排期和进度。若 todayGoals.itemsFrom 为 result.items，请从 result.items 读取列表。仅 `complete` 且列表为空表示今日无目标。离线、无权限或超时均不可判空。超过 100 项或 128 KiB 时按 `partial` 的 `nextCursor` 传入 `vigil_list_goals` 的 `cursor` 续查。其他日期传 `from` 和 `to`。请更新客户端，旧动作与 `details` 参数已移除。

写入后用 `vigil_goal_receipt` 查询原编号，仅 `synced` 表示桌面确认。旧请求若结果未知请人工核对，避免重复写入。详见[协议和权限](LOCAL_GUARDIAN.md#让助手写入今日小目标)。

创建整天计划时，先给 `vigil_create_goal` 的 `batch` 加上 `dryRun:true`。预检不入队，按项返回首个参数错误。检查 `valid` 后去掉该字段正式提交。版本、容量和本机时间以桌面执行为准。写入回执按 `goalIds` 顺序返回 `notes`，单项另有 `note`。若 `notesOmitted:true` 请重查，备注属于私人数据。

每项含追加步骤必填 name。plannedDay 与 start 须同日。版本冲突查看 currentRevision 和 revisionField，核对改动后再提交。DESKTOP_OFFLINE 表示未入队，accepted/pending 仅表示等待，synced 才确认。

```json
{"id":"day-plan-01","dryRun":true,"batch":[{"name":"数电","start":"2026-12-29T09:00","end":"2026-12-29T10:00","note":"剩余两题"},{"name":"复习","plannedDay":"2026-12-29"}]}
```
