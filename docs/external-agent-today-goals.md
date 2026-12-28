# 外部助手与今日目标

普通配对默认开启全部目标读写，反向申请默认关闭。原受限授权需在「偏好设置 → 外部助手」重新开启。每次业务工具调用随附 `todayGoals`，含今日目标、子项、完整备注、排期和进度。若 todayGoals.itemsFrom 为 result.items，请从 result.items 读取列表。仅 `complete` 且列表为空表示今日无目标。离线、无权限或超时均不可判空。超过 100 项或 128 KiB 时按 `partial` 的 `nextCursor` 传入 `vigil_list_goals` 的 `cursor` 续查。其他日期传 `from` 和 `to`。请更新客户端，旧动作与 `details` 参数已移除。

写入后用 `vigil_goal_receipt` 查询原编号，仅 `synced` 表示桌面确认。旧请求若结果未知请人工核对，避免重复写入。详见[协议和权限](LOCAL_GUARDIAN.md#让助手写入今日小目标)。
