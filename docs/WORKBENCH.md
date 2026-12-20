# 从悬浮球到内部审批

山谷悬浮球是 VIGIL 的主入口。六个小球围绕它展开，进入功能页后收拢到顶部，点击中间的球即可返回。紧急恢复有独立入口，外观可在设置或 Ctrl+K 中切换。点击球下方的状态，分别查看服务、审批后台、用量证据、执行器和浏览器扩展状态。

![悬浮球显示待补充和剩余额度](workbench/home.png)

## 最小化后继续专注

桌面端最小化后，单击小球返回原窗口，按住球体拖动。悬停片刻、右击小球或单击下方标签，都能展开快捷面板。鼠标移开后面板自动收起，点右上角的关闭按钮也能立即收起。托盘菜单里的「显示桌面悬浮球」可以关闭这个入口。

空闲时小球显示山景笑脸，计时后切换为表盘。数字显示剩余时间，外圈随本轮进度填满。面板可开始、暂停、继续和重置计时，也可切换 25 分钟专注、5 分钟短休和 15 分钟长休。已有进度时，重置和切换需要确认。主界面的 Ctrl+K 也能搜索「计时」。

面板显示守护状态、今日累计专注和待办数。内部审批数据同步后还会显示可额外申请的分钟数。任务名称和申请正文只在主窗口查看。点击面板下方的入口可以直达今日、申请或守护对话、规则和回顾。打开设置、紧急确认或快速查找时，这些入口会合并为「返回当前窗口」。

## 与助手一起调整规则

在「偏好设置 → 外部助手」中为可信助手打开「规则协作」。你编辑的草稿可交给它签署，它提出的修改会显示在规则页顶部。核对后同意或拒绝，生效时可见新版本。[完整步骤与失效条件](LOCAL_GUARDIAN.md#不退出-guardian-修改规则)

![在守护规则核对助手提案](workbench/rules.png)

[查看小窗口夜间模式](workbench/rules-night.png)

## 今天需要多用几分钟

从「申请与记录」选择「新申请」，也可以在应用被拦截时打开完整申请页，保留当前进程。输入时长和用途就能提交，无需安装或连接助手。切换应用再回来时，当前会话会恢复对应的文字草稿。退出会话会丢弃草稿，图片不会跟随草稿保存。

![按应用填写申请](workbench/new-request.png)

左边按应用、来源和状态查记录，右边显示选中申请的结果。需要补充时在原记录继续，倒计时指补充期限。获批后请看许可证的实际截止时间、验签和执行器状态。前台时间只表示执行器观测到了对应许可生效的应用，不能据此判断人的注意力。旧记录没有这些数据时会标明未知。

![在申请内补充理由](workbench/apply.png)

## 找到一条记录或一个助手

按 Ctrl+K 或 Cmd+K 输入应用名，方向键选择已有审批或新申请，回车进入。搜索助手名可打开配对管理，撤销仍需单独操作。

![按应用查找记录](workbench/search.png)

[首次引导](workbench/wizard.png)和「内部守护者」使用同一张表单配置审核模型，可选本机模型或云端 API。下图用支持视觉的云端模型演示「允许附图审核」。默认关闭，开启后每张图都要在本机预览并单独确认上传。

![内部 Guardian 的模型与附图设置](workbench/internal.png)

「外部助手」中配对已有记忆的 Agent，例如 Muse、Dute、Dot、Claude Code 或 DeepSeek harness。接入取决于客户端是否支持受限 HTTP 工具、Streamable HTTP MCP 或 stdio MCP。内部 Guardian 只接收结构化申请和规则操作，不要求同步对话或情绪记录。每个助手单独确认、单独撤销。配对数量只表示有效身份，无法说明助手是否在线。

![在偏好设置中为不同助手配置接入](workbench/partners.png)

![其他电脑或服务器上的助手通过私网连接](workbench/remote.png)

## 从 T3 Code 借鉴了什么

下面列出实际查阅的 [T3 Code 版本](https://github.com/pingdotgg/t3code/tree/6a1c30f51c942549613bcc5059eb7b6d43720d00) 及对应交互。VIGIL 保留自己的球形导航和审批协议，未移植 T3 的代码或品牌素材。

| T3 Code 参考 | VIGIL 实现与验收方式 |
| --- | --- |
| [一次性配对与应用授权](https://github.com/pingdotgg/t3code/blob/6a1c30f51c942549613bcc5059eb7b6d43720d00/packages/client-runtime/src/state/peerPairingCode.ts) | [专用入口](../server/companion.mjs)签发短期邀请。本机核对后才领取受限凭证，拒绝或撤销后不能继续。 |
| [按会话保存草稿](https://github.com/pingdotgg/t3code/blob/6a1c30f51c942549613bcc5059eb7b6d43720d00/apps/web/src/composerDraftStore.ts) | [审批状态](../src/engine/guardianDesk.ts)按应用区分新申请，按独立记录区分补充。切换规则页再返回，两个同编号助手的记录仍分开。 |
| [在上下文中处理待办](https://github.com/pingdotgg/t3code/blob/6a1c30f51c942549613bcc5059eb7b6d43720d00/apps/web/src/components/chat/TimelinePendingApprovalRow.tsx) | [审批详情](../src/components/GuardianRequests.tsx)在原记录展示追问和后续结果。仅发起者可补充，断线后按原编号查询。 |
| [按对象快速跳转](https://github.com/pingdotgg/t3code/blob/6a1c30f51c942549613bcc5059eb7b6d43720d00/apps/web/src/components/CommandPaletteThreadItems.tsx) | [球形导航与搜索](../src/components/Workbench.tsx)支持应用、具体审批和已配对助手，紧急恢复只打开确认流程。 |

跨设备时可在「外部助手 → 其他电脑或服务器」设置 Tailscale Serve，检测转发后复制远程 MCP 配置。通信支持专用 HTTP、Streamable HTTP MCP 和[独立的 stdio MCP 适配器](../server/companion-mcp.mjs)，用原请求编号和有限等待恢复查询。客户端无需实现 T3 的环境协议，也无需接入额外中继。详见[配对和使用说明](LOCAL_GUARDIAN.md)。

图片由[前端回归脚本](../scripts/guardian-ui-smoke.py)在 Chromium 中打开正式构建生成，桌面接口和记录使用模拟数据，深色背景用于展示透明窗口。未采集真实应用窗口或调用模型。
