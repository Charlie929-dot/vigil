import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('retains the deny baseline and revokes session grants on bad data, quota, authentication and disconnect', async () => {
  vi.useFakeTimers();
  const event = { addListener() {} };
  let message, wake;
  const local = { bridgeToken: 'demo' };
  let session = [];
  let dynamic = [];
  const updateDynamicRules = vi.fn(async ({ addRules }) => { dynamic = addRules; });
  const tabs = [];
  const create = vi.fn(async ({ url }) => {
    const tab = { windowId: 1, id: 1, url };
    tabs.push(tab);
    return tab;
  });
  const update = vi.fn(async () => tabs[0]);
  vi.stubGlobal('navigator', { userAgent: 'Edg/123' });
  vi.stubGlobal('browser', {
    runtime: {
      getURL: path => 'chrome-extension://test/' + path, onStartup: event, onInstalled: event,
      onMessage: { addListener(fn) { message = fn; } },
    },
    alarms: { get: async () => null, create() {}, onAlarm: event },
    storage: { local: { get: async () => local, set: async patch => Object.assign(local, patch) }, onChanged: event },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    windows: { onFocusChanged: { addListener(fn) { wake = fn; } }, getLastFocused: async () => ({ focused: false }), update() {} },
    tabs: { onRemoved: event, onActivated: event, onUpdated: event, query: async () => tabs, create, update },
    webNavigation: { onBeforeNavigate: event, onCommitted: event },
    declarativeNetRequest: {
      getSessionRules: async () => session, getDynamicRules: async () => dynamic,
      updateSessionRules: async ({ addRules }) => { session = addRules; }, updateDynamicRules,
    },
  });
  const base = {
    ok: true, v: 1, onboardingDone: true, mode: 'whitelist', sharedPool: true, browserFree: false,
    access: 'normal', assistant: [], allow: [], deny: ['blocked.example'], frames: [],
    tempAllow: ['blocked.example'], curfewAllow: [], curfewBypass: [],
  };
  let policy = base;
  let status = 200;
  vi.stubGlobal('fetch', async () => ({ ok: status === 200, status, json: async () => policy }));
  await import('./background.js');
  const sync = () => new Promise(resolve => message({ type: 'sync-policy-now' }, {}, resolve));
  await sync();
  expect(session.map(rule => rule.priority)).toEqual([4]);
  expect(dynamic.map(rule => rule.priority)).toEqual([3, 3]);
  for (const bad of [{ v: 2 }, { deny: ['invalid/path'] }, { deny: Array.from({ length: 491 }, (_, i) => i + '.example') }]) {
    policy = { ...base, ...bad };
    await sync();
    expect(session).toEqual([]);
    expect(local.policyError).toBe(true);
    policy = base;
    await sync();
    expect(local.policyError).toBe(false);
    expect(session.map(rule => rule.priority)).toEqual([4]);
  }
  status = 403;
  await sync();
  expect(session).toEqual([]);
  status = 200;
  policy = { ...base, openManager: true, access: 'open', tempAllow: [] };
  await sync();
  expect(create).toHaveBeenCalledWith({ url: 'edge://extensions/' });
  await sync();
  expect(create).toHaveBeenCalledTimes(1);
  expect(update).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1100);
  await sync();
  expect(update).toHaveBeenCalledWith(1, { active: true });
  expect(session.map(rule => rule.priority)).toEqual([10]);
  status = 503;
  vi.setSystemTime(Date.now() + 11000);
  await sync();
  expect(session).toEqual([]);
  expect(updateDynamicRules).toHaveBeenCalledTimes(1);
  status = 200;
  policy = base;
  vi.setSystemTime(Date.now() + 60_000);
  wake();
  await vi.advanceTimersByTimeAsync(0);
  expect(session.map(rule => rule.priority)).toEqual([4]);
});
