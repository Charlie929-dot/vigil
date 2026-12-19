# VIGIL 工作区

以下图片来自 Chromium 运行的 VIGIL 前端，桌面接口使用模拟数据。示例中的助手、时间和审批结论仅用于展示。没有采集系统窗口，也没有调用视觉模型。

![守护概览](workbench/home.png)

## 从申请到结果

点击「新申请」或从拦截页进入。选择受限应用和分钟数，填写用途，提交后在同一页查询或补充理由。点击概览里的记录可定位对应条目。

![结构化申请与历史](workbench/apply.png)

## 连接伙伴

独立入口集中展示邀请、核对和撤销操作。已配对数量代表有效身份，无法据此判断助手在线状态。

![外部伙伴](workbench/partners.png)

## 交互参考

本次查阅 [T3 Code 固定版本](https://github.com/pingdotgg/t3code/tree/6a1c30f51c942549613bcc5059eb7b6d43720d00/apps/web/src/components) 的交互实现。以下对应关系只适用于本次改动。未移植其代码、图标素材或品牌。

| 参考文件 | 在 VIGIL 中如何操作 |
| --- | --- |
| [Sidebar.tsx](https://github.com/pingdotgg/t3code/blob/6a1c30f51c942549613bcc5059eb7b6d43720d00/apps/web/src/components/Sidebar.tsx) | 常驻左栏显示当前页面。切换申请、规则和回顾时保留计时状态。概览的最近审批可直接定位至历史条目。 |
| [CommandPalette.tsx](https://github.com/pingdotgg/t3code/blob/6a1c30f51c942549613bcc5059eb7b6d43720d00/apps/web/src/components/CommandPalette.tsx) | Ctrl+K 或 Cmd+K 查找页面和操作。输入「规则」，回车跳转。菜单按模式过滤，紧急恢复只打开确认界面。 |

![命令面板](workbench/search.png)

对应实现见 [Workbench.tsx](../src/components/Workbench.tsx)、[GuardianRequests.tsx](../src/components/GuardianRequests.tsx) 和 [样式](../src/styles/workbench.css)。桌面悬浮球仍用于唤起窗口。审批页使用固定字段，以便用户在提交前明确看到应用、时长和证据范围。
