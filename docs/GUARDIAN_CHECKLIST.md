# Guardian 联调清单

请使用隔离的 Windows 10/11 测试账户、无敏感内容的窗口、独立测试数据和模拟外部助手。记录提交号、系统版本、进程数、申请编号和结果，勿记录任何凭证。VIGIL 已删除内置 LLM、Webhook 与窗口截图审批，不要为旧模式准备模型端点或截图文件；可用本地模拟 HTTP/MCP 助手验证审批。

## Windows 生命周期

1. 安装 Node 20.8+、Rust stable 和 Windows 构建工具。在仓库运行 `npm ci`、`npm test`、`npm run build` 和 `cargo test --manifest-path native/vigil-win-watcher/Cargo.toml`。启动 `npm run dev:app` 或测试安装包，配对并设置受限测试应用。记录实际 local-server 路径。后续退出请用应用的完整退出流程。
2. 按[配置说明](LOCAL_GUARDIAN.md)启用本机外部助手，先不设 backgroundService。配对测试助手，提交并查询一条申请。退出后确认 47820 和 47829 停止监听。再开启独立选项，打开桌面，记录 status 返回的 boot。
3. 等执行器同步，提交一条 5 分钟申请。记录余额和许可证到期时间。反复打开客户端，用 `Get-NetTCPConnection -State Listen -LocalPort 47820,47829` 核查两端口只有一个服务 PID，status 的 boot 不变。只运行一个监视器。前台使用一分钟，检查用量未加倍。
4. 完全退出桌面，确认监视器和 47821 桥退出。助手查询仍可用，重复原编号不能二次扣费。超过 30 秒提交新申请，应提示需补充且没有签发。重新启动客户端，等待同步后补充，核对同一编号和余额。
5. 保持审批等待并在助手端延迟确认，按文档安全停止服务，确认端口关闭。重启后应显示中断且未签发。尝试重复原编号，确认不会自动重试。测试端口冲突、关闭独立开关以及紧急恢复。
6. 仅在一次性测试账户中模拟异常退出，验证重新打开后账本和已配对助手仍在。不要删除状态或密钥。完成后按文档停止测试后台。

## Tailscale Serve

1. 两台测试设备加入同一受控 tailnet，配置最小访问权限。在 Windows 核对专用监听为 127.0.0.1:47829。运行 `tailscale serve status` 保存原配置，选择未被使用的专用 HTTPS 源。
2. 经网络管理员授权后手工配置该源仅代理 127.0.0.1:47829，例如在没有其他 Serve 规则的测试设备运行 `tailscale serve --bg http://127.0.0.1:47829`。不得代理主端口 47820 或开启 Funnel。在「外部助手 → 连接地址与网络诊断」选择「其他电脑或服务器（Tailscale）」并填写对应的 HTTPS 源，保存后检测转发应成功。换到未映射的地址应失败，恢复正确地址。
3. 远端请求该源 /health、/api/state 和 /api/guardian/companions，均应为 404。无凭证 POST /api/companion 应为 401。不得直接访问主端口。配对先拒绝一次，再核对码确认，验证邀请不可复用。
4. 两个助手使用相同编号提交不同请求，交叉查询和补充不得读取对方记录。退出桌面后从远端重复生命周期步骤 4。重新打开并撤销其中一个助手，验证另一个仍可查询。停止服务后检查远端已不可用。
5. 在另一台已授权的服务器用支持 Streamable HTTP 的 MCP 客户端导入远程配置。检查 URL 为 Serve 源加 /mcp，无脚本路径。仅应列出 vigil_request。调用 pair，先拒绝一次，再用新配置等待三分钟过期，均应失效。用第三份配置核对数字，本机批准后重连，pair 应返回 paired。依次测试申请、补充、原编号查询与撤销后 401。
6. 暂时限制测试助手主机的 ACL，验证即使本机检测成功，远程仍可能无法访问。恢复测试权限并核对重连。核对另一助手仍不能读取第一名助手的记录。
7. 手工撤销本次测试新增的 Serve 映射并核对原配置。不要重置其他服务或发布测试数据。

## Linux 构建复查

安装 Rust 的 x86_64-pc-windows-gnu 目标和 MinGW-w64 交叉工具链后，可执行 `VIGIL_WATCHER_TARGET=x86_64-pc-windows-gnu npm run build`。若编译器带有 -posix 后缀，设置 `CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-gcc-posix`。运行 `cargo test --locked --manifest-path native/vigil-win-watcher/Cargo.toml --target x86_64-pc-windows-gnu --no-run` 可生成测试程序。没有实际窗口授权时跳过 live_uia_reads_open_browser_windows。交叉构建和无界面单元测试不能验证真实 Windows 窗口行为。

## 外部助手配对、身份与重启

1. 在「偏好设置 → 外部助手」开启外部助手。确认界面只有助手连接与权限、连接地址与网络诊断、升级迁移与手动接入、浏览器扩展、外观与基础，不再出现旧内置模型、云密钥或附图审核入口。
2. 配对两个不同 harness，勾选「保存恢复密钥」。分别用 `{"action":"pair"}` 取得核对码。在确认前后各重启一次客户端，仍可完成原配对。撤销其一后再次重启，只有另一方仍能取得 paired 状态。
3. 默认复制连接提示词后，在可运行命令的 Linux 服务器执行提示词命令：脚本应下载适配器到 `~/.vigil-companion`、通过 `--claim` 直接输出 6 位核对码且不回显邀请/恢复密钥/继承的旧凭证，再安装或配置服务；非 root 只尝试用户级 systemd 或回退后台守护（不使用 sudo），以 root 在用户可写目录运行引导脚本或 `install-service.sh` 应在写入、下载、执行与安装前非零拒绝，且根目录检查对缺失 `stat`、`dirname`、`id` 或不可读权限 fail-closed；`vigil.env` 的 profile 路径应为绝对路径且脚本保持 LF；模拟安装服务失败时核对码已输出、profile 会话保留，重跑 `install-service.sh` 可恢复。本机确认后界面显示在线，`~/.vigil-companion/vigil-call '{"action":"pair"}'` 返回 paired；重复复制会替换旧邀请，失效邀请执行命令应以非零状态失败。
4. 不启动 MCP 客户端，用 `node server/companion-mcp.mjs --heartbeat` 加邀请、初始 `VIGIL_COMPANION_PROFILE_KEY` 和名称运行：应从输出取得核对码，确认后自动保存凭证并持续发送心跳（界面显示在线）。结束进程后只用 `VIGIL_SERVER_URL`、`VIGIL_COMPANION_PROFILE_KEY`、`VIGIL_COMPANION_NAME` 重启，应直接恢复心跳且不再要求配对。再用空的全新 `VIGIL_COMPANION_PROFILE_DIR` 启动，并保留已失效的旧邀请，应凭恢复密钥直接恢复心跳且无需重新配对。撤销该助手后进程应以非零状态退出。用 `VIGIL_COMPANION_PROFILE_DIR` 指向临时目录时，加密文件应落在该目录。让心跳失败时日志应包含具体原因（HTTP 状态或网络错误码），不包含凭证。
5. 为已配对助手开启「应急审批」，确认未开启的另一助手访问事件流被拒（403）。用支持 stdio MCP 的客户端初始化后保持连接，发起紧急恢复申请，4 秒内应收到 `notifications/message`，含 `requestId`/`target`/`reason`/`startedAt`/`receivedAt` 且不含 token 或邀请；收件后新开客户端应收到 `receivedAt > 0` 且提示不要再次 `receive` 的通知；取消后用同一 `requestId` 重新发起应再次通知。关闭 stdin 后进程应及时退出（含恢复请求在途时）；禁用权限或撤销助手后事件连接应关闭。通过 CLI 和 stdio MCP 发送缺少 `id` 或字段非法的 `add_goal` `items`，应看到服务端具体 400 原因而不是只有通用报错。
6. **心跳自检、看门狗与 `install-service.sh` 校准**：
   - 在 `vigil.env` 写入 CRLF 与未展开的 `$HOME`/`${HOME}` 路径，运行 `install-service.sh` 确认自动归一化为 LF（`0o600`）并展开为绝对路径、配置含认证凭据的 `VIGIL_PROXY_FILE` 时只告警不回显密码；服务已 `active` 且 unit 未变时默认跳过重启，传 `--restart` 才强制重启；root 模式下若 `vigil-doctor`、`watchdog.sh`、已配置的 `VIGIL_PROXY_FILE` 或 `VIGIL_EMERGENCY_HOOK`（及其父目录）非 root 所有或组/其他可写，拒绝继续。
   - 运行 `~/.vigil-companion/vigil-doctor`（`--doctor`），确认输出一行 JSON、健康返回 `0`、未展开 `$HOME` 或服务端不可达返回 `1`，且绝不回显 token、邀请码、恢复密钥或代理密码。
   - 验证 `watchdog.sh` 在服务活跃且 `emergency-state.json` 为 `connected` + `pending: null` 时完全静默不打远端；手动停服务后能追加换代日志（`vm-replacement-log.md`）并恢复服务；`emergency-state.json` 过期/失联且 `emergency_inbox` 超时时按 ≥30 秒节流探测、输出 `status=emergency_unknown` 并默认以 `exit 0` 结束（传 `--strict-exit` 时仅恢复失败返回非零）。
7. **headless SSE、`VIGIL_EMERGENCY_HOOK` 与双阶段 `ack` / `receive`**：
   - 验证 `--heartbeat` 收到应急事件后先原子写入 `emergency-state.json`（`0o600`）再经 `POST /api/companion` 发 `emergency_ack`（写入失败时不发 `ack`），绝不自动调用 `receive`/`approve`/`deny`；通过 MCP/LLM 调用 `emergency_ack` 应被 Fail-Closed 拒绝；迟到 `ack`（`startedAt` 不匹配）返回 409。
   - 验证 `VIGIL_EMERGENCY_HOOK` 使用 `shell: false`、经 stdin JSON 传递含 shell 元字符的 `reason` 不执行、环境变量不含 `VIGIL_COMPANION_TOKEN`/`VIGIL_COMPANION_INVITE`/`VIGIL_COMPANION_PROFILE_KEY`、10 秒超时终止且并发上限为 1；重连重推已有 `hookRanAt` 的请求不重复触发 hook，删除状态文件后重推会补写并触发。
   - 在桌面与 `npm run dev`「助手同步演示」分别核对：区分「尚未配对」「已配对，尚未收到通信」「心跳中断 X 分钟」，以及应急三态「等待送达助手机器」「助手机器已收到（尚未开始 60 秒计时）」「已收件 · 60 秒审批中」。
8. 在 guardian.json 中写入旧字段（如 `model`、`url`、`windowEvidence`、`cloudKey`、`inference` 或旧密钥密文）后打开桌面并保存一次助手设置。确认旧字段被清理，`guardian.json` 只保留外部助手、独立后台与连接配置，没有模型地址或密钥；旧字段不会触发任何网络请求或截图。
9. 用已配对助手调用已删除的 `/api/guardian/window`，应返回 404；调用 `/api/admin/llm/config`、旧 Webhook 地址或聊天模型入口也不能生效。确认状态、日志与助手响应中不含任何旧凭据。

## 规则协作

1. 配对两个助手，只为其中一个开启规则协作。检查另一个无法读取规则或签署提案。提交应用组编辑，确认匹配的助手能看到差异和原版摘要。签名前仍执行原规则。
2. 助手调用 approve_rules，核对新版本、签名、分组用量和审计。重复签署应失败。助手反向提交网站提案，先拒绝一次，再同意一次，检查规则与执行器同步。
3. 在旧提案待处理时分别测试撤回、关闭协作、服务重启、另一提案生效和超时。旧编号均不得签发。确认协作过程不采集窗口、不消耗临时额度或发送额外请求。
4. 调用 `rules` 核对返回 `schema` 覆盖全部可改字段；提交包含 `title`、`message` 的提案，确认变更清单显示且生效；空标题、超长或含控制字符被拒绝。

## 助手灵活放行、收回与自主规则调整

1. 已授权外部助手提交规则内或规则外有效应用与网站，验证通过后一步直接签发临时许可（无需再调 `confirm`），不设每日额外额度上限；浏览器、系统保护进程、`localhost`/`127.0.0.1`、助手自身域名与无效域名返回 400；超过 1440 或非正整数分钟被拒绝；设备端申请仍只允许规则内受限目标且不可自批。
2. 助手调用 `revoke_grant`（传原申请 `id` 或 `grantId`）可提前收回仍生效的临时放行；重复收回或已过期返回 409，设备端调用返回 403，凭证撤销后返回 401。
3. 规则权限切换三档（关闭 / 需我确认 / 助手自主调整）：自主模式下 `propose_rules` 校验通过后立即重签生效且记入审计；协作模式下仍需另一方确认；旧配对升级默认保持「需我确认」，反向配对默认关闭。

## 外部助手与断线恢复

1. 在 Windows 本机连接外部助手。在「连接 AI 助手 → 助手只能配置 MCP？（高级方式） → stdio 适配器」中使用支持 stdio 的测试客户端粘贴新生成的 MCP 配置。检查未配对时仅展示配对所需的能力，确认后刷新工具目录。首次 submit 收到核对码，账本不应变化。先拒绝一次，用新邀请再试，本机确认后重试原操作。远端仅支持 stdio 时，替换脚本路径和 VIGIL_SERVER_URL，按相同步骤测试。
2. 让模拟外部助手延迟 5 秒响应。在审批中通过相同身份 query 并设置 `waitMs: 1000`，应先看到 pending。再传 8000 等待结果。断线后重查，核对仅一条申请、一次签发和一次扣费。另起申请，在等待期间撤销身份，确认不能取回结果或签发。另一个助手仍可用。
3. 在桌面核对签发和到期时刻。前台使用已获批应用后切换到其他窗口，等待心跳。确认计数仅在执行器匹配对应许可时增加，重发相同心跳不重复。关闭保持配对选项生成新配置，退出或重启 MCP 进程，原邀请不可重用。撤销旧身份并重新配对。

## 助手工具发现与目标权限

先验证关闭应急后重连只收到 catalog，重新授权可接收等待中的申请。断网重连核对目录、机器回执去重与审批倒计时。升级失败时确认文件和凭证未变。


1. 核对新普通配对默认选择全部，反向申请默认关闭，旧用户权限不扩大。分别用 MCP `tools/list` 和 HTTP `discover` 对照启用范围，关闭后用缓存工具调用也应被拒绝。
2. 开启全部目标后，整理手写目标，追加子步骤，改期并查询回执。核对角色、历史、已删除恢复和关联专注记录。旧轮次缺少分项时长时不能把整轮时间当作各项用时。
3. 测试桌面离线、并发更新、撤销尚未交付的请求、跨设备读取、缩权后重用旧游标。确认其他助手权限未变，旧动作仍看不到手写目标。

## 目标预期校验与自动暂停

1. 配对并开启「目标管理 → 仅自己创建」。调用 `list_goals` 确认返回 `expectedAppGroups`（仅含 `{id, label}`）、`expectationsComplete`；用 `add_goal` 的 `items` 对象项写入 `expectedApps`、`expectedAppGroupId` 与 `expectedDomains`，核对自动去协议/路径/`www.`、转小写、去重排序，以及 `pending.itemExpectations` 的展开行序。再用 `set_goal_expectation` 整体替换、只传一项确认其余项被清空、空值清空全部；`list_goals` 与 `goal_status` 同步返回预期字段。
2. 负向检查：不存在或超长（>64 字符）的应用组、非法域名、超过 16 个域名、非法类型、未知字段、其他助手的目标、用户手动添加到助手目标下的子条目、过期 `baseRevision`、同一编号不同内容都拒绝且不产生批次副作用；关闭「目标管理」或撤销凭证后拒绝；重复提交同一编号相同内容返回原回执；`goal_versions` 正文在 256 KiB 边界内接受、超限返回 413；桌面投影超限时确认 `list_goals` 返回 `expectationsComplete: false`。
3. 入口检查：HTTP `POST /api/companion`、Streamable HTTP MCP、`server/companion-mcp.mjs` stdio 适配器和本机守护路由都能提交并转发 `set_goal_expectation`、`expectedAppGroupId`、`expectedDomains`；旧请求（不带新字段）的指纹与回执不变。
4. 真实桌面检查：在目标「更多 → 预期应用与网站」确认仅可查看，核对可修改助手名单随目标归属、授权范围和撤销更新，通过授权助手验证设置、清空、非法域名与超限拒绝；核对目标行紧凑的「预期」标识及悬停摘要，开始专注后核对本轮目标区域的可见摘要「预期：…」。开始专注后切换真实前台到预期应用、预期网站（含子域名）、偏离应用、偏离浏览器、系统中性窗口，确认连续偏离约 15 秒才自动暂停、宽限内不暂停，回到预期后自动继续；检测未就绪时继续计时并恢复已暂停轮次。分别核对轻量番茄、自由心流、按时结束的有效时长、完成提示自动暂停次数和悬浮球/快捷面板暂停态（无继续按钮）。
5. 系统事件：真实锁屏/休眠和解锁/唤醒（含同时触发、先后解除、锁屏中开始或自动衔接下一轮、解锁后仍偏离、解锁到预期/中性/检测不可用、无预期轮次解锁、手动暂停、按时结束到期）。确认无旧锁屏横幅或 `gt-resume` 按钮，按时结束截止时刻不顺延。
6. 隐私与数据：隐私模式下判定照常生效，但实时状态、事件、悬浮球不含当前前台的进程名或域名；为本轮目标配置的预期摘要与警示仍在本机界面可见。刷新/重载窗口后旧事件不会暂停新轮次；检查不新增逐应用/逐域名专注历史，`foreground-usage.json` 行为不变，重置本机数据会清除目标预期字段。
7. 网页预览：在 4173 用 `npm run dev` 和窄窗（约 440px）从首次使用、已有数据分别进入目标「更多」与「预期」标识；用任务栏 VS Code / 网课 / Bilibili / 纯净桌面和「模拟锁屏」/「模拟解锁」走完宽限、自动暂停、恢复、锁屏分支；在注入数据中切换执行器就绪与隐私模式；在「助手同步演示 → 目标同步」用「模拟设置预期」「模拟清空预期」检查标签与历史；从功能探索与 Ctrl+K 搜索「专注预期校验」，确认隔离演示窗口内不显示任务栏、退出演示后任务栏控制恢复。

## 悬浮球与申请页回归

在独立测试环境运行以下命令可复现浏览器回归。脚本使用临时数据和模拟桌面接口，无需启动 Guardian、连接真实助手或打开系统截图权限。

```sh
python -m pip install playwright
python -m playwright install chromium
npm run build:web
python scripts/guardian-ui-smoke.py
```

以下项目需在 Windows 手动复核。

1. 从空白数据打开首次引导，确认只有规则预设、宵禁与外部助手接入说明；不再显示审核模型、云端地址、API Key 或附图审核控件。保存后进入「偏好设置 → 外部助手」，确认默认隐藏敏感值，连接地址和端口可修改。
2. 启用本地外部助手后，检查山谷悬浮球和六个环形入口，打开页面后球收拢到顶部。启动计时，按 Ctrl+K 搜索「申请」，回车跳转，返回专注页核对剩余时间。
3. 用黑名单模式匹配和白名单未放行的测试应用触发拦截。验证快捷申请只能针对当前进程，完整页预填正确。重复提交同一编号只记一次。切换两个应用核对草稿隔离，再用 Ctrl+K 按应用和来源定位原记录，测试 200 与 201 字、部分批准、补充、过期、异常和零余额。
4. 先关闭外部助手，检查端口未监听、旧凭证不能用、本机仍可申请。开启并保存后测试占用端口错误，再换空闲端口。撤销助手后重复查询。按上方 Serve 清单验证远端隔离，最后关闭外部助手。
5. 日夜主题分别检查 920×650 和 1180×780 下的表单、抽屉滚动、最小化、紧急恢复，并确认窄窗口任务栏不遮挡入口。停止测试服务并清理隔离账户。

## 目标资料验收

核对全部目标及独立资料授权。旧配对默认关闭。按根目标调用 vigil_attachment_list、vigil_attachment_read、vigil_attachment_write 和 vigil_attachment_commit，原始分片不超过 32 KiB，等待 vigil_goal_receipt。验证跨目标、撤权、旧回执与版本冲突被拒绝。关联目录含子目录及未来新增文件。更多见 [本机审批](LOCAL_GUARDIAN.md)。
