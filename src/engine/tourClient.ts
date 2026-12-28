import { pairingGoals, pairingPermissions, goalPermissionChange, previewUpgradePrompt } from './companionView';
import { copyBrowserText } from './tourFrame';
import { computeFocusStats } from '../../server/status';
import type { AppChangeEvent, CompanionStatus, DesktopRuntimeStatus, FocusPresenceEvent, GuardianOverview, LocalGuardianConfig, PolicyConfig } from '../types';
import type { VigilClient } from './client';
import { createPreviewSnapshot, setupPreviewPolicy } from './preview';
import { SimulatedFocusMonitor } from './simulatedFocus';
import { ruleChanges } from './ruleChanges';
import { simulatedGoalExpectationCredential } from './devSimCredentials';
import { TOUR_FOCUS_EXPECT_GOAL_ID } from './tourLive';
import { GUARDIAN_DAILY_UNLIMITED, GUARDIAN_TEMP_MAX_MINUTES } from '../../server/limits.js';
import { CLIENT_EXPECTED_PROTOCOL_VERSION, CLIENT_VIGIL_VERSION, REQUIRED_SERVER_CAPABILITIES } from './version';

function scenario(now: number) {
  const snap = createPreviewSnapshot({ fingerprint: 'demo-device', publicKeyPem: '' });
  setupPreviewPolicy(snap, { presetKey: 'focus_study', dailyLimitMinutes: 60,
    allowedDomains: ['developer.mozilla.org', 'github.com'], blockedDomains: ['bilibili.com', 'douyin.com'],
    curfew: { enabled: true, weekdayStart: '23:00', weekendStart: '23:30', end: '07:00' } });
  snap.serverVersion = CLIENT_VIGIL_VERSION;
  snap.serverProtocolVersion = CLIENT_EXPECTED_PROTOCOL_VERSION;
  snap.serverCapabilities = [...REQUIRED_SERVER_CAPABILITIES];
  snap.agentBrain = { ...snap.agentBrain!, localGuardian: true, mode: 'mcp_inbox' };
  snap.discipline = { at: now, offline: false, target: '', minutes: 15, pending: 0 };
  snap.signedPolicy.digest = 'demo-1';
  snap.policy.appGroups = [
    { id: 'video', label: '影音放松', apps: ['bilibili', 'douyin'], minutes: 30, usedMinutes: 30,
      start: '12:00', end: '22:30', color: '#C85A32' },
    { id: 'games', label: '晚间游戏', apps: ['epicgameslauncher'], minutes: 30, usedMinutes: 8,
      start: '19:00', end: '22:00', color: '#427c72' },
    { id: 'study', label: '学习工具', apps: ['code', 'obsidian'], minutes: 60, usedMinutes: 0,
      start: '08:00', end: '22:30', color: '#5B6C9E' },
  ];
  snap.policy.patterns = snap.policy.appGroups.flatMap(group => group.apps);
  snap.policy.allowed = snap.policy.allowed.filter(app => !snap.policy.patterns.includes(app));
  const tasks = ['整理访谈笔记', '复习英语听力', '完善项目演示稿'];
  for (let d = 27; d >= 0; d--) {
    const date = new Date(now);
    date.setDate(date.getDate() - d);
    const rounds = d === 0 ? 2 : (7 * d + 1) % 5;
    for (let i = 0; i < rounds; i++) {
      date.setHours(10 + i, 25, 0, 0);
      snap.sessions.push({ id: 'day-' + d + '-' + i, date: date.toLocaleDateString('sv-SE'), minutes: 25,
        taskName: tasks[(d + i) % tasks.length], completedAt: Math.min(now, date.getTime()) });
    }
  }
  snap.stats = computeFocusStats(snap.sessions, new Date(now).toLocaleDateString('sv-SE'));
  snap.auditLog = [
    { id: 'round', timestamp: now - 60000, kind: 'focus', title: '完成 25 分钟专注', detail: '复习英语听力' },
    { id: 'limit', timestamp: now - 3600000, kind: 'sign', title: '调整影音放松额度',
      detail: '每日 45 分钟 → 30 分钟', signaturePreview: '示例 · 7bd92fca34e1' },
  ];
  return snap;
}

type Command = { peerId?: string; action: string; id: string; name?: string; app?: string; domain?: string;
  minutes: number; reason: string; patch: Partial<PolicyConfig>; baseDigest: string };

function reviewUsageDays(now: number): Record<string, Record<string, number>> {
  const days: Record<string, Record<string, number>> = {};
  for (let i = 0; i < 7; i++) {
    const date = new Date(now);
    date.setDate(date.getDate() - i);
    days[date.toLocaleDateString('sv-SE')] = {
      Code: 4520 + i * 80,
      Chrome: 2180 - i * 90,
      WeChat: 780 + i * 40,
      Bilibili: i % 2 ? 360 : 6120,
    };
  }
  return days;
}

// Deliberately no delegation to the desktop or network clients, including for unhandled actions.
export function createTourClient(feature: string | null): VigilClient {
  const now = Date.now();
  const snap = scenario(now);
  if (feature === 'focusExpect') {
    const credential = simulatedGoalExpectationCredential(TOUR_FOCUS_EXPECT_GOAL_ID, ['code'], ['mooc.example']);
    if (credential) snap.goalExpectationCredentials = [credential];
  }
  const runtime: DesktopRuntimeStatus = {
    isDesktop: true, connectionMode: 'local', serverUrl: '演示设备', paired: true, serverOnline: true,
    relayConnected: false, agentOnline: true, agentTyping: false, agentActivity: '', authorityMode: 'server',
    dpapiProtected: false, signatureValid: true, watcherReady: true, extensionConnected: feature !== 'extension' && feature !== 'thoughts',
    launchOnBoot: false, autoDetectAppChanges: false, hasBridgeToken: true,
    activeProcess: 'code', activeWindowTitle: '访谈记录.md', extensionPath: 'C:\\VIGIL\\extension',
    firefoxZip: 'C:\\VIGIL\\build\\vigil-firefox.zip',
    firefoxVersion: import.meta.env.VIGIL_EXTENSION_VERSION,
    ...(feature === 'review' ? { usageDays: reviewUsageDays(now) } : {}),
  };
  let config: LocalGuardianConfig = {
    enabled: true, dailyMinutes: GUARDIAN_DAILY_UNLIMITED, backgroundService: false,
    companionEnabled: true, companionPort: 47823,
  };
  const peer = { id: 'study', name: '学习助手', attachments:false, ...pairingGoals(false, 'all'), rules: true, ruleScope: 'collab' as const };
  const peers: CompanionStatus = { enabled: true, relay: {phase:'off',demo:true,address:'relay.example'}, localUrl: 'http://127.0.0.1:47823',
    active: feature === 'companion' ? [] : [peer], pending: [] };
  if (feature === 'sync') {
    const event = { goalId: 'listening', peerId: peer.id, actor: peer.name, at: now };
    peers.goalBatch = { stream: 'example', events: [
      { ...event, action: 'add_goal', seq: 1, name: '精听 3 段英文访谈' },
      { ...event, action: 'rename_goal', baseRevision: 1, seq: 2, name: '精听 2 段英文访谈并标注生词' },
    ] };
  }
  const desk: GuardianOverview = {
    fresh: true, daily: 30, remaining: 20, unlimited: false, maxMinutes: GUARDIAN_TEMP_MAX_MINUTES,
    history: [{ key: 'earlier', source: '本设备', id: 'earlier', createdAt: now - 3600000,
      app: 'bilibili', requested: 10, minutes: 10, expires: now - 3000000,
      decision: 'approved', reason: '查阅公开课字幕', own: true, error: false, availableChars: 0 }],
    ruleProposals: feature === 'ruleCollab' || feature === 'thoughts' ? [{
      id: 'proposal', peerId: peer.id, name: peer.name, from: 'agent', revision: 1,
      changes: ['影音放松 · 每日 30 分钟 → 20 分钟'], reason: '考试周减少短视频时间',
      expires: now + 900000, status: 'pending',
    }] : [],
  };
  let onChanges: ((events: AppChangeEvent[]) => void) | undefined;
  let observer: Parameters<VigilClient['subscribe']>[0] | undefined;
  const focusListeners = new Set<(event: FocusPresenceEvent) => void>();
  const focusMonitor = new SimulatedFocusMonitor({
    readForeground: () => ({
      watcherReady: runtime.watcherReady,
      process: 'code',
      host: null,
      self: false,
    }),
    isPrivacy: () => Boolean(runtime.privacyMode),
    onChange: (events) => {
      for (const event of events) for (const listener of focusListeners) listener(event);
    },
  });
  const publish = () => {
    const value = structuredClone(snap);
    observer?.onSnapshot(value);
    return value;
  };
  const change = (patch: Partial<DesktopRuntimeStatus>) => {
    Object.assign(runtime, patch);
    observer?.onStatus({ ...runtime });
    return { ...runtime };
  };
  const apply = (policy: PolicyConfig, title: string, detail: string) => {
    snap.policy = structuredClone(policy);
    snap.signedPolicy.digest = 'demo-' + ++snap.signedPolicy.revision;
    snap.auditLog.unshift({ id: 'edit-' + Date.now(), timestamp: Date.now(), kind: 'sign', title, detail });
    return publish();
  };
  const unavailable = async (): Promise<never> => { throw new Error('此操作需要真实桌面服务，演示中未执行。'); };
  const token = 'DEMO-ONLY-NOT-A-CREDENTIAL';
  return {
    isDesktop: true,
    getSnapshot: async () => structuredClone(snap), getRuntimeStatus: async () => ({ ...runtime }),
    subscribe(handler) { observer = handler; return () => { observer = undefined; }; },
    connectLocalTrial: async () => publish(), pairRemoteServer: unavailable,
    async setupInitialPolicy(input) { setupPreviewPolicy(snap, input); return publish(); },
    async updatePolicy(policy, title, detail, digest) {
      if (digest && digest !== snap.signedPolicy.digest) throw new Error('规则已更新，请刷新重试');
      return apply(policy, title ?? '更新规则', detail ?? '');
    },
    async manageCompanions(input) {
      const { action, id, name } = input as Command;
      if (feature === 'breathGate' && action === 'list' && peers.active[0]) {
        peers.active[0].lastSeen = Date.now();
      }
      if (peers.relay) {
        if (action === 'relay_start') peers.relay.phase = 'online';
        if (action === 'relay_stop') peers.relay.phase = 'off';
        if (action === 'relay_demo') {
          peers.relay.phase = peers.relay.phase === 'online' ? 'retry' : 'online';
          peers.relay.attempts = 1;
        }
      }
      if (action === 'close_join' || (peers.joinUntil && peers.joinUntil <= Date.now())) {
        peers.joinUntil = undefined;
        peers.pending = peers.pending.filter(item => !item.reverse);
      }
      if (action === 'open_join') {
        peers.joinUntil = Date.now() + 180000;
        peers.pending = [{id:'join-' + Date.now(), name:'远端示例助手', code:'628413',
          reverse:true, status:'pending', expires:peers.joinUntil}];
      }
      const target = peers.active.find(item => item.id === id);
      if (action === 'upgrade_prompt') return { ...structuredClone(peers), prompt: previewUpgradePrompt(target) };
      if (action === 'invite') {
        const invite = { id: 'invite-' + Date.now(), name: name || '学习助手', code: '628413',
          expires: Date.now() + 180000, status: 'pending' };
        peers.pending = [invite];
        return { ...structuredClone(peers), prompt: 'VIGIL 演示邀请 · 628413（不能用于真实连接）' };
      }
      if (action === 'approve' || action === 'reject') {
        const pending = peers.pending.find(item => item.id === id);
        if (!pending || pending.expires < Date.now()) throw new Error('邀请已失效');
        if (action === 'approve') peers.active.push({ id, name: pending.name, ...pairingPermissions(pending.reverse, input) });
        peers.pending = [];
      }
      if (action === 'revoke') peers.active = peers.active.filter(item => item.id !== id);
      if (target) Object.assign(target, goalPermissionChange(action));
      if (target && action.endsWith('_attachments')) target.attachments = target.goalScope === 'all' && action === 'enable_attachments';
      if (target && action.endsWith('_rules')) {
        target.ruleScope = action === 'enable_auto_rules' ? 'auto' : action === 'enable_rules' ? 'collab' : 'off';
        target.rules = target.ruleScope !== 'off';
      }
      if (target && action.endsWith('_emergency')) target.emergency = action === 'enable_emergency';
      if (action === 'disable_rules' || action === 'revoke') {
        for (const row of desk.ruleProposals!) if (row.peerId === id && row.status === 'pending') row.status = 'stale';
      }
      if (action === 'ack_goals') delete peers.goalBatch;
      return structuredClone(peers);
    },
    async guardianRequest(input) {
      const cmd = input as Command;
      const { action, id, app, domain } = cmd;
      desk.rulePartners = peers.active.filter(p => p.rules);
      if (action === 'request_quit') return { ...desk, result: { decision: 'denied', reason: '演示不会退出桌面应用' } };
      if (action === 'submit' || action === 'supplement') {
        const prior = desk.history.find(row => row.id === id);
        if (!prior || (action === 'supplement' && prior.decision === 'need_info')) {
          const requestedRaw = Number(prior?.requested ?? cmd.minutes);
          const requested = Number.isFinite(requestedRaw)
            ? Math.max(1, Math.min(GUARDIAN_TEMP_MAX_MINUTES, Math.round(requestedRaw)))
            : 15;
          const needInfo = !prior && cmd.reason.trim().length < 4;
          const minutes = needInfo ? 0 : desk.unlimited ? requested : Math.min(requested, desk.remaining);
          const at = Date.now();
          if (!desk.unlimited) desk.remaining = Math.max(0, desk.remaining - minutes);
          desk.history = desk.history.filter(row => row.id !== id);
          desk.history.unshift({ key: id, source: '本设备', id, kind: prior?.kind ?? (domain ? 'domain' : 'app'),
            app: prior?.app ?? domain ?? app!, requested, minutes, createdAt: at, expires: at + 300000,
            decision: needInfo ? 'need_info' : !minutes ? 'denied' : minutes < requested ? 'partial' : 'approved',
            confirmExpiresAt: needInfo ? at + 900000 : undefined,
            question: needInfo ? '需要完成哪项具体任务？' : prior?.question,
            supplementedAt: prior ? at : undefined, decidedAt: at, availableChars: 180,
            reason: needInfo ? '请补充用途' : minutes ? '按今日剩余额度批准' : '今日额度已用完', own: true, error: false });
          if (minutes) {
            const entry = desk.history[0];
            entry.grantId = 'demo-' + id;
            entry.grantUntil = at + minutes * 60000;
            entry.issuedAt = at;
            snap.tempGrants = [...(snap.tempGrants ?? []), { id: entry.grantId, kind: entry.kind!,
              targets: [entry.app], expiresAt: entry.grantUntil, token: '', signature: '' }];
            publish();
          }
        }
      } else if (action === 'propose_rules') {
        if (cmd.baseDigest !== snap.signedPolicy.digest) throw new Error('规则版本已变化');
        const signer = desk.rulePartners.find(p => p.id === cmd.peerId);
        if (!signer) throw new Error('请先开启规则协作');
        desk.ruleProposals!.unshift({ id: 'draft-' + Date.now(), from: 'device', peerId: signer.id, name: signer.name,
          changes: ruleChanges(snap.policy, { ...snap.policy, ...cmd.patch }), revision: snap.signedPolicy.revision,
          expires: Date.now() + 900000, status: 'pending' });
      } else if (action === 'approve_rules' || action === 'dismiss_rules') {
        const row = desk.ruleProposals!.find(item => item.id === id);
        if (!row || row.status !== 'pending') throw new Error('提案已失效');
        if (action === 'approve_rules' && row.from === 'agent') {
          if (row.revision !== snap.signedPolicy.revision) throw new Error('原规则已更新，提案失效');
          snap.policy.appGroups[0].minutes = 20;
          apply(snap.policy, '已应用学习助手提案', row.changes.join('、'));
          row.status = 'applied';
          row.appliedRevision = snap.signedPolicy.revision;
        } else row.status = row.from === 'device' ? 'withdrawn' : 'rejected';
      }
      return structuredClone(desk);
    },
    async completeFocusRound(minutes, taskName) {
      const date = new Date().toLocaleDateString('sv-SE');
      snap.sessions.push({ id: 'round-' + Date.now(), date, minutes, taskName, completedAt: Date.now() });
      snap.stats = computeFocusStats(snap.sessions, date);
      return publish();
    },
    setFocusExpectation: async (input) => focusMonitor.setExpectation(input),
    getFocusState: async () => focusMonitor.getState(),
    onFocusEvent: (cb) => {
      focusListeners.add(cb);
      return () => { focusListeners.delete(cb); };
    },
    async startEmergency(reason, target = 'example.org') {
      const startedAt = Date.now();
      snap.emergency = { phase: 'waiting', requestId: 'demo', target, receivedAt: startedAt, startedAt, waitEndsAt: startedAt + 4500, releaseEndsAt: 0, reason };
      setTimeout(() => {
        if (snap.emergency.phase !== 'waiting' || snap.emergency.startedAt !== startedAt) return;
        snap.emergency = { ...snap.emergency, phase: 'auto_released', releaseEndsAt: Date.now() + 1800000 };
        publish();
      }, 4500);
      return publish();
    },
    async cancelEmergency() {
      snap.emergency = { phase: 'idle', requestId: '', startedAt: 0, waitEndsAt: 0, releaseEndsAt: 0, reason: '' };
      return publish();
    },
    listVisibleWindows: async () => [{ hwnd: 1, pid: 1, process: 'code', title: '访谈记录.md' }],
    listInstalledApps: async () => ['Code', 'Bilibili', 'Douyin', 'Steam', 'Spotify', 'Figma', 'WeChat']
      .map(label => ({ process: label.toLowerCase(), label, source: 'installed' })),
    onVisitedHost(cb) { ['www.bilibili.com', 'www.zhihu.com', 'developer.mozilla.org'].forEach(cb); return () => {}; },
    setLaunchOnBoot: async launchOnBoot => change({ launchOnBoot }),
    onAppChanges(listener) {
      onChanges = listener;
      return () => { onChanges = undefined; };
    },
    async setAutoDetectAppChanges(enabled) {
      if (enabled) onChanges?.([{ id: 'steam', kind: 'installed', process: 'steam', label: 'Steam',
        source: 'installed', detectedAt: Date.now() }]);
      return change({ autoDetectAppChanges: enabled });
    },
    async dismissAppChanges() { onChanges?.([]); return []; },
    getPrivacyMode: async () => !!runtime.privacyMode,
    setPrivacyMode: async privacyMode => change({ privacyMode }),
    getLocalGuardianConfig: async () => structuredClone(config),
    async saveLocalGuardianConfig(next) {
      config = structuredClone(next);
      snap.agentBrain!.localGuardian = config.enabled;
      desk.unlimited = true;
      desk.maxMinutes = GUARDIAN_TEMP_MAX_MINUTES;
      desk.remaining = GUARDIAN_TEMP_MAX_MINUTES;
      desk.daily = GUARDIAN_DAILY_UNLIMITED;
      peers.enabled = config.companionEnabled;
      publish();
      return structuredClone(config);
    },
    getBridgeToken: async () => token,
    async copyBridgeToken() {
      await copyBrowserText(token);
      return { ok: true, tokenPreview: token };
    },
    copyText: copyBrowserText,
    async openExtensionFolder() { change({ extensionConnected: !runtime.extensionConnected }); },
    resetLocalState: unavailable,
    sendChat: unavailable, applyProposal: unavailable, dismissProposal: unavailable, recoveryAction: unavailable,
    getExternalPreset: unavailable, getHealthStatus: unavailable, restartWatcher: unavailable,
  };
}
