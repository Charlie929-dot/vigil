# 应用内更新下载：取消、超时重试与断点续传设计

- 日期：2026-12-25
- 状态：已确认
- 关联模块：`electron/updater.ts`、`electron/sharedTypes.ts`、`electron/main.ts`、`electron/preload.ts`、`src/types.ts`、`src/engine/useAppUpdate.ts`、`src/components/SettingsDrawer.tsx`

## 1. 背景与目标

用户反馈在「应用版本与更新」下载 `VIGIL-Setup-2.13.0-nightly.39.exe` 时一直卡在 `1%`，且界面上无法取消，更新渠道下拉框与「检查更新」按钮也被锁定，只能强退或重启应用。

代码排查确认现有 `AppUpdater` 存在以下缺口：
- `checkForUpdates()` 有 12 秒 `AbortController` 超时，但 `downloadUpdate()` 没有任何 `signal`、连接超时或流空闲（stall）超时；`SHA256SUMS.txt` 拉取与安装包流读取均可无限挂起。
- `downloadUpdate()` 没有 `cancelDownload()`，也没有对应的 IPC / UI 取消入口。
- 下载期间 `fileStream.once('drain', resolve)` 未监听 `error` / `close` / abort，异常时可能永远悬空。
- `downloading` 状态只展示百分比与文件名，无法区分「慢」还是「卡死」；遇到弱网/GitHub CDN 阻塞时没有断点续传、自动重试或「在浏览器中下载」的退路。

### 目标（Goals）
1. **随时可取消**：下载（含拉取 `SHA256SUMS.txt` 与重试等待）期间提供「取消下载」按钮，点击后立即中止请求、释放文件句柄、解锁渠道切换与「检查更新」，并保留已校验归属的 `.part` 进度供后续续传。
2. **卡死检测与自动重试**：为 `SHA256SUMS.txt`、安装包响应头、数据流空闲分别设置超时；遇到瞬态错误（网络中断、超时、HTTP 408/429/5xx）按有界退避自动重试。
3. **安全断点续传**：使用 `VIGIL-*.exe.part` + `.part.json` 临时文件与 HTTP `Range` / `If-Range` 续传；完整下载后必须通过全量 SHA-256 校验（以及既有 Authenticode 校验钩子）才重命名为目标 `.exe`。
4. **进度可观测与浏览器兜底**：显示已下载/总大小、实时速度、重试状态与「已保留进度」提示；提供「在浏览器中下载」作为兜底入口（经主进程白名单校验）。
5. **桌面与网页预览一致**：`useAppUpdate` 在 `!desktop` 预览模式下复用相同的 UI 和状态转换，支持体验进度变化、取消与继续下载（不触发真实网络请求或外部跳转）。

### 非目标（Non-Goals）
- 不引入多线程分片下载（避免增加 Range/文件空洞/风控复杂度）。
- 不接入第三方镜像或代理服务；仅使用既有 GitHub 发布域名白名单。
- 不改变 `latest.json` ECDSA 签名校验、`SHA256SUMS.txt` 一致性校验或 `updateHandoff` 安装交接流程。
- 不修改外部助手 API 或 `server/` 模块。

### 反目标（Anti-Goals）
- 不得因为引入 `.part` 续传而跳过或弱化全量 SHA-256 / 签名校验。
- 不得将未校验或仅完成一部分的 `.part` 当作安装包暴露给 `newestUpdatePackage()` 或 `installDownloadedUpdate()`。
- 不得在取消后立刻重新下载或切换渠道时触发 Windows 文件锁竞争（`EBUSY`）或让旧异步流程覆盖新状态。
- 不得允许渲染进程向 `shell.openExternal` 传递任意 URL。

## 2. 方案选择（Approaches）

| 方案 | 内容 | 权衡 | 结论 |
|---|---|---|---|
| A：最小止损 | 仅加取消按钮与空闲超时，失败即删半成品重下 | 改动最小，但弱网下载大安装包时每次卡顿都要从 0 重来 | 未选 |
| B：可观测 + 兜底 | 在 A 上增加大小/速度显示与浏览器下载入口 | 体验改善明显，但仍无法在应用内从断点恢复 | 未选 |
| C：完整弱网支持 | B + `.part` 断点续传 + 有界自动重试 | 状态机与边界测试略多，但最贴合 GitHub 大文件弱网场景 | **用户已选定** |

## 3. 安全与可靠性不变量（Preflight Design）

1. **信任边界与 Fail-Closed**：
   - `%TEMP%\vigil-update` 为普通用户可写目录，`.part` 与 `.part.json` 仅作为不可信的续传缓存。
   - 文件名严格来自 `path.basename(installer.name)` 且须满足 `isUpdatePackageName`（不从 `.part.json` 或外部输入拼接路径）。
   - `.part.json` 仅保存 `{ sha256, etag?, lastModified?, totalBytes? }`。解析失败、字段非法、`sha256 !== expectedHash` 或 `.part` 大小异常时，必须丢弃 `.part` 和 `.part.json` 并从 0 字节重新下载。
   - 服务器返回 `206` 时严格校验 `Content-Range: bytes <start>-<end>/<total|*>`，要求 `start === offset`、`end >= start` 且已知 `total` 一致；任一不符则丢弃 `.part` 从 0 重下，绝不盲目追加。
   - 完整下载后必须重新计算整个 `.part` 的 SHA-256，与 `expectedHash`（及签名清单中的 `installer.sha256`）完全一致后才 `renameSync` 为最终 `.exe` 并删除 `.part.json`；校验失败立即删除相关临时文件并 Fail-Closed 进入 `error`。
   - 浏览器打开下载页走主进程专用 IPC `vigil:update-open-download`，优先打开 `AppUpdater` 自身记录的 `installerAsset.browser_download_url`（直链下载，与按钮文案「在浏览器中下载」一致），仅当无 `installerAsset` 时回退到 `state.releaseUrl`；两者均必须通过 `isAllowedDownloadUrl(url, false)`（强制 `https:` + GitHub 白名单）校验。
2. **单一数据源（SSOT）**：
   - 下载超时、重试上限、退避间隔与缓存后缀常量集中在 `electron/updater.ts`；`AppUpdateState` 同步维护于 `electron/sharedTypes.ts` 与 `src/types.ts`（字段一致）。
3. **容量、超时、重试与并发边界**：
   - `SHA256SUMS.txt` 拉取超时：`15_000 ms`（`AbortController`），瞬态错误与安装包下载共享同一有界重试预算。
   - 安装包请求响应头超时：`20_000 ms`。
   - 数据流空闲（stall）超时：`20_000 ms`（每次收到非空数据块重置）。
   - 自动重试上限：连续最多 `3` 次（若本次尝试累计推进 `>= 512 KB` 则重置连续计数），单次用户发起的下载硬上限 `8` 次总尝试；退避 `2s -> 4s -> 8s`（等待期间可立即被取消）。
   - 仅瞬态错误自动重试：网络错误、Abort/超时触发的尝试中断、HTTP `408 / 429 / 500 / 502 / 503 / 504`；永久错误（`400 / 401 / 403 / 404 / 410` 等）不自动重试，直接进入 `error`。
   - `canRetryDownload` 真值表（决定 `error` 态是否显示「重试下载」以及 `runAutoCheck()` 是否跳过自动重检）：
     - `true`：瞬态错误耗尽重试上限（保留 `.part`）、终态 SHA-256 不匹配（已删 `.part`）、持续 `416`/非法 `Content-Range`（已删 `.part`）、安装包请求 `403`（可能是 GitHub CDN 临时签名过期，手动重试可重新获取重定向）。
     - `false`：无 `installerAsset` / `checksumAsset`、无法定位缓存目录、`manifestHash` 与 `SHA256SUMS.txt` 不一致、`SHA256SUMS.txt` 缺少目标条目、`400 / 401 / 404 / 410`（需重新「检查更新」）。
   - `416 Range Not Satisfiable`：清理 `.part` 与 `.part.json`，从 0 字节重下一次（计入总尝试上限）。
   - `200 OK`（服务器忽略 `Range` 或 `If-Range` 失效）：以 `flags: 'w'` 截断 `.part` 从 0 重写，更新 sidecar。
   - 并发/生命周期守卫：
     - 用 `this.downloading = controller` 令牌识别当前下载任务；所有 `await` 后及 `catch/finally` 均检查 `this.downloading === controller`。
     - 用 `this.lastDownloadCleanup` Promise 序列化旧写入流关闭，新一次 `downloadUpdate()` 在打开 `.part` 前先 `await` 旧流关闭完成，避免 Windows 文件锁冲突。
     - `write` / `drain` 辅助函数同时监听 `drain`、`error`、`close` 与 `signal` 的 `abort`，确保不会悬空。
     - `runAutoCheck()` 在 `phase === 'error' && state.canRetryDownload` 时跳过自动重检，避免 60 秒后或唤醒/联网恢复时清掉 `installerAsset` 和可恢复的重试状态（用户仍可手动点「检查更新」）。
     - `stopAutoChecks()` 同步中止 `this.downloading` 并清除重试定时器。
4. **缓存清理与跨重启续传**：
   - `isUpdatePackageName` 仅匹配 `*.exe`；`newestUpdatePackage` 仅返回 `.exe`（保持既有行为）。
   - `pruneUpdateCache(dir, keepExePath)` 保留 `keepExePath` 及其对应的 `.part` / `.part.json`，清理其他旧版本的 `.exe`、`.part` 和 `.part.json`。
   - 启动时 `pruneStaleDownloads()` 比较最新 `.exe` 与最新 `.part`（需存在同名 `.part.json`）的修改时间：若 `.part` 更新，则以该 `.part` 对应的 `.exe` 路径作为 `keepExePath`，保证重启后未完成的断点进度不被误删；旧版本的 `.exe`/`.part`/`.part.json` 仍会被清理。
   - `checkForUpdates()` 进入 `available` 时若发现匹配 `installer.sha256`（来自已验签 `latest.json`）且 `0 < size <= totalBytes`（无 `totalBytes` 时要求 `size > 0`）的 `.part` + `.part.json`，自动填充 `receivedBytes`、`totalBytes`、`percent`，重启或重新检查后也能直接看到「继续下载 vX」。

## 4. 状态与接口设计

### `AppUpdateState` 增量字段（全部可选，向后兼容）
```ts
bytesPerSecond?: number;   // 平滑后的实时下载速度（B/s）
retrying?: boolean;        // 是否正在等待或执行自动重试
retryAttempt?: number;     // 当前重试次数（1..maxRetries）
maxRetries?: number;       // 连续重试上限（默认 3）
canRetryDownload?: boolean;// 处于 error 时是否可直接点「重试下载」而无需重新检查
```
说明：复用既有 `receivedBytes`、`totalBytes`、`percent`、`assetName`、`releaseUrl`、`error`。当用户取消并回到 `available` 时，保留 `receivedBytes` 与 `totalBytes`（以磁盘上有效 `.part` 大小为准），界面据此区分「下载 vX」与「继续下载 vX」。

### 新增 IPC 与 preload 方法
- `vigil:update-cancel` -> `window.vigilDesktop.cancelUpdateDownload?.(): Promise<AppUpdateState>`
  - 若当前在 `downloading`（含拉取校验文件、流下载、重试等待），立即中止并清理定时器，同步把状态置为 `available`（保留 `installerAsset`/`checksumAsset` 与当前 `.part` 大小）。
  - 若不在 `downloading`，幂等返回当前状态。
- `vigil:update-open-download` -> `window.vigilDesktop.openUpdateDownload?.(): Promise<boolean>`
  - 由主进程从 `updater.getBrowserDownloadUrl()` 获取经过 `isAllowedDownloadUrl(url, false)` 校验的 URL 并调用 `shell.openExternal(url)`（优先直链 `installerAsset.browser_download_url`，缺失时回退 `state.releaseUrl`）；无合法 URL 时返回 `false` 且不外跳。

### 内部 `downloadUpdate()` 流程
1. 若 `phase === 'checking' | 'downloading' | 'verifying' | 'installing'` 直接返回当前状态；若无 `installerAsset` / `checksumAsset` 返回错误（`canRetryDownload: false`）。
2. 等待可能尚未结束的 `lastDownloadCleanup`。
3. 若尚未在本轮确认 `expectedHash`，进入有界重试循环先拉取并解析 `SHA256SUMS.txt`（带 `signal` 和 15s 超时，瞬态错误共享重试预算）：核对与签名清单 `installer.sha256` 一致，不一致或缺项立即 Fail-Closed 进入 `error`（`canRetryDownload: false`）。
4. 若 `targetPath`（`.exe`）已存在且 SHA-256 匹配，直接清理 `.part`/`.part.json` 并进入 `ready`（保留既有缓存复用行为）。
5. 清理旧版本缓存（保留当前 `targetPath` 及其 `.part`/`.part.json`）。
6. 校验 `.part.json` 与 `.part`：
   - 不匹配或损坏 -> 删除 `.part` 与 `.part.json`，从 0 开始。
   - 若 `.part` 大小已等于或大于已知 `totalBytes` 且 `totalBytes > 0` -> 先尝试校验 SHA-256；匹配则直接 rename 为 `targetPath` 进入 `ready`，不匹配则删除从 0 重下。
7. 在同一有界重试循环内执行安装包下载：
   - 构造请求头：`User-Agent`、`Accept-Encoding: identity`；若 `offset > 0` 则加 `Range: bytes=${offset}-`，有 `etag` 或 `lastModified` 时加 `If-Range`。
   - 连接超时 20s 发起 `fetchAllowedUpdateAsset`（逐跳域名白名单）。
   - 处理 `200` / `206`（严格校验 `Content-Range`）/ `416` / 瞬态错误 / 永久错误。
   - 流读取循环内挂 20s 空闲 watchdog；约每 120ms 节流推送 `receivedBytes`、`totalBytes`、`percent`、`bytesPerSecond`（使用滑动窗口/EMA 计算，避免刚启动跳变剧烈）。
   - 写完后等待写入流关闭，若 `this.downloading !== controller` 直接退出且不改状态。
8. 切换 `phase: 'verifying'`，计算 `.part` 全量 SHA-256：
   - 通过 -> `renameSync(partPath, targetPath)`，删除 `.part.json`，进入 `ready`。
   - 失败 -> 删除 `.part` 与 `.part.json`，进入 `error`（`canRetryDownload: true`）。

### UI 交互草图（`SettingsDrawer`「应用版本与更新」卡片）

下载中：
```text
应用版本与更新  v2.13.0-nightly.38
发现新版本时，悬浮球会显示提醒。
更新渠道 [Nightly ▾]（下载中禁用） 此版本可能不稳定。

正在下载 VIGIL-Setup-2.13.0-nightly.39.exe…      12%
▓▓▓░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░
11.4 / 95.0 MB · 1.2 MB/s

[检查更新（禁用）]  [取消下载]  [在浏览器中下载]
```

重试中：
```text
连接中断，正在重试 (1/3)…                         12%
▓▓▓░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░
已保留 11.4 / 95.0 MB · 等待重连…

[检查更新（禁用）]  [取消下载]  [在浏览器中下载]
```

已取消 / 待续传（`available` 且 `receivedBytes > 0`）：
```text
已下载 11.4 / 95.0 MB（可继续下载）

[检查更新]  [继续下载 v2.13.0-nightly.39]  [在浏览器中下载]
```

失败（`error`）：
```text
下载连接超时，已保留 11.4 MB 进度，可重试或改用浏览器下载。

[检查更新]  [重试下载]  [在浏览器中下载]
```

### 网页预览（`useAppUpdate.ts`）
- `!desktop` 模拟模式下：
  - 下载期间使用可取消的 `setTimeout` 逐步推进 `percent`、`receivedBytes`、`totalBytes`、`bytesPerSecond`。
  - 点击「取消下载」立即停止定时器并回到 `available`，保留当前进度以展示「继续下载 vX」。
  - 点击「在浏览器中下载」在模拟态不跳转外链，只显示明确标注的模拟提示（或禁用并说明仅桌面端可用）。

## 5. 测试计划（含负向与边界用例）

在 `electron/updater.test.ts` 中新增覆盖：
1. **主动取消**：在流下载阻塞期间调用 `cancelDownload()`，验证请求中止、状态回到 `available`、保留已写入 `.part` 进度、`receivedBytes` 准确，且旧 promise 结束后不覆盖状态。
2. **取消后立即重下（防竞争）**：`cancelDownload()` 紧跟 `downloadUpdate()`，验证新下载正常完成且通过校验，不发生旧流覆盖或清理新文件。
3. **断点续传（206）**：先写入部分 `.part` 与匹配 `sha256`/`etag` 的 `.part.json`，验证发起 `Range: bytes=<offset>-` 与 `If-Range`，校验 `Content-Range` 后追加写入，最终全量 SHA-256 校验通过并 rename 为 `.exe`。
4. **服务器忽略 Range（200）**：返回 `200 OK` 全量内容时，验证截断覆盖 `.part` 而非追加拼接，最终文件正确。
5. **416 Range Not Satisfiable**：返回 `416` 时，验证删除 `.part` 并自动从 0 字节重下成功。
6. **非法 Content-Range 拒绝追加**：`206` 的 `start !== offset` 或缺失/畸形 `Content-Range` 时，拒绝追加并回退从 0 重下或报错。
7. **不可信 `.part` / `.part.json` 保护（Fail-Closed）**：
   - `.part.json` 的 `sha256` 与 `expectedHash` 不一致或 JSON 损坏 -> 丢弃旧 `.part` 从 0 重下。
   - `.part` 拼完后 SHA-256 不匹配 -> 删除 `.part` 与 `.part.json`，返回 `error`，绝不生成/保留目标 `.exe` 或进入 `ready`。
8. **空闲超时与自动重试**：
   - 模拟首段数据后流挂起超过 stall timeout（fake timers），验证自动中止并带 `Range` 重试后成功。
   - 模拟持续瞬态错误（如 `503`），验证严格在连续重试上限后停止并进入 `error`（`canRetryDownload: true`）。
   - 模拟永久错误（`404`/`403`），验证**不重试**直接进入 `error`。
   - 重试退避等待期间调用 `cancelDownload()`，验证定时器立即清除且不再发起新请求。
9. **缓存清理、跨重启续传与浏览器 URL 校验**：
   - `pruneUpdateCache` 清理旧版本的 `.part` 与 `.part.json`，保留当前目标对应文件；`newestUpdatePackage` 忽略 `.part`。
   - 启动 `pruneStaleDownloads()` 在 `.part` 比旧 `.exe` 更新时保留 `.part` 供跨重启续传；`checkForUpdates()` 对匹配 `installer.sha256` 的 `.part` 回填 `receivedBytes`/`totalBytes`/`percent`。
   - `runAutoCheck()` 在 `phase === 'error' && canRetryDownload === true` 时不覆盖当前可重试状态。
   - `getBrowserDownloadUrl()` 优先返回合法 `installerAsset.browser_download_url`，缺失时回退合法 `state.releaseUrl`，并拒绝非 GitHub / `http:` 地址返回 `undefined`。
10. **文档/入口检查**：
    - `npm test`、`npm run build:web`、`npm run check:hygiene`、`git diff --check`。
    - 在开发预览（`npm run dev`）走一遍模拟下载、进度显示、取消与继续下载（桌面真实 GitHub Range 续传需在 Electron 打包/开发态或本地回环服务实测并如实标注）。

## 6. 留给实现阶段确认的细节
- 实时速度平滑算法（建议 1s 窗口差分 + 轻度 EMA，避免单 chunk 抖动）。
- 字节格式化工具（`B / KB / MB`，保留 1 位小数）可内联在 `SettingsDrawer.tsx` 或放到轻量工具函数。
- 视情况微调 `src/engine/exploration.ts` 中 `updates` 条目摘要（若提及「支持取消和续传」即可，不新增目录项）。
