import type { DesktopRuntimeStatus } from '../types';
import { devDesktopBridge as bridge } from '../engine/devDesktopBridge';
import { buildPresetInjection, devSim, DEV_PRESETS } from '../engine/devDesktopSim';

// An empty selector keeps actions without a visible destination in the F8 list only.
const clock = (state: string) => `[data-dev-timer="${state}"] :is(.ag-time-edit, .ag-time:not(:has(.ag-time-edit)), .ag-primary-btn)`;
export const targets = {
  目标: '.gt-board[data-dev-view="today"] :is(.gt-views button[aria-pressed="true"], .gt-empty > strong)',
  以后: '.gt-board[data-dev-view="later"] :is(.gt-views button[aria-pressed="true"], .gt-empty > strong)',
  待安排: '.gt-board[data-dev-view="waiting"] :is(.gt-views button[aria-pressed="true"], .gt-empty > strong)',
  已归档: '.gt-board[data-dev-view="archive"] :is(.gt-views button[aria-pressed="true"], .gt-empty > strong)',
  草稿: '[data-tool="draft"], [data-tool="search"]',
  备注: '[data-tool="notes"]',
  附件: '.gt-tree .gt-att',
  拆解: '.gt-tree .gt-split:not([data-draft="true"])',
  排期: '.gt-tree [data-dev-plan]',
  标题: '.gt-tree .gt-pencil',
  本轮: '.gt-tree .gt-focus:enabled',
  完成: '.gt-tree[data-leaf=true] > .gt-item > .gt-head .gt-check:enabled',
  开始: clock('ready'),
  计时: clock('running'),
  前台: '.ag-focus-status',
  光环: '[data-tour="orbit-ball"]',
  回顾: '[data-tour="review-charts"] .card-title, [data-tour="review-summary"] .card-title',
  宵禁: '[data-tour="rules-curfew"] > .card-header .card-title',
  网站: '[data-tour="rules-websites"] > .card-header .card-title',
  规则: '.quota-dialog .today-quota .card-title, [data-tour="rules-apps"] > .card-header .card-title',
  守护: '.guardian-setup h2, .guardian-requests .desk-title h2, .chat-agent-dot',
  助手: '[data-tour="settings-tab-companion"][aria-selected=true]',
  系统: '',
  更新: '[data-tour="settings-update"] > .drawer-section-title > span:first-of-type, [data-tour="orbit-update-btn"]',
  主题: '[data-tour="settings-theme"] > .drawer-section-title > span:first-of-type, [data-tour="orbit-theme-btn"]',
  设备: '[data-tour="settings-devices"] > .drawer-section-title > span:first-of-type',
  扩展: '[data-tour="settings-tab-extension"][aria-selected=true]',
  用量: '[data-tour="settings-privacy"], .app-usage .card-title',
  动态: '[data-tour="review-audit"] .card-title',
  收件: '.emg-waiting strong',
  应急: '.emg-countdown strong',
  场景: '',
};
export type Injection = {
  target: keyof typeof targets;
  key?: string;
  group?: string;
  label: string;
  run: () => unknown;
  detail?: string;
  editor?: boolean;
  replace?: string;
  restoring?: boolean;
};

type RuntimeToggleKey =
  | 'isDesktop'
  | 'watcherReady'
  | 'serverOnline'
  | 'signatureValid'
  | 'extensionConnected'
  | 'agentOnline'
  | 'agentTyping'
  | 'privacyMode'
  | 'launchOnBoot'
  | 'autoDetectAppChanges';

const RUNTIME_TOGGLES: Array<{ key: RuntimeToggleKey; label: string }> = [
  { key: 'isDesktop', label: '桌面模式' },
  { key: 'watcherReady', label: '执行器就绪' },
  { key: 'serverOnline', label: '服务在线' },
  { key: 'signatureValid', label: '验签正常' },
  { key: 'extensionConnected', label: '扩展已连接' },
  { key: 'agentOnline', label: '助手在线' },
  { key: 'agentTyping', label: '助手输入中' },

  { key: 'launchOnBoot', label: '开机自启' },
  { key: 'autoDetectAppChanges', label: '自动检测应用' },
];

function due(multiple: boolean) {
  return new Promise<() => Promise<void>>((done, fail) => {
    if (!bridge) return fail(Error('预览未连接'));
    bridge.emitCommand({ type: 'inject-due-task', multiple, done, fail });
  });
}

function update(restart: boolean) {
  let undo: (() => void) | undefined;
  bridge?.emitCommand({ type: 'preview-update', restart, remember: fn => { undo = fn; } });
  return undo;
}

function runtimePatch(key: keyof DesktopRuntimeStatus, value: boolean | string) {
  const before = devSim.getRuntimeOverrides()[key];
  devSim.patchRuntime({ [key]: value });
  return () => devSim.patchRuntime({ [key]: before });
}

async function policyFields(keys: ('allowedDomains' | 'blockedDomains' | 'appGroups' | 'dailyLimitMinutes' | 'curfew')[]) {
  const before = await devSim.currentSnapshot();
  if (!before) throw Error('请先完成初始设置');
  const next = buildPresetInjection('daily').snapshot!.policy!;
  const apply = (source: typeof next) => devSim.applyInjection({
    snapshot: { policy: Object.fromEntries(keys.map(key => [key, source[key]])) },
  });
  await apply(next);
  return () => apply(before.policy);
}

async function snapshotField(key: 'messages' | 'sessions' | 'auditLog') {
  const before = await devSim.currentSnapshot();
  if (!before) throw Error('请先完成初始设置');
  const value = buildPresetInjection(key === 'messages' ? 'daily' : 'workday').snapshot?.[key];
  const chat = key === 'messages';
  await devSim.applyInjection({ snapshot: {
    [key]: value, ...(chat ? { agentBrain: { localGuardian: false } } : {}),
  } });
  return () => devSim.applyInjection({ snapshot: {
    [key]: before[key], ...(chat ? { agentBrain: { localGuardian: !!before.agentBrain?.localGuardian } } : {}),
  } });
}

export function catalog(runtime: DesktopRuntimeStatus | null, night: boolean): Injection[] {
  const daily = () => buildPresetInjection('daily');
  return [
    { target: '目标', label: '单条到期计划', run: () => due(false) },
    { target: '目标', label: '多条计划与子任务', run: () => due(true) },
    {
      target: '目标',
      label: '任务树示例（含推进与多层汇总）',
      run: () => {
        const deadline = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);
        return bridge?.writeGoals([
          {
            name: '论文与实验推进（任务树示例）',
            treeMode: 'task',
            deadline,
            targetUnits: 5,
            progress: [{ units: 2, note: '搭好大纲与实验基线', daysAgo: 1 }],
            children: [
              {
                name: '精读核心文献',
                targetUnits: 6,
                progress: [
                  { units: 2, note: '完成前两篇方法对比', daysAgo: 1 },
                  { units: 1, note: '补充今日批注' },
                ],
              },
              {
                name: '跑通消融实验',
                progress: [{ units: 5, note: '完成 5 组参数记录' }],
              },
              {
                name: '整理图表草稿（空地基）',
              },
            ],
          },
        ], true);
      },
    },
    { target: '以后', label: '明日评审与每周周报', run: () => bridge?.writeGoals(
      buildPresetInjection('workday').tasks!.filter(t => typeof t !== 'string' && (t.plannedDay || t.repeat === 'weekly')), true) },
    { target: '待安排', label: '阅读清单与子步骤', run: () => bridge?.writeGoals(
      buildPresetInjection('workday').tasks!.filter(t => typeof t !== 'string' && t.backlog), true) },
    { target: '已归档', label: '已完成的会议纪要', run: () => bridge?.writeGoals(
      buildPresetInjection('workday').tasks!.filter(t => typeof t !== 'string' && t.done), true) },
    { target: '开始', label: '启动当前计时', run: () => bridge?.emitCommand({ type: 'preview-timer', action: 'start' }) },
    { target: '计时', label: '暂停当前计时', run: () => bridge?.emitCommand({ type: 'preview-timer', action: 'pause' }) },
    { target: '计时', label: '推进当前计时', run: () => bridge?.emitCommand({ type: 'advance-timer' }) },
    { target: '回顾', label: '近期专注记录', replace: '专注记录', run: () => snapshotField('sessions') },
    { target: '动态', label: '守护动态记录', replace: '守护动态', run: () => snapshotField('auditLog') },
    { target: '用量', key: 'privacyMode', label: runtime?.privacyMode ? '隐私模式 · 显示用量' : '隐私模式 · 隐藏用量', run: () => runtimePatch('privacyMode', !runtime?.privacyMode) },
    { target: '规则', label: '应用分组与额度', replace: '应用分组与额度', run: () => policyFields(['appGroups', 'dailyLimitMinutes']) },
    { target: '网站', label: '放行与拦截网站', replace: '网站规则', run: () => policyFields(['allowedDomains', 'blockedDomains']) },
    { target: '宵禁', label: '工作日与周末宵禁', replace: '宵禁时段', run: () => policyFields(['curfew']) },
    { target: '守护', label: '审批历史', replace: '审批历史', run: async () => {
      const { desk, snapshot } = await devSim.exportInjection(night);
      await devSim.applyInjection({ desk: { history: buildPresetInjection('workday').desk?.history },
        snapshot: { agentBrain: { localGuardian: true } } });
      return () => devSim.applyInjection({ desk: { history: desk?.history },
        snapshot: { agentBrain: { localGuardian: !!snapshot?.agentBrain?.localGuardian } } });
    } },
    { target: '守护', label: '守护对话', replace: '对话记录', run: () => snapshotField('messages') },
    { target: '助手', label: '阅读助手等待配对', run: async () => {
      const pending = devSim.getCompanionSnapshot().pending;
      const request = buildPresetInjection('workday').companion!.pending![0];
      await devSim.applyInjection({ companion: { pending: [request, ...pending.filter(p => p.id !== request.id)] } });
      return () => devSim.applyInjection({ companion: { pending } });
    } },
    { target: '助手', label: '学习助手已配对', run: async () => {
      const { companion } = await devSim.exportInjection(night);
      await devSim.applyInjection({ companion: daily().companion });
      const restoreOnline = runtimePatch('agentOnline', true);
      return async () => { await devSim.applyInjection({ companion }); restoreOnline(); };
    } },
    { target: '更新', group: 'update', label: '发现新版本', run: () => update(false) },
    { target: '更新', group: 'update', label: '安装重启完成', run: () => update(true) },
    { target: '光环', label: '完成一轮光环', run: () => bridge?.emitDemoRound() },
    ...(['receive', 'approve', 'deny', 'timeout'] as const).map((decision, i) => ({
      target: decision === 'receive' ? '收件' as const : '应急' as const, label: '应急回执 · ' + ['收件', '批准', '拒绝', '超时'][i],
      run: async () => {
        const state = (await devSim.currentSnapshot())?.emergency;
        if (state?.phase !== 'waiting' || !state.target) throw Error('请先在紧急恢复中提交申请');
        if (decision !== 'receive' && !state.receivedAt) throw Error('请先注入应急回执 · 收件');
        if (decision === 'receive' && state.receivedAt) throw Error('已收件，请选择批准、拒绝或超时');
        bridge?.emitCommand({ type: 'emergency-decision', decision });
      },
    })),
    { target: '设备', label: '已配对设备', run: () => devSim.injectDevices() },
    { target: '系统', label: '切换中继连接', run: () => devSim.manageCompanions({ action: 'relay_demo' }) },
    { target: '主题', label: night ? '日间主题' : '夜间主题', run: () => bridge?.emitCommand({ type: 'theme', theme: night ? 'day' : 'night' }) },
    ...(runtime ? RUNTIME_TOGGLES.map(({ key, label }) => ({
      target: key === 'extensionConnected' ? '扩展' as const : '系统' as const,
      label: label + (runtime[key] ? ' → 关' : ' → 开'),
      key, run: () => runtimePatch(key, !runtime[key]),
    })) : []),
    ...(['local', 'remote', 'unconfigured'] as const).map((connectionMode, i) => ({
      target: '系统' as const, group: 'connection', label: ['本机守护', '远程服务', '未配置连接'][i],
      run: () => runtimePatch('connectionMode', connectionMode),
    })),
    { target: '系统', label: '恢复默认运行状态', run: () => { const before = devSim.getRuntimeOverrides(); devSim.resetRuntime(); return () => devSim.setRuntimeOverrides(before); } },
    ...DEV_PRESETS.map(preset => ({
      target: '场景' as const, label: preset.title, detail: preset.desc, replace: '当前工作区', run: () => devSim.applyPreset(preset.id),
    })),
  ];
}
