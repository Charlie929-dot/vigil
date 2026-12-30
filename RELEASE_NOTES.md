### 新增

- 本地助手适配器新增 `vigil_attachment_put` 工具，支持一键将助手本机文件按 32 KiB 自动分片上传并提交为目标附件（支持新建与更新，拒绝符号链接、相对路径及超过 16 MiB 的文件），与 `vigil_attachment_fetch` 对称。
- 服务端目录版本号 `catalogRevision` 改为基于工具目录与指令集自动计算摘要，工具或说明更新时自动通知已连接助手刷新。

### 优化

- 电脑端成为助手工具目录、参数 Schema 与使用说明的唯一事实来源：本地适配器 `companion-mcp.mjs` 不再做静态白名单截断，远端新增工具与字段可直接透传生效，同时保护 `vigil_attachment_fetch` / `vigil_attachment_put` 等本地专用工具不被覆盖。
- 统一目标的备注与协作记录为单一时间线（`notes` / `note`）：`vigil_update_goal` 支持仅传 `goalId` 与 `note` 免版本无冲突追加备注，也支持同一次调用内批量改字段并附带备注；不再暴露冗余的 `vigil_add_goal_note`。
- 大幅减少助手工具调用次数：每次工具调用随附的 `todayGoals` 自动包含今日、未来排期与待办全部活跃目标及完整备注；`vigil_status` 一站式内联受限目标 `targets` 与当前规则 `rules`；桌面在线时目标读写默认等待同步返回结果，常规流程无需二次查 `vigil_goal_receipt`；默认隐藏内部心跳工具 `vigil_discipline_heartbeat` 并精简重复工具说明。
- `vigil_attachment_write` 首片允许省略 `offset`（默认 `0`）并补全字段说明，清理 `discover` 变更日志中的过时字段描述。

### 兼容与注意

- 已配对的旧版外部助手可运行 `~/.vigil-companion/vigil-upgrade` 原位升级本地适配器，以获得 `vigil_attachment_put` 和完整透传能力；旧客户端的 `vigil_add_goal_note` 与 `vigil_request(action="discipline_heartbeat")` 仍在后端保持兼容。
