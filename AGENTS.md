# VIGIL 项目协作规则

## 修复或优化前先查提交历史

- 开始修复或优化前，先用 `git log --oneline -- <相关路径>` 查找相关提交。必要时用 `git log --grep="<关键词>"` 搜索提交说明，或用 `git log -S "<函数名或界面原文>"` 追踪代码变更。
- 对相关提交用 `git show <SHA>` 核对改动原因、实际差异和回归测试，再结合当前代码确定方案，保留仍适用的行为和兼容约束。简要说明影响方案的提交及依据。未找到相关提交或本地历史不完整时，如实说明并继续排查。

## 用户可见功能的交付

- 新增或调整用户功能时，同步检查桌面应用、`npm run dev` 网页预览、功能探索和 Ctrl+K。主界面、设置或相关页面需要有用户能找到的操作入口。只改后端、类型、测试或文档不能算完成界面交付。
- 让预览和桌面复用同一套 React 组件、状态转换和提示词。能在浏览器执行的功能直接使用真实实现。依赖 Electron、系统权限、外部助手或后台事件的功能，在网页开发模式提供明确标注的模拟入口和可交互的样例，覆盖关键状态和操作结果。首次打开和小窗口都应能找到入口。
- 通过 `src/components/DevDesktopStage.tsx` 接入开发专用场景。示例数据只在开发环境使用，和真实配置、任务、探索进度隔离。不得自动连接外部服务、写入真实凭证、向外发送消息或放宽生产权限来做演示。真实接入条件要在界面上说明。
- 在 `src/engine/exploration.ts` 的功能目录中添加新功能或补充现有指引，同时更新实际入口、探索条件、操作步骤及适用的配置提示词。功能探索和 Ctrl+K 共用目录，已探索的条目仍可重看。打开指引或复制文字不能算作配置成功。纯内部改动无需增加条目。
- 修改功能时一并维护相关测试和使用文档。对新增、改名或移除的入口，检查旧指引、搜索词和快捷入口是否仍然准确。

## 助手 API 与交互的维护审查

涉及外部助手、内置 MCP、Guardian 或中继交互的 action、字段、回执、权限、连接方式或文案变更时，同一轮必须核对所有相关交互面，不能只改一个枚举、入口或测试。

- **交互面清单**：
  - 外部助手入口：`server/companion.mjs`（配对、`/api/companion`、`/mcp`、邀请提示词、管理动作）、`server/companion-mcp.mjs`（stdio 转发、字段解构、多路径与凭证）、`server/mcp-rpc.mjs`（`vigil_request` 的 enum、字段、描述和 instructions）、`server/local-guardian.mjs`（本机路由与权限）、`server/assistant-requests.mjs`（目标队列、投影、回执与去重）、`server/guardian-rules.mjs`（规则协作）。
  - 其他助手与设备交互：`server/mcp.mjs`、`server/index.mjs`、`server/relay.mjs`、`electron/sync.ts`、`electron/relayClient.ts`、`electron/main.ts`、`electron/preload.ts`，以及桌面状态 `src/engine/goals.ts`、`src/engine/useGoals.ts`。
  - 用户可见入口与说明：`src/engine/exploration.ts`（功能目录、提示词、搜索词）、`src/components/CompanionPanel.tsx`、`src/components/DevAssistantPreview.tsx`、`README.md`、`README_EN.md`、`docs/` 下相关说明。
- **维护检查项**：
  1. **入口同步**：新增或改名 action 时同步更新 schema enum、描述、instructions、stdio 转发字段、本地路由白名单、正文大小限制和未知 action 的 Fail-Closed 拒绝；核对 HTTP、Streamable HTTP MCP、stdio 适配器、桌面管理通道和模拟入口都能到达同一逻辑。
  2. **权限与状态**：核对所有权、禁用 `goals`/`rules`/`emergency`、撤销与旧凭证、请求编号幂等指纹、`baseRevision`/`targetRevision`、冲突错误、容量与 3000 项上限、跨日/回滚/已删除恢复、投影只返回该助手自己写入的数据。区分 `accepted`、`pending`、`synced` 的含义及桌面 5 秒/30 秒同步和 90 秒快照失效行为。
  3. **桌面与预览**：检查 reducer、历史/回收站/选中态、权限开关与错误提示，并为依赖外部助手或后台事件的新交互在 `DevAssistantPreview` 提供可交互模拟，不连接真实服务或放宽生产权限。
  4. **文档与文案**：同步维护 `docs/LOCAL_GUARDIAN.md`、`docs/PRIVACY.md`、`docs/external-agent-today-goals.md`、`docs/goal-workflow.md`、`docs/WORKBENCH.md`、`docs/GUARDIAN_CHECKLIST.md` 及 README/EN；核对功能探索与 Ctrl+K 的步骤、搜索词和提示词，删去过时承诺，保留权限、隐私、删除和离线风险提示。
  5. **测试与契约**：补齐各入口的正向与负向测试，至少覆盖 HTTP/MCP/stdio 透传、非所有者/禁用/撤销拒绝、版本冲突、重复编号幂等、容量与请求大小边界、同步后列表或确认结果、桌面 reducer/历史/回收站，以及提示词 token 契约；旧 action 的指纹或兼容回执须保持不变。可稳定检测的错配补契约测试或 `scripts/check-hygiene.mjs`。action 列表、数量/时长上限等常量只在一处定义（如 `server/limits.js`、`server/mcp-rpc.mjs`），schema 与各处提示词由常量生成或由契约测试强制同步；新增 action 时，enum 的每个值都必须出现在工具描述或 instructions 中。
- 小审查随 diff 核对全部受影响的交互面和未改但共用枚举/提示词的入口，并在交接中写明实测与未实测范围。大审查不局限 diff，按清单通查所有助手交互面、文档、提示词和测试是否漂移。

## 用户可见文案审查

- 小审查随 diff 核对控件、提示、占位符和错误信息，删去重复防呆、无关实现细节与过时说明。大审查对照实际行为通查桌面端、网页预览、功能探索、Ctrl+K 和使用文档，核对术语、入口和功能状态。
- 保留不可逆操作、数据丢失、权限、真实外发、模拟环境和其他实际风险提示。区分历史记录、兼容提示与当前操作说明。可稳定检测的错配补契约测试或卫生检查。

## 验证与交接

1. 先核对工作目录、Git 分支和开发服务实际加载的源码。开发预览优先使用 `npm run dev` 的首选端口 4173（可用 `VIGIL_DEV_PORT` 指定首选端口）；端口被占用时自动探测下一个空闲端口，并把实际地址写入 `.vigil-dev-server.json`。`npm run dev` 与 `npm run dev:app` 遇到占用一律递增端口，保留所有已有服务（包括其他工作树的 Vite）。验证与交接使用本工作树实际启动的地址。不要复用来源不明或旧工作树的开发服务。
2. 从当前工作树运行 `npm run dev`。在干净的浏览器环境中从用户能看到的入口实际走一遍核心操作，包括首次使用、已有数据和必要的失败状态。仓库已有的浏览器回归可用 `npm run smoke:exploration`、`npm run smoke:goal-workflow`、`npm run smoke:guardian` 运行（需先 `npm run build:web` 并安装 Python Playwright；未设置 `VIGIL_CHROMIUM` 时会自动使用系统 Chrome/Edge，找不到才回退 Playwright 自带 Chromium，`smoke:goal-workflow` 还会读取 `.vigil-dev-server.json` 的端口）。检查窄窗口下任务栏没有遮住入口。桌面专属行为另用 Electron 验证，写清模拟和实测范围。当前环境无法查看实际渲染或运行浏览器时，在交接中明确写“未查看实际渲染/未实测”及原因，不得声称已验证。
3. 运行 `npm test`、`npm run build:web`、`npm run check:hygiene` 和 `git diff --check`。如有未验证的项目，交接时说明原因。
4. 涉及界面改动时，交接中直接提供实际渲染的截图预览，展示改动后的关键状态，涉及窄窗口布局时另附窄窗口截图。使用隔离样例，避免展示真实凭证或私人数据；无法截图时说明原因和未验证范围。
5. 交接时说明从哪里打开功能、如何触发关键状态、哪些需要真实桌面或服务。如果功能只在独立工作树中，提供准确的启动目录及地址。

## 安全与可靠性不变量

- **权限最小化**：普通用户可写目录（如 `%LOCALAPPDATA%`、`authorized-quit.flag`、`.dpapi-enforced`）一律视为不可信。禁止以 `-RunLevel Highest` / 管理员权限运行用户可写路径上的可执行文件或脚本。
- **默认 Fail-Closed**：公钥/签名/密文/权限校验失败时必须拒绝启动、拒绝请求或锁定，不得静默降级或无加密明文落盘敏感凭证。
- **打包态隔离**：开发/调试/测试环境变量（如 `VIGIL_UPDATE_URL`）在 `app.isPackaged === true` 时必须失效；更新下载与重定向仅限受信任的发布域名。
- **外发请求防护**：服务端与桌面端的外发 `fetch` 须禁止自动跟随重定向（`redirect: 'error'` 或逐跳白名单校验），并拦截元数据段、链路本地与 IPv4-mapped IPv6 地址。
- **跨层策略单源**：改动 `server/policy.js`、`electron/browserBridge.ts` 或 `extension/policy.js` 任一端的优先级或规则字段时，必须同步核对另两端并补齐回归测试（尤其宵禁、`allowedDomains`、`bypassCurfew`、`tempAllow` 交互）。
- **异步与资源边界**：内存队列、撤销集合、响应体、线程/子进程重启、WebSocket 发送必须设上限与回收逻辑；`await` 后复检 `started / enabled / mounted`；React 副作用须保持依赖稳定并在卸载时清理定时器/监听/全局 DOM 样式。
- **信任锚单一来源**：权威公钥与离线信任状态只能来自 DPAPI 保险库；保险库缺失、损坏或解密失败且存在强制标记时必须锁定，禁止从明文配置重建信任锚或降级为无加密凭证。
- **定时令牌规范化**：`quit1` / `curfew1` / `revoke1` 验签须严格校验编码（Base64、低 S），吊销键只依赖规范载荷，不接受 padding、空白或高 S 等签名变体。
- **更新完整性**：更新清单必须独立签名并由内置发布公钥验签，安装包安装前再次校验 SHA-256 并在配置发布指纹时校验 Authenticode；任一校验失败即拒绝安装，不得回退到未签名流程。
- **模态与全局浮层**：`showModal()` 前检查 `dialog.open` 并在清理时关闭；App 级弹窗、抽屉或引导打开时，全局提醒与浮层不得覆盖或拦截后台操作，重复触发须幂等。

## 审查节奏（联动全局 Skill）

本文件是项目规则的单一来源；PR 模板、`CONTRIBUTING.md` 与全局 Skill 只引用或摘要，不再复制维护另一份完整清单。审查是否到期以 `docs/AUDIT_STATE.md` 记录的基线日期、提交与遗留项为准。

- **开发前（涉及安全边界/跨层/新状态机）**：参考 `preflight-design`，先写清信任边界、Fail-Closed 行为、单一数据源、容量上限与负向测试。
- **每次改动提交前（小审查）**：参考 `small-review`，基于 `git diff` 独立核对上面的安全不变量、状态机生命周期、跨层联动、助手 API 与交互维护清单、负向测试和脚本/文档清理。
- **发版前 / 跨信任边界大改后 / 定期（大审查）**：参考 `large-audit`，按「服务端与网络 / 助手 API 与交互 / 桌面与原生 / 前端生命周期 / 扩展与 CI 文档」多视角独立审查，逐项核对所有助手交互面的入口、权限、文案和测试，并将新发现沉淀回 `scripts/check-hygiene.mjs`、契约测试或本文件，同时更新 `docs/AUDIT_STATE.md`。

## 从开发到发布

1. 开发前按上文判断设计审查和大审查是否到期。提交前运行 `npm run verify`，完成小审查，记录基线、范围、发现、修复和未覆盖项。暂存新文件后再检查空白。原生 watcher 变动另跑 Cargo 测试和 Clippy。
2. **UI/UX 专项审查**。界面改动运行 `npm run ui-review`，并按「验证与交接」实测。对照改动前后检查视觉层级、术语与间距、入口可发现性、完成任务的操作路径。覆盖首次、已有数据、空白、加载、失败重试、键盘焦点与 Esc 返回、窄窗及 125%/150% 缩放。确认可读性、焦点可见、无截断遮挡，附关键截图和未覆盖项。自动回归无法判定视觉质量或真实 Electron 行为。
3. **收到“推送”时**，先核对分支、目标和全部待推提交，复核已有审查证据，对缺失范围补小审查及适用专项。运行 `npm run push:check`。工作区不干净、远端分叉、验证失败或来源不明时停止，保留现场，禁止夹带提交、强推或自动覆盖。首次发布分支或非标准上游需核实目标与基线，手动执行同等检查。
4. 仅在用户要求推送时将已核对的完整 SHA 普通推送到对应分支，例如 `git push origin <SHA>:refs/heads/main`。用 `git ls-remote` 核对远端 SHA。按仓库、事件、分支、SHA 和本次触发时间跟踪 Actions 到终态。main 查看 Release 内的 CI 和 Nightly，master 与 PR 查看 CI，正式标签另查 Release 下游任务。无匹配运行、无权限、取消和超时分别报告，不得当作成功。交接提交范围、验证复用情况、运行链接及结论。
5. **正式发版**。核对版本、变更摘要、升级兼容性、扩展独立版本和商店发布范围，完成大审查。在隔离 Windows 环境验证全新安装、旧版升级、数据保留、扩展连接、卸载与回退，确认有已知可用版本和备份。在 `docs/AUDIT_STATE.md` 单独一行记录 `VIGIL-REVIEW vX.Y.Z <候选提交完整40位SHA> <UTC日期YYYY-MM-DD> <审查报告位置及结论>`，同版本只保留一条有效记录。提交记录后执行 `npm run release-check -- vX.Y.Z`。候选提交必须是祖先，之后只允许审查记录文件有净变化，记录有效期 60 天。变更后重新审查。仅在明确要求正式发版时创建和推送标签。Nightly 和手动分支试构建不要求正式版记录。
6. **发布后与故障处理**。检查签名清单、摘要、发布附件回读结果、配置证书时的 Authenticode、更新路径及适用的 AMO 与更新日志 PR。失败时定位首个失败步骤，区分未发布与已部分发布，保存运行链接和诊断，暂停后续发布。仅对已确认的瞬时故障重试。代码问题修复后重新验证，已发布版本优先以更高版本修复。撤回、回滚、覆盖资产或改变线上渠道须经明确授权，禁止绕过签名或改写正式标签。恢复后复测并记录影响范围与遗留项。

### 推送时的版本维护

收到推送要求后，核对桌面基础版本和扩展独立版本。推送 main 前由执行推送的助手阅读自上次成功 Nightly 以来的实际差异，用中文手写本次更新说明，替换 RELEASE_NOTES.md 并随本次改动提交。格式统一使用三级标题分组（按需选用 `### 新增`、`### 优化`、`### 修复`、`### 兼容与注意`，禁止使用 `#` 或 `##` 标题）配 `- ` 无序列表，命令或路径可用行内反引号标注，正文不超过 1800 字符。说明用户能感知的变化和兼容风险，只有维护工作时如实说明。不得用脚本、提交标题拼接或自动摘要代写。正式版在候选审查前手写自上一正式版以来的完整说明。发布后核对发布页和签名清单中的原文。

### 本地验证记录

推送 main/master 后执行检查输出的 `npm run push:watch -- <SHA> <分支> <检查结束UTC时间>`，需要已登录的 GitHub CLI。它复核远端，筛选本次 push 运行并等待结果。若运行未出现或等待超时，核对 Actions 页面，不能重复推送来触发重试。

`npm run verify:status` 查看当前工作树的复用条件。各工作树共享 Git 公共目录中的 `vigil-validation.json`，仅保留最近一次干净提交的基础验证结果。相同 SHA、平台、架构、Node 版本和检查集合在 24 小时内可由推送检查复用。依赖、环境或工具链改变时主动运行 `npm run verify` 刷新。工作区有修改时可以验证，但不写入成功记录。记录仅供本地加速，不能替代人工审查、界面验收、正式版检查或远端 CI。
