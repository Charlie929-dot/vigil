import { buildExtensionSetupPrompt } from './setupGuides';
import type { TourLiveEffect } from './tourLive';
import { ASSISTANT_PROMPT_FRAGMENTS } from '../../server/assistant-catalog.mjs';
import {
  COMPANION_HEARTBEAT_INTERVAL_MS,
  COMPANION_ONLINE_WINDOW_MS,
  FOCUS_OFF_TARGET_GRACE_MS,
  GUARDIAN_TEMP_MAX_MINUTES,
  GUARDIAN_TEMP_MIN_MINUTES,
} from '../../server/limits.js';

const focusOffTargetGraceSeconds = Math.round(FOCUS_OFF_TARGET_GRACE_MS / 1000);

export type FeatureGroupId = 'focus' | 'rules' | 'guardian' | 'connect' | 'utility';

export interface FeatureGroupMeta {
  id: FeatureGroupId;
  label: string;
  tagline: string;
}

export const featureGroups: readonly FeatureGroupMeta[] = [
  { id: 'focus', label: '专注节奏', tagline: '计时、沉浸、白噪与今日目标' },
  { id: 'rules', label: '守护规则', tagline: '宵禁、应用限额、网站拦截与变动检测' },
  { id: 'guardian', label: '审批与应急', tagline: '临时申请、呼吸缓冲与紧急放行' },
  { id: 'connect', label: 'AI 守护与互联', tagline: '外部助手、目标同步与浏览器扩展' },
  { id: 'utility', label: '效率与回顾', tagline: '悬浮球、快捷搜索、热力图与隐私备份' },
] as const;

export const features = {
  // 专注节奏
  timer: '轻量番茄计时与节律 · 背景皮肤',
  flow: '自由心流与弹性休息',
  deadline: '按时结束与截止时刻',
  zen: '专注备忘、沉浸全屏、锁定勿扰、自动休眠与悬浮球',
  soundscape: '环境白噪混音',
  goals: '今日目标与微步骤',
  focusExpect: '专注预期校验',
  // 守护规则
  curfew: '夜间宵禁与宽限',
  appGroups: '应用分组与拖拽编排',
  websites: '网站访问管控',
  appDetect: '应用变动自动检测',
  // 审批与应急
  requests: '申请记录',
  emergency: '紧急恢复',
  breathGate: '拦截页 4 秒呼吸缓冲',
  // AI 守护与互联（含配置提示词）
  guardian: '审批接入',
  companion: '连接外部助手',
  sync: '同步今日目标',
  ruleCollab: '助手规则协作',
  extension: '浏览器扩展连接',
  // 效率与回顾
  orbit: '悬浮球与快捷命令',
  thoughts: '悬浮球思考气泡',
  quotas: '查看应用额度',
  review: '专注回顾、用量统计与热力图',
  privacy: '隐私、主题与数据备份 · 分区样式',
  updates: '小悬浮球更新提醒',
} as const;

export type Feature = keyof typeof features;
export const featureIds = Object.keys(features) as Feature[];
export const progressKey = 'vigil-exploration-v2';
const legacyProgressKey = 'vigil-exploration-v1';

export function readProgress(raw: string | null, legacyRaw?: string | null): Feature[] {
  const collected = new Set<Feature>();
  for (const source of [raw, legacyRaw ?? null]) {
    if (!source) continue;
    try {
      const saved = JSON.parse(source);
      if (!Array.isArray(saved)) continue;
      for (const item of saved) {
        if (typeof item === 'string' && item in features) {
          collected.add(item as Feature);
        } else if (item === 'rules') {
          collected.add('appGroups');
        }
      }
    } catch {
      // Ignore malformed storage values.
    }
  }
  return featureIds.filter(id => collected.has(id));
}

export function loadSavedProgress(): Feature[] {
  try {
    return readProgress(localStorage.getItem(progressKey), localStorage.getItem(legacyProgressKey));
  } catch {
    return [];
  }
}

export const essentials: Feature[] = ['timer', 'goals', 'soundscape', 'quotas', 'review', 'orbit'];

export const introductions: Record<Feature, string> = {
  timer: '完整结束才累计轮次。「背景皮肤」支持壁纸更新，可添加、切换和移除图片、GIF 或静音视频。',
  flow: '不知道要做多久？从零开始计时，结束后再决定休息多久。',
  deadline: '有会议或课程？选好结束时刻，暂停也不会顺延。',
  zen: '专注备忘记录灵感，结束后可拖入目标树。全屏支持锁定、勿扰与自动休眠。',
  soundscape: '先试听海浪，再调节各声道音量。需要安静时一键静音。',
  goals: '写下今天要做的一件事，拆出五分钟能完成的第一步。',
  focusExpect: '查看助手设置的预期应用与网站，离开允许范围或锁屏自动暂停，回来继续。',
  curfew: '分别设置工作日和周末的停用时段，再决定每天能宽限几次。',
  appGroups: '把共用限制的应用拖到一起，切换名单前先看影响范围。',
  websites: '把常访网站加入规则，核对允许和拦截的范围。',
  appDetect: '安装或卸载应用后，检查变动列表，给新应用分组。',
  requests: '按应用、网站或助手查找申请，查看审批反馈和许可状态。',
  emergency: '应急审批：stdio MCP 推通知，ack 不计时，receive 计 60 秒。',
  breathGate: '遇到拦截先等四秒，再决定是否需要申请。',
  guardian: '先确认谁来审批，再检查申请能否送达外部助手。',
  companion: '点「开启外部助手」，复制连接提示词发给助手，核对 6 位数字后点确认。',
  sync: '让助手提交今日计划，检查待补时间的目标，必要时回退版本。',
  ruleCollab: '让助手按 schema 调整规则，支持「自主调整」免确认生效或「需我确认」。',
  extension: '按浏览器选择安装方式，再检查扩展与桌面端的连接。',
  orbit: '开启桌面小球后，点大球周围空白处收起主界面。按 Ctrl+K 搜索功能或指引。',
  thoughts: '只有悬浮球时，计划、更新、审批与系统提醒会变成上升气泡，点击跳转。',
  quotas: '打开悬浮球底座，查看某个应用今天还能用多久。',
  review: '先看今天时间花在哪些应用上，再对照近七天的专注记录。',
  privacy: '点选控件调色、改大小、移位置和换背景图，保存为主题样式，并管理隐私和备份。',
  updates: '在主界面、悬浮球或快速查找中查看更新并下载，重启后弹出更新内容。',
};

export function suggestedFeatures(done: Feature[]): Feature[] {
  return [...essentials, ...featureIds.filter(id => !essentials.includes(id) && done.includes(id))];
}

export function nextFeature(done: Feature[], after?: Feature): Feature | undefined {
  const start = after ? essentials.indexOf(after) + 1 : 0;
  return essentials.slice(start)
    .find(id => id !== after && !done.includes(id));
}

export const GOAL_PLAYBOOK_PRESETS = {
  balanced: {
    label: '平衡协作（推荐）',
    summary: '早间梳理、专注后复盘、晚间整理；对话提到变动时主动维护并附备注，删除或改重要排期前先确认。',
    rules: '协作风格为「平衡协作」：早间/开局梳理今日计划与预期应用网站，专注后结合 vigil_focus_history 复盘，晚间/跨日整理顺延与明日安排；聊天提到进展、新任务或排期变动时主动更新目标并随手附带简短备注；看到相关附件清单时主动获取参考；删除/放弃目标、改动明确约定的时段或大幅重排计划前先问我确认。',
  },
  proactive: {
    label: '主动管家',
    summary: '积极拆步骤、排时段、补预期应用网站与复盘记录，仅删除/放弃重要目标前确认。',
    rules: '协作风格为「主动管家」：积极将模糊目标拆成可执行步骤、安排合理时段、补全预期应用与网站并在每次推进后写备注与复盘总结；仅在删除/放弃重要目标或取消明确日程承诺前先问我确认。',
  },
  minimal: {
    label: '轻度配合',
    summary: '仅在我明确要求时改目标与排期，平时主要写备注和复盘观察。',
    rules: '协作风格为「轻度配合」：除非我明确要求，否则不要主动改动已有目标标题、排期或层级；日常交流与复盘时用 vigil_update_goal 仅传 goalId 与 note 记录备注和建议为主，需要大改时先征求同意。',
  },
} as const;

export function buildGoalSyncPrompt(playbook?: { style?: string; custom?: string }) {
  const styleKey = playbook?.style === 'proactive' || playbook?.style === 'minimal' ? playbook.style : 'balanced';
  const preset = GOAL_PLAYBOOK_PRESETS[styleKey];
  const custom = playbook?.custom?.trim() ? `\n我的自定义协作习惯：${playbook.custom.trim()}` : '';
  return `请通过已配对的 VIGIL 连接与我协作维护目标。没有明确任务就先问我。用 MCP tools/list 或 POST /api/companion 的 discover 查看当前权限和参数；权限或版本变化后刷新。不要在对话中展示凭证。
${preset.rules}${custom}
${ASSISTANT_PROMPT_FRAGMENTS.unifiedNoteGuidance}
开启「目标资料」后，${ASSISTANT_PROMPT_FRAGMENTS.attachmentGuidance}
${ASSISTANT_PROMPT_FRAGMENTS.lowCallGuidance}同名但归属不明确时不要合并。按任务拆分（如听力、章测、复习），只定日期用 plannedDay，定时用本机同日的 start 和 end（YYYY-MM-DDTHH:mm），若同时传 plannedDay 须同日。查明天请把 from 和 to 都设为明天的日期。失败时按 hint 修正，用新 id 提交。用 vigil_create_goal 新增或向已有父项添加步骤（每项必填 name）。整天安排先用 batch 和 dryRun:true 检查参数，valid 为真后去掉 dryRun 提交，用 vigil_move_goal 整理层级。仅按我的要求用 vigil_delete_goal 移入回收站或用 vigil_restore_goal 恢复。复盘时用 vigil_focus_history 读取关联轮次，不把整轮时长重复算给每项。
${ASSISTANT_PROMPT_FRAGMENTS.offlineAndSyncGuidance}版本冲突（REVISION_CONFLICT）会回带 latestSnapshot 与 currentRevision，核对后再用新版本重试，切勿盲覆盖。单项创建和修改、移动、删除、恢复可用 dryRun:true 在桌面试运行。试运行的 synced 不代表已写入，正式提交换新编号并去掉 dryRun。
${ASSISTANT_PROMPT_FRAGMENTS.todayGoalsNote}
vigil_status 查看近 24 小时目标变更，展示后自动已读。按 rootId 加 history:true 调 vigil_list_goals 查保留版本。按 rootId / parentId 查树，不按名字猜；用 goalId 和 baseRevision 定位目标，跨树移动附 targetRevision。${ASSISTANT_PROMPT_FRAGMENTS.goalExpectationGuidance}被全局规则拦截且不在预期内的项连续偏离约 ${FOCUS_OFF_TARGET_GRACE_MS / 1000} 秒自动暂停。
每次操作使用唯一 id，重试沿用原编号和内容。未授权时提醒我去设置。`;
}

export const goalSyncPrompt = buildGoalSyncPrompt();

export const ruleCollabPrompt = `请帮我调整 VIGIL 守护规则。已获规则权限时，用 vigil_request 的 rules 读取当前规则、ruleScope 权限档位、可改字段 schema 与提案；可调整 schema 列出的全部字段（含拦截页标题 title、提示文案 message），不必局限于固定预设。若 ruleScope 为 "auto"（助手自主调整），请结合上下文直接调用 propose_rules（传 baseDigest、patch 和 reason）生效；若为 "collab"（需我确认），则提交提案后提醒我在 VIGIL 核对。没有权限就只给手动配置步骤。`;

export const guardianSetupPrompt = `请帮我配对 VIGIL 外部助手，核对配对码后说明如何查询申请并确认，未经授权不要放行。`;

export const companionSetupPrompt = `请帮我连接 VIGIL 桌面端。普通邀请默认预选全部目标、目标资料、应急审批与「助手自主调整」规则权限（助手可直接重签生效，无需逐次确认），确认前请提醒我核对并调整或关闭不需要的权限。主动申请默认全关。最省事的方式：先在 VIGIL「偏好设置 → 外部助手」点「开启外部助手」，再从「连接 AI 助手」复制连接提示词粘贴发给我；我会在你的服务器执行其中的一键脚本，自动把适配器、恢复密钥和 systemd 常驻心跳安装到 ~/.vigil-companion，脚本会直接输出 6 位核对码，请把它告诉我，你在 VIGIL 本机确认后即可自动保持在线（默认开启全部权限，可随时逐项关闭）；之后使用 ~/.vigil-companion/vigil-call 调用 VIGIL，可用 ~/.vigil-companion/vigil-doctor 只读自检，后续升级运行 ~/.vigil-companion/vigil-upgrade 原位更新（无需重新配对）。推荐把 ~/.vigil-companion/watchdog.sh 接入本地轮询看护（正常静默、不调用模型，默认 exit 0 防调度器退避；5 分钟定时任务仅保活心跳与查 emergency_inbox 兜底），并确保 $HOME 与 ~/.vigil-companion 不对同组/其他用户可写。开启「应急审批」后，--heartbeat 与 stdio MCP 都会订阅事件流（同时推送 event: catalog API/权限变更到 emergency-state.json）：--heartbeat 会原子写入 emergency-state.json 并发出 HTTP 专用机器回执 ack（助手机器已收到，不启动 60 秒计时，不自动 receive/approve/deny）；若平台同步钩子（VIGIL_EMERGENCY_HOOK）会占用主聊天回合或锁用户输入，建议关闭钩子改用后台子代理轮询状态文件/inbox。收到紧急申请由助手结合上下文自行判断，不要反问用户是否批准自己的请求；已能决定时可在 receive 前直接发 approve/deny，仅需 60 秒观察期时先发 receive。若无法执行服务器命令而只支持 MCP：在「助手只能配置 MCP？（高级方式）」选「HTTP 直连」或「stdio 适配器」复制配置（HTTP 直连填 Serve 源地址加 /mcp，stdio 适配器把 VIGIL_SERVER_URL 设为 Serve 源地址并保留 VIGIL_COMPANION_PROFILE_KEY）；分开且双方在同一 Tailscale 私网时无需代理，必须走会轮换凭证的代理时用 VIGIL_PROXY_FILE 指向最新代理地址文件。需要更改监听地址或 Tailscale 时在「连接地址与网络诊断」中设置并核对；不要用 Funnel 或公开端口。如我已开放主动申请，请用 stdio 适配器设置 VIGIL_COMPANION_JOIN=1 和助手名，调用 pair 展示核对码，否则等一次性邀请后再配对，不要向我索要长期凭证。`;

export interface GuideContext {
  localGuardian: boolean;
  canWrite: boolean;
  paired: boolean;
  extensionPath: string;
  hasBridgeToken?: boolean;
}

export type TourTarget =
  | { view: 'today' }
  | { view: 'rules'; rulesCategory?: 0 | 1 | 2 }
  | { view: 'guardian' }
  | { view: 'review' }
  | { view: 'orbit' }
  | { view: 'emergency' }
  | { view: 'settings'; settingsTab: 'guardian' | 'companion' | 'extension' | 'general' };

export interface TourStep {
  title: string;
  body: string;
  more?: string;
  path: string;
  actionHint?: string;
  tip?: string;
  target: TourTarget;
  selector?: string;
  waitFor?: 'click';
  liveEffect?: TourLiveEffect;
  prompt?: string;
  promptLabel?: string;
}

export interface FeatureGuideItem {
  id: Feature;
  name: string;
  group: FeatureGroupId;
  summary: string;
  shortcut?: string;
  milestone: string;
  prompt?: string;
  promptLabel?: string;
  tourSteps: readonly TourStep[];
}

export function featureSummary(id: Feature): {
  group: FeatureGroupId;
  summary: string;
  shortcut?: string;
  hasConfigPrompt: boolean;
} {
  switch (id) {
    case 'updates':
      return { group: 'utility', summary: '发现新版时主界面右上角显示醒目的更新按钮与版本号，也可从状态面板、悬浮球或快速查找打开更新窗口，查看更新内容、下载（支持取消与断点续传）与安装，并切换稳定版或 Nightly。降级到较旧稳定版前请先备份，下载后在更新窗口确认；安装并重新启动后会自动弹出更新完成窗口展示本次更新内容。', hasConfigPrompt: false };
    case 'flow':
      return { group: 'focus', summary: '从零正计时，按实际专注时间建议休息，暂停时停止累计。', hasConfigPrompt: false };
    case 'deadline':
      return { group: 'focus', summary: '选择结束时间，倒计时到点即停，暂停记录不会推迟截止时刻。', hasConfigPrompt: false };
    case 'timer':
      return { group: 'focus', summary: '点击中央倒计时，滚动分秒自定义专注、短休和长休时长，设置循环轮次与自动衔接。', hasConfigPrompt: false };
    case 'zen':
      return { group: 'focus', summary: '一键进入系统全屏，支持全屏锁定（防切页，长按 1.8 秒解锁）、全屏勿扰（锁定时尝试将 Windows 通知设为仅闹钟，保留专注结束音）、专注开始后静置自动进入全屏休眠，以及纯净模式只保留壁纸、倒计时或本轮目标；也可最小化收进桌面悬浮球。', shortcut: '未锁定时 Esc 逐级退出', hasConfigPrompt: false };
    case 'soundscape':
      return { group: 'focus', summary: '内置海浪、雨声等多声道白噪混音器，一键静音或自由调配。', hasConfigPrompt: false };
    case 'goals':
      return { group: 'focus', summary: '目标卡片、目标树与任务树（新建根项可选目标树或任务树，添加任务树或拆解/追加任务树子项时统一在总览窗口设置各单元上限，支持文本中写 [8u] 预设上限且后续可在任务上随时调整；点击加号直接 +1，长按或右键弹出快捷推进数量与收起的备注/附件图标；推进概览以嵌套容器呈现父子包含关系；支持根项更多菜单预览后整树切换、整体截止日期不自动顺延、定量满额自动封顶、无上限手动结束与整批撤销）、最后一项尾部悬停追加子任务（Enter 连续追加、Esc 退出）、按稳定节点 ID 与推进记录隔离的附件、目标搜索（按标题、备注、子步骤与预期即时筛选、高亮、跨视图切换与定位）、新增目标不自动加入专注、点击目标主体展开收起、点靶心或拖入左侧专注区加入专注、普通子目标同级置顶、新建未定时目标置顶、编辑已有目标保持原排序、定时目标按时间顺序排列、当前时段定位、现在时间线、目标资料、内联附件、文件预览、图片预览、PDF、粘贴截图、拖入文件、附件、截图、关联文件夹、Git 历史版本、明天、以后、选日期、跨日、昨日未完成、自动顺延、安排日期、全部顺延、整理、今天继续、延期、暂存、放弃、撤销跨日处理、粘贴多行、按行拆分、保留为一条、搜索待办、本轮目标、完成目标、目标清空自动暂停、继续计时、移出本轮、自由专注、添加其他目标、申请提前结束本轮、助手未读光环、目标树、全部收起、全部展开、步骤进度、折叠已完成步骤、完成后自动归档、已归档、撤销完成、年历月历周历、日视图、计划总览、时间表、时间轴、排期、多选、统一多选、批量排期、依次顺排、子任务内嵌、只看主任务、父子联动、草稿自动保存、右键菜单、重命名、简化标题、长任务、原文自动存入备注、放大编辑区、还原编辑区、拆解暂存、复制文字、复制子树、多选复制、附加信息、附件名称和路径、待安排、批量导入 Markdown、拖动子树、有序无序、同步专注、计划提醒、收起提醒、提醒聚合、全部稍后、全部忽略、定位任务、改时间、关闭提醒、多提醒、自定义提醒、重复日程、每周选星期、每月选日期、结束重复、完成本次与备注，支持历史和 30 天回收站。', hasConfigPrompt: false };
    case 'focusExpect':
      return { group: 'focus', summary: `查看授权助手为今日目标设置的预期应用与预期网站：专注本轮时预期同时是允许范围与全局规则之上的额外放行（宵禁仍生效）；全局规则允许或预期放行的项继续计时，被全局规则拦截且不在预期内的项连续偏离约 ${focusOffTargetGraceSeconds} 秒自动暂停、回到允许范围自动继续，锁屏或休眠也统一暂停。用户只读、仅助手可修改预期，详情显示预期放行已授权或未授权；助手不能读取实时专注状态；判定仅在本机进行、隐私模式隐藏具体名称。`, hasConfigPrompt: false };
    case 'curfew':
      return { group: 'rules', summary: '分别设定工作日与周末宵禁时段，并配置每日收尾宽限次数。', hasConfigPrompt: false };
    case 'appGroups':
      return { group: 'rules', summary: '应用分组、后台窗口遮罩与分屏拦截、黑白名单切换影响预览。倒计时提醒条置顶居中，鼠标靠近时收成细线。', hasConfigPrompt: false };
    case 'websites':
      return { group: 'rules', summary: '配置助手联络域名、网页应用和网站黑/白名单，常访站点候选可一键加入规则。', hasConfigPrompt: false };
    case 'appDetect':
      return { group: 'rules', summary: '自动发现新安装或卸载的桌面应用，提醒及时归类到规则组。', hasConfigPrompt: false };
    case 'requests':
      return { group: 'guardian', summary: `按状态筛选申请记录，查看审批反馈。额度用尽时从拦截页向守护者说明用途，申请临时使用分钟（${GUARDIAN_TEMP_MIN_MINUTES}–${GUARDIAN_TEMP_MAX_MINUTES} 分钟），由外部助手独立决定是否放行；已授权助手也可直接签发或提前收回（revoke_grant）规则内及规则外的有效应用或网站。`, hasConfigPrompt: false };
    case 'emergency':
      return { group: 'guardian', summary: '在紧急恢复中提交全局应急申请，区分「助手机器已收到（ack，不计时）」与「助手本人已收到（receive，开始 60 秒审批）」；开启「应急审批」后，stdio MCP 推送通知，--heartbeat 写入 emergency-state.json（可配 VIGIL_EMERGENCY_HOOK）。没有有效助手心跳时仅自律模式，不强制拦截。', hasConfigPrompt: false };
    case 'breathGate':
      return { group: 'guardian', summary: '在拦截页快捷申请或离线自律确认前，进行一次 4 秒呼吸缓冲。', hasConfigPrompt: false };
    case 'guardian':
      return { group: 'connect', summary: '本地检查规则和额度，外部助手确认申请。', hasConfigPrompt: true };
    case 'companion':
      return { group: 'connect', summary: '点「复制连接提示词」发给助手，脚本会自动安装常驻心跳并显示 6 位核对码，确认即可上线。连接后可查看在线状态和权限；MCP 等高级方式收在折叠项里。配对前可调整权限，普通邀请默认预选全部目标与「助手自主调整」规则权限，主动申请默认全关。在已连接的助手卡片上可按档调整权限、点「重新连接」复制重连提示词或重新配对，有新版时可升级客户端。设置面板分为「连接与权限」与「网络与诊断」两段视图，端口、Tailscale、中继与诊断集中在网络与诊断页签。未上报常驻版本时可展开「旧版适配器维护」。', hasConfigPrompt: true };
    case 'sync':
      return { group: 'connect', summary: '外部助手目标管理、目标资料、附件权限、能力发现、全部目标、今日备注、手写目标、专注复盘与轮次备注，批量新增、追加、改名、移动、删除、排期、重复、提醒并设置预期应用与预期网站（专注本轮时作为允许范围与额外放行），支持单项目标桌面试运行、直接写入、待补时间与版本回退。', hasConfigPrompt: true };
    case 'ruleCollab':
      return { group: 'connect', summary: '让可信助手读取可改字段 schema 并调整规则（含拦截页标题与提示文案）：支持「助手自主调整」（校验通过直接重签生效，记入专注回顾）与「需我确认」（在差异对比页确认后生效）。', hasConfigPrompt: true };
    case 'extension':
      return { group: 'connect', summary: '选择 Chrome、Edge 或 Firefox（火狐）：Chrome / Edge 复制插件目录路径，Firefox 从 Mozilla 附加组件商店（AMO）安装 XPI，或复制临时加载 ZIP 路径，了解令牌连接。', hasConfigPrompt: true };
    case 'orbit':
      return { group: 'utility', summary: '悬浮球实时映照守护与专注状态，随时按 Ctrl+K 搜索目标、页面、操作或指引并直达定位。', shortcut: 'Ctrl+K', hasConfigPrompt: false };
    case 'thoughts':
      return { group: 'utility', summary: '主窗口隐藏或最小化、只剩悬浮球时，计划到点、助手目标变动、计时结束或自动暂停、应用更新、守护与审批事项、系统故障以及应用安装卸载变动会在球旁以思考气泡逐条浮现；最多同时显示 4 条，不会定时消失。弹窗或抽屉打开期间暂时隐藏。点 × 关闭或点击跳转后，再次最小化或重启不会重复提示同一条，主界面的展开提醒仍然保留。点击云朵或快捷跳转图标可定位并高亮对应位置。隐私保护模式下改为通用摘要，不显示目标名、应用名或助手名。', hasConfigPrompt: false };
    case 'quotas':
      return { group: 'utility', summary: '从右上角快捷按钮或悬浮球底座打开应用额度，查看今日用量与剩余时间。', hasConfigPrompt: false };
    case 'review':
      return { group: 'utility', summary: '查看各应用屏幕使用时间、占比和排名，切换今天或近 7 天。查看 7 日专注柱状图、28 天履约热力图、按目标汇总的投入分布以及守护动态及签名摘要。', hasConfigPrompt: false };
    case 'privacy':
      return { group: 'utility', summary: '右上角一键切换日间或夜间主题，或在偏好设置开启隐私保护模式、规则备份/导入导出，以及已配对设备的撤销与令牌轮换。', hasConfigPrompt: false };
  }
}

export function matchesFeature(id: Feature, query: string) {
  const meta = featureSummary(id);
  const group = featureGroups.find(item => item.id === meta.group);
  const terms = [features[id], introductions[id], meta.summary, meta.shortcut, group?.label,
    id === 'goals' && '搜索目标 查找目标 筛选目标 定位子目标 搜索备注 高亮 任务树 累计单元 推进记录 推进概览 包含关系 单元上限 总览设置 [8u] 长按推进 同级追加 尾部悬停追加 节点附件隔离 切换模式',
    id === 'orbit' && '搜索目标 查找目标 快速定位',
    id === 'privacy' && '主题样式 样式 恢复默认 悬浮球自定义颜色 大小 直径 宽高 拖动调整大小 内容对齐 球体对齐 字号 边框 控件外观 控件工具箱 撤销 恢复 快捷键 悬浮球与快捷面板 面板表盘 计时按钮 点选控件 上传主题 导入主题 保存为主题样式 主题预设 配色 圆角 外观与基础 小悬浮球 快捷面板 整体外观 样式工作台 调色 调色盘 自定义颜色 主题色 透明度 位置 摇杆 移动位置 图片背景 背景图 控件背景 上传图片 裁剪 缩放 示例背景 背景虚化 毛玻璃 遮罩',
    id === 'companion' && 'vigil_status vigil-doctor doctor 自检 watchdog.sh 看门狗 VM 换代 心跳 离线',
    meta.hasConfigPrompt && '配置提示词', '功能探索 指引 引导 演示'].filter(Boolean).join(' ').toLowerCase();
  return query.trim().toLowerCase().replace(/\s*\+\s*/g, '+').split(/\s+/).every(word => terms.includes(word));
}

export function guideFor(id: Feature, ctx: GuideContext): FeatureGuideItem {
  const meta = featureSummary(id);
  const base = {
    id,
    name: features[id],
    group: meta.group,
    summary: meta.summary,
    shortcut: meta.shortcut,
  };

  switch (id) {
    case 'updates':
      return {
        ...base,
        milestone: '在桌面版下载新版并通过校验',
        tourSteps: [
          {
            title: '打开今日专注',
            path: '主界面 → 今日专注',
            actionHint: '点击「今日专注」',
            body: '发现新版时，主界面右上角会显示醒目的更新按钮和版本号；悬浮球上的箭头也表示有新版本。打开详情可切换稳定版或 Nightly，切换后自动检查。降级前请备份，下载完成后勾选确认。',
            target: { view: 'orbit' },
            selector: '[data-tour="orbit-action-0"]',
            waitFor: 'click',
          },
          {
            title: '最小化后，悬停小球查看更新',
            path: '最小化 → 悬停小球 → 有更新',
            actionHint: '点最小化，再悬停小球并点「有更新」',
            body: '点击「有更新」会直接弹出更新窗口（无需进入设置），可一键查看更新内容、模拟下载与安装。演示会在模拟安装并重启后自动弹出更新完成窗口展示更新内容，不会真的安装或重启。',
            target: { view: 'today' },
            selector: '[data-tour="minimize-btn"]',
          },
        ],
      };
    case 'flow':
    case 'deadline': {
      const flow = id === 'flow';
      const label = flow ? '自由心流' : '按时结束';
      return {
        ...base,
        milestone: '启动' + label,
        tourSteps: [
          {
            title: '打开今日专注',
            path: '主界面 → 今日专注',
            body: '在灯塔上方切换计时方式。每次切换前，如有计时进行中，会先请你确认。',
            actionHint: '点击「今日专注」',
            target: { view: 'orbit' }, selector: '[data-tour="orbit-action-0"]', waitFor: 'click',
          },
          {
            title: '选择「' + label + '」',
            path: '今日专注 → ' + label,
            body: flow ? '写作、阅读时可以不设倒计时，做到自然停顿再结束。' : '适合会议或上课前的空档。设定结束时刻后，暂停只停止累计专注时间。',
            actionHint: '点击「' + label + '」',
            target: { view: 'today' }, selector: '[data-tour="timer-' + id + '"]', waitFor: 'click',
          },
          {
            title: flow ? '从零开始计时' : '选好结束时刻再开始',
            path: '今日专注 → ' + label + ' → 开始',
            body: flow ? '每专注 5 分钟换 1 分钟休息，建议 3 至 15 分钟。单次最多 4 小时。' :
              '点击中央数字，滚动时、分两列，选择未来 4 小时内的时刻。也可以直接用默认时间。',
            actionHint: flow ? '点「开始计时」' : '点「开始专注」',
            target: { view: 'today' }, selector: '[data-tour="timer-primary-btn"]', waitFor: 'click',
          },
          {
            title: flow ? '试试结束后休息' : '体验到点收尾',
            path: '今日专注 → ' + label + ' → 演示快进',
            body: flow ? '点击「演示快进 25 分钟」，再点「结束」，就可以开始 5 分钟休息，也能跳过。' :
              '点击「演示剩余 3 秒」，再点「暂停记录」。到点后自动返回原模式，暂停时间不会入账。',
            target: { view: 'today' }, selector: '[data-tour="timer-demo-advance"]',
          },
        ],
      };
    }
    case 'timer':
      return {
        ...base,
        milestone: '亲自调预设并启动专注计时',
        tourSteps: [
          {
            title: '点击「今日专注」',
            path: '主界面 → 今日专注',
            actionHint: '点击高亮的「今日专注」按钮进入页面',
            body: '底部「更多」→「背景皮肤」可选图片、动图或静音视频，点「添加背景」可保存多张，选好后点「应用」。全屏共用背景，演示不影响实际设置。',
            target: { view: 'orbit' },
            selector: '[data-tour="orbit-action-0"]',
            waitFor: 'click',
          },
          {
            title: '打开「节律与时长」设置',
            path: '主界面 → 今日专注 → 节律与时长',
            actionHint: '点击计时按钮旁高亮的滑块图标',
            body: '点击中央时间，滚动选择分、秒，按回车保存、Esc 取消。想一起改专注、休息和轮次，点击下方滑块按钮。',
            target: { view: 'today' },
            selector: '[data-tour="timer-duration-btn"]',
            waitFor: 'click',
          },
          {
            title: '点击任意时长预设试试',
            path: '主界面 → 今日专注 → 节律与时长面板',
            actionHint: '点一个预设（如「深度 45/10」）看倒计时变化',
            body: '你可以一键切换经典 25/5、深度 45/10、冲刺 15/3，或拖动下方滑块自定义时长与自动衔接。',
            target: { view: 'today' },
            selector: '[data-tour="timer-presets"]',
            waitFor: 'click',
          },
          {
            title: '关闭「节律与时长」面板',
            path: '主界面 → 今日专注 → 收起浮层',
            actionHint: '点击右上角高亮的「×」收起浮层，露出下方主按钮',
            body: '调好时长后关闭浮层，就能直接开始专注。',
            target: { view: 'today' },
            selector: '[data-tour="timer-duration-close"]',
            waitFor: 'click',
          },
          {
            title: '点击「开始专注」启动计时',
            path: '主界面 → 今日专注 → 开始专注',
            actionHint: '点击高亮的「开始专注」主按钮',
            body: '开始后进度细线同步推进。只有完整完成专注才累计轮次，跳过不计。',
            target: { view: 'today' },
            selector: '[data-tour="timer-primary-btn"]',
            waitFor: 'click',
          },
          {
            title: '计时进行中：暂停、重置与跳过',
            path: '主界面 → 今日专注 → 运行控制',
            body: '计时开始后右侧会出现「重置」与「跳过本段」按钮，中途点「暂停」可随时歇息，切换模式会自动防误触确认。',
            target: { view: 'today' },
            selector: '[data-tour="timer-actions"]',
          },
        ],
      };

    case 'zen':
      return {
        ...base,
        milestone: '亲自体验系统全屏、纯净模式与最小化悬浮球',
        tourSteps: [
          {
            title: '点击「今日专注」',
            path: '主界面 → 今日专注',
            actionHint: '点击高亮的「今日专注」按钮',
            body: '先进入「今日专注」页面，右上角有「专注备忘」「最小化」和「沉浸全屏」。点笔记图标，回车换一条。本轮结束后点文字复制，点「处理备忘」退出全屏，可拖动分层、拖到目标上或全部写入今日目标。锁定时需先长按解锁。桌面尝试拦截音量和媒体键，系统或硬件处理的亮度等按键可能仍有效，网页仅拦截页面按键。',
            target: { view: 'orbit' },
            selector: '[data-tour="orbit-action-0"]',
            waitFor: 'click',
          },
          {
            title: '点击「沉浸全屏」',
            path: '主界面 → 今日专注 → 沉浸全屏',
            actionHint: '点击右上角的全屏图标',
            body: '点击后主窗口进入系统全屏（网页预览为浏览器全屏），周围任务与额度栏全部退场；点击画面空白处即可隐藏或唤出控件，左上角可切换勿扰。勿扰仅在全屏内生效。右上角锁定后尝试静音 Windows 通知，解锁后恢复，网页仅模拟，底部「设置」可调整背景皮肤、纯净显示内容与自动休眠。',
            target: { view: 'today' },
            selector: '[data-tour="zen-btn"]',
            waitFor: 'click',
          },
          {
            title: '点击「退出沉浸」回到常规视图',
            path: '沉浸全屏 → 退出沉浸',
            actionHint: '点击右上角高亮的缩小图标退出全屏（平时也可按 Esc）',
            body: '你现在就在沉浸全屏中！点空白处可随时切换纯净展示，点右上角退出按钮会同时退出系统全屏，我们接着看旁边的「最小化到悬浮球」。',
            target: { view: 'today' },
            selector: '[data-tour="zen-exit-btn"]',
            waitFor: 'click',
          },
          {
            title: '体验「最小化到悬浮球」',
            path: '主界面 → 今日专注 → 最小化到悬浮球',
            actionHint: '点击右上角高亮的「最小化」按钮把窗口收进悬浮球',
            body: '需要一边看倒计时一边用其他软件时，点这里即可把主窗口收进轻量悬浮球，专注进度环会实时同步显示。',
            target: { view: 'today' },
            selector: '[data-tour="minimize-btn"]',
          },
        ],
      };

    case 'soundscape':
      return {
        ...base,
        milestone: '亲自开启海浪白噪并打开混音器',
        tourSteps: [
          {
            title: '点击「今日专注」',
            path: '主界面 → 今日专注',
            actionHint: '点击高亮的「今日专注」按钮',
            body: '先进入「今日专注」，底部就是内置的环境白噪控制器。',
            target: { view: 'orbit' },
            selector: '[data-tour="orbit-action-0"]',
            waitFor: 'click',
          },
          {
            title: '点击「白噪」听听效果',
            path: '主界面 → 今日专注 → 环境白噪',
            actionHint: '点击底部高亮的白噪胶囊一键开关',
            body: '点一下立刻开启本地合成的海浪白噪，声波条会随播放跳动；再点一下即可静音。',
            target: { view: 'today' },
            selector: '[data-tour="soundscape-toggle"]',
            waitFor: 'click',
          },
          {
            title: '打开多声道混音器',
            path: '主界面 → 今日专注 → 多声道混音',
            actionHint: '点击白噪胶囊旁的调音图标，拖动各声道试试',
            body: '可以切换不同场景预设，或按喜好分别调节各声道与主音量，全部在本地合成，无需联网。',
            target: { view: 'today' },
            selector: '[data-tour="soundscape-mixer-btn"]',
            waitFor: 'click',
          },
          {
            title: '试调声道滑块后，点「×」收起混音面板',
            path: '主界面 → 今日专注 → 收起混音器',
            actionHint: '拖动滑块感受混音，调好后点右上角「×」关闭浮层',
            body: '所有声道均在本地实时合成。不想继续播放时，随时再点底部白噪胶囊即可一键静音。',
            target: { view: 'today' },
            selector: '[data-tour="sound-popover-close"]',
            waitFor: 'click',
          },
          {
            title: '随时一键开关静音',
            path: '主界面 → 今日专注 → 快捷静音',
            actionHint: '再点一下底部白噪胶囊即可静音',
            body: '专注时点一下开启，结束时点一下静音，无需切出应用。',
            target: { view: 'today' },
            selector: '[data-tour="soundscape-toggle"]',
          },
        ],
      };

    case 'goals':
      return {
        ...base,
        milestone: '亲自添加目标、拆出 5 分钟微步骤并查看历史版本',
        tourSteps: [
          {
            title: '点击「今日专注」',
            path: '主界面 → 今日专注',
            actionHint: '点击高亮的「今日专注」按钮',
            body: '在「今日目标」输入任务或粘贴清单。点时钟排期，点行内「附件」按钮可关联文件、粘贴截图和恢复历史版本。昨天未完成的目标自动顺延，不复用旧时段。',
            target: { view: 'orbit' },
            selector: '[data-tour="orbit-action-0"]',
            waitFor: 'click',
          },
          {
            title: '点击「添加到今日」记录今日目标',
            path: '主界面 → 今日专注 → 新增目标',
            actionHint: '点「添加到今日」保存示例，也可先修改目标名',
            body: '「今日目标」标题右侧的搜索框支持按标题、备注、子步骤与预期即时筛选高亮，按回车切换定位，可一键切换其他视图的匹配项；任意页面按 Ctrl+K 也可直接搜目标并跳转定位，或搜「新增目标」「搜索目标」。切页保留当前窗口的草稿，连续添加未来目标沿用日期。回车添加，Shift+回车换行。粘贴清单后可按行拆分或保留为一条，编辑多行时保留选择。超过 80 字自动取开头作标题，原文存入备注。悬停标题可点「在备注中查看更多」打开备注。点标题可对照原文输入简化标题。拆解时点右上角放大图标，再点还原。切到「本轮」搜索并加入待办，点名称可定位原步骤。',
            target: { view: 'today' },
            selector: '[data-tour="goal-submit-btn"]',
            waitFor: 'click',
            liveEffect: 'goals-demo',
          },
          {
            title: '点击剪刀图标拆出 5 分钟微步骤',
            path: '主界面 → 今日专注 → 拆解微步骤',
            actionHint: '点击目标下方高亮的「拆解」',
            body: '大任务不好起步时，用剪刀拆出一个 5 分钟就能开始的微动作。',
            target: { view: 'today' },
            selector: '[data-tour="goal-real-split"]',
            waitFor: 'click',
          },
          {
            title: '确认拆解，生成子任务',
            path: '主界面 → 今日专注 → 添加微步骤',
            actionHint: '按回车暂存多项，也可直接点「确认拆解」加入示例',
            body: '勾选微步骤后，目标旁显示已完成步骤数和总数。',
            more: '新建根项时可在输入栏选择「目标树」或「任务树」。任务树用总览窗口设置单元上限，文本里写 [8u] 会预填上限；点「+」推进 1 个单元，长按或右键可选其他数量。展开任务树后，「推进概览」默认收起为进度线。专注时也可直接添加到今日，无需安排时间。新增目标不会自动选中或加入本轮。普通子目标在同级置顶，有序步骤接在末尾。点底部工具栏右侧「多选」即可进入统一多选模式（在「今日」「以后」「待安排」均可用），独立勾选任意目标或子目标后可快捷筛选「未完成 / 全选 / 清空」，一次批量复制为 Markdown（按需展开「附加信息」勾选计划时间、已保存备注、附件名称和路径或预期应用与网站），或在「今日」「以后」点击「排期」批量设置时间（同一时段或依次顺排）与关闭提醒；点单条目标卡片的「复制」也可按子树范围复制。新建目标框与备注框均支持粘贴截图/文件、拖入文件或点击回形针添加内联附件。点击文件名预览，按 Esc 返回编辑。点击文件名右侧的空格继续输入，左右键可跨过附件，Ctrl+Z 撤销附件操作，提交时自动归入目标附件库。给带子任务的父任务排期时默认由父任务统一管时间并关闭子任务提醒，也可一键把子任务依次顺排进父时段；时间表中同日排期的子任务会内嵌在所属父任务卡片内，并支持「只看主任务」筛选。计划提醒先以顶部按钮出现，点「展开计划提醒」在按钮下方弹出完整卡片，展开和收起都不会推动页面或遮挡后重排目标清单。到点提醒会自动去重并按父子树归组合并，支持一键全部稍后/全部忽略、定位任务、改时间、关闭提醒及计时中加入本轮。点有子任务的目标名称、任务树根项或行内空白可展开或收起，不会加入专注。加入本轮请点靶心，或把目标拖到左侧专注区。在「时间表」中将目标加入专注后，左侧自动切到「专注」。取消选择时保留当前视图。三个模式均可在计时器下选择目标，用底部「全部收起」「全部展开」切换整棵目标树。点同级末尾的「已完成」展开已完成步骤或本次已完成的重复目标。普通目标和全部步骤完成后立即自动归档，点「已归档」查看或撤销完成。重复目标只完成当次。',
            target: { view: 'today' },
            selector: '[data-tour="goal-real-subsubmit"]',
            waitFor: 'click',
          },
          {
            title: '打开目标操作',
            path: '今日专注 → 今日目标 → 更多',
            actionHint: '点击目标右侧的更多按钮',
            body: '右键也能打开这个菜单，可查看历史、安排日期、移回待安排或删除。',
            target: { view: 'today' },
            selector: '[data-tour="goal-more"]',
            waitFor: 'click',
          },
          {
            title: '查看与回退版本',
            path: '主界面 → 今日专注 → 版本历史与回收站',
            actionHint: '点击「历史」查看版本记录',
            body: '每次新增、改名或拆分都会留下版本记录，随时可回退；误删的目标会在「已删除」回收站保留 30 天。',
            target: { view: 'today' },
            selector: '[data-tour="goal-real-history"]',
          },
        ],
      };

    case 'focusExpect':
      return {
        ...base,
        milestone: '查看目标预期并开始专注校验',
        tourSteps: [
          {
            title: '点击「今日专注」',
            path: '主界面 → 今日专注',
            actionHint: '点击高亮的「今日专注」按钮',
            body: '先进入「今日专注」，在今日目标中查看助手设置的预期范围。',
            target: { view: 'orbit' },
            selector: '[data-tour="orbit-action-0"]',
            waitFor: 'click',
          },
          {
            title: '打开目标操作',
            path: '今日专注 → 今日目标 → 更多',
            actionHint: '点击示例目标右侧高亮的「更多」按钮',
            body: '已为引导准备示例目标「复习高数」。点击它的更多按钮（三个点）打开操作菜单，也可以右键目标。',
            target: { view: 'today' },
            selector: '[data-tour="goal-more"]',
            waitFor: 'click',
            liveEffect: 'focus-expect-demo',
          },
          {
            title: '查看预期应用与网站',
            path: '今日专注 → 今日目标 → 预期应用与网站',
            actionHint: '点击「预期应用与网站」',
            body: '在目标菜单里点「预期应用与网站」，查看有权限的助手为这个目标写入的预期应用与预期网站。预期由授权助手设置，用户只读；浏览器只按预期网站及其子域名匹配，VIGIL 自身和系统进程不参与判定。',
            target: { view: 'today' },
            selector: '[data-tour="goal-expect-open"]',
            waitFor: 'click',
          },
          {
            title: '核对预期与放行状态',
            path: '今日专注 → 预期应用与网站 → 核对预期与放行',
            actionHint: '核对示例的 mooc.example 与「放行」状态',
            body: '示例目标「复习高数」的预期网站是 mooc.example，详情列出预期应用、预期网站、「放行」状态和「可修改助手」。引导示例使用开发预览模拟凭据，因此放行显示已授权：专注本轮时会在全局规则之上额外放行（宵禁仍生效），预期同时是允许范围；真实桌面中需经授权助手写入并由服务端签发，有预期字段但无匹配凭据时显示未授权且不额外放行，仅有旧版应用组字段时只显示停用提示、不显示放行状态。',
            more: `多个预期项取并集；预期范围过大时，本轮会显示「预期范围过大，本轮不校验」并停用校验与放行。全局规则允许或预期放行的项继续计时，被全局规则拦截且不在预期内的项连续偏离约 ${focusOffTargetGraceSeconds} 秒后自动暂停；未设置预期、未加入本轮或检测不可用的目标按原方式计时。`,
            target: { view: 'today' },
            selector: '[data-tour="goal-expect-details"]',
          },
          {
            title: '关闭预期详情',
            path: '今日专注 → 今日目标 → 预期',
            actionHint: '点击目标行的「预期」收起详情',
            body: '点击「预期」可以展开或收起详情。点击浮窗外也能收起。',
            target: { view: 'today' },
            selector: '[data-tour="goal-expect"]',
            waitFor: 'click',
          },
          {
            title: '开始专注观察校验',
            path: '今日专注 → 开始专注',
            actionHint: '点击高亮的「开始专注」主按钮',
            body: `本轮目标带预期时，计时下方会显示预期摘要与实时状态：全局规则允许或预期放行的项在允许范围内时显示「当前：VS Code ✓」；被全局规则拦截且不在预期内时显示偏离秒数，连续超过约 ${focusOffTargetGraceSeconds} 秒后自动暂停计时，回到允许范围后自动继续；锁屏或休眠也统一暂停，解锁后按当前窗口决定是否继续。判定只在本机进行，隐私模式隐藏具体名称。引导内使用模拟前台；退出演示后，在网页开发预览的开发者工具箱（F8）可用 VS Code / 网课 / Bilibili 切换前台，选择「系统锁屏」模拟锁屏（桌面端使用真实前台检测）；未设置预期或检测不可用时按原方式计时。`,
            more: '仅偏离允许范围或锁屏、休眠导致的自动暂停会禁用主按钮，显示「等待回到允许范围…」或「解锁后自动继续」；回到允许范围、解锁时前台在允许范围/中性/检测不可用或无预期时自动恢复。在本轮清单或计划提醒中完成最后一个目标，或将它移出本轮，计时会暂停。可直接点「继续」自由专注，也可先添加目标再点「继续」。按时结束的截止时间不变。中途移出或完成本轮目标会按新的成员重新解析预期；助手更新或清空预期、撤销授权会随最新签名快照立即生效，放行状态同步更新。完成提示会记录本轮自动暂停次数，暂停时间不计入有效专注。',
            target: { view: 'today' },
            selector: '[data-tour="timer-primary-btn"]',
            waitFor: 'click',
          },
        ],
      };

    case 'curfew':
      return {
        ...base,
        milestone: '走到时间安排页查看宵禁与宽限',
        tourSteps: [
          {
            title: '点击「守护规则」',
            path: '主界面 → 守护规则',
            actionHint: '点击高亮的「守护规则」按钮',
            body: '在悬浮球主界面点击「守护规则」进入规则管理中心。',
            target: { view: 'orbit' },
            selector: '[data-tour="orbit-action-2"]',
            waitFor: 'click',
          },
          {
            title: '点击「时间安排」标签',
            path: '主界面 → 守护规则 → 时间安排',
            actionHint: '点击顶部高亮的「时间安排」标签',
            body: '确认切到第一个标签「时间安排」，查看夜间宵禁和每日收尾宽限配置。',
            target: { view: 'rules', rulesCategory: 0 },
            selector: '[data-tour="rules-tab-0"]',
            waitFor: 'click',
          },
          {
            title: '工作日/周末宵禁与收尾宽限',
            path: '主界面 → 守护规则 → 时间安排 → 夜间休息',
            body: '可分别设定工作日与周末的夜间休息时段，下方还能配置每日收尾宽限次数与分钟数，到点时从容保存工作。',
            target: { view: 'rules', rulesCategory: 0 },
            selector: '[data-tour="rules-curfew"]',
          },
        ],
      };

    case 'appGroups':
      return {
        ...base,
        milestone: '走到应用分组页体验编排',
        tourSteps: [
          {
            title: '点击「守护规则」',
            path: '主界面 → 守护规则',
            actionHint: '点击高亮的「守护规则」按钮',
            body: '先从主界面打开「守护规则」。',
            target: { view: 'orbit' },
            selector: '[data-tour="orbit-action-2"]',
            waitFor: 'click',
          },
          {
            title: '点击「应用分组」标签',
            path: '主界面 → 守护规则 → 应用分组',
            actionHint: '点击顶部高亮的「应用分组」标签',
            body: '点击第二个标签「应用分组」，进入桌面应用限额编排页。',
            target: { view: 'rules', rulesCategory: 0 },
            selector: '[data-tour="rules-tab-1"]',
            waitFor: 'click',
          },
          {
            title: '按分组管控应用限额与时段',
            path: '主界面 → 守护规则 → 应用分组 → 应用窗口管控',
            body: '将应用拖到已有分组，或拖到「新建应用组」按钮创建分组。也可以右键快速移动，再为每组设置每日时长和允许时段。',
            more: 'Windows 上，受限应用切到后台后，遮罩会附着在它的窗口上并随窗口移动，直接点击被遮住的窗口会恢复拦截页。打开「后台窗口遮罩」拖动滑块可模拟分屏。额度将用完时，提醒条会在鼠标靠近时收成顶部细线，移开后恢复。点击细线可展开详情。网页预览可从「桌面事件 → 提醒条」体验。',
            target: { view: 'rules', rulesCategory: 1 },
            selector: '[data-tour="rules-apps"]',
          },
        ],
      };

    case 'websites':
      return {
        ...base,
        milestone: '走到网站访问页查看黑/白名单',
        tourSteps: [
          {
            title: '点击「守护规则」',
            path: '主界面 → 守护规则',
            actionHint: '点击高亮的「守护规则」按钮',
            body: '先从主界面打开「守护规则」。',
            target: { view: 'orbit' },
            selector: '[data-tour="orbit-action-2"]',
            waitFor: 'click',
          },
          {
            title: '点击「网站访问」标签',
            path: '主界面 → 守护规则 → 网站访问',
            actionHint: '点击顶部高亮的「网站访问」标签',
            body: '点击第三个标签「网站访问」，进入浏览器域名规则页。',
            target: { view: 'rules', rulesCategory: 0 },
            selector: '[data-tour="rules-tab-2"]',
            waitFor: 'click',
          },
          {
            title: '黑/白名单与常访站点自动捕捉',
            path: '主界面 → 守护规则 → 网站访问 → 浏览器网页管控',
            body: '助手联络域名签署后不限时，无需重复添加到学习网站。Firefox、Chrome 等浏览器的网页应用按当前页面域名判断。连接浏览器扩展并浏览网页后，常访站点会自动出现在「常访站点候选」，先选择加入始终允许、助手联络或专注暂缓，再点候选站点即可纳管。',
            target: { view: 'rules', rulesCategory: 2 },
            selector: '[data-tour="rules-websites"]',
          },
        ],
      };

    case 'appDetect':
      return {
        ...base,
        milestone: '找到应用变动自动检测并体验顶部提醒',
        tourSteps: [
          {
            title: '点击「设置」',
            path: '主界面 → 偏好设置',
            actionHint: '点击高亮的齿轮图标「设置」按钮',
            body: '点击工具栏的齿轮图标，打开设置抽屉。',
            target: { view: 'orbit' },
            selector: '[data-tour="orbit-settings-btn"]',
            waitFor: 'click',
          },
          {
            title: '点击「外观与基础」标签',
            path: '主界面 → 偏好设置 → 外观与基础',
            actionHint: '点击顶部高亮的「外观与基础」标签',
            body: '切换到「外观与基础」，即可找到「自动检测应用安装与卸载」开关。',
            target: { view: 'settings', settingsTab: 'companion' },
            selector: '[data-tour="settings-tab-general"]',
            waitFor: 'click',
          },
          {
            title: '开启应用变动检测',
            path: '偏好设置 → 外观与基础',
            actionHint: '打开自动检测开关，模拟安装 Steam',
            body: '真实检测需要桌面端。演示仅投递一次示例安装事件，不会扫描电脑。',
            target: { view: 'settings', settingsTab: 'general' },
            selector: '[data-tour="settings-app-detect"]',
            waitFor: 'click',
          },
          {
            title: '点击顶部横幅的「编辑规则组」',
            path: '主界面顶部 · 应用变动提醒横幅',
            actionHint: '点击高亮的「编辑规则组」打开真实的规则分配弹窗',
            body: '开启后，一旦检测到新装或卸载软件（这里以示例 Steam 填充真实横幅），点「编辑规则组」即可直接归类。',
            target: { view: 'today' },
            selector: '[data-tour="app-change-edit-btn"]',
            waitFor: 'click',
          },
          {
            title: '在弹窗中归类新装应用',
            path: '主界面 → 应用变动处理弹窗',
            body: '你可以在这里直接把新安装的应用归入现有娱乐分组、新建分组或忽略，避免新装软件绕过守护规则。已由你或助手签署进任一规则的新应用会自动从提醒中移除。',
            target: { view: 'today' },
            selector: '[data-tour="app-change-modal"]',
          },
        ],
      };

    case 'requests':
      return {
        ...base,
        milestone: '打开申请记录，查看审批结果',
        tourSteps: [
          {
            title: '点击「申请记录」',
            path: '主界面 → 申请记录',
            actionHint: '点击高亮的「申请记录」按钮',
            body: '按应用、网站或助手搜索记录，按状态筛选审批结果。',
            target: { view: 'orbit' },
            selector: '[data-tour="orbit-action-1"]',
            waitFor: 'click',
          },
          {
            title: '查看审批反馈与许可状态',
            path: '主界面 → 申请记录',
            body: `选中记录可查看申请时长、审批反馈与许可有效期。需要发起申请时，从今日额度卡片或拦截页进入。可选 5、15、30 分钟或自定义 ${GUARDIAN_TEMP_MIN_MINUTES}–${GUARDIAN_TEMP_MAX_MINUTES} 分钟；不再设每日额外额度，由外部助手独立决策。已授权外部助手可直接签发规则内或规则外有效应用/网站的临时放行，也可提前收回（revoke_grant）。演示使用模拟记录，真实申请需已连接助手确认。`,
            target: { view: 'guardian' },
            selector: '[data-tour="guardian-view"]',
          },
        ],
      };

    case 'emergency':
      return {
        ...base,
        milestone: '在真实应急弹窗中亲自走完申请、等待与恢复守护',
        tourSteps: [
          {
            title: '点击「紧急」',
            path: '主界面 → 紧急恢复',
            actionHint: '点击高亮的救生圈图标「紧急」',
            body: '遇到查验证码、处理突发急事时，点击工具栏的救生圈图标「紧急」，先看清放行范围与流程步骤。',
            target: { view: 'orbit' },
            selector: '[data-tour="orbit-emergency-btn"]',
            waitFor: 'click',
          },
          {
            title: '在弹窗点「提交应急申请」',
            path: '主界面 → 紧急恢复 → 提交申请',
            actionHint: '点击高亮的红色按钮，体验倒计时圆环（引导中仅本地模拟，不触发真实放行）',
            body: `申请范围为全部应用与网站。提交后尚未计时，先由助手机器落盘回执 ack（不启动计时），外部助手本人签名收件（receive）后才开始 60 秒审批；超时自动放行 30 分钟，主动批准默认 30 分钟（可指定 5–60 分钟）。在偏好设置的外部助手列表为该助手开启「应急审批」后，外部助手可处理应急申请，该权限不影响普通心跳。stdio MCP 适配器连接后会保持事件流，在新申请到达时收到 MCP 通知；--heartbeat 同样订阅事件流，写入 emergency-state.json（可配本地安全通知脚本 VIGIL_EMERGENCY_HOOK）并发出机器回执 ack；已收件（receivedAt > 0）时直接用 approve 或 deny，不要再次 receive；未使用事件流的接入（vigil-call、HTTP /mcp 或其他自定义 HTTP 客户端）仍用 emergency_inbox 查询。外部助手在线时强制守护生效，stdio 适配器自动每 ${COMPANION_HEARTBEAT_INTERVAL_MS / 1000} 秒发送心跳；全部离线 ${COMPANION_ONLINE_WINDOW_MS / 1000} 秒后 VIGIL 仅作为自律工具，不强制拦截应用、网站或阻止退出，因此也不会出现无法连上助手而锁死电脑的情况。`,
            target: { view: 'emergency' },
            selector: '[data-tour="emergency-submit-btn"]',
            waitFor: 'click',
          },
          {
            title: '点击「急事已办完，恢复守护」',
            path: '主界面 → 紧急恢复 → 恢复守护',
            actionHint: '演示等待约 5 秒，放行后点击「急事已办完，恢复守护」',
            body: '放行期间顶部也会显示橙色状态条，急事一办完就能随时提前恢复常规守护。',
            target: { view: 'emergency' },
            selector: '[data-tour="emergency-restore-btn"]',
          },
        ],
      };

    case 'breathGate':
      return {
        ...base,
        milestone: '在真实拦截遮罩中亲自体验 4 秒呼吸缓冲',
        tourSteps: [
          {
            title: '点击「设置」',
            path: '主界面 → 偏好设置',
            actionHint: '点击高亮的齿轮图标「设置」按钮',
            body: '点击工具栏的齿轮图标，打开偏好设置。',
            target: { view: 'orbit' },
            selector: '[data-tour="orbit-settings-btn"]',
            waitFor: 'click',
          },
          {
            title: '点击「外观与基础」标签',
            path: '主界面 → 偏好设置 → 外观与基础',
            actionHint: '点击顶部高亮的「外观与基础」标签',
            body: '切换到「外观与基础」，下方第一个开关就是「拦截页 4 秒呼吸缓冲」。',
            target: { view: 'settings', settingsTab: 'companion' },
            selector: '[data-tour="settings-tab-general"]',
            waitFor: 'click',
          },
          {
            title: '点击开关并进入真实拦截遮罩体验',
            path: '主界面 → 偏好设置 → 外观与基础 → 4 秒呼吸缓冲',
            actionHint: '点击高亮的开关后，立即展示真实的 VIGIL 拦截遮罩页',
            body: '点击右侧开关即可切换，下一步会直接渲染真实的拦截遮罩，让你亲自点「快捷申请」感受 4 秒呼吸缓冲。',
            target: { view: 'settings', settingsTab: 'general' },
            selector: '[data-tour="settings-breath"]',
            waitFor: 'click',
          },
          {
            title: '在真实拦截页点「快捷申请」',
            path: '真实拦截遮罩页 · 触发 4 秒呼吸缓冲',
            actionHint: '点击高亮的「快捷申请」，看 4→3→2→1 呼吸倒计时出现',
            body: '这就是受限应用或网页触发拦截时的真实界面。点击「快捷申请」会先触发 4 秒呼吸缓冲。',
            target: { view: 'today' },
            selector: '[data-tour="shield-quick-btn"]',
            waitFor: 'click',
            liveEffect: 'breath-overlay',
          },
          {
            title: '感受 4 秒呼吸缓冲与自动展开申请',
            path: '真实拦截遮罩页 · 4 秒呼吸倒计时',
            body: '倒计时期间你可以点「不用了，继续专注」直接退回；4 秒结束后下方会自动展开快捷申请表单，帮你大幅减少冲动放行。',
            target: { view: 'today' },
            selector: '[data-tour="shield-breath-gate"], .shield-request',
            liveEffect: 'breath-overlay',
          },
        ],
      };

    case 'guardian':
      return {
        ...base,
        milestone: '开启助手接入',
        prompt: guardianSetupPrompt,
        promptLabel: '复制接入提示词',
        tourSteps: [
          {
            title: '点击「设置」',
            path: '主界面 → 偏好设置',
            actionHint: '点击高亮的齿轮图标「设置」按钮',
            body: '从偏好设置打开外部助手。',
            target: { view: 'orbit' },
            selector: '[data-tour="orbit-settings-btn"]',
            waitFor: 'click',
          },
          {
            title: '开启助手接入',
            path: '主界面 → 偏好设置 → 外部助手',
            body: '点击「开启外部助手」，在「连接 AI 助手」复制连接提示词发给助手并核对 6 位数字。网页仅提供模拟。',
            target: { view: 'settings', settingsTab: 'companion' },
            selector: '[data-tour="settings-companion"]',
            prompt: guardianSetupPrompt,
            promptLabel: '复制接入提示词',
          },
        ],
      };

    case 'companion': {
      const targetTab = 'companion';
      return {
        ...base,
        milestone: '配对外部 AI 助手',
        prompt: companionSetupPrompt,
        promptLabel: '复制跨设备连接提示词',
        tourSteps: [
          {
            title: '点击「设置」',
            path: '主界面 → 偏好设置',
            actionHint: '点击高亮的齿轮图标「设置」按钮',
            body: '点击工具栏的齿轮图标，打开偏好设置。',
            target: { view: 'orbit' },
            selector: '[data-tour="orbit-settings-btn"]',
            waitFor: 'click',
          },
          {
            title: '点击「外部助手」标签',
            path: '主界面 → 偏好设置 → 外部助手',
            actionHint: '点击顶部高亮的「外部助手」标签',
            body: '切换到「外部助手」：顶部显示监听与在线状态；配对前可调整权限，普通邀请默认预选全部目标与「助手自主调整」规则权限，主动申请默认全关。全模式适配器会自动上报版本号与工具目录修订号，任一项与本机不一致时，桌面卡片与助手侧都会主动提醒升级并提供原位升级指令。也可逐项设置「目标管理」「应急审批」「规则权限」（助手自主调整 / 需我确认 / 关闭）、重新连接或移除；点击助手名字可设置本机备注。',
            target: { view: 'settings', settingsTab: 'companion' },
            selector: '[data-tour="settings-tab-companion"]',
            waitFor: 'click',
          },
          {
            title: '复制连接提示词并核对 6 位数字',
            path: '主界面 → 偏好设置 → 外部助手',
            body: ctx.localGuardian
              ? '在「连接 AI 助手」点「复制连接提示词」发给助手，核对模拟助手的 628413 后点确认或拒绝；点「重新连接」复制沿用原 profile 的提示词，点「重新配对」模拟更换助手。演示邀请无效，真实连接需在桌面端重新生成。'
              : '点击「开启外部助手」，在「连接 AI 助手」点「复制连接提示词」发给助手；助手执行一键脚本并返回 6 位数字后在此确认即可，常驻心跳会自动安装；MCP 等高级方式收在折叠项里。',
            target: { view: 'settings', settingsTab: targetTab },
            selector: targetTab === 'companion' ? '[data-tour="settings-companion"]' : '[data-tour="settings-companion"]',
            prompt: companionSetupPrompt,
            promptLabel: '复制跨设备连接提示词',
          },
        ],
      };
    }

    case 'sync': {
      const permTab = 'companion';
      return {
        ...base,
        milestone: '外部助手同步今日小目标',
        prompt: goalSyncPrompt,
        promptLabel: '复制目标同步提示词',
        tourSteps: [
          {
            title: '点击「设置」',
            path: '主界面 → 偏好设置',
            actionHint: '点击高亮的齿轮图标「设置」按钮',
            body: '先进入设置，检查已连接助手的「目标管理」开关。',
            target: { view: 'orbit' },
            selector: '[data-tour="orbit-settings-btn"]',
            waitFor: 'click',
          },
          {
            title: '确认目标范围并复制同步提示词',
            path: '主界面 → 偏好设置 → 外部助手',
            body: '开启「目标管理」允许读写全部目标和查看关联专注记录。每次工具调用都会分享今日目标及备注。如需读写附件，再开启「目标资料」，关联文件夹将包含未来新增文件。把下方提示词发给助手，让它先发现可用工具。',
            target: { view: 'settings', settingsTab: permTab },
            selector: permTab === 'companion' ? '[data-tour="settings-companion"]' : '[data-tour="settings-companion"]',
            prompt: goalSyncPrompt,
            promptLabel: '复制目标同步提示词',
          },
          {
            title: '在「今日目标」核对同步变动',
            path: '主界面 → 今日专注 → 今日目标',
            body: '助手新增和有效修改同步后直接生效。若提示冲突，请让助手重新读取目标。',
            more: '青色光环和今日目标数字提示未读，点机器人头像查看历史并清除该项未读。打开「查看变动」回顾差异，进入历史恢复旧版本。恢复后旧消息无法覆盖新版本。',
            target: { view: 'today' },
            selector: '[data-tour="goals-card"]',
          },
        ],
      };
    }

    case 'ruleCollab':
      return {
        ...base,
        milestone: '外部助手规则协作与差异确认',
        prompt: ruleCollabPrompt,
        promptLabel: '复制规则协作提示词',
        tourSteps: [
          {
            title: '点击「设置」',
            path: '主界面 → 偏好设置',
            actionHint: '点击高亮的齿轮图标「设置」按钮',
            body: '先打开设置，为可信助手设置「规则权限」（助手自主调整或需我确认）。',
            target: { view: 'orbit' },
            selector: '[data-tour="orbit-settings-btn"]',
            waitFor: 'click',
          },
          {
            title: '设置规则权限并发送提示词',
            path: '主界面 → 偏好设置 → 外部助手',
            body: '在外部助手卡片中选择规则权限档位：「助手自主调整」允许助手直接重签生效，无需逐次确认；「需我确认」则仍生成提案等待你核对差异。复制下方配置提示词发给已授权助手：',
            target: { view: 'settings', settingsTab: 'companion' },
            selector: '[data-tour="settings-companion"]',
            prompt: ruleCollabPrompt,
            promptLabel: '复制规则协作提示词',
          },
          {
            title: '在「守护规则」核对差异并确认',
            path: '主界面 → 守护规则',
            body: '助手提交提案后，打开「守护规则」即可逐条对照增删差异，确认无误再一键签名生效。',
            target: { view: 'rules', rulesCategory: 1 },
            selector: '.rule-inbox',
          },
        ],
      };

    case 'extension': {
      const extPrompt = buildExtensionSetupPrompt(ctx.extensionPath, ctx.hasBridgeToken);
      return {
        ...base,
        milestone: '连接 Chrome / Edge / Firefox 浏览器扩展',
        prompt: extPrompt,
        promptLabel: '复制扩展安装提示词',
        tourSteps: [
          {
            title: '点击「设置」',
            path: '主界面 → 偏好设置',
            actionHint: '点击高亮的齿轮图标「设置」按钮',
            body: '点击工具栏的齿轮图标，打开偏好设置。',
            target: { view: 'orbit' },
            selector: '[data-tour="orbit-settings-btn"]',
            waitFor: 'click',
          },
          {
            title: '点击「浏览器扩展」标签',
            path: '主界面 → 偏好设置 → 浏览器扩展',
            actionHint: '点击顶部高亮的「浏览器扩展」标签',
            body: '切换到「浏览器扩展」标签查看扩展目录和连接令牌。',
            target: { view: 'settings', settingsTab: 'companion' },
            selector: '[data-tour="settings-tab-extension"]',
            waitFor: 'click',
          },
          {
            title: '选择浏览器并安装扩展',
            path: '主界面 → 偏好设置 → 浏览器扩展',
            body: 'Chrome / Edge 复制目录路径，在管理页开启开发者模式并加载文件夹。Firefox 142+ 点「模拟打开 Firefox 附加组件商店」，从 Mozilla 附加组件商店安装，后续由 Firefox 自动更新；开发测试可展开「临时加载 ZIP」并点「复制 ZIP 路径」。复制令牌后点「模拟加载扩展并连接」。',
            target: { view: 'settings', settingsTab: 'extension' },
            selector: '[data-tour="settings-extension"]',
            prompt: extPrompt,
            promptLabel: '复制扩展安装提示词',
          },
        ],
      };
    }

    case 'orbit':
      return {
        ...base,
        milestone: '体验悬浮球、健康状态弹层与 Ctrl+K 快捷命令',
        tourSteps: [
          {
            title: '点击中心悬浮球试试展开/收起',
            path: '主界面 · 中心悬浮球',
            actionHint: '点击高亮的中心悬浮球体验互动',
            body: '悬浮球的光环颜色与神态会实时反映守护状态、专注进度与今日轮次，点击可收起或展开轨道菜单。',
            target: { view: 'orbit' },
            selector: '[data-tour="orbit-ball"]',
            waitFor: 'click',
          },
          {
            title: '点击底部状态胶囊查看守护详情',
            path: '主界面 · 守护状态详情',
            actionHint: '点开状态胶囊查看详情，读完后点「下一步」',
            body: '可以随时检查服务连接、审批方式、窗口执行器与浏览器扩展是否在线。',
            target: { view: 'orbit' },
            selector: '[data-tour="orbit-status"]',
          },
          {
            title: 'Ctrl+K 全局快捷搜索',
            path: '任意页面 · 按 Ctrl+K',
            body: '已为你呼出真实的 Ctrl+K 搜索面板并演示搜索「专注」。平时任意页面按 Ctrl+K 都能秒搜目标（直达定位并展开子步骤）、功能、启停计时或查找历史审批记录。',
            target: { view: 'orbit' },
            selector: '[data-tour="command-palette"]',
            liveEffect: 'orbit-palette',
          },
        ],
      };

    case 'quotas':
      return {
        ...base,
        milestone: '从悬浮球底座查看应用额度',
        tourSteps: [
          {
            title: '打开悬浮球底座',
            path: '主界面 → 悬浮球底座',
            actionHint: '点击悬浮球下方的状态栏',
            body: '这里汇总了守护状态和应用额度入口。',
            target: { view: 'orbit' }, selector: '[data-tour="orbit-status"]', waitFor: 'click',
          },
          {
            title: '查看应用额度',
            path: '悬浮球底座 → 应用额度',
            actionHint: '点击「应用额度」',
            body: '打开额度卡，查看各应用的使用情况。',
            target: { view: 'orbit' }, selector: '[data-tour="quota-open"]', waitFor: 'click',
          },
          {
            title: '核对今日用量',
            path: '悬浮球底座 → 应用额度',
            body: '这里展示示例用量。真实用量取决于桌面端的统计与规则设置。',
            target: { view: 'orbit' }, selector: '[data-tour="quota-card"]',
          },
        ],
      };

    case 'review':
      return {
        ...base,
        milestone: '亲自点击热力图与签名摘要',
        tourSteps: [
          {
            title: '点击「专注回顾」',
            path: '主界面 → 专注回顾',
            actionHint: '点击高亮的「专注回顾」按钮',
            body: '打开专注回顾，在用量统计中切换今天和近 7 天，查看各应用前台时长与占比。',
            target: { view: 'orbit' },
            selector: '[data-tour="orbit-action-3"]',
            waitFor: 'click',
          },
          {
            title: '点击 28 天热力图的任意格子',
            path: '主界面 → 专注回顾 → 28 天热力图',
            actionHint: '点选高亮区域中任意一天，看上方时长变化',
            body: '每个格子代表过去 28 天的一天，点击或用方向键移动即可查看当日累计专注分钟数。',
            target: { view: 'review' },
            selector: '[data-tour="review-heatmap"]',
            waitFor: 'click',
          },
          {
            title: '点击「显示签名摘要」',
            path: '主界面 → 专注回顾 → 守护动态',
            actionHint: '点击高亮的「显示签名摘要」按钮',
            body: '先按专注、安全与恢复、规则与系统或授权与应急筛选。点击「显示签名摘要」可查看并复制记录附带的摘要，此操作不会验证签名。',
            target: { view: 'review' },
            selector: '[data-tour="review-sig-btn"]',
            waitFor: 'click',
          },
          {
            title: '已展开守护动态签名摘要',
            path: '主界面 → 专注回顾 → 守护动态',
            body: '展开后可查看规则变更附带的签名摘要。这里的示例仅供辨认，不代表真实签名。',
            target: { view: 'review' },
            selector: '[data-tour="review-audit"]',
          },
        ],
      };

    case 'thoughts':
      return {
        ...base,
        milestone: '在只剩悬浮球时查看并点击思考气泡跳转',
        tourSteps: [
          {
            title: '打开今日专注',
            path: '主界面 → 今日专注',
            actionHint: '点击「今日专注」',
            body: '先进入今日专注。计划到点、助手更新目标、计时结束、应用更新、审批待确认或系统异常等提醒，会在只剩悬浮球时变成思考气泡。',
            target: { view: 'orbit' },
            selector: '[data-tour="orbit-action-0"]',
            waitFor: 'click',
          },
          {
            title: '最小化到悬浮球，查看思考气泡',
            path: '主界面 → 今日专注 → 最小化到悬浮球',
            actionHint: '点击「最小化」，观察球旁气泡',
            body: '主界面收起后，提醒像漫画里的云朵气泡一样从球旁升起；多条依次排队，点 × 只关闭该条气泡，点击云朵可跳转并高亮。已处理的气泡不会因再次最小化而重现；隐私保护模式下只显示通用摘要。演示会展示几条示例思考，不会写入真实提醒。',
            target: { view: 'today' },
            selector: '[data-tour="minimize-btn"]',
          },
        ],
      };
    case 'privacy':
      return {
        ...base,
        milestone: '找到隐私模式、主题、备份与自动更新',
        tourSteps: [
          {
            title: '点击「设置」',
            path: '主界面 → 偏好设置',
            actionHint: '点击高亮的齿轮图标「设置」按钮',
            body: '点击工具栏的齿轮图标，打开偏好设置。',
            target: { view: 'orbit' },
            selector: '[data-tour="orbit-settings-btn"]',
            waitFor: 'click',
          },
          {
            title: '点击「外观与基础」标签',
            path: '主界面 → 偏好设置 → 外观与基础',
            actionHint: '点击顶部高亮的「外观与基础」标签',
            body: '切换到「外观与基础」，最上方是版本更新，其下是主题样式、隐私模式与规则备份。',
            target: { view: 'settings', settingsTab: 'companion' },
            selector: '[data-tour="settings-tab-general"]',
            waitFor: 'click',
          },
          {
            title: '免退出令自动更新',
            path: '主界面 → 偏好设置 → 外观与基础 → 应用版本与更新',
            body: '试试模拟检查更新。真实下载与安装需要桌面端。',
            target: { view: 'settings', settingsTab: 'general' },
            selector: '[data-tour="settings-update"]',
          },
          {
            title: '选择或定制主题样式',
            path: '主界面 → 偏好设置 → 外观与基础 → 主题样式',
            actionHint: '切换日夜模式或点一个样式，再试试「点选控件」',
            body: '「样式」里可切换日夜模式、四种内置配色和已保存的主题样式，点已保存样式旁的 × 并确认可删除。点「点选控件」后直接点主界面控件，或最小化后点桌面小球与快捷面板：工具箱在控件旁打开，只显示它支持的工具——「调色」自绘调色盘（文字、背景、边框，可屏幕取色）、「大小」拖动边框或字段标签精细调整、「位置」推动摇杆移动、「背景图」上传本地图片并按轮廓裁剪。浮窗不锁住页面，可直接点下一个控件继续改，工具栏按钮角落标有快捷键：Ctrl+点击临时操作、Ctrl+A 打开「整体」（主题色、界面缩放、悬浮球位置和窗口背景）、Ctrl+Z 撤销、Ctrl+Y 恢复。修改实时显示，点「保存样式」一次保存全部，「取消」或 Esc 放弃。点「上传主题」导入可信的主题 JSON，核对后点「应用主题」。点「保存为主题样式」并命名，可随时切回。「恢复默认」确认后清除全部自定义。',
            target: { view: 'settings', settingsTab: 'general' },
            selector: '[data-tour="settings-theme"]',
            waitFor: 'click',
          },
          {
            title: '试试「隐私保护模式」开关',
            path: '主界面 → 偏好设置 → 隐私保护模式',
            actionHint: '点击高亮的「隐私保护模式」开关',
            body: '开启后会隐藏对话、应急原因和专注任务中的敏感网址路径与本地文件路径。',
            target: { view: 'settings', settingsTab: 'general' },
            selector: '[data-tour="settings-privacy"]',
            waitFor: 'click',
          },
          {
            title: '管理已配对设备与令牌',
            path: '主界面 → 偏好设置 → 外观与基础 → 已配对设备与令牌',
            actionHint: '试试轮换令牌或撤销一台模拟设备',
            body: '查看已配对设备，撤销丢失设备的访问权限或轮换令牌；轮换后旧令牌立即失效，新令牌只显示一次。',
            target: { view: 'settings', settingsTab: 'general' },
            selector: '[data-tour="settings-devices"]',
          },
          {
            title: '规则备份与导入',
            path: '主界面 → 偏好设置 → 外观与基础 → 规则备份与导入',
            body: '切换 config.txt 或 JSON 格式后预览导出内容。演示中的导入只修改本次演示。',
            target: { view: 'settings', settingsTab: 'general' },
            selector: '[data-tour="settings-backup"]',
          },
        ],
      };
  }
}
