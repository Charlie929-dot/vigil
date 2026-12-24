# VIGIL 反馈修复实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 按 `docs/superpowers/specs/2026-12-25-vigil-feedback-fixes-design.md` 修复 7 项反馈，并补齐测试、文档与探索说明。

**Architecture:** 先修适配器/服务端错误透传和脚本行尾；再补 `--claim` 与安全 systemd 安装、版本提示纯函数；随后加 companion 专用 SSE 事件端点和 stdio MCP 适配器后台订阅；最后同步文档、功能探索与回归验证。

**Tech Stack:** Node.js 20+ ESM（`node:http`/`node:https`/原生 `fetch`）、POSIX `sh` 生成的 bootstrap、React/TypeScript（设置页文案）、Vitest、Vite。

**Spec:** `docs/superpowers/specs/2026-12-25-vigil-feedback-fixes-design.md`

## Global Constraints

- 不扩大权限：SSE 只允许已配对且 `peer.emergency === true` 的助手；无 Origin、Bearer 认证、`Cache-Control: no-store`。
- 不泄露凭证：通知、错误日志、SSE 事件不得包含邀请、token、恢复密钥、Authorization 或请求头；日志只有安全原因。
- 不用管理员权限运行用户可写路径上的脚本；非 root 不再用 `sudo` 安装 systemd 单元。
- SSE/超时/定时器/流集合必须有上限和清理；stdin 关闭或撤销/禁用权限时断开，不阻止进程退出。
- 不在顶层引入循环依赖或新的 npm 依赖；适配器仍可由 bootstrap 下载文件列表独立运行。
- MCP stdio stdout 只能写一行一个 JSON-RPC；日志只写 stderr。
- 公共常量只放在 `server/limits.js`；`companion-bootstrap.sh` 必须 LF。
- 用户可见文案（设置页、提示词、探索、README、docs）与实际行为一致；每项改完运行对应测试并提交。

## Review Focus

- **客户端在 SSE 等待中直接断开**：服务端应释放连接名额和 ping 定时器，后续连接不被旧名额卡住。由 Task 6 的断流/上限测试覆盖。
- **已收件（`receivedAt > 0`）后新 stdio 进程重连**：补发的 MCP 通知必须要求直接 `approve/deny`，不能再次要求 `receive`。由 Task 7 的第二进程测试覆盖。
- **root 执行 install-service 但脚本位于用户可写目录**：必须拒绝并退出，不能把该目录或单元带进 root 系统服务。由 Task 4 的渲染脚本契约测试覆盖，并在交接注明真实 systemd 未实测。
- **bootstrap 在 `--claim` 成功后安装服务失败**：核对码必须已打印、profile 会话保留，重跑 `install-service.sh` 可继续。由 Task 3 的脚本顺序契约与 `--claim` 复用 profile 测试覆盖。
- **宿主 shell 继承了 `VIGIL_COMPANION_TOKEN` / `VIGIL_COMPANION_TOKEN_FILE` 时运行连接脚本**：`--claim` 不得误判已配对，generated `run.sh`/`vigil-call` 不得混入旧凭证。由 Task 3 测试覆盖。

---

### Task 1: 服务端错误详情透传与心跳失败原因

**Files:**
- Modify: `server/companion-mcp.mjs`
- Modify: `server/goal-inbox.mjs`
- Test: `server/companion-adapter.test.mjs`（新建）
- Test: `server/goal-inbox.test.mjs`

**Interfaces:**
- Consumes: 现有 `sendOnce(base, route, credential, payload, timeout)`、`send()`、`beat()`、`startHeadlessPairing()`。
- Produces: `companion-mcp.mjs` 内部函数 `formatErrorReason(err: unknown): string`、`readHttpError(response): Promise<string>`；`sendOnce` 在非 2xx 时 `Error.message` 为服务端 `error` 文本（无则保留含状态码通用句）；`error.status` 始终保留。`readCompanionBody` JSON 解析失败抛 `statusCode: 400`、`message: '请求 JSON 无法解析'`。

- [ ] **Step 1: 写失败测试**

在 `server/companion-adapter.test.mjs` 建一个假 HTTP 服务（监听 `127.0.0.1:0`，记录请求，按可变 `behavior = { status, body }` 响应 `/api/companion` 与 `/api/companion/pair`）和子进程辅助；添加断言：

- `--call` 发送 `{"action":"add_goal","id":"plan1","items":["阅读"]}`，假服务返回 `400 {"ok":false,"error":"请提供唯一请求编号"}`；子进程退出码 1，stdout 单行 JSON 的 `error` 精确等于 `请提供唯一请求编号`。
- stdio 子进程发送 `tools/call`（`name: "vigil_request"`，同上参数），假服务返回同一 400；回复 `result.isError` 为 `true`，`content[0].text` 包含 `请提供唯一请求编号`。
- `--heartbeat` 子进程，假服务先返回 `500 {"ok":false,"error":"维护中"}`，stderr 在 5 秒内出现 `联系心跳暂时失败` 且包含 `维护中`；随后把 `behavior` 改为 `200 {"ok":true,"status":"paired"}`，5 秒内 stderr 出现 `联系心跳已恢复`。
- `--heartbeat` 子进程使用临时 `VIGIL_COMPANION_TOKEN_FILE`：首个请求到达后删除该文件，下一次心跳的 stderr 包含 `联系心跳暂时失败` 且包含 `ENOENT`（或 `凭证文件`），证明读取失败原因被记录。
- 在 `server/goal-inbox.test.mjs` 增加：`Readable.from([Buffer.from('{bad')])` 调用 `readCompanionBody` 拒绝，`statusCode` 400 且 `message` 为 `请求 JSON 无法解析`。

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run server/companion-adapter.test.mjs server/goal-inbox.test.mjs`
Expected: 新测试失败（当前只有通用 `VIGIL 请求未成功 (400)...`、心跳通用文案、JSON 解析非明确错误）。

- [ ] **Step 3: 实现错误读取与心跳日志**

在 `server/companion-mcp.mjs`：

- `formatErrorReason(err)`：取 `err.message`（非 Error 用 `String`），追加缺失的 `err.code || err.cause?.code`（如 `[ECONNREFUSED]`）和 `err.status`（如 `(HTTP 400)`），去除控制字符并截断 300 字符，空值回退 `未知错误`。
- `readHttpError(response)`：最多读 8192 字节（同时支持 web `getReader()` 和 Node 异步流），尝试 `JSON.parse` 后取非空字符串 `error`；超限/失败返回 `''`，不抛出。
- `sendOnce` 非 2xx 分支先 `const detail = await readHttpError(response)`；`detail` 非空则 `new Error(detail)`，否则保留原通用句；保留 401+joining 的特殊清理和 `error.status = response.status`；`data.ok === false` 有字符串 `data.error` 时也用作错误消息。
- 新增 `let beatFailureReason = ''`；`refreshTokenFromFile()` 失败、`beat()` 非致命失败、`startHeadlessPairing()` 非致命失败和致命 401 分支都用 `formatErrorReason(err)`；同一原因连续失败只打一次（恢复时清空 `beatFailureReason`），保留现有 `联系心跳已恢复`、`stopHeadless(1)`、退避逻辑。`startHeadlessPairing` 日志包含 `等待配对时暂时无法连接服务端（<原因>）`。
- 在 `server/goal-inbox.mjs` 的 `readCompanionBody` 用 `try/catch` 包 `JSON.parse`，失败调用 `requireGoal(false, 400, '请求 JSON 无法解析')`。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run server/companion-adapter.test.mjs server/goal-inbox.test.mjs`
Expected: 全部 PASS；已有 `connection.test.mjs` 中适配器测试仍通过（可加跑 `npx vitest run server/connection.test.mjs`）。

- [ ] **Step 5: 提交**

```bash
git add server/companion-mcp.mjs server/goal-inbox.mjs server/companion-adapter.test.mjs server/goal-inbox.test.mjs
git commit -m "fix(companion): surface request errors and heartbeat failure reasons"
```

---

### Task 2: bootstrap 脚本强制 LF

**Files:**
- Create: `.gitattributes`
- Modify: `server/companion.mjs`
- Modify: `server/companion-bootstrap.sh`（仅转为 LF）
- Modify: `scripts/check-hygiene.mjs`
- Test: `server/connection.test.mjs`

**Interfaces:**
- Produces: 从 `server/companion.mjs` 导出 `fillBootstrapTemplate(template: string, base: string, name: string, profileKey: string): string`，先把 `\r\n`/`\r` 归一化为 `\n` 再替换 `__VIGIL_BASE__` / `__VIGIL_NAME__` / `__VIGIL_PROFILE_KEY__`；`renderBootstrapScript()` 用它处理读出的模板。

- [ ] **Step 1: 写失败测试**

在 `server/connection.test.mjs` 导入 `fillBootstrapTemplate`，新增：

```js
it('normalizes bootstrap scripts to LF before serving', () => {
  const key = 'a'.repeat(43);
  const out = fillBootstrapTemplate(
    "#!/bin/sh\r\nBASE='__VIGIL_BASE__'\r\nNAME='__VIGIL_NAME__'\r\nKEY='__VIGIL_PROFILE_KEY__'\r\n",
    'http://127.0.0.1:1', 'Muse', key,
  );
  expect(out).not.toContain('\r');
  expect(out).toContain("BASE='http://127.0.0.1:1'");
  expect(out).toContain("NAME='Muse'");
  expect(out).toContain(`KEY='${key}'`);
});
```

并在已有 bootstrap 测试里断言响应脚本 `expect(script).not.toContain('\r')`。

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run server/connection.test.mjs -t "normalizes bootstrap"`
Expected: 导入失败或断言失败（尚未导出/未归一化）。

- [ ] **Step 3: 实现 LF 归一化、属性和卫生检查**

- 新建 `.gitattributes`：`*.sh text eol=lf`。
- `server/companion.mjs` 导出 `fillBootstrapTemplate`，`renderBootstrapScript` 读取模板后委托它；占位符替换保持现有错误/转义语义不变。
- 用 Node 脚本把 `server/companion-bootstrap.sh` 写成 LF：`node --input-type=module -e "import fs from 'node:fs'; const p='server/companion-bootstrap.sh'; fs.writeFileSync(p, fs.readFileSync(p,'utf8').replace(/\r\n?/g,'\n'));"`。
- `scripts/check-hygiene.mjs` 增加 `checkScriptLineEndings(errors)`：若 `server/companion-bootstrap.sh` 内容包含 `\r` 则 `errors.push('server/companion-bootstrap.sh must use LF line endings.')`；在 `main()` 调用。

- [ ] **Step 4: 运行测试与检查**

Run: `npx vitest run server/connection.test.mjs -t "normalizes bootstrap|one-command bootstrap"`
Run: `npm run check:hygiene`
Expected: PASS；hygiene 通过。

- [ ] **Step 5: 提交**

```bash
git add .gitattributes server/companion.mjs server/companion-bootstrap.sh scripts/check-hygiene.mjs server/connection.test.mjs
git commit -m "fix(bootstrap): force LF line endings for generated shell scripts"
```

---

### Task 3: `--claim` 直接输出核对码与绝对 profile 路径

**Files:**
- Modify: `server/companion-mcp.mjs`
- Modify: `server/companion-bootstrap.sh`
- Test: `server/connection.test.mjs`

**Interfaces:**
- Consumes: Task 1 的 `formatErrorReason`；Task 2 的 LF/`fillBootstrapTemplate`。
- Produces: `companion-mcp.mjs --claim` 模式：
  - `claimMode` 忽略环境中的 `VIGIL_COMPANION_TOKEN`、`VIGIL_COMPANION_TOKEN_FILE`、`VIGIL_COMPANION_JOIN`，也不启动心跳/读 stdin。
  - stdout：新申请或已有 pending `session` 时为 6 位数字加换行；服务端确认已配对（token 或恢复密钥 `status === 'paired'`）时只输出换行并以 0 退出；错误只写 stderr 并非零退出。
  - `vigil.env` 中 `VIGIL_COMPANION_PROFILE_DIR='${DIR}/profile'`（运行 bootstrap 时展开为绝对路径）。

- [ ] **Step 1: 写失败测试**

在 `server/connection.test.mjs` 增加两个测试：

```js
it('claims once with --claim, prints the code, and ignores inherited token env', async () => {
  // createCompanions 服务 + invite；抓 bootstrap 脚本里的 profileKey 与邀请 Bearer
  // 临时 profileDir；子进程 env 同时带 VIGIL_COMPANION_TOKEN='x'.repeat(43)
  // 首次 --claim stdout.trim() 为 6 位数字，等于 pending.code；profileDir 有 1 个加密文件
  // 第二次 --claim（同 env）仍得到同一 6 位码（poll pending session）
  // 桌面 approve 后第三次 --claim 退出码 0、stdout.trim() === ''
});

it('fails --claim without printing a code for an invalid invitation', async () => {
  // 随机 invite 失败：code !== 0，stdout.trim() === ''，stderr 包含 'VIGIL 请求未成功 (401)'
});

it('prints the bootstrap code before installing the service and uses an absolute profile dir', async () => {
  // 获取 bootstrap 脚本文本：
  // 含 --claim；不含 "sed -n 's/.*6 位数字" 或 `while [ "$i" -lt 20 ]`
  // 含 VIGIL_COMPANION_PROFILE_DIR='${DIR}/profile'，不含 $HOME/.vigil-companion/profile
  // 含 unset VIGIL_COMPANION_TOKEN VIGIL_COMPANION_TOKEN_FILE VIGIL_COMPANION_JOIN
  // `--claim` 出现在 `sh "${DIR}/install-service.sh"` 之前；保留 heartbeat.log
});
```

`runClaim(env)` 用 `spawn(process.execPath, ['server/companion-mcp.mjs', '--claim'], { env: { ...process.env, ...env } })` 收集 stdout/stderr/code；每次测试结束 `service.stop()` 并删除临时目录。

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run server/connection.test.mjs -t "claim|bootstrap code"`
Expected: 新测试失败（`--claim` 未实现、脚本仍含 `$HOME` 与日志轮询）。

- [ ] **Step 3: 实现 `--claim` 与脚本流程**

`server/companion-mcp.mjs`：

- 增加 `const claimMode = process.argv.includes('--claim')`；互斥校验 `cli`/`headless`/`claimMode`。
- 初始化时在 `claimMode` 下把 `joining` 视为 false、忽略 `VIGIL_COMPANION_TOKEN` / `VIGIL_COMPANION_TOKEN_FILE`（读取其值前判断）；保持邀请/恢复密钥/profile 目录逻辑。
- 增加 `async function runClaim()`：
  1. 有效 `token` 时尝试 `post('/pair', token, {action:'status'})`，`paired` 则输出 `\n` 返回；401/403/404 时清空 `token` 继续。
  2. 有效 `profileKey` 时尝试 `adoptRecovery()`，成功输出 `\n` 返回；非 401/403/404 抛出。
  3. 有 `session`：`post('/pair', session.session, {action:'poll'})`；`approved` 且 token 有效则 `switchToken`、保存 `{token}`、输出 `\n`；`pending` 输出 `${session.code}\n`；否则清空 `session` 与 profile 继续。
  4. 有邀请：`post('/pair', invitation, {action:'claim', name, ...(valid(profileKey)&&{recoveryKey:profileKey})})`，校验 `session`/6 位码，保存 `{session, code}`，输出 `${code}\n`；否则抛 `尚未配对：请使用一次性邀请完成配对，或设置 COMPANION_TOKEN / 恢复密钥。`。
  5. 顶层捕获：`console.error('[vigil] 配对申请失败：' + formatErrorReason(err)); process.exitCode = 1`。不启动心跳、不调用 `readline`。
- 在文件末尾分支加 `else if (claimMode) { void runClaim(); }`（放在 `cli` 之后、`headless` 之前或并列）。

`server/companion-bootstrap.sh`：

- 生成 `vigil.env` 改为 `VIGIL_COMPANION_PROFILE_DIR='${DIR}/profile'`（heredoc 内展开 `${DIR}`）。
- `run.sh` 与 `vigil-call` 在 `set -a` 前加 `unset VIGIL_COMPANION_TOKEN VIGIL_COMPANION_TOKEN_FILE VIGIL_COMPANION_JOIN`。
- 删除旧的等待 `heartbeat.log` 循环/`sed` 提取；在启动 `install-service.sh` 前运行：
  `CLAIM=$(VIGIL_COMPANION_TOKEN='' VIGIL_COMPANION_TOKEN_FILE='' VIGIL_COMPANION_JOIN='' sh -c 'set -a; . "$1"; set +a; exec "$2" "$3" --claim' sh "${DIR}/vigil.env" "$NODE_BIN" "${DIR}/companion-mcp.mjs")`；
  失败则报错退非零（不安装服务）。校验 `CLAIM` 为空或 6 位数字。**先打印**核对码（空则说明服务端确认已配对），再执行 `if ! sh "${DIR}/install-service.sh"; then ... exit 6; fi`；成功后打印后台心跳已启动。保留 `: > heartbeat.log`、`chmod 600` 和临时文件清理。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run server/connection.test.mjs`
Expected: 新旧测试 PASS。

- [ ] **Step 5: 提交**

```bash
git add server/companion-mcp.mjs server/companion-bootstrap.sh server/connection.test.mjs
git commit -m "feat(bootstrap): print pairing code directly and fix profile env paths"
```

---

### Task 4: systemd 安装不使用提权运行用户目录脚本

**Files:**
- Modify: `server/companion-bootstrap.sh`
- Test: `server/connection.test.mjs`

**Interfaces:**
- Produces: 生成的 `install-service.sh` 包含 `safe_root_dir` 检查；非 root 只用 `systemctl --user`，否则 `nohup` 回退；不含 `sudo`。root 仅在目录及所有祖先归 root 且不可被组/其他用户写时安装 `/etc/systemd/system/vigil-companion.service`，否则 stderr 说明并 `exit 1`。

- [ ] **Step 1: 写失败测试**

在 `server/connection.test.mjs` 新增：

```js
it('keeps service installation unprivileged and refuses root execution from user-writable dirs', async () => {
  // 生成 bootstrap 脚本后断言：
  expect(script).not.toMatch(/\bsudo\b/);
  expect(script).toContain('systemctl --user');
  expect(script).toContain('safe_root_dir');
  expect(script).toContain('用户目录'); // 拒绝提示
  expect(script).toContain('WantedBy=default.target');
  expect(script).toContain('WantedBy=multi-user.target');
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run server/connection.test.mjs -t "service installation"`
Expected: FAIL（当前脚本含 `sudo -n`）。

- [ ] **Step 3: 重写生成的 `install-service.sh` 模板**

在 `server/companion-bootstrap.sh` 的 `install-service.sh` heredoc 中：

- 顶部解析 `DIR` 后，定义 `safe_root_dir()`：逐级检查 `DIR` 到 `/`：`[ -L "$p" ]` 拒绝；`stat -c %u "$p"` 必须为 `0`；用 `find "$p" -maxdepth 0 \( -perm -002 -o -perm -020 \) -print -quit`（或等价 POSIX 测试）发现组/其他可写拒绝；`p=$(dirname "$p")`。全部通过返回 0。
- root 分支：`[ "$(id -u)" = "0" ]` 时先跑 `safe_root_dir "$DIR"`；失败打印 `[vigil] 拒绝以 root 运行用户可写目录中的脚本，请改用对应用户或用户级 systemd。` 并 `exit 1`。通过且 `systemctl` 可用则 `cp "$UNIT" /etc/systemd/system/vigil-companion.service`，`daemon-reload`、`enable`、`restart`；root 但无 systemctl 进入 `nohup` 分支。
- 非 root 且 `systemctl --user show-environment` 可用：写 `$HOME/.config/systemd/user/vigil-companion.service`（`sed 's/WantedBy=multi-user.target/WantedBy=default.target/'`），`systemctl --user daemon-reload/enable/restart`，提示 linger；`HOME` 为空时可用 `getent passwd "$(id -u)" | cut -d: -f6` 补齐后再判断（无 `getent` 则回退）。
- 其余分支：保留现有 `watch.sh` / `nohup` 守护循环和旧 pid 清理；输出明确提示重启后需重新运行 `install-service.sh`。
- 删除全部 `sudo -n` 分支和基于 `id -u = 0` 直接信任 `$DIR` 的逻辑；保留 `Restart=always`、`RestartSec=2`、`After/Wants=network-online.target` 的 unit 模板。

- [ ] **Step 4: 运行测试与语法检查**

Run: `npx vitest run server/connection.test.mjs -t "service installation"`
Run: `sh -n server/companion-bootstrap.sh`（环境有 `sh` 时；若不可用则记录）
Expected: PASS；无语法错误。

- [ ] **Step 5: 提交**

```bash
git add server/companion-bootstrap.sh server/connection.test.mjs
git commit -m "fix(bootstrap): refuse root service installs from user-writable paths"
```

---

### Task 5: 版本检查提示按实际落后项展示

**Files:**
- Modify: `src/engine/version.ts`
- Modify: `src/components/SettingsDrawer.tsx`
- Modify: `src/engine/setupGuides.ts`
- Modify: `server/version.mjs`
- Test: `src/engine/engine.test.ts`
- Test: `server/version.test.mjs`（新建）

**Interfaces:**
- Produces（`src/engine/version.ts`）:
  - `export interface ServerUpgradeAction { title: string; description: string; badge: string; highlight: boolean; }`
  - `export function describeServerUpgrade(compat: Pick<ServerVersionCompatibility, 'status' | 'needsUpgrade'>): ServerUpgradeAction`
  - 映射：`bridge_outdated` → `{title:'升级 PA Bridge', description:'更新并重启运行中的 server/bridge.mjs，使其与当前服务端协议对齐。', badge:'需要升级', highlight:true}`；`both_outdated` → `{title:'升级服务端与 PA Bridge', description:'同步更新服务端和运行中的 server/bridge.mjs。', badge:'需要升级', highlight:true}`；`server_outdated` / `legacy_incompatible` → `{title:'升级现有服务端', description:'让助手或运维终端把服务端更新到当前版本并重启。', badge:'需要升级', highlight:true}`；其余 → 同标题/说明但 `badge:''`, `highlight:false`。

- [ ] **Step 1: 写失败测试**

`src/engine/engine.test.ts` 导入 `describeServerUpgrade`，新增对五个状态的映射断言；在既有 `flags outdated PA bridge when server is up to date` 测试补充：

```ts
expect(compat.summary).not.toContain('已是最新');
expect(compat.summary).toContain('协议已满足要求');
const prompt = buildServerUpdatePrompt('http://charlie:8904', compat);
expect(prompt).not.toContain('已是最新');
expect(prompt).toContain('协议已满足要求');
```

新建 `server/version.test.mjs`：

```js
it('describes an aligned server with an outdated bridge without calling it latest', () => {
  const check = evaluateComponentVersion({
    serverUrl: 'http://127.0.0.1:47820',
    serverVersion: '2.13.0', serverProtocolVersion: 3,
    bridgeVersion: '2.1.0', bridgeProtocolVersion: 1, expectedProtocolVersion: 3,
  });
  expect(check.status).toBe('bridge_outdated');
  expect(check.summary).not.toContain('最新');
  expect(check.summary).toContain('协议已满足要求');
  expect(check.agentInstruction).not.toMatch(/已是最新|服务端期望/);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run src/engine/engine.test.ts -t "upgrade|version|PA bridge"` 和 `npx vitest run server/version.test.mjs`
Expected: 新断言/新测试失败。

- [ ] **Step 3: 实现统一文案与设置页映射**

- `src/engine/version.ts` 增加 `ServerUpgradeAction` 与 `describeServerUpgrade`；`bridge_outdated` 的 `summary` 改为 `服务端协议已满足要求，但 PA Bridge（protocol v${bridgeProtocolVersion || 1}）版本落后，建议让 Agent 更新并重启 server/bridge.mjs。`
- `src/components/SettingsDrawer.tsx` 导入 `describeServerUpgrade`，计算 `const upgradeAction = describeServerUpgrade(serverCompat);`；升级项 class 使用 `upgradeAction.highlight`，标题/说明/徽标使用其字段，复制按钮仍调用 `buildServerUpdatePrompt(serverUrl, serverCompat)`。
- `src/engine/setupGuides.ts` bridge 提示词把 `已是最新` 改为 `协议已满足要求`。
- `server/version.mjs`：`bridge_outdated` 的 `summary` 改为 `服务端协议已满足要求，但 PA Bridge（protocol vX）落后于当前客户端期望（protocol vY），建议更新并重启 bridge.mjs。`；`buildAgentUpgradeInstruction` 中 bridge 分支 `服务端期望` 改 `目标`。

- [ ] **Step 4: 运行测试与构建**

Run: `npx vitest run src/engine/engine.test.ts server/version.test.mjs server/dialogue-audit.test.mjs`
Run: `npm run build:web`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/engine/version.ts src/components/SettingsDrawer.tsx src/engine/setupGuides.ts server/version.mjs src/engine/engine.test.ts server/version.test.mjs
git commit -m "fix(ui): match version upgrade guidance to the outdated component"
```

---

### Task 6: 服务端 SSE 紧急申请事件流

**Files:**
- Modify: `server/limits.js`
- Modify: `server/companion.mjs`
- Modify: `server/device-routes.mjs`
- Test: `server/local-guardian.test.mjs`

**Interfaces:**
- Produces（`server/limits.js`）:
  - `export const COMPANION_EVENT_PING_MS = 15000;`
  - `export const COMPANION_EVENT_IDLE_TIMEOUT_MS = 45000;`
  - `export const COMPANION_EVENT_MAX_STREAMS = 16;`
- Produces（`server/companion.mjs`）:
  - companion 专用监听器 `GET /api/companion/events`（SSE）。
  - `createCompanions` 返回对象新增 `notifyEmergency(): void`（禁用分支也提供空操作）。
  - `emergency_inbox` 响应新增 `receivedAt: number`（未收件为 0）。
- Consumes（`server/device-routes.mjs`）: `/api/emergency/start` 保存后调用 `try { guardian?.companions?.notifyEmergency?.(); } catch {}`。

- [ ] **Step 1: 写失败测试**

在 `server/local-guardian.test.mjs` 新增测试（复用 `connect`、`local`、`call`、`post`）：

- 未带 token GET `/api/companion/events` → 401；带 `Origin` → 401；已配对但未 `enable_emergency` → 403。
- `enable_emergency` 后：
  - 打开两条 SSE fetch（`headers: { Authorization: 'Bearer ' + peer.token }`，各自 AbortController），均为 200；第三条同样请求为 429；abort 前两条后释放名额。
  - 新建一条 SSE；`POST emergency/start`（`target:'steam.exe', requestId:'EMG-PUSH-1', reason:'急事'`）；在 3 秒内读到 `event: emergency` 帧，`data` 解析出 `requestId`、`target:'steam.exe'`、`reason:'急事'`、`receivedAt:0`、数字 `waitEndsAt`。
  - 经 `call(peer.token, {action:'emergency_decide', requestId, target, decision:'receive'})` 收件后，关闭第一条流并用新 AbortController 再连 `/api/companion/events`；首帧事件的同一 `requestId` 且 `receivedAt > 0`、`waitEndsAt > 0`。
  - `local('disable_emergency', peer.id)` 后，新流在 3 秒内结束（reader/readable 完成）；证明权限关闭会主动断流。
- 更新既有 `requires explicit companion permission...`：首次 inbox `receivedAt` 为 0，`receive` 后再次 inbox 的 `receivedAt` 大于 0。

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run server/local-guardian.test.mjs -t "event stream|explicit companion permission"`
Expected: 新测试失败（404/无 receivedAt）。

- [ ] **Step 3: 实现 SSE 端点与事件唤醒**

`server/companion.mjs`：

- 导入三个新常量。闭包内维护 `const eventStreams = new Set()`；每条流 `{ peerId, res, timer, lastKey }`。
- `emergencyEvent()`：`store.state.emergency` 为 `phase === 'waiting'` 且有 `target` 时返回 `{requestId,target,reason:reason||'',waitEndsAt:Number(...)||0,receivedAt:Number(...)||0}`，否则 `null`。
- `closeEventStream(stream)`：从集合移除、`clearInterval(stream.timer)`、`res.end()`（try/catch）；`closePeerStreams(peerId)` 关闭匹配流。
- `notifyEmergency()`：取当前 `emergencyEvent()`；遍历副本 `[...eventStreams]`，peer 不存在或 `peer.emergency !== true` 则关流；key 为 `${requestId}|${waitEndsAt}`，等于 `stream.lastKey` 跳过；否则更新并写 `event: emergency\ndata: ${JSON.stringify(data)}\n\n`。写前检查 `res.destroyed || res.writableEnded || res.writableLength > 32 * 1024`，满足则关流；写入异常也关流。
- HTTP 处理器在任何 POST 限制前处理 `pathname === '/api/companion/events'`：仅 `GET` 且无 `Origin`，Bearer 43 位凭证（否则 401）；`prune()` 后 `findPeer(digest(token))`（否则 401）；`peer.emergency === true`（否则 403）；同 peer 流 < 2 且总流 < `COMPANION_EVENT_MAX_STREAMS`（否则 429）。`record(peer, req.headers['x-vigil-route'])`。写 200 头：`Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-store`、`Connection: keep-alive`、`X-Accel-Buffering: no`；写 `: connected\n\n`。注册 `stream.timer = setInterval(...)`（每 `COMPANION_EVENT_PING_MS` 写 `: ping\n\n`，失败/超背压关流；`unref?.()`），绑定 `req`/`res` 的 `close`/`error` 清理；加入集合；若当前 `emergencyEvent()` 存在，设置 `lastKey` 并写首帧事件。注意认证失败走 JSON `reply(status,{ok:false,error})`。
- `manage` 的 `disable_emergency` 与 `revoke` 分支调用 `closePeerStreams(id)`；返回对象加 `notifyEmergency`（禁用分支空操作），`stop()` 关闭所有流。`emergency_inbox` 返回增加 `receivedAt: em.receivedAt || 0`。
- `server/device-routes.mjs` `/api/emergency/start` 在 `store.save()` 后调用 `notifyEmergency`（try/catch）。
- 不要改变原有 `relayHub.deliverToAgent` 告警。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run server/local-guardian.test.mjs server/connection.test.mjs`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add server/limits.js server/companion.mjs server/device-routes.mjs server/local-guardian.test.mjs
git commit -m "feat(companion): push emergency requests over an authenticated SSE stream"
```

---

### Task 7: stdio MCP 适配器事件订阅与通知

**Files:**
- Modify: `server/companion-mcp.mjs`
- Modify: `server/mcp-rpc.mjs`
- Modify: `server/companion.mjs`
- Test: `server/local-guardian.test.mjs`
- Test: `server/mcp.test.mjs`
- Test: `server/prompt-contract.test.mjs`

**Interfaces:**
- Consumes: Task 1 的 `formatErrorReason`/`readHttpError`；Task 6 的 `/api/companion/events` 事件字段与常量 `COMPANION_EVENT_IDLE_TIMEOUT_MS`。
- Produces:
  - stdio MCP 进程在 `initialize` 响应成功后后台订阅 SSE；向 stdout 输出一行 JSON-RPC `notifications/message`：`params: { level:'warning', logger:'vigil', data:{ kind:'emergency_request', requestId, target, reason, waitEndsAt, receivedAt, text } }`。
  - SSE 传输支持 `GET`（`serveRequest`/`proxyServeRequest`/`directServeRequest` 接受 `options.method`，GET 不写 `Content-Length`），连接超时 10 秒，空闲超时 `COMPANION_EVENT_IDLE_TIMEOUT_MS`。
  - `dispatchLine` 的 `initialize` 结果 `capabilities` 增加 `logging: {}`，并对 `logging/setLevel` 请求返回 `{}`。

- [ ] **Step 1: 写失败测试**

在 `server/local-guardian.test.mjs` 新增测试 `it('pushes emergency notifications to a stdio MCP adapter and reports received state on reconnect', ...)`：

- `const peer = await connect('Push'); await local('enable_emergency', peer.id);`
- 启动 `server/companion-mcp.mjs` 子进程，env `{ ...process.env, HOME: dir, USERPROFILE: dir, VIGIL_SERVER_URL: (await local('list')).localUrl, VIGIL_COMPANION_TOKEN: peer.token }`，收集 stdout 行（readline）与 stderr；发送 `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`，断言响应 `result.capabilities.logging` 存在。
- `post('emergency/start', {target:'steam.exe', requestId:'EMG-MCP-1', reason:'急事'}, token)`；在 4 秒内等到 `method === 'notifications/message'` 行：`params.level === 'warning'`、`logger === 'vigil'`、`data.kind === 'emergency_request'`、`data.requestId === 'EMG-MCP-1'`、`data.target === 'steam.exe'`、`data.reason === '急事'`、`data.receivedAt === 0`；`data.text` 包含 `emergency_decide` 和 `receive`；任何 stdout/stderr 行不含 `peer.token` 或邀请。
- 调用 `call(peer.token,{action:'emergency_decide',requestId:'EMG-MCP-1',target:'steam.exe',decision:'receive'})`；关闭该子进程 stdin，3 秒内退出（不因 SSE 悬挂）。
- 启动第二个原子进程（同 env），initialize 后不新建申请，4 秒内收到同一请求的补发通知：`data.receivedAt > 0`，`data.text` 包含 `approve`/`deny` 且包含 `不要再次`（或等价明确不得再次 receive 的文案）；关闭 stdin 后 3 秒内退出。
- 测试 finally 中 kill 所有子进程并清理。

在 `server/mcp.test.mjs` 增加：`handleJsonRpcLine` 对 `initialize` 结果含 `capabilities.logging`，对 `{"jsonrpc":"2.0","id":6,"method":"logging/setLevel","params":{"level":"warning"}}` 返回 `result: {}`。
在 `server/prompt-contract.test.mjs` 增加：`instructions` 与 `schema.properties.requestId.description` 说明 stdio 适配器/事件通知；`requestId` 不再只说“轮询”。

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run server/local-guardian.test.mjs -t "stdio MCP adapter"`、`npx vitest run server/mcp.test.mjs server/prompt-contract.test.mjs`
Expected: 新测试失败（无 watcher/无 notification/无 logging capability）。

- [ ] **Step 3: 实现适配器 watcher、传输 GET 与文案**

`server/companion-mcp.mjs`：

- 读取/导入 `COMPANION_EVENT_IDLE_TIMEOUT_MS`。扩展 `proxyServeRequest` / `directServeRequest` 接受 `options.method || 'POST'`；仅在非 GET/HEAD 时写 body 和 `Content-Length`；`serveRequest` 透传。保留 redirect 禁止、Tailscale 直连 DNS 校验、代理 407 重试。
- 提取 `routeFor(credential)`（现有 `post()` 中的 `routes.length > 1` 探测缓存逻辑），`post` 与 watcher 复用；`post` 行为不变。
- 新增 `openEventStream(credential, signal)`：按当前 route 拼 `/api/companion/events`，headers `Authorization: Bearer ...` 与 `X-Vigil-Route`；HTTPS 调 `serveRequest(..., {method:'GET',headers,signal})`，HTTP 调 `fetch(..., {method:'GET', headers, redirect:'error', signal})`，返回 `{ok,status,body}`。
- 新增 `readErrorDetail(response)` 复用/封装 Task1 的 `readHttpError`。新增 `notifyEmergencyEvent(data)`：校验 `requestId`/`target` 非空字符串，`receivedAt = Number(data.receivedAt) || 0`，`waitEndsAt = Number(data.waitEndsAt) || 0`，`reason = typeof data.reason === 'string' ? data.reason.slice(0,500) : ''`；去重键 `${requestId}:${receivedAt > 0 ? 'received' : 'waiting'}`，有界 Set 保留最近 64 个（超出删除最早插入项）；写：
  - 未收件 text：`VIGIL 收到紧急放行申请 ${requestId}（${target}）：${reason || '未填写事由'}。请调用 vigil_request 的 emergency_inbox 获取申请，再用 emergency_decide 传 requestId、target 和 decision="receive" 开始 60 秒计时，随后 approve 或 deny。`
  - 已收件 text：`VIGIL 紧急放行申请 ${requestId}（${target}）已收件，请直接用 emergency_decide 传 requestId、target 和 decision="approve" 或 "deny"，不要再次 receive。`
  - 通过 `writeJsonLine` 写 `{"jsonrpc":"2.0","method":"notifications/message","params":{level:'warning',logger:'vigil',data:{kind:'emergency_request',requestId,target,reason,waitEndsAt,receivedAt,text}}}`。
- `writeJsonLine(value)` 统一 stdout 写一行 JSON（替换 stdio 响应直接 write）；`--call` 仍输出原 CLI JSON。
- `startEventWatch()` / `stopEventWatch()`：仅 stdio 模式（`!cli && !headless && !claimMode`）在收到合法 `initialize` 响应并写出后启动；`readline` 的 `close` 事件、`heartbeatStopped` 致命分支调用 `stopEventWatch()`。watcher 循环：
  - 每次迭代 `refreshTokenFromFile()`；无 token 时若恢复密钥有效尝试 `adoptRecovery()`，否则等 2 秒（用可 aborted 的 timer）；继续。
  - `resolveRoute` 后建立连接（连接超时 10 秒）；非 2xx 读取 `readHttpError`，401 且有恢复密钥时 switch 后立即重试一次；403/404 退避 30 秒；其他退避 1s→2s→4s→8s→16s→30s；成功重置退避并清空日志去重。日志用 `formatErrorReason`/detail，只在首次或原因变化时输出 `[vigil] 应急事件推送暂时不可用（<原因>），将继续重试。` 到 stderr。
  - 流读取：任何字节重置空闲计时器（`COMPANION_EVENT_IDLE_TIMEOUT_MS`）；按 `\n` 分行（去尾部 `\r`），空行派发当前 `event:` + 拼接 `data:`；忽略 `:` 注释；仅处理 `event === 'emergency'`；解析 JSON 调 `notifyEmergencyEvent`；流结束或出错后关闭/取消 body 并按退避重连。监听 abort 时结束循环并清理所有 timer/reader，不阻止进程退出。
- `server/mcp-rpc.mjs`：`initialize` 结果 `capabilities: { tools: {}, logging: {} }`；`dispatchLine` 处理 `method === 'logging/setLevel'` 返回 `{jsonrpc:'2.0', id, result:{}}`（notification 形式返回 null）。更新 `baseCompanionTool.description`、`instructions`、`requestId`/`decision` 属性说明：stdio 适配器可经 MCP 通知收到新应急申请（已收件时直接 approve/deny）；`emergency_inbox` 仍可查询/轮询；保留全部 action 枚举文档以满足契约测试。
- `server/companion.mjs` 的 `bootstrapPrompt` 应急行同步说明：stdio MCP 适配器保持事件流并通过 MCP 通知，仅用 `vigil-call` / `--heartbeat` 时继续轮询 `emergency_inbox` 并原样传 `requestId`/`target`。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run server/local-guardian.test.mjs server/mcp.test.mjs server/prompt-contract.test.mjs server/connection.test.mjs`
Expected: PASS（含原 HTTPS 代理与适配器测试）。

- [ ] **Step 5: 提交**

```bash
git add server/companion-mcp.mjs server/mcp-rpc.mjs server/companion.mjs server/local-guardian.test.mjs server/mcp.test.mjs server/prompt-contract.test.mjs
git commit -m "feat(companion): deliver emergency push notifications to stdio MCP adapters"
```

---

### Task 8: 文档、功能探索与收尾验证

**Files:**
- Modify: `docs/LOCAL_GUARDIAN.md`
- Modify: `docs/GUARDIAN_CHECKLIST.md`
- Modify: `docs/PRIVACY.md`
- Modify: `docs/WORKBENCH.md`
- Modify: `README.md`
- Modify: `README_EN.md`
- Modify: `CHANGELOG.md`
- Modify: `src/engine/exploration.ts`
- Possibly Modify tests: `src/engine/exploration.test.ts` / `server/prompt-contract.test.mjs` if exact strings asserted

**Interfaces:**
- Consumes: 前面所有任务的最终行为与常量；不新增 `vigil_request` action，不改 `COMPANION_ACTIONS`。

- [ ] **Step 1: 更新功能探索与文案**

- `src/engine/exploration.ts` 的紧急恢复 tour step `body`（约 755 行）补充：stdio MCP 适配器连接后保持事件流，有新申请时收到 MCP 通知；仅用 `vigil-call` 或 `--heartbeat` 时仍用 `emergency_inbox` 查询；已收件时直接 `approve/deny`。`companion` prompt/摘要如需提到脚本直接输出核对码，保持 6 位数字与确认流程不变，不改变 selector / target / waitFor。
- 同步 `docs/LOCAL_GUARDIAN.md`：
  - bootstrap 章节：脚本先 `--claim` 并直接打印 6 位核对码（安装服务失败已打印、profile 已保存，可重跑 `install-service.sh`）；`vigil.env` 使用绝对 `VIGIL_COMPANION_PROFILE_DIR`；非 root 只用用户级 systemd 或后台守护，不再 sudo；root 仅目录/祖先归 root 且不可被组/其他写时安装；删除旧的“root、sudo -n 或用户级 systemd”描述。
  - 应急通道：stdio MCP 适配器订阅 SSE 并收到 MCP 通知，事件字段含 `receivedAt`；`emergency_inbox` 也返回 `receivedAt`；仅 CLI/headless 继续轮询；MCP 宿主是否展示通知由宿主决定。
  - 心跳章节：失败日志会记录具体原因（脱敏、去重）。
- `docs/GUARDIAN_CHECKLIST.md`：更新第 3 条 bootstrap 检查（核对码直接输出、LF、绝对 profile、失败保留码、root 拒绝用户目录）；新增应急 SSE/MCP 通知、断线、撤销/禁用、已收件补发检查；补充 `add_goal` 错误详情与心跳日志原因检查。
- `docs/PRIVACY.md`：说明仅已开启「应急审批」的已配对助手可接收 SSE 应急事件字段（`requestId/target/reason/waitEndsAt/receivedAt`），仅内存事件流不新增持久化；通知不包含邀请/token/密钥。
- `docs/WORKBENCH.md`：如提及应急或连接流程，补一句 stdio MCP 助手会收到应急申请通知，网页演示不连接真实助手（保持 `DevAssistantPreview` 与 EmergencyModal 现有模拟行为不变）。
- `README.md` / `README_EN.md`：应急通道段落补一句 stdio MCP 助手可收到实时通知、其他接入仍可轮询；不改变工具数量与版本数字。
- `CHANGELOG.md` 的 `[Unreleased]` 增加本次修复条目（SSE 推送与 MCP 通知、bootstrap 直接输出核对码与 LF/绝对路径/安全 systemd、错误详情与心跳日志原因、版本提示一致）。

- [ ] **Step 2: 运行文档相关测试**

Run: `npx vitest run src/engine/exploration.test.ts server/prompt-contract.test.mjs src/engine/engine.test.ts`
Expected: PASS；若有精确字符串断言随新事实更新。

- [ ] **Step 3: 提交**

```bash
git add docs/LOCAL_GUARDIAN.md docs/GUARDIAN_CHECKLIST.md docs/PRIVACY.md docs/WORKBENCH.md README.md README_EN.md CHANGELOG.md src/engine/exploration.ts src/engine/exploration.test.ts
git commit -m "docs: document companion push, bootstrap flow and feedback fixes"
```

---

### Task 9: 全量验证与交接

**Files:** 无新改动（仅验证；如发现失败回到对应任务修复并更新其提交）。

- [ ] **Step 1: 运行全量自动化检查**

Run: `npm test`
Run: `npm run build:web`
Run: `npm run check:hygiene`
Run: `git diff --check`
Expected: 全部退出码 0；记录任何警告。

- [ ] **Step 2: 运行开发预览与既有 smoke（按环境可用性）**

- 从当前工作树运行 `npm run dev`，根据输出的 `.vigil-dev-server.json` 端口打开页面：检查设置页「升级、迁移与手动接入」文案结构、紧急恢复弹窗与功能探索/Ctrl+K 条目，确认窄窗口无入口遮挡。
- 若环境具备 Python Playwright/Chromium，运行 `npm run build:web` 后 `npm run smoke:goal-workflow` 与 `npm run smoke:guardian`（或说明未运行原因）。
- 检查 `DevAssistantPreview` 现有配对/权限模拟与 EmergencyModal 模拟仍可用（本次未新增桌面控制）。

- [ ] **Step 3: 交接说明**

在最终回复中写明：改动的文件/功能入口、实测命令结果、已验证的模拟范围、以及未实测项（尤其真实 Linux systemd 安装、真实 Tailscale Serve/HTTPS 代理流式 SSE、特定 MCP 宿主是否唤醒模型），并确认设计文档与实现一致。
