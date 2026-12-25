# VIGIL 反馈修复设计（2026-12-25）

## 背景与目标

处理用户反馈的 7 项问题：

1. 紧急申请需要主动推送通道，不能只靠外部助手轮询 `emergency_inbox`。
2. bootstrap 脚本在 Windows 检出后变成 CRLF，`sh` 执行报错。
3. `vigil.env` 中的 `$HOME` 未在生成时展开，systemd 下启动失败；安装脚本还会以 root 运行用户可写目录里的脚本。
4. 心跳失败日志只有笼统提示，没有具体原因。
5. 核对码由 bootstrap 启动服务后轮询日志提取，时序不可靠；应由 bootstrap 直接取得并输出。
6. 版本检查提示自相矛盾：服务端协议已对齐但 PA Bridge 落后时，仍把「升级现有服务端」标成需要升级，实际复制的又是 PA Bridge 指令。
7. `add_goal` 带 `items` 被拒时只显示通用 400，看不到服务端具体校验原因。

目标是在不扩大外部助手权限、不引入明文凭证落盘、不改变现有配对与审批语义的前提下修完这 7 项，并补齐测试、文档、功能探索和开发预览说明。

## 非目标与反目标

- 不为旧 PA Bridge / Relay 模式新增推送；原有 `relayHub.deliverToAgent` 告警保持不变。
- 不为 HTTP `/mcp` 无状态传输实现服务端主动推送；本次推送面向 stdio MCP 适配器。
- 不让通知携带邀请、token、恢复密钥或请求头。
- 不依靠打开 SSE 连接代替心跳；强制守护仍只认 30 秒内的签名联系凭证。
- 不改变 `add_goal` 对合法 `items` 的接受规则、上限或幂等语义。
- 不把用户可写路径上的脚本以 root 运行；不调用 `sudo` 索要密码。

## 现状与根因

- **紧急申请**：伴随模式只有 `emergency_inbox` 拉取（`server/companion.mjs` 的 `dispatch`）。`/api/emergency/start` 的 `relayHub.deliverToAgent` 只在旧 Relay 模式生效，守护模式禁用了 `/ws/relay`。
- **CRLF**：`server/companion-bootstrap.sh` 索引是 LF，但仓库无 `.gitattributes`，Windows `core.autocrlf=true` 检出为 CRLF；`renderBootstrapScript` 原样输出给 `sh`。本机打包 `extraResources` 也会带上 CRLF。
- **HOME**：`companion-bootstrap.sh` 写入 `VIGIL_COMPANION_PROFILE_DIR="$HOME/.vigil-companion/profile"`。生成的 `run.sh` 在 `set -eu` 下 source；systemd 系统服务没有 `HOME` 时直接退出。`install-service.sh` 的 root / `sudo -n` 分支还把 `/etc/systemd/system` 单元指向普通用户 home 下的脚本，并以 root 执行，违反权限最小化。
- **心跳日志**：`companion-mcp.mjs` 的 `beat()`、`refreshTokenFromFile()` 失败分支只打通用文案；`sendOnce()` 在非 2xx 时不读响应体。
- **核对码**：`companion-bootstrap.sh` 启动 systemd 后最多 20 秒循环 `sed` `heartbeat.log` 取 6 位码；服务启动慢或日志里有旧码都会失败或取错。
- **版本提示**：`SettingsDrawer` 用 `serverCompat.needsUpgrade` 统一高亮并标记「升级现有服务端」，但 `bridge_outdated` 时该状态为 true，摘要和复制内容却都是 PA Bridge；`version.ts` / `setupGuides.ts` 还用「服务端已是最新」描述只检查了协议对齐的状态。
- **add_goal + items**：服务端接受合法 `items`（已实测 HTTP/CLI 200 并入队）。400 来自某个校验失败或缺少 `id`，但 `sendOnce` 抛错前销毁了响应体，CLI 与 stdio MCP 只能返回「VIGIL 请求未成功 (400)，请检查配对或使用原编号查询。」。

## 方案与取舍

### 紧急推送

选 **A. 常驻 SSE 事件流 + stdio MCP 通知**：

- 服务端在 companion 专用入口提供需要 Bearer 认证的 `GET /api/companion/events`；已配对且开启「应急审批」的助手保持一条 SSE 连接。新应急申请由 `/api/emergency/start` 主动唤醒并写入事件；连接建立时若已有等待中的申请也会立即补发。
- `companion-mcp.mjs` 只在 stdio MCP 模式后台订阅，收到事件后向 stdout 写 MCP `notifications/message`（`logger: "vigil"`）。stdout 只写 JSON-RPC；诊断日志写 stderr。
- 优点：实时、单连接、真正的服务端主动推送，符合用户选择。
- 代价：需要给适配器的 Tailscale Serve / 代理传输补流式 GET、重连、空闲超时、stdin 关闭清理和背压处理。
- 已知边界：MCP 宿主是否把 `notifications/message` 展示给模型或唤起回合由宿主决定；文档明确说明。`--call`、`--heartbeat` 和仅用 `vigil-call` 的助手没有 MCP 宿主，仍需用 `emergency_inbox` 查询（可继续轮询）。

备选 B「后台长轮询」改动更小但每 25 秒重建请求；C「心跳进程触发本地命令/文件」需要跨进程协调和平台唤醒配置，均已排除。

### bootstrap 核对码与 systemd

- 核对码：给 `companion-mcp.mjs` 增加一次性 `--claim` 模式，复用现有 `checkPairing` / 恢复逻辑，把申请会话写入加密 profile，并向 stdout 只输出 6 位数字（已配对则输出空并以 0 退出，错误写 stderr 并非零退出）。bootstrap 先执行 `--claim` 并立即把码打印给用户，再安装服务；安装失败也不会丢掉已生成的核对码。
- `vigil.env`：生成时直接写入绝对路径 `VIGIL_COMPANION_PROFILE_DIR='${DIR}/profile'`，不含 `$HOME`。
- systemd：
  - 非 root 只用 `systemctl --user` 安装用户单元（继续提示 `loginctl enable-linger` 可开机自启）；用户 systemd 不可用时直接 `nohup` 守护循环回退。不再为普通用户提供 `sudo` 装系统单元的路径。
  - 仅当确实以 root 运行、且 `$DIR` 归 root 所有且不可被组/其他用户写入时才安装 `/etc/systemd/system` 系统单元；若有人 `sudo` 执行普通用户目录里的脚本，检测到目录归属/权限不满足即拒绝，不把用户可写路径带进 root。
  - 所有系统单元内容由 bootstrap 当次生成，不再从可能被替换的中间文件复制。
  - 其余情况保留 `nohup` 守护循环回退。

### 版本检查提示

- 在 `src/engine/version.ts` 增加按 `serverCompat.status` 生成升级项标题、说明、徽标与是否高亮的纯函数；`SettingsDrawer` 使用它。
- `bridge_outdated`：标题「升级 PA Bridge」，高亮并标注需要升级；摘要改为「服务端协议已满足要求，但 PA Bridge … 落后」；复制内容仍是 PA Bridge 升级指令。
- `both_outdated`：标题「升级服务端与 PA Bridge」，说明同步更新两者。
- `server_outdated` / `legacy_incompatible`：保留「升级现有服务端」。
- `ok` / 无需升级：不高亮、不带「需要升级」徽标。
- 同步修正 `setupGuides.ts` 中 bridge 升级提示词「服务端已是最新」的措辞，以及 `server/version.mjs` 同类摘要，统一区分「协议已对齐」与「版本最新」。

## 详细设计

### 1. 紧急申请 SSE 推送与 MCP 通知

**共享常量（`server/limits.js`）**

新增并导出：

- `COMPANION_EVENT_PING_MS = 15000`（服务端心跳注释间隔）
- `COMPANION_EVENT_IDLE_TIMEOUT_MS = 45000`（适配器无数据超时，3 个 ping）
- `COMPANION_EVENT_MAX_STREAMS = 16`（服务端总连接上限）

**服务端（`server/companion.mjs`）**

- 新增 `GET /api/companion/events`，仅在 companion 专用 listener 上提供：
  - 拒绝带 `Origin` 的请求；只接受 `Bearer` 43 位凭证；`findPeer(hash)`（含恢复密钥 hash）匹配；凭证被撤销 / 不存在返回 401。
  - 要求 `peer.emergency === true`，否则 403「未授权应急审批」。
  - 总连接数达到 `COMPANION_EVENT_MAX_STREAMS` 时返回 429；同一 peer 最多 2 条，超出返回 429。
  - 响应头：`Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-store`、`Connection: keep-alive`、`X-Accel-Buffering: no`。建立后先写注释 `: connected\n\n`。
  - 若 `store.state.emergency` 处于 `phase === 'waiting'` 且 `target` 存在，立即发送当前申请事件（字段 `requestId`、`target`、`reason`、`waitEndsAt`、`receivedAt`）。`receivedAt > 0` 表示已有人收件、60 秒审批窗口正在进行，适配器据此改发「直接审批、不要再次 receive」的通知，不再要求先 `receive`。
  - 每 `COMPANION_EVENT_PING_MS` 写 `: ping\n\n`；写失败或 `res.writableLength` 超过 32 KiB 时关闭该流，防止慢消费者堆积内存。
  - `req`/`res` 关闭或出错时清理 timer 并从集合移除。
- `createCompanions` 返回值新增 `notifyEmergency()`：读取当前等待中的应急申请，向所有仍有效、仍开启应急审批的流写入 `event: emergency\ndata: <JSON>\n\n`。每条流记录上次发送的 `requestId|waitEndsAt`，避免重复写同一事件；peer 已撤销或权限关闭时直接关闭该流。写入仍受上面的背压上限约束。
- `emergency_inbox` 响应同步补充 `receivedAt`（0 表示尚未收件），与事件字段一致；提示词说明 `receivedAt > 0` 时直接用 `approve`/`deny`，不要重复 `receive`。不改变原有字段与权限。
- 在 `manage` 的 `disable_emergency` 与 `revoke` 分支调用 `closePeerStreams(id)`；`stop()` 关闭所有流和 timer；`feature disabled` 分支返回对象补 `notifyEmergency(){}` 保持接口一致。
- 在 `server/device-routes.mjs` 的 `/api/emergency/start` 设置并保存 `store.state.emergency` 后，调用 `guardian?.companions?.notifyEmergency?.()`（失败不影响已保存状态）。旧 Relay 的 `relayHub.deliverToAgent` 保留。
- 连接建立时用 `record(peer, req.headers['x-vigil-route'])` 刷新一次联系记录；不代替心跳。

**适配器（`server/companion-mcp.mjs`）**

- 提取 `resolveRoute(credential)`，复用 `post()` 的多路径探测、30 秒缓存与 `selectRoute`；`post()` 行为不变。
- 扩展 `proxyServeRequest` / `directServeRequest` / `serveRequest`：支持 `options.method`（默认 `POST`）与可选 body；GET 不发送 `Content-Length`；保留路径校验、禁止重定向、直连 Tailscale 私网优先与代理 407 重试语义。
- 新增事件订阅循环，只在 stdio MCP 模式启动（`!cli && !headless`），且只在 `initialize` 成功后启动（`initialize` 同时声明 `capabilities.logging = {}`；`logging/setLevel` 可返回成功，仅发送 warning 级紧急通知）：
  - 无 token 时等待（有恢复密钥则尝试现有 `adoptRecovery`；用户之后通过工具配对拿到 token 后自动继续）。
  - 每次连接前 `refreshTokenFromFile()`；通过 `resolveRoute` 选路；对 HTTP 根用 `fetch`，对 HTTPS Serve 复用扩展后的 `serveRequest`，读取响应流。401 且存在有效恢复密钥且当前非恢复密钥时，切换后立即重试一次；403/404 表示权限或入口不可用，退避 30 秒；其他错误 1s→2s→4s→8s→16s→30s 退避。错误日志去重，记录安全的具体原因，不输出 token/invite/header。
  - 连接超时 10 秒；流空闲超过 `COMPANION_EVENT_IDLE_TIMEOUT_MS` 主动中止并重连；收到任意字节重置计时。
  - 解析 SSE：按空行分帧，忽略 `:` 注释；只处理 `event: emergency` 的 `data:` JSON。校验 `requestId`、`target` 为字符串，`reason`/`waitEndsAt`/`receivedAt` 容错。进程内用有界集合（最近 64 个 `requestId:已收件标记`）去重，同一状态重连后不重复通知；若同一 `requestId` 从「未收件」重连变成「已收件」，可再次提醒且明确不要重复 `receive`。
  - 收到新申请后向 stdout 写一行 JSON-RPC。未收件时：
    ```json
    {"jsonrpc":"2.0","method":"notifications/message","params":{"level":"warning","logger":"vigil","data":{"kind":"emergency_request","requestId":"...","target":"*","reason":"...","waitEndsAt":0,"receivedAt":0,"text":"VIGIL 收到紧急放行申请... 请调用 vigil_request emergency_inbox，再用 emergency_decide 传 requestId、target 和 decision=receive，随后在 60 秒内 approve 或 deny。"}}}
    ```
    已收件时 `receivedAt > 0`，`text` 改为提示直接调用 `emergency_decide` 传 `approve` 或 `deny`，不要再次 `receive`。
    与普通 JSON-RPC 应答使用同一个串行写函数，避免 stdout 行交错。
  - stdin 关闭、`readline` 结束、`heartbeatStopped` 或进程收到退出流程时 `AbortController.abort()` 并清理 timer，不能因 SSE socket 阻止进程退出。`--heartbeat` 进程不开启此订阅，也不向 stdout 输出通知。
- MCP 描述与提示词：`emergency_inbox` 仍可主动查询；`mcp-rpc.mjs` 的 `instructions` / 描述与 `companion.mjs` 的邀请提示词说明「stdio 适配器已连接时会在新应急申请到达时收到 MCP 通知；仅用 `vigil-call` 或 `--heartbeat` 时继续轮询 `emergency_inbox`」。

**安全与资源边界**

- SSE 不新增跨域入口，不接受查询参数凭证，不返回其他 peer 的数据；只有 `peer.emergency === true` 可订阅。
- 权限关闭、凭证撤销、服务停止时主动断开；无界连接、无界缓冲、无界去重集合都被上限约束。
- 通知内容不包含邀请、token、恢复密钥或请求头；`reason` 在桌面端隐私模式提交前已做 URL 脱敏（现有行为不变）。

### 2. bootstrap 脚本强制 LF

- 新增根目录 `.gitattributes`，至少包含 `*.sh text eol=lf`（可同时约束 `server/companion-bootstrap.sh`）。
- `renderBootstrapScript()` 读取模板后先 `.replace(/\r\n?/g, '\n')`，再做占位符替换，保证即使打包产物或非标准检出带 CRLF，发给助手执行的仍是 LF 脚本。
- 编辑 `server/companion-bootstrap.sh` 时保存为 LF；`scripts/check-hygiene.mjs` 增加检测：`server/companion-bootstrap.sh` 含 `\r` 时报错（在 Windows 上也能尽早发现）。
- 测试断言 `GET /api/companion/bootstrap` 返回内容不含 `\r`。

### 3. `vigil.env` 与 systemd

- 生成 `vigil.env` 时写绝对路径：
  `VIGIL_COMPANION_PROFILE_DIR='${DIR}/profile'`（生成时展开为如 `/home/alice/.vigil-companion/profile`），不再出现 `$HOME`。
- `run.sh` 与 `vigil-call` 继续用脚本自身位置计算 `DIR`，在 `set -eu` 下 source 不再依赖 `HOME`。
- `install-service.sh` 调整分支与内容（不再有普通用户的 `sudo` 安装分支）：
  1. 仅当当前为 root（`id -u` = 0）、`systemctl` 存在、且 `$DIR` 的真实路径归 root 所有且不可被组/其他用户写入（并检查 `install-service.sh` 等入口文件同样不属于组/其他可写）：生成 root 系统单元并安装到 `/etc/systemd/system/vigil-companion.service`。若目录归属或权限不满足（例如用户 `sudo` 运行自己 home 下的脚本），打印原因并以非零退出，不安装、不运行。
  2. 非 root 且 `systemctl --user show-environment` 可用：写 `~/.config/systemd/user/vigil-companion.service`（`WantedBy=default.target`），`daemon-reload`、`enable`、`restart`；继续提示 `loginctl enable-linger`。
  3. 其他情况保留 `nohup` 守护循环回退（含 pid 上限与旧进程停止逻辑）。不使用 `sudo`，也不从用户可写目录复制系统单元。
- 单元文件仍用 `Restart=always`、`RestartSec=2`、`After/Wants=network-online.target`；不增加 `RunLevel Highest` 或任何自动提权。

### 4. 核对码由 bootstrap 直接输出

- `companion-mcp.mjs` 增加 `--claim` 模式（与 `--call`、`--heartbeat` 互斥；不启动心跳、不读 stdin、不写 MCP 消息）：
  - 输入只认本次环境里的 `VIGIL_SERVER_URL`、`NAME`、`INVITE`、`PROFILE_KEY`、`PROFILE_DIR`；bootstrap 调用时显式把继承来的 `VIGIL_COMPANION_TOKEN`、`VIGIL_COMPANION_TOKEN_FILE`、`VIGIL_COMPANION_JOIN` 置空，生成的 `run.sh` / `vigil-call` 也先清空这三个变量再 source `vigil.env`，避免宿主 shell 的旧凭证误判为已配对。用户写进 `vigil.env` 的显式配置仍可生效。
  - 「已配对」以服务端确认为准：先用当前 token（若有）请求 `status`；再用恢复密钥尝试 `adoptRecovery()`（`status`）；仅当服务端返回 `paired` 时输出空并以 0 退出。不能仅凭本地缓存 token 或恢复密钥存在就当成已配对。
  - 未配对时：若加密 profile 里有 pending `session`，先 `poll`；仍 pending 则输出其核对码，approved 则保存 token 并输出空，rejected/过期则清空 profile 继续。随后若有一次性邀请，走 `claim`（带 `recoveryKey`）并把 `{session, code}` 写入 profile，stdout 只打印 6 位数字加换行；否则报错退非零。
  - 网络/服务错误只写 stderr 并退非零，stdout 不输出伪码。
- `companion-bootstrap.sh` 流程：
  1. 校验参数/依赖、下载适配器、`umask 077`、写 `vigil.env`、`run.sh`、`vigil-call`、单元文件与 `install-service.sh`。
  2. 在子 shell 中清空继承凭证变量后 source `vigil.env`，运行 `node "$DIR/companion-mcp.mjs" --claim` 捕获 `CODE`；失败则保留 stderr 原因并退出，不安装服务。
  3. 校验 `CODE` 为 6 位数字（或空表示已配对）。**立即打印核对码**：
     - 有码：`[vigil] 请在 VIGIL 电脑端核对并确认 6 位数字：${CODE}`。
     - 无码：说明服务端确认已配对，无需再次确认。
  4. 再运行 `install-service.sh` 安装并启动服务。成功后打印常驻心跳已启动及自动配对说明；若安装失败，已打印的核对码仍然有效（会话已存入 profile），stderr 提示修好后重跑 `install-service.sh`，脚本以非零退出。
  5. 删除等待/轮询 `heartbeat.log` 与 `sed` 提取逻辑；保留 `heartbeat.log` 供诊断。
- 服务启动后从 profile 读取已保存的 `session` 轮询批准并开始心跳，不重复 claim；headless 日志仍可记录核对码作为诊断，但 bootstrap 不再依赖它。

### 5. 心跳失败日志记录具体原因

- `sendOnce()` 非 2xx 时先读取有限响应体（最多 8 KiB），尝试解析 `{error}`；使用服务端错误作为 `Error.message`，保留 `error.status`；无法解析时回退 `VIGIL 请求未成功 (<status>)`。`ok:false` 的 200 响应同样透出 `error`。
- 新增安全原因格式化函数（不输出请求体、Authorization、邀请或 token）：拼接 `err.message`、缺失时补 HTTP 状态、`err.code` 或 `err.cause.code`（如 `ECONNREFUSED`/`ETIMEDOUT`），截断并去除换行/控制字符。
- 在 `beat()` 的 `refreshTokenFromFile()` 失败、状态心跳失败、`startHeadlessPairing()` 的等待配对非致命失败、以及 SSE 订阅重连失败处使用该函数；同一连续失败原因只在首次或原因变化时打印，恢复时仍打印「已恢复」。致命 401/403/404 保留现有退出/重试语义。

### 6. 版本检查提示一致

- `src/engine/version.ts`：
  - 新增导出 `describeServerUpgrade(compat)`（命名可调整），返回当前应展示的升级项 `{ title, description, badge, highlight }`。
  - `bridge_outdated` 摘要改为「服务端协议已满足要求，但 PA Bridge（protocol vX）落后，建议让 Agent 更新并重启 server/bridge.mjs。」不再写「服务端已是最新」。
  - `bridge_outdated` 项的标题、说明、徽标均指向 PA Bridge；只有对应状态需要升级的项才高亮及显示 `需要升级`。
- `src/components/SettingsDrawer.tsx` 的「升级、迁移与手动接入」区块改用 `describeServerUpgrade(serverCompat)`；按钮仍用 `buildServerUpdatePrompt(serverUrl, serverCompat)` 生成对应状态提示词。
- `src/engine/setupGuides.ts` 的 bridge 升级提示词改为「当前服务端协议已对齐」；`server/version.mjs` 中同类摘要/指令同步措辞，避免把协议检查结果表述成版本最新。
- 保持 `buildServerUpdatePrompt` 的 PowerShell/Shell 引用与令牌脱敏行为不变。

### 7. `add_goal` 错误详情透传

- 复用第 5 条对 `sendOnce()` 的响应体读取：服务端 `{ok:false,error:"..."}` 的具体文案成为 `Error.message`。
- CLI（`--call`）输出 `{"ok":false,"error":"<服务端原因>"}`；stdio MCP 的 `tools/call` 返回 `isError: true`，文本包含具体原因。
- 服务端 `submitGoal` / `readCompanionBody` 保持现有校验与状态码；把 400 的通用 JSON 解析失败改为更明确的错误文案（如「请求 JSON 无法解析」），不改变合法请求行为。
- 检查 `mcp-rpc.mjs` 中 `items` 说明与样例，确保强调 `add_goal` 仍需提供 `id`，并保留「批量用 items 代替 name」的说明；必要时补充短句避免模型省略 `id`。

## 文档、功能探索与预览

- `docs/LOCAL_GUARDIAN.md`：更新引导脚本说明（直接输出核对码、绝对 profile 路径、systemd 用户/`User=` 安装策略、不 root 运行用户目录）、应急通道（SSE + stdio MCP 通知、仅 `vigil-call`/`--heartbeat` 仍轮询）、心跳日志记录具体原因。
- `docs/GUARDIAN_CHECKLIST.md`：更新 bootstrap 检查项（核对码由脚本直接输出、LF、无 root 运行用户脚本）、补充 SSE 通知与断线/禁用权限/撤销测试、add_goal 错误详情检查。
- `docs/PRIVACY.md`：说明已开启应急审批的配对助手会通过事件流接收当前应急申请字段，不新增持久化。
- `README.md` / `README_EN.md`：同步应急推送能力和连接说明；`CHANGELOG.md` 的 Unreleased 补条目。
- `src/engine/exploration.ts`：更新应急恢复步骤说明（stdio MCP 适配器可接收新申请通知，仍可用 `emergency_inbox` 查看）与连接提示词/摘要中的核对码来源说明，保持 Ctrl+K 搜索词和入口准确。
- `DevAssistantPreview` / 网页预览：本次不新增桌面按钮或权限开关；现有紧急恢复演示继续模拟助手收件/批准/拒绝。检查 `npm run dev` 中设置页升级提示与应急弹窗文案无遮挡；如升级提示难以在预览触发，用纯函数测试覆盖并用本地模拟快照人工检查。
- 不新增/改名 `vigil_request` action，因此无需改变枚举与路由白名单，但需更新描述和提示词契约测试。

## 测试计划

至少覆盖：

- **SSE 与推送**：无凭证 401、带 Origin 401、无应急审批权限 403、正常配对 200；连接时有等待申请立即收到（含未收件与已收件的 `receivedAt` 分支及对应通知文案）；新建申请立即收到；断线重连补发；重复 `notifyEmergency` 不重复写；权限关闭 / 撤销 / `stop()` 关闭连接；超过连接上限 429；慢消费者/关闭清理。stdio `companion-mcp.mjs` 子进程在 `initialize` 后收到 `notifications/message`，字段齐全且不含 token/invite；关闭 stdin 后进程及时退出。验证 HTTPS Serve / 代理流式 GET 路径（至少用可模拟的本地端或单元测试覆盖参数与清理；无法自动覆盖的写入交接说明）。
- **CRLF 与 bootstrap**：`/api/companion/bootstrap` 输出无 `\r`；源文件/卫生检查拒绝 CRLF；`--claim` 一次性输出 6 位码并写入 profile，之后 headless 服务能凭 profile 轮询批准并心跳；已配对时 `--claim` 无码且成功；安装服务失败时核对码已打印且重跑 `install-service.sh` 可恢复；bootstrap 不再包含 `heartbeat.log` 轮询；生成 `vigil.env` 使用绝对 profile 路径且不含 `$HOME`；继承的 `VIGIL_COMPANION_TOKEN` 不会让 `--claim` 误判；install-service 非 root 分支不使用 `sudo`，root 目录归属/权限检查拒绝用户可写路径。
- **心跳与错误详情**：模拟 500 响应体或不可达端口，headless stderr 含具体原因（状态/错误码）且不含敏感值；`add_goal` 非法 `items`（缺少 `id`、非法时间/字段）经 CLI 和 stdio MCP 返回服务端具体原因；合法 `items` 仍返回 200 并幂等。
- **版本提示**：`describeServerUpgrade` 对 `bridge_outdated` / `both_outdated` / `server_outdated` / `legacy_incompatible` / `ok` 的标题、徽标、高亮断言；bridge 摘要与复制提示词不再出现「已是最新」；`setupGuides` 与 `server/version.mjs` 相关契约。
- **既有回归**：`npm test` 全量通过，尤其 `server/prompt-contract.test.mjs`、`server/connection.test.mjs`、`server/local-guardian.test.mjs`、`src/engine/engine.test.ts`。

## 验证与交接

实现完成后运行：

1. `npm test`
2. `npm run build:web`
3. `npm run check:hygiene`
4. `git diff --check`
5. 从当前工作树运行 `npm run dev`，检查设置页「升级、迁移与手动接入」、应急弹窗和功能探索/Ctrl+K 文案；如可行运行既有浏览器 smoke（`smoke:goal-workflow` / `smoke:guardian`），并说明未实测范围。
6. Linux systemd 与真实 MCP 宿主通知唤醒能力若当前环境无法验证，在交接中明确写出只验证了脚本契约/本地模拟，未在真实 Linux systemd 或特定 MCP 宿主上运行。

## 待构建者决定

- 新增测试文件的具体归组、日志文案细节与常量命名在满足上述行为和安全边界的前提下可自行决定。
- HTTP 代理/HTTPS Serve 流式 GET 的自动化测试方式可按现有 `connection.test.mjs` 的测试设施选择，但不得降低对路径校验、重定向禁止和资源清理的要求。
