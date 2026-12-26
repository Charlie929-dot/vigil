# VIGIL UI/UX 全面优化实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在保留 VIGIL 温润宣纸/青玉视觉基因与悬浮球品牌交互的前提下，全面统一设计系统与基础控件，重塑收拢导航栏、分组式命令面板、首次引导、今日专注、审批工作台、规则首屏、专注回顾及设置/浮层体验。

**Architecture:** 通过新增 `src/styles/design-system.css` 建立统一的 Token、定制无障碍表单控件与卡片/徽标层级，避免继续膨胀 7000+ 行的 `src/styles/app.css`；配合两个轻量纯逻辑引擎模块（`src/engine/finderModel.ts`、`src/engine/reviewFilter.ts`）与逐页组件结构精修，确保桌面端、网页预览与隔离演示共享同一套组件与交互逻辑。

**Tech Stack:** React 19, TypeScript 5.8, Vite 6, Lucide React, CSS Custom Properties (`light-dark()`), Vitest 3, Python Playwright smoke suites.

**Spec:** [2026-12-25-ui-ux-overhaul-design.md](../specs/2026-12-25-ui-ux-overhaul-design.md)

## Global Constraints

- 零新增第三方 npm 依赖；仅使用现有 React、Lucide 图标与现代 CSS。
- 严格保留日/夜双主题（`[data-theme="night"]` / `light-dark()`）及 `prefers-reduced-motion: reduce` 动效降级。
- 严格保留全部既有 `data-tour`、ARIA 角色与文案契约，不得破坏 `uiContracts.test.ts`、`scripts/guardian-ui-smoke.py`、`scripts/exploration-smoke.py`、`scripts/goal-workflow-smoke.py` 与 `scripts/check-hygiene.mjs`。
- 严禁改变 `.base-switch`、`.desktop-launcher.timing`、`.quick-panel nav` 的背景表面色一致性（均须计算为 `var(--surface)`），严禁破坏 `.node-globe` 前 4 项 4 色区分、`.ag-time` 纯时间文本、`#guardian-target` 原生 `<select>`、权限原生 `<input type="checkbox">` 与 `.heat-cell` 14 列键盘导航。
- 新增公共设计样式集中写入 `src/styles/design-system.css`，不在 `src/styles/app.css` 追加大段补丁。

## Review Focus

1. **窄窗口（440px / 740px / 920px）下顶部收拢栏与角落按钮/横幅重叠或横向溢出**：收拢栏改为自然顺序紧凑胶囊并新增主题按钮后，需确保在 920px 规则页、920px 审批页、440px 伴侣卡片及窄屏引导页均满足 `scrollWidth <= clientWidth` 且按钮不遮挡主操作。
2. **Ctrl+K 分组后键盘上下移动与索引错位**：结果按分组渲染时，`ArrowDown` / `ArrowUp` / `Enter` 与 `aria-activedescendant` 必须映射到连续的扁平序号，空分组不得产生越界或跳过条目，清空按钮不得抢占输入焦点。
3. **可编辑倒计时提示破坏 `.ag-time` 文本断言或运行态隐藏逻辑**：静态下提升可发现性时只能使用图标或伪元素视觉提示，不能向 `.ag-time` 插入可见文字，且计时运行/暂停期间必须继续移除 `.ag-time-edit`。
4. **专注回顾动态筛选后空态与原有日志兼容性**：面对旧格式或未知标题的 `AuditEntry`，分类器须稳定归类（不抛错、不漏条），切换筛选无结果时展示明确空态提示与一键重置。
5. **自定义 CSS 开关/复选框/下拉框在暗色模式及键盘操作下失去可见焦点或高对比**：所有 `appearance: none` 控件必须保留清晰 `:focus-visible` 外框、`:checked` 高对比态与 `:disabled` 视觉反馈，同时保持 `get_by_role('checkbox')` / `select_option` 原生行为。

---

### Task 1: 设计系统基础层与定制无障碍控件

**Files:**
- Create: `src/styles/design-system.css`
- Modify: `extension/theme.css`
- Modify: `src/main.tsx`
- Test: `src/components/uiOverhaul.test.tsx`

**Interfaces:**
- Consumes: `extension/theme.css` CSS 变量体系
- Produces: `src/styles/design-system.css`（提供 `--focus-ring`、`--surface-elevated`、`--glass-bg`、`--glass-border`、定制 `.switch-input`、定制复选框、定制 `<select.text-input>`、统一 `.ui-badge` / `.ui-empty` / `.ui-section-kicker` 与动效降级规则）

- [ ] **Step 1: Write failing contract tests for design system foundation**

在 `src/components/uiOverhaul.test.tsx` 中编写测试，断言：
1. `src/main.tsx` 在 `app.css`、`workbench.css`、`interactions.css` 之后引入 `./styles/design-system.css`。
2. `extension/theme.css` 定义 `--focus-ring` 与 `--surface-elevated` Token。
3. `src/styles/design-system.css` 包含定制开关（`.switch-input`）、定制下拉（`select.text-input`）、定制复选框及 `@media (prefers-reduced-motion: reduce)` 保护。

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/components/uiOverhaul.test.tsx`
Expected: FAIL（`design-system.css` 尚未创建且 `main.tsx` 尚未引入）

- [ ] **Step 3: Implement tokens in `extension/theme.css`, create `src/styles/design-system.css`, and wire `src/main.tsx`**

1. 在 `extension/theme.css` 中补充 `--focus-ring`、`--surface-elevated`、`--glass-surface`、`--glass-border`，并微调暗色模式边框/次级文字对比度（保留原有 `--bg`、`--surface`、`--accent` 等核心品牌色）。
2. 创建 `src/styles/design-system.css`：
   - 统一排版节奏与按钮质感（主按钮微高光、幽灵按钮过渡、统一 `:focus-visible`）。
   - 用纯 CSS `appearance: none` 实现温润滑动开关 `.switch-input`（36×20 轨道 + 圆形滑块 + checked/focus/disabled 态，覆盖 `app.css` 与 `workbench.css` 中的 `18×18` 复选框尺寸）。
   - 为权限/设置内的原生复选框（如 `.companion-perm input[type="checkbox"]`、`.rule-permission input[type="checkbox"]`）提供圆角定制外观与 SVG 对勾，不改 DOM 结构。
   - 为 `select.text-input` 提供定制箭头图标、内边距与焦点环。
   - 统一芯片 `.chip`、软横幅 `.soft-banner`、滚动条与 `@media (prefers-reduced-motion: reduce)` 降级。
3. 在 `src/main.tsx` 最末引入 `import './styles/design-system.css';`。

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run src/components/uiOverhaul.test.tsx`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add extension/theme.css src/main.tsx src/styles/design-system.css src/components/uiOverhaul.test.tsx
git commit -m "style(ui): add unified design system tokens and custom accessible controls"
```

---

### Task 2: 悬浮球主界面与顺序重排的紧凑收拢顶栏 + 快捷主题切换

**Files:**
- Modify: `src/components/Orbit.tsx`
- Modify: `src/components/Workbench.tsx`
- Modify: `src/styles/orbit.css`
- Modify: `src/styles/projection.css`
- Modify: `src/styles/workbench.css`
- Modify: `src/styles/exploration.css`
- Modify: `src/styles/design-system.css`
- Test: `src/components/uiOverhaul.test.tsx`

**Interfaces:**
- Consumes: `Orbit` props (`actions`, `active`, `status`, `panel`, `hint`, `tone`, `mood`)，`GuardianOrbit` 的 `theme` / `night` props
- Produces:
  - `Orbit` 的 `Action` 可选第 5 项 badge 数量/提醒状态（`[string, string, LucideIcon, () => void, boolean?]`），以及收拢态按逻辑顺序排布的 CSS 变量 `--dock-side`、`--dock-slot`
  - `.orbit-tools` 中的一键日/夜主题切换按钮（`aria-label` 为 `切换到夜间模式` / `切换到日间模式`）

- [ ] **Step 1: Write failing tests for docked logical order, attention badge, and quick theme toggle**

在 `src/components/uiOverhaul.test.tsx` 中编写测试（基于 `renderToStaticMarkup` / 源码契约）：
1. 渲染 `Orbit` 处于 `panel={true}` + `active={0}` 时，6 颗 `.satellite` 保持 `data-tour="orbit-action-0"` 到 `orbit-action-5` 顺序，且 `--dock-side` / `--dock-slot` 使逻辑顺序为左到右 `0, 1, 2` | 球 | `3, 4, 5`。
2. 卫星带有提醒标记时渲染 `.satellite-badge`。
3. 渲染 `GuardianOrbit` 时 `.orbit-tools` 中包含主题切换按钮（`aria-label="切换到夜间模式"` 或 `切换到日间模式`）。

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/components/uiOverhaul.test.tsx`
Expected: FAIL

- [ ] **Step 3: Update `Orbit.tsx`, `Workbench.tsx`, and navigation stylesheets**

1. 在 `src/components/Orbit.tsx`：
   - 保留 `actions` 原顺序（0..5），为每颗卫星计算 `--dock-side: i < 3 ? -1 : 1` 与 `--dock-slot: i < 3 ? 3 - i : i - 2`（当 `actions.length === 4` 如引导页时为 `i < 2 ? -1 : 1` / `i < 2 ? 2 - i : i - 1`）。
   - 支持 `Action` 第 5 项 `alert?: boolean`，有待处理项时在 `.node-globe` 右上角渲染 `.satellite-badge` 柔和提醒点。
   - 保持 `.base-switch` 背景为 `var(--surface)` 且 `.orbit-hint` 在展开态清晰显示。
2. 在 `src/components/Workbench.tsx`：
   - 为「申请与记录」（`missing.length > 0 || pending`）、「守护规则」（`awaiting > 0`）、「偏好设置」（`pairing > 0`）传入提醒标记。
   - 在 `.orbit-tools` 中于 `Ctrl K` 左侧新增日/夜切换图标按钮（点击调用 `p.theme()`，显示 `<Sun>` / `<Moon>`，保留 `aria-label` 与 `title`）。
3. 在 `src/styles/projection.css`、`src/styles/orbit.css`、`src/styles/workbench.css`、`src/styles/exploration.css`、`src/styles/design-system.css`：
   - 收拢态 `.orbit[data-shortcuts=true] .satellite` 使用 `--dock-side` 与 `--dock-slot`，并改为更利落的横排胶囊（`flex-direction: row`，小球 26px + 紧凑文字标签），顶部 `.app-shell:has(.orbit.docked)` 留空缩至 `78px`；`.orbit.docked .orb-button` 设为 `46px`、`top: 28px`，`.docked .projector` 设为 `top: 63px`。
   - 展开态精修 `.node-globe` 光泽与 `.satellite strong` 卡片阴影，柔和统筹 `.projector` 与 `.orbit-hint` 间距。
   - 响应式断点（1080px / 920px / 740px）确保 `.explore-launch`、收拢胶囊、`.orbit-tools` 与 `.emergency-strip` 互不遮挡且零横向滚动条。

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run src/components/uiOverhaul.test.tsx`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/components/Orbit.tsx src/components/Workbench.tsx src/styles/orbit.css src/styles/projection.css src/styles/workbench.css src/styles/exploration.css src/styles/design-system.css src/components/uiOverhaul.test.tsx
git commit -m "feat(ui): reorder docked orbit nav into compact pills and add theme toggle"
```

---

### Task 3: 分组式 Ctrl+K 快速查找重构

**Files:**
- Create: `src/engine/finderModel.ts`
- Test: `src/engine/finderModel.test.ts`
- Modify: `src/components/Workbench.tsx`
- Modify: `src/styles/workbench.css`
- Modify: `src/styles/design-system.css`

**Interfaces:**
- Consumes: `Workbench.tsx` 中的导航、计时操作、探索演示、审批记录、受限应用与外部助手列表
- Produces:
  - `FinderGroupId = 'nav' | 'action' | 'demo' | 'record' | 'request' | 'companion'`
  - `FinderItem<T>` 与 `FinderSection<T>`
  - `groupFinderItems<T extends { group: FinderGroupId }>(items: T[]): { sections: FinderSection<T>[]; flat: T[] }`

- [ ] **Step 1: Write failing unit tests for `groupFinderItems`**

在 `src/engine/finderModel.test.ts` 中测试：
1. 将混合列表按固定顺序分组（`导航页面 → 快捷操作 → 功能演示 → 审批记录 → 申请额外时间 → 外部助手`），并省略空分组。
2. 每个条目的 `flatIndex` 连续递增 `0..flat.length - 1` 且与 `flat[flatIndex]` 严格一致。
3. 空输入返回 `{ sections: [], flat: [] }`。

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/engine/finderModel.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement `src/engine/finderModel.ts` and upgrade `.finder` in `Workbench.tsx` + CSS**

1. 实现 `src/engine/finderModel.ts`，导出 `FINDER_GROUP_LABELS`、`groupFinderItems`。
2. 更新 `src/components/Workbench.tsx` 中的 `finder` 对话框：
   - 每个候选项标注 `group` 及可选 `meta`（保留原 `name` 完整匹配与文本显示，保证所有烟测搜索关键词 100% 命中）。
   - 输入头部添加 `<Search />` 图标、清空按钮（仅 `query` 非空时出现，`aria-label="清空搜索"`，点击后清空并重新聚焦输入框）与 `Esc` 键帽提示。
   - 列表按 `sections` 渲染分组标题 `.finder-group-title` 与选项按钮（保持 `id={'result-' + item.flatIndex}`、`role="option"`、`aria-selected`、`aria-current`），键盘上下与 Enter 使用 `flat` 数组。
   - 底部键盘提示改用 `<kbd>` 键帽组合，空态提供温和建议。
3. 在 `src/styles/design-system.css` 中精修 `.finder` 的圆角、头部底边、毛玻璃 backdrop、分组标题、图标胶囊与激活态左指示条。

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run src/engine/finderModel.test.ts src/components/uiOverhaul.test.tsx`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/engine/finderModel.ts src/engine/finderModel.test.ts src/components/Workbench.tsx src/styles/workbench.css src/styles/design-system.css
git commit -m "feat(ui): upgrade Ctrl+K command palette with grouped sections and clear UX"
```

---

### Task 4: 首次引导第 2 步配置总览与视觉精修

**Files:**
- Modify: `src/components/OnboardingWizard.tsx`
- Modify: `src/styles/design-system.css`
- Test: `src/components/uiOverhaul.test.tsx`

**Interfaces:**
- Consumes: `OnboardingWizard` 内部状态 `presetKey`、`dailyLimitMinutes`、`curfewEnabled`、`curfewStart`、`curfewEnd`、`selectedSites`
- Produces: 第 2 步 `.onboarding-summary-grid` 规则生效总览卡片（不改变任何外部 Props 与按钮文案）

- [ ] **Step 1: Write failing test for OnboardingWizard Step 2 summary**

在 `src/components/uiOverhaul.test.tsx` 中渲染 `OnboardingWizard`（`initialStep={2}`），断言渲染包含：
- `立即开始守护`
- 规则总览内容（`专注学习`、`30 分钟`、宵禁状态、暂缓网站数量）
- 不包含 `云端 API`、`允许附图审核`。

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/components/uiOverhaul.test.tsx`
Expected: FAIL（第 2 步当前没有配置总览内容）

- [ ] **Step 3: Enhance `OnboardingWizard.tsx` Step 1 & Step 2 and style in `design-system.css`**

1. 在 `OnboardingWizard.tsx` 第 2 步增加 `.onboarding-summary-card`：展示 4 项清晰摘要（初始方案、每日共享额度、夜间宵禁时段或「暂未开启」、暂缓网站数量与前几个域名标签），并附「全部规则本机生效，可随时在守护规则页调整或连接外部助手」说明条。
2. 润色第 1 步预设卡（选中态勾选徽标、更清晰的层级与间距）、步骤条与底部操作栏。

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run src/components/uiOverhaul.test.tsx`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/components/OnboardingWizard.tsx src/styles/design-system.css src/components/uiOverhaul.test.tsx
git commit -m "feat(ui): enrich onboarding step 2 with active rule summary and polish"
```

---

### Task 5: 今日专注舞台、可发现倒计时与目标板精致化

**Files:**
- Modify: `src/components/CountdownClock.tsx`
- Modify: `src/components/TodayView.tsx`
- Modify: `src/components/goalBoard.css`
- Modify: `src/styles/design-system.css`
- Test: `src/components/uiOverhaul.test.tsx`

**Interfaces:**
- Consumes: `CountdownClock` props、`TodayView` 布局与 `GoalBoard` 现有类名
- Produces: 可在静态下被用户直观发现的 `.ag-time-edit` 视觉提示（零文本增量，不改变 `.ag-time` textContent）与统一视觉节奏的 Today + GoalBoard 排版

- [ ] **Step 1: Write failing test for CountdownClock edit cue & text purity**

在 `src/components/uiOverhaul.test.tsx` 中渲染 `CountdownClock`（`editable={true}`、`seconds={1500}`），断言：
1. `.ag-time` 的纯文本严格等于 `25:00`（不含额外可见文案）。
2. `.ag-time-edit` 存在且具备 `data-tour="timer-edit"` 与 `title` 提示。
3. 当 `editable={false}` 时不渲染 `.ag-time-edit`。

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/components/uiOverhaul.test.tsx`
Expected: FAIL（`CountdownClock` 的 `.ag-time-edit` 尚未添加清晰的 `title` / 静态可见样式）

- [ ] **Step 3: Polish `CountdownClock.tsx`, `TodayView.tsx`, `goalBoard.css`, and `design-system.css`**

1. `CountdownClock.tsx`：给 `.ag-time-edit` 增加 `title={deadlineAt ? '点击调整结束时刻' : '点击数字调整时长'}`；在 CSS 中让 `.ag-time-edit` 在静态下呈现克制的半透明编辑圆角徽标（`opacity: 0.62` + 右上角微光编辑图标），hover/focus 时平滑亮起，并给 `.ag-time[data-editable="true"]` 加上柔和底部虚线微光提示，不插入任何文字节点。
2. `TodayView.tsx` 与 `design-system.css`：优化 `.sanctuary-grid` 比例、`.afterglow-stage` 边角与投影质感、`.round-plan` 磨砂玻璃层次，以及右侧 `.today-heading` 与 `.today-planner` 的头部对齐与圆角。
3. `design-system.css`（覆盖微调 `.gt-board`）：优化 `.gt-views` 分段切换胶囊、输入区 `.gt-composer` 聚焦环、目标项 `.gt-item` 留白与选中态高亮、未完成顺延横幅 `.gt-rollover` 与次要操作按钮的静默态透明度（hover / focus-within 时恢复全亮，保证触控/键盘/测试均可见可点）。

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run src/components/uiOverhaul.test.tsx`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/components/CountdownClock.tsx src/components/TodayView.tsx src/components/goalBoard.css src/styles/design-system.css src/components/uiOverhaul.test.tsx
git commit -m "feat(ui): polish today focus stage, editable clock affordance, and goal board"
```

---

### Task 6: 申请与审批记录工作台升级

**Files:**
- Modify: `src/components/GuardianRequests.tsx`
- Modify: `src/styles/workbench.css`
- Modify: `src/styles/design-system.css`
- Test: `src/components/uiOverhaul.test.tsx`

**Interfaces:**
- Consumes: `Desk` / `Entry` 数据结构与 `GuardianRequests` Props
- Produces: 语义状态胶囊、草稿标记、审批时间线步骤卡片与精修的新申请表单（保持 `<select aria-label="受限应用或网站">`、`申请理由`、`提交申请`、`提交补充`、`新申请` 等全部无障碍标签）

- [ ] **Step 1: Write failing test for GuardianRequests enhanced list & timeline structure**

在 `src/components/uiOverhaul.test.tsx` 中渲染 `GuardianRequests`，断言：
1. 存在草稿时列表渲染带 `.desk-draft-tag` 标识的草稿项。
2. 审批详情头部的状态胶囊与时间线步骤容器 `.record-timeline` 正确渲染。
3. 新申请表单中仍存在原生 `<select id="guardian-target" aria-label="受限应用或网站">` 且字数统计与时长按钮结构完整。

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/components/uiOverhaul.test.tsx`
Expected: FAIL

- [ ] **Step 3: Upgrade `GuardianRequests.tsx` and polish desk styles**

1. 左侧列表：
   - 草稿项结构化展示（带 `草稿` 柔和徽标 + 目标名称），避免纯文本按钮。
   - 审批记录项使用带状态圆点的 `.desk-status-pill`（沿用 `<em data-decision=...>` 语义属性），标题/时间/来源层级分明。
2. 右侧详情：
   - 头部卡片化（`.record-detail-head`），把状态胶囊、查询按钮与元数据（来源/时间/编号）整理成清晰双行。
   - 将首次反馈、助手结论、获批许可包裹在 `.record-timeline` 中，以柔和左侧竖线与圆点建立审批脉络；同时修正 `<strong>外部助手</strong>` 与时间戳之间紧贴缺间距的问题。
   - 移除 `.desk .record-step ~ form { margin-top: auto }` 造成的巨大中间空洞，改为自然呼吸间距（`margin-top: 12px`），保持补充表单紧凑聚焦。
   - 新申请表单增强卡片质感与 `.request-options` 排列，保留全部既有 label 与按钮文案。
3. 核对 920px 与 740px 断点下 `.desk-body` 无横向溢出。

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run src/components/uiOverhaul.test.tsx`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/components/GuardianRequests.tsx src/styles/workbench.css src/styles/design-system.css src/components/uiOverhaul.test.tsx
git commit -m "feat(ui): upgrade guardian requests list badges, timeline, and form layout"
```

---

### Task 7: 守护规则页首屏减负与视觉层次统一

**Files:**
- Modify: `src/components/rules/RulesHeader.tsx`
- Modify: `src/components/RuleInbox.tsx`
- Modify: `src/components/rules/RulesScheduleSection.tsx`
- Modify: `src/styles/ruleEditor.css`
- Modify: `src/styles/design-system.css`
- Test: `src/components/uiOverhaul.test.tsx`

**Interfaces:**
- Consumes: `RulesController`、`RuleInbox` Props
- Produces: 紧凑态 `.rule-console`、静默/活跃双态 `.rule-inbox[data-pending]`（无待签提案时紧凑单行，有待签提案时直接展开提案卡片）、精修 24h 时间轴与自定义宵禁开关

- [ ] **Step 1: Write failing test for RuleInbox quiet vs pending state**

在 `src/components/uiOverhaul.test.tsx` 中渲染 `RuleInbox`：
1. 无待签提案时 `.rule-inbox` 标记 `data-pending="false"`（紧凑单行态）。
2. 有待签提案时 `.rule-inbox` 标记 `data-pending="true"` 且直接展示提案内容、`同意并应用` 与 `拒绝` 按钮。

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/components/uiOverhaul.test.tsx`
Expected: FAIL

- [ ] **Step 3: Refine `RuleInbox.tsx`, `RulesHeader.tsx`, `RulesScheduleSection.tsx`, `ruleEditor.css`, and `design-system.css`**

1. `RuleInbox.tsx`：给 `<section className="rule-inbox">` 添加 `data-pending={open.length > 0 ? 'true' : 'false'}`，提案卡增加清晰的来源角标与变更列表视觉样式。
2. `design-system.css` & `ruleEditor.css`：
   - 压缩 `.rule-console` 垂直内边距与印章尺寸（36px），强化验签/草稿状态色区分；
   - `.rule-inbox[data-pending="false"]` 收窄为紧凑提示条（`padding: 8px 14px`），把首屏留给时间轴/应用组/网站规则；
   - 精修 `.rule-selector` 分段器滑块动画与对比度；
   - 精修 `.ribbon-wrapper` 24h 时间轴刻度线、轨道圆角、当前时刻指针圆头，确保 920px 与 440px 下无横向溢出且 `input[type="time"]` 完整显示。

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run src/components/uiOverhaul.test.tsx`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/components/rules/RulesHeader.tsx src/components/RuleInbox.tsx src/components/rules/RulesScheduleSection.tsx src/styles/ruleEditor.css src/styles/design-system.css src/components/uiOverhaul.test.tsx
git commit -m "feat(ui): streamline rules workspace header, inbox density, and timeline craft"
```

---

### Task 8: 专注回顾图表与动态筛选 + 设置抽屉/桌面悬浮球/拦截遮罩精修

**Files:**
- Create: `src/engine/reviewFilter.ts`
- Test: `src/engine/reviewFilter.test.ts`
- Modify: `src/components/ReviewView.tsx`
- Modify: `src/components/AppUsage.tsx`
- Modify: `src/components/AppUsage.css`
- Modify: `src/components/SettingsDrawer.tsx`
- Modify: `src/styles/launcher.css`
- Modify: `src/styles/design-system.css`
- Test: `src/components/uiOverhaul.test.tsx`

**Interfaces:**
- Consumes: `AuditEntry`、`ReviewViewProps`、`SettingsDrawerProps`
- Produces:
  - `AuditCategory = 'focus' | 'shield' | 'rules' | 'other'`
  - `AuditFilter = 'all' | 'focus' | 'shield' | 'rules'`
  - `classifyAuditEntry(entry: AuditEntry): AuditCategory`
  - `filterAuditEntries(entries: AuditEntry[], filter: AuditFilter): AuditEntry[]`

- [ ] **Step 1: Write failing tests for `reviewFilter` and upgraded `ReviewView`**

1. 在 `src/engine/reviewFilter.test.ts` 中测试：
   - 专注/计时完成归为 `'focus'`；拦截/放行/应急/审批/申请归为 `'shield'`；规则/宵禁/导入/签名/配置归为 `'rules'`；未知标题安全归为 `'other'` 且在 `'all'` 下可见。
   - 按分类筛选返回准确子集，空数组返回空数组。
2. 在 `src/components/uiOverhaul.test.tsx` 中渲染 `ReviewView`，断言：
   - 渲染 28 天热力图图例（`少` / `多`）且保留 28 个 `.heat-cell` 按钮。
   - 渲染守护动态分类筛选按钮组（`全部` / `专注` / `守护` / `规则`）。

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/engine/reviewFilter.test.ts src/components/uiOverhaul.test.tsx`
Expected: FAIL

- [ ] **Step 3: Implement `reviewFilter.ts`, upgrade `ReviewView.tsx` & `AppUsage.tsx`, and polish Settings/Launcher/Shield**

1. 实现 `src/engine/reviewFilter.ts`。
2. 升级 `src/components/ReviewView.tsx`：
   - 今日守护小结 3 栏升级为独立浅底指标小卡（`.review-metric`），突出数字与图标语义。
   - 七日专注节律柱状图增加水平参考线、柱体悬浮/聚焦反馈与清晰的「今天」标识（保留 `.cadence-bar` reduced-motion 无动画契约）。
   - 28 天热力图保留 14×2 网格和方向键导航，增加右下角 `.heatmap-legend`（`少` + 5 级色块 + `多`）与更清晰的选中日胶囊。
   - 守护动态加入分类筛选胶囊组（`全部` / `专注` / `守护` / `规则`）、每条日志语义色点与空筛选提示（带「查看全部」重置按钮）。
3. 升级 `src/components/AppUsage.tsx` 与 `src/components/AppUsage.css`：精修「今天 / 近 7 天」分段胶囊、进度条渐变与空态样式。
4. 精修 `src/components/SettingsDrawer.tsx`、`src/styles/launcher.css` 与 `src/styles/design-system.css`：
   - 设置抽屉：统一头部、标签栏、开关卡片（替换杂乱 inline style 为规范类）、更新渠道 `<select>` 应用 `.text-input` 定制风格，保持 `CompanionPanel` 440px 无溢出与 `.chip` 位于操作区上方契约。
   - 桌面小悬浮球与快捷面板：细腻圆环、阴影与按钮质感（严格保持 `.desktop-launcher.timing` 与 `.quick-panel nav` 计算背景为 `var(--surface)` 且 268×234 无溢出）。
   - 原生拦截遮罩 `.native-shield-card`：润色光环、按钮层次与快捷申请表单边框，严格保持 `950×632@1.25` 无溢出、`320×420` 可滚动且 `resize: none`。

- [ ] **Step 4: Run full automated verification & browser smoke suites**

Run:
1. `npm test`
2. `npm run build:web`
3. `npm run check:hygiene`
4. `npm run smoke:guardian`
5. `npm run smoke:exploration`
6. Start `npm run dev` in current worktree and run `npm run smoke:goal-workflow`
7. Capture real screenshots of day & night views across Home, Today, Requests, Rules, Review, Settings, Ctrl+K, Onboarding, and visually inspect rendered screenshots via `read_file` to verify zero clipping, overlap, or contrast bugs.
8. `git diff --check`

Expected: All unit tests, web build, hygiene check, and all 3 browser smoke suites PASS with 0 errors.

- [ ] **Step 5: Commit & review**

```bash
git add -A
git commit -m "feat(ui): upgrade review charts, activity filters, and settings/overlay polish"
```
Then run a focused `small-review` check across the full `git diff` against `AGENTS.md` invariants before final handoff.
