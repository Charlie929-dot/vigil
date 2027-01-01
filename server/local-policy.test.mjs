import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  buildUsageSummary,
  compileNavigationPolicy,
  createAgentLockPolicy,
  createFocusStudyPolicy,
  createLightBlacklistPolicy,
  decodeRevokeToken,
  domainMatches,
  extractHostname,
  GLOBAL_EMERGENCY_TARGET,
  evaluatePolicy,
  isAssistantHost,
  isCurfewActiveAt,
  nextCurfewStart,
  normalizeDomainList,
  sanitizeDomainList,
  serializeAgentLockConfig,
} from './policy.mjs';
import { evaluatePolicy as preview, parseAgentLockConfig } from '../src/engine/policy';
import { evaluatePolicyDesktop as desktop } from '../electron/policyEval';
import { DesktopEnforcer } from '../electron/enforcer';
import { SyncEngine } from '../electron/sync';
import { verifyGroupGrantLocally } from '../electron/trustStore';
import { signBonusGrant, signRevokeToken, signTempGrant, signText, verifyGroupGrantToken } from './crypto.mjs';
import { VigilStore } from './store.mjs';
import { compileDnrPolicy, compileTemporaryDnrRules, sanitizeDomains } from '../extension/policy.js';
import { BrowserBridgeServer } from '../electron/browserBridge';

let dir;
vi.mock('electron', () => ({
  app: { getPath: () => dir },
  safeStorage: null,
  screen: {
    screenToDipRect: (_, rect) => Object.fromEntries(Object.entries(rect).map(([k, v]) => [k, v / 1.25])),
    getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1536, height: 816 } }),
  },
}));

const day = { dayOfWeek: 3, minuteOfDay: 720 };
const night = { dayOfWeek: 3, minuteOfDay: 120 };
const probe = (cfg, processName, input = {}) => desktop(cfg, { ...day, processName, ...input });
const free = { verdict: 'ALLOW', chargesQuota: false };
const charged = { verdict: 'ALLOW', chargesQuota: true };

describe('AgentLock preset', () => {
  it('uses one evaluator and one daily budget across processes and browsers, including empty site lists', () => {
    expect(preview).toBe(desktop);
    expect(evaluatePolicy).toBe(desktop);
    const cfg = createAgentLockPolicy('PA');
    expect(probe(cfg, 'code.exe')).toMatchObject(free);
    expect(probe(cfg, 'codex')).toMatchObject({ verdict: 'SHIELD', groupId: 'ai-agents' });
    expect(probe(cfg, 'game')).toMatchObject({ ...charged, remainingMinutes: 30 });
    cfg.legacyUsedMinutes = 29.5;
    cfg.allowedDomains = [];
    expect(probe(cfg, 'firefox.exe', { url: 'news.example' })).toMatchObject({ ...charged, remainingMinutes: 0.5 });
    cfg.legacyUsedMinutes = 30;
    expect(probe(cfg, 'chrome', { url: 'news.example' }).verdict).toBe('SHIELD');
    expect(probe(cfg, 'game').verdict).toBe('SHIELD');
    expect(probe(cfg, 'game', { graceActive: true })).toMatchObject({ verdict: 'GRACE', chargesQuota: false });
  });

  it('keeps recovery routes open during curfew without overriding explicit domain restrictions', () => {
    const cfg = createAgentLockPolicy('PA');
    cfg.assistantDomains = ['assistant.example'];
    cfg.curfew.enabled = true;
    cfg.blockedDomains = ['videos.assistant.example'];
    cfg.legacyUsedMinutes = 30;
    for (const name of ['unknown', '', ' UNKNOWN.EXE ', 'vigil.exe', 'electron', 'agentlock']) {
      expect(probe(cfg, name, { ...night, emergencyActive: true, emergencyTarget: GLOBAL_EMERGENCY_TARGET })).toMatchObject(free);
      expect(probe(cfg, name, { ...day, emergencyActive: true, emergencyTarget: GLOBAL_EMERGENCY_TARGET })).toMatchObject(free);
      expect(probe(cfg, name, night)).toMatchObject(free);
    }
    expect(probe(cfg, 'firefox', { ...night, url: 'https://chat.assistant.example/t' })).toMatchObject(free);
    expect(probe(cfg, 'firefox', { ...night, url: 'https://blocked.example', emergencyActive: true,
      emergencyTarget: GLOBAL_EMERGENCY_TARGET })).toMatchObject(free);
    // H1.1: unknown-host browser tabs must NOT bypass curfew, while remaining browser_transit during daytime
    for (const url of ['about:blank', '', undefined, 'file:///C:/notes.html', 'view-source:https://bilibili.com']) {
      expect(probe(cfg, 'firefox', { ...night, url }).verdict).toBe('CURFEW');
    }
    for (const url of ['about:blank', '', undefined, 'file:///C:/notes.html']) {
      expect(probe(cfg, 'firefox', { ...day, browserConnected: true, url })).toMatchObject({ ...free, matchedRule: 'browser_transit' });
    }
    for (const url of ['assistant.example.evil.com', 'videos.assistant.example']) {
      expect(probe(cfg, 'firefox', { ...night, url }).verdict).toBe('CURFEW');
    }
    expect(probe(cfg, 'firefox', { url: 'videos.assistant.example' }).matchedRule).toContain('blocked_domains');
    expect(probe(cfg, 'firefox', { url: 'assistant.example' })).toMatchObject(free);
  });

  it('falls back to app policy without a matching heartbeat and preserves hard locks', () => {
    const cfg = createAgentLockPolicy('PA');
    cfg.allowed = [];
    cfg.curfew.enabled = true;
    expect(probe(cfg, 'msedge')).toMatchObject(charged);
    cfg.legacyUsedMinutes = 30;
    expect(probe(cfg, 'msedge').verdict).toBe('SHIELD');
    expect(probe(cfg, 'chrome', { browserConnected: true })).toMatchObject(free);
    expect(probe(cfg, 'chrome', { ...night, browserConnected: true }).verdict).toBe('CURFEW');
    cfg.blockedApps = ['chrome'];
    expect(probe(cfg, 'chrome', { browserConnected: true }).verdict).toBe('SHIELD');
    cfg.mode = 'blacklist';
    cfg.patterns = ['msedge'];
    expect(probe(cfg, 'msedge').verdict).toBe('SHIELD');
  });

  it('keeps policy decisions unchanged when offline', () => {
    const cfg = createAgentLockPolicy('PA', ['my-agent']);
    cfg.curfew.enabled = true;
    cfg.legacyUsedMinutes = 30;
    for (const processName of ['code', 'unknown', 'game']) {
      expect(probe(cfg, processName, { offline: true })).toEqual(probe(cfg, processName));
    }
    expect(probe(cfg, 'my-agent', { offline: true }).verdict).toBe('SHIELD');
    expect(probe(cfg, 'game', { ...night, offline: true }).verdict).toBe('CURFEW');
  });

  it('emits no persistent blanket block and keeps allowed sites above the session curtain', () => {
    const cfg = createAgentLockPolicy('PA');
    cfg.assistantDomains = ['assistant.example'];
    const snap = { policy: cfg, onboardingDone: true };
    const sync = { getSnapshot: () => snap, serverOnline: true };
    const bridge = new BrowserBridgeServer({ sync, enforcer: { isGraceActive: () => false }, bridgeToken: 'test-token' });
    const policy = () => bridge.buildCompiledNavigationPolicy('chrome');
    expect(policy().access).toBe('normal');
    expect(policy().assistant).toContain('assistant.example');
    sync.serverOnline = false;
    expect(policy().access).toBe('normal');
    snap.policy.legacyUsedMinutes = 30;
    expect(policy().access).toBe('exhausted');
    snap.policy.legacyUsedMinutes = 0;
    sync.serverOnline = true;
    snap.emergency = {phase:'approved',target:GLOBAL_EMERGENCY_TARGET,releaseEndsAt:Date.now()+60000};
    expect(policy().access).toBe('open');
    expect(compileDnrPolicy(policy()).sessionRules).toEqual([]);
    snap.emergency.target = 'steam.exe';
    expect(policy().access).toBe('open');
    snap.emergency = {phase:'approved',selfGranted:true,target:'news.example.org',releaseEndsAt:Date.now()+60000};
    expect(policy().access).not.toBe('open');
    expect(policy().emergencyHost).toBe('news.example.org');
    expect(compileDnrPolicy(policy()).sessionRules.some(r =>
      r.priority === 9 && new RegExp(r.condition.regexFilter).test('https://news.example.org/'))).toBe(true);
    delete snap.emergency;
    const { rules } = compileDnrPolicy(policy());
    expect(rules.some(r => r.priority === 1)).toBe(false);
    const assistantRule = rules.find(r => new RegExp(r.condition.regexFilter).test('https://assistant.example/'));
    expect(assistantRule.action.type).toBe('allow');
    snap.policy.legacyUsedMinutes = 30;
    expect(policy().access).toBe('exhausted');
    for (const access of ['exhausted', 'curfew']) {
      expect(compileTemporaryDnrRules(access)[0].priority).toBeLessThan(assistantRule.priority);
    }
    sync.serverOnline = false;
    expect(policy().access).toBe('exhausted');
  });
});

describe('desktop clock', () => {
  it('waits the full configured 30s, uses DIP bounds and never charges a stale foreground', () => {
    const snap = { policy: createAgentLockPolicy('PA'), onboardingDone: true };
    const sync = Object.assign(new EventEmitter(), {
      getSnapshot: () => snap, serverOnline: true, recordBlockedAttempt: vi.fn(), recordQuotaSeconds: vi.fn(),
    });
    const enforcer = new DesktopEnforcer({ sync });
    let time = 1000;
    enforcer.nowMonoMs = () => time;
    enforcer.warningReady = true;
    enforcer.createOverlayWindow = vi.fn();
    enforcer.presentWarning = vi.fn();
    enforcer.presentShield = vi.fn();
    const rect = { x: 125, y: 100, width: 1125, height: 775 };
    enforcer.lastForeground = { process: 'codex', hwnd: 1234, pid: -1, rect };
    enforcer.evaluateCurrent();
    expect(enforcer.presentWarning.mock.lastCall[0].secondsLeft).toBe(30);
    time += 29999;
    enforcer.evaluateCurrent();
    expect(enforcer.presentShield).not.toHaveBeenCalled();
    time++;
    enforcer.evaluateCurrent();
    expect(enforcer.presentShield.mock.lastCall[0]).toEqual({ x: 100, y: 80, width: 900, height: 620 });
    enforcer.lastSampleMs = time;
    enforcer.lastForeground = { process: 'firefox', host: 'news.example', hwnd: 123, pid: -1, rect };
    enforcer.onSecondTick();
    expect(sync.recordQuotaSeconds).toHaveBeenCalledTimes(1);
    enforcer.lastForeground.process = 'chrome';
    enforcer.lastForeground.host = undefined;
    enforcer.evaluateCurrent();
    enforcer.recordBrowserActivity('msedge', 'news.example');
    expect(enforcer.lastEvaluation).toMatchObject(charged);
    enforcer.isBrowserConnected = browser => browser === 'chrome';
    enforcer.recordBrowserActivity('chrome', 'news.example');
    expect(enforcer.lastEvaluation).toMatchObject(charged);
    enforcer.lastForeground.title = 'new tab';
    enforcer.evaluateCurrent();
    expect(enforcer.lastEvaluation).toMatchObject(free);
    enforcer.lastForeground.process = 'explorer';
    enforcer.onSecondTick();
    enforcer.lastForeground.process = 'unknown';
    enforcer.onSecondTick();
    enforcer.lastForeground.process = 'game';
    time += 4000;
    enforcer.onSecondTick();
    expect(sync.recordQuotaSeconds).toHaveBeenCalledTimes(1);
  });
});

describe('signed usage grants and local vault', () => {
  let store, sync;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 16, 23, 58));
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-clock-'));
    store = new VigilStore(path.join(dir, 'server'));
    store.state.onboardingDone = true;
    store.state.policy = createAgentLockPolicy('PA');
    store.resignPolicy();
    sync = new SyncEngine({});
    sync.saveSettings({ deviceToken: 'test', serverPublicKeyPem: store.identity.publicKeyPem });
    sync.trustStore.pinAuthority(store.identity.publicKeyPem);
  });
  afterEach(() => {
    sync?.stop();
    vi.useRealTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('survives restart, midnight, idle time, replay and stale quota reports without minting minutes', () => {
    const grant = store.issueServerGrant({ groupId: 'ai-agents', extraMinutes: 2, allowOutsideHours: true });
    const refresh = () => expect(sync.applyVerifiedSnapshot(structuredClone(store.getClientSnapshot()))).toBe(true);
    const evaluate = () => probe(sync.getSnapshot().policy, 'codex', { activeGrant: sync.getSnapshot().activeGrant });
    refresh();
    expect(evaluate().chargeGrantId).toBe(grant.id);
    sync.recordQuotaSeconds('ai-agents', 45, grant.id);
    sync.recordQuotaSeconds(undefined, 30);
    expect(sync.getSnapshot().policy.legacyUsedMinutes).toBe(0.5);
    const sample = { usageSeconds: { date: store.state.usage.date, legacySeconds: 30 }, grantUsage: { id: grant.id, seconds: 45 } };
    store.recordHeartbeat(null, sample);
    store.recordHeartbeat(null, sample);
    expect(store.getClientSnapshot().usage.legacyUsedMinutes).toBe(0.5);
    store.state.usage.legacyUsedMinutes = 30;
    refresh();
    expect(sync.getSnapshot().policy.legacyUsedMinutes).toBe(0.5);
    const late = structuredClone(store.getClientSnapshot());
    late.activeGrant = null;
    sync.applyVerifiedSnapshot(late);
    expect(evaluate().remainingMinutes).toBe(1.25);
    sync?.stop();
    vi.setSystemTime(new Date(2026, 11, 17, 12));
    sync = new SyncEngine({});
    expect(sync.serverOnline).toBe(false);
    expect(sync.getSnapshot().policy.legacyUsedMinutes).toBe(0);
    expect(evaluate().remainingMinutes).toBe(1.25);
    expect(store.applySignedGrantToken(grant.token).ok).toBe(true);
    refresh();
    expect(evaluate().remainingMinutes).toBe(1.25);
    sync.recordQuotaSeconds('ai-agents', 75, grant.id);
    refresh();
    expect(evaluate().verdict).toBe('SHIELD');
  });

  it('reserves grace locally and rejects a stale grant after signed revocation', async () => {
    const grant = store.issueServerGrant({ groupId: 'ai-agents', extraMinutes: 5 });
    sync.applyVerifiedSnapshot(structuredClone(store.getClientSnapshot()));
    sync.requestJson = vi.fn();
    const grace = await sync.requestGrace();
    expect(grace).toMatchObject({ granted: true, graceRemaining: 2 });
    expect(sync.requestJson).not.toHaveBeenCalled();
    store.resignPolicy();
    const next = structuredClone(store.getClientSnapshot());
    next.activeGrant = grant;
    sync.applyVerifiedSnapshot(next);
    expect(sync.getSnapshot().activeGrant).toBeNull();
    expect(sync.getSnapshot().policy.graceUsedToday).toBe(1);
  });

  it('spends daily allowance first and only grants outside hours', () => {
    const cfg = store.state.policy;
    const group = cfg.appGroups[0];
    Object.assign(group, { minutes: 10, start: '10:00', end: '13:00' });
    const grant = store.issueServerGrant({ groupId: group.id, extraMinutes: 2, allowOutsideHours: true });
    const input = { activeGrant: grant };
    expect(probe(cfg, 'codex', input).chargeGrantId).toBeUndefined();
    expect(probe(cfg, 'codex', { ...input, ...night })).toMatchObject({ remainingMinutes: 2, chargeGrantId: grant.id });
    grant.usedSeconds = 120;
    expect(probe(cfg, 'codex', { ...input, ...night }).verdict).toBe('SHIELD');
    expect(probe(cfg, 'codex', input).remainingMinutes).toBe(10);
  });

  it('verifies signed fields independently and preserves expiry of legacy grants', () => {
    const { publicKeyPem, privateKey } = store.identity;
    const digest = store.state.signedPolicy.digest;
    const grant = store.issueServerGrant({ groupId: 'ai-agents', extraMinutes: 5 });
    expect(verifyGroupGrantLocally(publicKeyPem, { ...grant, extraMinutes: 999 }, digest).extraMinutes).toBe(5);
    expect(verifyGroupGrantLocally(publicKeyPem, grant, 'different')).toBeNull();
    const canonical = `group1:${digest}:ai-agents:5:${Date.now() / 1000 + 60}:0`;
    const token = `${canonical}:${signText(privateKey, canonical)}`;
    expect(verifyGroupGrantToken(publicKeyPem, token, digest).ok).toBe(true);
    expect(verifyGroupGrantToken(publicKeyPem, token, digest, Date.now() + 60000).ok).toBe(false);
  });

  it('hard-allows configured assistantDomains even with empty allowedDomains and rejects lookalikes', () => {
    const cfg = createAgentLockPolicy('PA');
    cfg.assistantDomains = ['assistant.example'];
    cfg.allowedDomains = [];
    cfg.curfew.enabled = true;
    cfg.legacyUsedMinutes = 30;
    expect(isAssistantHost('assistant.example', cfg.assistantDomains)).toBe(true);
    expect(isAssistantHost('app.assistant.example', cfg.assistantDomains)).toBe(true);
    expect(isAssistantHost('evilassistant.example', cfg.assistantDomains)).toBe(false);
    expect(isAssistantHost('assistant.example.evil.com', cfg.assistantDomains)).toBe(false);
    expect(isAssistantHost('assistant.example', [])).toBe(false);
    expect(probe(cfg, 'firefox', { ...night, url: 'https://assistant.example/chat' })).toMatchObject({
      ...free,
      matchedRule: 'assistant_host',
    });
    expect(probe(cfg, 'firefox', { ...night, url: 'https://app.assistant.example/' })).toMatchObject({
      ...free,
      matchedRule: 'assistant_host',
    });
    expect(probe(cfg, 'firefox', { url: 'https://evilassistant.example/' }).verdict).toBe('SHIELD');
    expect(probe(cfg, 'firefox', { url: 'https://assistant.example.evil.com/' }).verdict).toBe('SHIELD');
    expect(probe(cfg, 'firefox', { url: 'https://assistant.example@evil.com/' }).verdict).toBe('SHIELD');
  });

  it('enforces scoped temp grants, metered bonus grants with reason, and scoped revocation via relay', () => {
    const cfg = store.state.policy;
    cfg.assistantDomains = ['assistant.example'];
    cfg.curfew.enabled = true;
    cfg.blockedDomains = ['bilibili.com', 'xiaohongshu.com'];
    store.resignPolicy();
    sync.applyVerifiedSnapshot(structuredClone(store.getClientSnapshot()));

    // 1) Scoped domain & app temp grants pushed directly via relay verdict
    const domainGrant = signTempGrant(store.identity, { kind: 'domain', targets: ['bilibili.com'], minutes: 15 });
    const appGrant = signTempGrant(store.identity, { kind: 'app', targets: ['codex'], minutes: 10 });
    sync.refreshState = vi.fn().mockResolvedValue(null);
    sync.relayClient.emit('verdict', { token: domainGrant.token });
    sync.relayClient.emit('verdict', { token: appGrant.token });

    const snap = sync.getSnapshot();
    expect(snap.tempGrants).toHaveLength(2);
    expect(probe(snap.policy, 'firefox', { url: 'https://www.bilibili.com/video/1', tempGrants: snap.tempGrants })).toMatchObject({
      ...free,
      matchedRule: `temp_grant:${domainGrant.id}`,
    });
    expect(probe(snap.policy, 'firefox', { url: 'https://www.xiaohongshu.com/', tempGrants: snap.tempGrants }).verdict).toBe('SHIELD');
    // Temp grants never bypass curfew
    expect(probe(snap.policy, 'firefox', { ...night, url: 'https://www.bilibili.com/', tempGrants: snap.tempGrants }).verdict).toBe('CURFEW');
    expect(probe(snap.policy, 'codex', { tempGrants: snap.tempGrants })).toMatchObject({
      ...free,
      matchedRule: `temp_grant:${appGrant.id}`,
    });
    expect(probe(snap.policy, 'orca', { tempGrants: snap.tempGrants }).verdict).toBe('SHIELD');

    // BrowserBridge strips temp domains during curfew (23:58), and returns them as session grants during daytime (12:00)
    sync.snapshot.agentBrain = { localGuardian: true };
    sync.snapshot.discipline = { at: Date.now(), offline: false, target: '', minutes: 15, pending: 0 };
    const bridge = new BrowserBridgeServer({ sync, enforcer: { isGraceActive: () => false }, bridgeToken: 'test-token' });
    const navNight = bridge.buildCompiledNavigationPolicy('chrome');
    expect(navNight.access).toBe('curfew');
    expect(navNight.allow).not.toContain('bilibili.com');
    expect(navNight.tempAllow).not.toContain('bilibili.com');
    expect(navNight.allow).toContain('assistant.example');

    vi.setSystemTime(new Date(2026, 11, 16, 12, 0));
    const nav = bridge.buildCompiledNavigationPolicy('chrome');
    expect(nav.access).toBe('normal');
    expect(nav.allow).not.toContain('bilibili.com');
    expect(nav.tempAllow).toContain('bilibili.com');
    expect(nav.allow).toContain('assistant.example');
    expect(nav.deny).toContain('bilibili.com');
    expect(nav.deny).toContain('xiaohongshu.com');

    // 2) Metered bonus grant extends shared pool with signed reason and survives midnight
    const bonus = signBonusGrant(store.identity, { extraMinutes: 20, reason: 'MOOC 1+2' });
    sync.relayClient.emit('verdict', { token: bonus.token });
    expect(sync.getSnapshot().bonusGrant?.reason).toBe('MOOC 1+2');

    // Exhaust 30m base pool -> switches cleanly to bonus grant without blocking
    sync.recordQuotaSeconds(undefined, 30 * 60);
    const afterBase = probe(sync.getSnapshot().policy, 'game', { bonusGrant: sync.getSnapshot().bonusGrant });
    expect(afterBase).toMatchObject({ verdict: 'ALLOW', chargesQuota: true, chargeGrantId: bonus.id, remainingMinutes: 20 });
    sync.recordQuotaSeconds(undefined, 5 * 60, bonus.id);
    const summary = buildUsageSummary(sync.getSnapshot().policy, {
      bonusGrant: sync.getSnapshot().bonusGrant,
      tempGrants: sync.getSnapshot().tempGrants,
      now: new Date(2026, 11, 16, 12, 0),
    });
    expect(summary.baseMinutes).toBe(30);
    expect(summary.earnedMinutes).toBe(20);
    expect(summary.earnedBy).toBe('MOOC 1+2');
    expect(summary.remainingSeconds).toBe(15 * 60);
    expect(summary.scopes.some((s) => s.label === 'bilibili.com' && s.tone === 'grant')).toBe(true);
    expect(nextCurfewStart(cfg.curfew, new Date(2026, 11, 16, 12, 0))).toBe('23:30');

    // 3) Scoped revocation by grant ID leaves other grants intact
    const revokeOne = signRevokeToken(store.identity, `id:${domainGrant.id}`);
    sync.relayClient.emit('verdict', { token: revokeOne });
    expect(sync.getSnapshot().tempGrants).toHaveLength(1);
    expect(sync.getSnapshot().tempGrants[0].id).toBe(appGrant.id);
    expect(sync.getSnapshot().bonusGrant?.id).toBe(bonus.id);

    // Revoke all clears remaining temp & bonus grants
    const revokeAll = signRevokeToken(store.identity, 'all');
    sync.relayClient.emit('verdict', { token: revokeAll });
    expect(sync.getSnapshot().tempGrants).toHaveLength(0);
    expect(sync.getSnapshot().bonusGrant).toBeNull();
  });

  it('moves apps atomically between groups and round-trips signed tasks', () => {
    const moveRes = store.moveAppsToGroup({ apps: ['discord'], groupId: 'ai-agents' });
    expect(moveRes.ok).toBe(true);
    expect(store.state.policy.appGroups[0].apps).toContain('discord');

    const badBrowser = store.moveAppsToGroup({ apps: ['firefox'], groupId: 'ai-agents' });
    expect(badBrowser.ok).toBe(false);

    const moveBack = store.moveAppsToGroup({ apps: ['discord'], groupId: 'shared' });
    expect(moveBack.ok).toBe(true);
    expect(store.state.policy.appGroups[0].apps).not.toContain('discord');

    const taskRes = store.setPolicyTasks(['MOOC 1+2', '高数作业', 'MOOC 1+2']);
    expect(taskRes.ok).toBe(true);
    expect(taskRes.tasks).toEqual(['MOOC 1+2', '高数作业']);

    const raw = serializeAgentLockConfig(store.state.policy);
    expect(raw).toContain('tasks=MOOC 1+2|高数作业');
    const parsed = parseAgentLockConfig(raw, store.state.policy);
    expect(parsed.tasks).toEqual(['MOOC 1+2', '高数作业']);
  });

  it('H1/H6/M4/M19 regressions: daytime curfew, offline AI agents, revoke hyphen IDs, replay rejection, streak, and config round-trip', () => {
    // H1.2: blacklist mode never bypasses curfew or blocked domains
    const bl = createLightBlacklistPolicy('PA', { blockedApps: ['steam'], blockedDomains: ['bilibili.com'], dailyLimitMinutes: 0, createAppGroup: false });
    bl.curfew.enabled = true;
    expect(probe(bl, 'steam')).toMatchObject({ verdict: 'SHIELD', matchedRule: 'blacklist_hit' });
    expect(probe(bl, 'steam', night).verdict).toBe('CURFEW');
    expect(probe(bl, 'firefox', { url: 'https://bilibili.com' }).verdict).toBe('SHIELD');

    // H1.3: offline mode still protects ungrouped AI agent apps in whitelist mode
    const wlNoGroups = createFocusStudyPolicy('PA', { dailyLimitMinutes: 0 });
    expect(probe(wlNoGroups, 'codex', { offline: true }).verdict).toBe('SHIELD');
    expect(probe(wlNoGroups, 'game', { offline: true }).verdict).toBe('SHIELD');

    // H1.4: daytime curfew uses today's dayOfWeek rule, while default overnight+post-midnight weekend works on Sunday morning
    const daytimeCurfew = { enabled: true, weekdayStart: '13:00', weekendStart: '14:00', end: '15:00' };
    expect(isCurfewActiveAt(daytimeCurfew, 13 * 60 + 30, 5)).toBe(false); // Friday 13:30 < weekendStart 14:00
    expect(isCurfewActiveAt(daytimeCurfew, 14 * 60 + 30, 5)).toBe(true);  // Friday 14:30 in [14:00, 15:00)
    expect(isCurfewActiveAt(daytimeCurfew, 13 * 60 + 30, 0)).toBe(true);  // Sunday 13:30 in [13:00, 15:00)
    expect(nextCurfewStart(daytimeCurfew, new Date(2026, 11, 18, 10, 0))).toBe('14:00'); // Fri 10:00 -> Fri 14:00

    const defaultOvernight = { enabled: true, weekdayStart: '23:30', weekendStart: '00:30', end: '06:30' };
    expect(isCurfewActiveAt(defaultOvernight, 10, 0)).toBe(false); // Sunday 00:10 before Sat-night 00:30
    expect(isCurfewActiveAt(defaultOvernight, 60, 0)).toBe(true);  // Sunday 01:00 inside Sat-night 00:30-06:30

    // H6: decodeRevokeToken accepts hyphenated grant IDs (gr-..., bg-...) and store rejects replay of revoked/exhausted tokens
    const groupGrant = store.issueServerGrant({ groupId: 'ai-agents', extraMinutes: 2, allowOutsideHours: true });
    const bonusGrant = signBonusGrant(store.identity, { extraMinutes: 2, reason: '完成复习' });
    expect(store.applySignedBonusGrant(bonusGrant.token).ok).toBe(true);

    const revokeByGroupId = signRevokeToken(store.identity, `id:${groupGrant.id}`);
    const decodedRevoke = decodeRevokeToken(revokeByGroupId, () => true);
    expect(decodedRevoke?.scope).toBe(`id:${groupGrant.id}`);
    expect(store.applySignedRevoke(revokeByGroupId).ok).toBe(true);
    expect(store.state.activeGrant).toBeNull();
    // Replaying revoked group2 token must be rejected
    expect(store.applySignedGrantToken(groupGrant.token).ok).toBe(false);

    // Exhaust bonus1 via heartbeat -> replaying bonus1 must be rejected and NEVER reset usedSeconds to 0
    store.recordHeartbeat(null, { bonusUsage: { id: bonusGrant.id, seconds: 120 } });
    expect(store.applySignedBonusGrant(bonusGrant.token).ok).toBe(false);

    // Revoking bonus by hyphenated bg-... ID also succeeds
    const bonus2 = signBonusGrant(store.identity, { extraMinutes: 5, reason: '第二轮' });
    expect(store.applySignedBonusGrant(bonus2.token).ok).toBe(true);
    const revokeBonusById = signRevokeToken(store.identity, `id:${bonus2.id}`);
    expect(store.applySignedRevoke(revokeBonusById).ok).toBe(true);
    expect(store.state.bonusGrant).toBeNull();
    expect(store.applySignedBonusGrant(bonus2.token).ok).toBe(false);

    // M19: serialize/parse preserves label, color, usedMinutes; importing 0 groups clears stale groups; www. normalized consistently
    const rich = createAgentLockPolicy('PA');
    rich.appGroups[0].label = '自定义 AI 组';
    rich.appGroups[0].color = '#123456';
    rich.appGroups[0].usedMinutes = 12;
    rich.blockedDomains = normalizeDomainList(['https://www.Bilibili.com/video/1', 'www.example.org']);
    expect(rich.blockedDomains).toEqual(['bilibili.com', 'example.org']);
    const exported = serializeAgentLockConfig(rich);
    const imported = parseAgentLockConfig(exported, createFocusStudyPolicy('PA'));
    expect(imported.appGroups[0].label).toBe('自定义 AI 组');
    expect(imported.appGroups[0].color).toBe('#123456');
    expect(imported.appGroups[0].usedMinutes).toBe(12);
    const zeroGroupExport = serializeAgentLockConfig(createFocusStudyPolicy('PA'));
    const clearedGroups = parseAgentLockConfig(zeroGroupExport, rich);
    expect(clearedGroups.appGroups).toHaveLength(0);

    // M4: computeStats preserves multi-day streak in the morning before today's first focus round
    const yesterday = new Date(Date.now() - 86400_000).toLocaleDateString('sv-SE');
    const twoDaysAgo = new Date(Date.now() - 2 * 86400_000).toLocaleDateString('sv-SE');
    store.state.usage.sessions = [
      { id: 's1', date: twoDaysAgo, minutes: 25, taskName: 't1', completedAt: Date.now() - 2 * 86400_000 },
      { id: 's2', date: yesterday, minutes: 25, taskName: 't2', completedAt: Date.now() - 86400_000 },
    ];
    expect(store.computeStats().streakDays).toBe(2);
  });
});

describe('Hush-inspired app control, protected OS processes, and PA-offline shield telemetry', () => {
  it('minimizes blocked window and enforces dismiss cooldown on return/negotiate/emergency', async () => {
    const policy = createAgentLockPolicy('Kabubu');
    policy.warnSeconds = 0;
    const snapshot = {
      onboardingDone: true,
      agentName: 'Kabubu',
      policy,
      signedPolicy: { digest: 'd1' },
      emergency: { phase: 'waiting', waitEndsAt: Date.now() + 45_000, releaseEndsAt: 0 },
      relayPresence: { agentOnline: false, lastAgentSeenAt: Date.now() - 3600_000, agentTyping: false, agentActivity: '' },
      agentBrain: { mode: 'relay', relayOnline: false },
    };
    const sync = Object.assign(new EventEmitter(), {
      serverOnline: true,
      getSnapshot: () => snapshot,
      recordBlockedAttempt: vi.fn(),
      recordQuotaSeconds: vi.fn(),
      isPrivacyMode: () => false,
      sendChat: vi.fn().mockResolvedValue(undefined),
    });

    const sentCommands = [];
    const presentedShields = [];
    const onOpenNegotiate = vi.fn();
    const onOpenEmergency = vi.fn();

    let monoMs = 10_000;
    const enforcer = new DesktopEnforcer({
      sync,
      preloadPath: '',
      getMainWindow: () => null,
      loadWindowRoute: () => {},
      onOpenNegotiate,
      onOpenEmergency,
    });
    enforcer.nowMonoMs = () => monoMs;
    enforcer.sendWatcherCommand = (cmd) => sentCommands.push(cmd);
    enforcer.presentShield = (_bounds, payload) => presentedShields.push(payload);

    const rect = { x: 0, y: 0, width: 1200, height: 800 };

    // Protected OS tools (Task Manager / Settings) are never shielded even during curfew
    enforcer.lastForeground = { process: 'taskmgr', title: 'Task Manager', hwnd: 101, pid: 10, rect, minimized: false };
    enforcer.evaluateCurrent();
    expect(presentedShields).toHaveLength(0);

    // Blocked AI agent app raises shield with accurate PA-offline & emergency countdown telemetry
    enforcer.lastForeground = { process: 'antigravity', title: 'Antigravity', hwnd: 555, pid: 20, rect, minimized: false };
    enforcer.evaluateCurrent();
    expect(presentedShields).toHaveLength(1);
    expect(presentedShields[0].agentOnline).toBe(false);
    expect(presentedShields[0].agentOfflineSinceMs).toBe(snapshot.relayPresence.lastAgentSeenAt);
    expect(presentedShields[0].emergencyPhase).toBe('waiting');
    expect(presentedShields[0].emergencyWaitEndsAt).toBe(snapshot.emergency.waitEndsAt);

    // Clicking emergency minimizes the blocked window and sets dismiss cooldown
    await enforcer.handleShieldAction('emergency');
    expect(onOpenEmergency).toHaveBeenCalledTimes(1);
    expect(sentCommands).toContainEqual({ cmd: 'minimize', hwnd: 555 });
    expect(enforcer.isDismissCooldownActive('antigravity')).toBe(true);

    // During 2.2s cooldown, re-evaluating the same foreground does NOT re-flash shield
    monoMs += 1000;
    enforcer.evaluateCurrent();
    expect(presentedShields).toHaveLength(1);

    // After cooldown expires, shield resumes normally when the external assistant relay is online
    monoMs += 2000;
    snapshot.agentBrain = { mode: 'relay', relayOnline: true };
    snapshot.relayPresence = { ...snapshot.relayPresence, agentOnline: true };
    enforcer.evaluateCurrent();
    expect(presentedShields).toHaveLength(2);
    expect(presentedShields[1].agentOnline).toBe(true);
    expect(presentedShields[1].agentStatusText).toContain('外部助手在线');
  });

  it('keeps server/policy.js and extension/policy.js domain normalization and compileNavigationPolicy aligned', () => {
    const corpus = [
      'Example.COM.',
      'sub.example.org',
      'localhost',
      '127.0.0.1',
      '[::1]',
      '::1',
      '2001:DB8::1',
      '[2001:db8:0:0::1]',
      'bad host',
      'evil.com/path',
      'evil.com:8080',
      '*.wildcard.com',
      '[not-ipv6]',
      '',
      null,
    ];
    expect(sanitizeDomainList(corpus)).toEqual(sanitizeDomains(corpus));
    expect(normalizeDomainList(['[::1]', '2001:DB8::1', 'https://www.Example.com/a'])).toEqual([
      '[::1]',
      '[2001:db8::1]',
      'example.com',
    ]);
    expect(extractHostname('2001:DB8::1')).toBe('[2001:db8::1]');
    expect(domainMatches('[::1]', '[::1]')).toBe(true);
    expect(domainMatches('[::1]', '[::2]')).toBe(false);

    const policy = createAgentLockPolicy('PA');
    policy.curfew.enabled = true;
    policy.curfew.weekdayStart = '23:00';
    policy.curfew.end = '07:00';
    policy.assistantDomains = ['assistant.example', '[::1]'];
    policy.allowedDomains = ['docs.example'];
    policy.blockedDomains = ['video.example', 'assistant.example'];
    const nav = compileNavigationPolicy(policy, {
      onboardingDone: true,
      browserName: 'chrome',
      minuteOfDay: 23 * 60 + 30,
      dayOfWeek: 3,
      nowMs: 1_000,
      tempGrants: [
        { id: 't1', kind: 'domain', targets: ['urgent.example'], expiresAt: 60_000, bypassCurfew: true },
        { id: 't2', kind: 'domain', targets: ['day.example'], expiresAt: 60_000, bypassCurfew: false },
      ],
    });
    expect(nav.access).toBe('curfew');
    expect(nav.curfewBypass).toEqual(['urgent.example']);
    expect(nav.tempAllow).toEqual(['urgent.example']);
    expect(nav.assistant).toEqual(['assistant.example', '[::1]']);
    expect(nav.deny).toEqual(['video.example']);
    expect(compileDnrPolicy(nav).rules.length).toBeGreaterThan(0);
  });
});
