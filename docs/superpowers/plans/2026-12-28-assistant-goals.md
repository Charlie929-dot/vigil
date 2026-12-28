# 助手目标统一实施计划
依据同日 assistant-goals 设计稿，按依赖顺序执行。
- [x] assistantQuery.test.ts 先覆盖默认备注、今日与日期筛选，修改 assistantQuery.ts 并运行 Vitest。
- [x] assistant-requests 和 companion 拒绝旧范围及动作，验证签名和设备，隔离自动查询名额，测试超时、撤权与分页。
- [x] assistant-catalog、discovery、MCP 与 stdio 统一入口，测试旧参数拒绝和三条路径。
- [x] CompanionPanel、companionView、DevAssistantPreview、探索和文档同步授权及备注提示，跑预览回归。
- [x] npm run verify、ui-review 和 git diff --check，记录剩余限制。
