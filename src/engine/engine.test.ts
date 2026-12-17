import { describe, expect, it } from 'vitest';
import type { PolicyConfig } from '../types';
import { computeShieldBounds } from '../../electron/policyEval';
import {
  createDeveloperFocusPolicy,
  createEmptyPolicy,
  createFocusStudyPolicy,
  createLightBlacklistPolicy,
  evaluatePolicy,
  isAssistantHost,
  parseAgentLockConfig,
  parseStatusTxt,
  serializeAgentLockConfig,
  serializeMcpConfigPayload,
} from './policy';
import {
  detectLlmProviderTemplate,
  LLM_PERSONA_OPTIONS,
  LLM_PROVIDER_TEMPLATES,
  normalizeDomainInput,
  VIGIL_REPO_URL,
} from './setupGuides';
import { createVigilClient } from './client';
import { resolveHydratedTrack } from '../components/GuardianBrainSetup';
import { getDefaultAllowedAppsForPreset } from '../components/OnboardingWizard';
import {
  createRecoveryChallenge,
  generateGuardianIdentity,
  generateHandoverPackage,
  parseHandoverPackage,
  signPayload,
  verifyHandoverPackage,
  verifyPayload,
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

  it('allows emergency override even during curfew', () => {
    const cfg = createSampleFixturePolicy();
    const res = evaluatePolicy(cfg, {
      processName: 'steam.exe',
      minuteOfDay: 120,
      dayOfWeek: 3,
      emergencyActive: true,
    });
    expect(res.verdict).toBe('ALLOW');
    expect(res.matchedRule).toBe('emergency_override');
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

  it('applies generic scenario presets, masks LLM keys, toggles privacy mode, and builds 4-item health status', async () => {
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

    const savedLlm = await client.saveLlmConfig({
      mode: 'llm',
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-super-secret-token-9876',
      model: 'gpt-4o-mini',
      guardianName: 'Vigil 助手',
      persona: 'clear',
    });
    expect(savedLlm.hasApiKey).toBe(true);
    expect(savedLlm.apiKeyMasked).toContain('9876');
    expect(JSON.stringify(savedLlm)).not.toContain('sk-super-secret-token-9876');

    expect(await client.getPrivacyMode()).toBe(false);
    const rtAfterPrivacy = await client.setPrivacyMode(true);
    expect(rtAfterPrivacy.privacyMode).toBe(true);
    expect(await client.getPrivacyMode()).toBe(true);

    const health = await client.getHealthStatus();
    expect(health.watcher).toBeDefined();
    expect(health.server.online).toBe(true);
    expect(health.guardian.llmConfigured).toBe(true);
    expect(health.extension).toBeDefined();

    // Switching to external_pa mode must preserve saved API key metadata
    const switchedToPa = await client.saveLlmConfig({ mode: 'external_pa' });
    expect(switchedToPa.mode).toBe('external_pa');
    expect(switchedToPa.hasApiKey).toBe(true);
    expect(switchedToPa.apiKeyMasked).toContain('9876');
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

  it('creates and verifies real ECDSA handover1 key recovery packages', async () => {
    const current = await generateGuardianIdentity();
    const challenge = createRecoveryChallenge(current.fingerprint);
    const { packageText, candidateFingerprint } = await generateHandoverPackage(challenge);
    const parsed = parseHandoverPackage(packageText);
    const verified = await verifyHandoverPackage(packageText, challenge, current.fingerprint);
    expect(parsed).toBeNull(); // 5-field signed package supersedes legacy 3-field format
    expect(verified).not.toBeNull();
    expect(verified?.verified).toBe(true);
    expect(verified?.fingerprint).toBe(candidateFingerprint);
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
