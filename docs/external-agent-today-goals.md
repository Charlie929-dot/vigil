# 外部助手与今日目标

普通配对默认开启全部目标读写，反向申请默认关闭。原受限授权需在「偏好设置 → 外部助手」重新开启。每次业务工具调用随附 `todayGoals`，含今日目标、子项、完整备注、排期和进度。若 todayGoals.itemsFrom 为 result.items，请从 result.items 读取列表。仅 `complete` 且列表为空表示今日无目标。离线、无权限或超时均不可判空。超过 100 项或 128 KiB 时按 `partial` 的 `nextCursor` 传入 `vigil_list_goals` 的 `cursor` 续查。其他日期传 `from` 和 `to`。

例如今晚安排次日学习，调用 `vigil_create_goal` 时传 `{"id":"study_001","name":"学习","plannedDay":"2027-01-02","start":"2027-01-02T09:00","end":"2027-01-02T10:00"}`。按桌面本机时间填写，结束须晚于开始且同日。定时可省略 `plannedDay`，查回时以时段为准。只定日期则省略时段。收到 `synced` 后用 `vigil_list_goals` 把 `from` 和 `to` 都设为 `2027-01-02` 查回。日期不符会返回 `PLANNED_DAY_MISMATCH`，根据失败回执中的 `hint` 修改参数后换新 `id`。原样重试保留原编号。

请更新客户端，旧动作与 `details` 参数已移除。

写入后用 `vigil_goal_receipt` 查询原编号，仅 `synced` 表示桌面确认。旧请求若结果未知请人工核对，避免重复写入。详见[协议和权限](LOCAL_GUARDIAN.md#让助手写入今日小目标)。
