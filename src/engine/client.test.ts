import { generateGuardianIdentity, signPayload } from './crypto';
import { verifyAndHydrateRemoteSnapshot } from './remoteSnapshot';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeFocusStats, guardianStatus } from '../../server/status';
import { assertAllowedRemoteServerUrl, createVigilClient } from './client';
import { createDesktopClient } from './desktopClient';
import type { VigilDesktopApi } from '../types';

afterEach(() => vi.unstubAllGlobals());

it('网页复制保留全文，拒绝访问或缺少剪贴板时向调用方报告失败', async () => {
  const client = createVigilClient();
  const writeText = vi.fn().mockRejectedValueOnce(new Error('denied')).mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  await expect(client.copyText('提示词')).rejects.toThrow('denied');
  await client.copyText('第一行\n第二行');
  expect(writeText).toHaveBeenLastCalledWith('第一行\n第二行');
  vi.stubGlobal('navigator', {});
  await expect(client.copyText('提示词')).rejects.toThrow();
});

describe('shared guardian and focus state', () => {
  it('keeps yesterday’s streak across a month boundary before the first round', () => {
    const sessions = ['2024-02-28', '2024-02-29'].map(date => ({ date, minutes: 25 }));
    expect(computeFocusStats(sessions, '2024-03-01')).toMatchObject({
      streakDays: 2, todayRounds: 0, trustScore: 72,
    });
  });

  it('uses the active external assistant route and gates availability on the server', () => {
    const brain = { mode: 'relay', relayOnline: false };
    expect(guardianStatus(brain)).toMatchObject({ online: false, queued: true });
    const queued = { mode: 'mcp_inbox', relayOnline: false };
    expect(guardianStatus(queued)).toMatchObject({ online: false, queued: true });
    const live = { mode: 'relay', relayOnline: true };
    expect(guardianStatus(live)).toMatchObject({ mode: 'relay', paOnline: true, online: true });
    expect(guardianStatus(live, { serverOnline: false })).toMatchObject({ online: false, queued: false });
  });
});

async function pairedClient() {
  const client = createVigilClient();
  await client.resetLocalState();
  const snapshot = await client.connectLocalTrial();
  const response = (agentName: string) => Response.json({
    ok: true, deviceToken: 'test', snapshot: { ...snapshot, agentName },
  });
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => response('new'));
  vi.stubGlobal('fetch', fetchMock);
  await client.pairRemoteServer('https://example.test', 'test');
  return { client, fetchMock, response };
}

describe('Web state synchronization', () => {
  it('redacts outbound text only when privacy mode is enabled', async () => {
    const { client, fetchMock } = await pairedClient();
    const text = '阅读 https://intranet.example.org/private?key=secret';
    await client.sendChat(text);
    expect(fetchMock.mock.calls[1][1]?.body).toContain('secret');
    await client.setPrivacyMode(true);
    await client.sendChat(text);
    await client.completeFocusRound(25, text);
    await client.startEmergency(text, 'example.org');
    for (const [, init] of fetchMock.mock.calls.slice(2)) {
      expect(init?.body).toContain('example.org');
      expect(init?.body).not.toContain('secret');
    }
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('ignores a delayed poll after a write with the same signed policy revision', async () => {
    const { client, fetchMock, response } = await pairedClient();
    let finish!: (res: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const onSnapshot = vi.fn();
    const unsubscribe = client.subscribe({ onSnapshot, onStatus: vi.fn() });
    try {
      const pending = client.getSnapshot();
      await client.sendChat('hello');
      finish(response('old'));
      expect((await pending)?.agentName).toBe('new');
      expect(onSnapshot).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });

  it('does not revive a reset session when a pending pairing finishes', async () => {
    const { client, fetchMock, response } = await pairedClient();
    let finish!: (res: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pairing = client.pairRemoteServer('https://other.test', 'test');
    await client.resetLocalState();
    finish(response('old'));
    await expect(pairing).rejects.toThrow('配对已取消');
    expect(await client.getSnapshot()).toBeNull();
  });

  it('supports detached guardianRequest calls and preserves background/fresh metadata', async () => {
    const client = createVigilClient();
    await client.resetLocalState();
    const base = await client.connectLocalTrial();
    const guardianSnap = {
      ...base,
      agentBrain: { ...base.agentBrain!, localGuardian: true },
    };
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/api/pair')) {
        return Response.json({ ok: true, deviceToken: 'tok', snapshot: guardianSnap });
      }
      return Response.json({
        ok: true,
        daily: 30,
        remaining: 20,
        background: true,
        fresh: false,
        history: [],
        snapshot: guardianSnap,
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    await client.pairRemoteServer('https://example.test', '123456');

    const detachedRequest = client.guardianRequest!;
    const overview = await detachedRequest({ action: 'overview' });
    expect(overview).toEqual({
      daily: 30,
      remaining: 20,
      background: true,
      fresh: false,
      history: [],
    });
  });
});

it('keeps the last signed policy and audit intact if local signing fails', async () => {
  const client = createVigilClient();
  await client.resetLocalState();
  const live = await client.connectLocalTrial();
  const before = structuredClone(live);
  const signer = vi.spyOn(crypto.subtle, 'sign').mockRejectedValueOnce(new Error('sign failed'));
  try {
    await expect(client.updatePolicy({ ...live.policy, dailyLimitMinutes: 47 },
      'edit', '', live.signedPolicy.digest)).rejects.toThrow('sign failed');
    expect(await client.getSnapshot()).toEqual(before);
  } finally {
    signer.mockRestore();
  }
});

it('requires a scoped receipt before remote web displays a timed emergency release', async () => {
  const identity = await generateGuardianIdentity();
  const client = createVigilClient();
  await client.resetLocalState();
  const snap = await client.connectLocalTrial();
  snap.signedPolicy = { ...snap.signedPolicy, ...await signPayload(identity, JSON.stringify({revision:1,policy:snap.policy})) };
  const at = Date.now() - 63000;
  snap.emergency = {phase:'auto_released',target:'steam.exe',requestId:'test-id',startedAt:at,
    waitEndsAt:at+60000,releaseEndsAt:at+1860000,reason:'test'};
  const hydrate = () => verifyAndHydrateRemoteSnapshot(structuredClone(snap),identity.publicKeyPem);
  expect((await hydrate()).emergency.phase).toBe('idle');
  const body = ['emergency2','test-id','steam.exe','receive',at,0].join(':');
  snap.emergencyDecisionToken = body + ':' + (await signPayload(identity,body)).signature;
  expect((await hydrate()).emergency.phase).toBe('auto_released');
  snap.emergency.target = 'other.exe';
  expect((await hydrate()).emergency.phase).toBe('idle');
});

describe('remote connection hardening and paired device management', () => {
  it('forces HTTPS for remote servers except loopback and keeps redirect rejection', async () => {
    expect(assertAllowedRemoteServerUrl('https://example.test/')).toBe('https://example.test');
    expect(assertAllowedRemoteServerUrl(' http://127.0.0.1:47820/ ')).toBe('http://127.0.0.1:47820');
    expect(() => assertAllowedRemoteServerUrl('http://example.test')).toThrow('HTTPS');
    expect(() => assertAllowedRemoteServerUrl('ftp://example.test')).toThrow('http');
    expect(() => assertAllowedRemoteServerUrl('not a url')).toThrow('格式无效');

    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ ok: false, error: '配对被拒绝' }, { status: 400 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const client = createVigilClient();
    await expect(client.pairRemoteServer('http://example.test', '123456')).rejects.toThrow('HTTPS');
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(client.pairRemoteServer('http://127.0.0.1:47820', '123456')).rejects.toThrow('配对被拒绝');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:47820/api/pair');
    expect(init?.redirect).toBe('error');
  });

  it('rejects remote browser device management without issuing requests', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const client = createVigilClient();
    expect(client.listPairedDevices).toBeTypeOf('function');
    await expect(client.listPairedDevices!()).rejects.toThrow('桌面端');
    await expect(client.revokePairedDevice!('dev-1')).rejects.toThrow('桌面端');
    await expect(client.rotatePairedDeviceToken!('dev-1')).rejects.toThrow('桌面端');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('forwards desktop device methods only when the bridge exposes them', async () => {
    const device = {
      id: 'dev-1', name: 'Work PC', platform: 'win32', pairedAt: 1, lastSeenAt: 2,
      activeProcess: 'code.exe', activeUrl: '', extensionConnected: true, desktopWatcherReady: true,
    };
    const desktop = {
      listPairedDevices: vi.fn(async () => [device]),
      revokePairedDevice: vi.fn(async (deviceId: string) => ({ ok: true, devices: device.id === deviceId ? [] : [device] })),
      rotatePairedDeviceToken: vi.fn(async (deviceId: string) => ({
        ok: true, deviceId, deviceToken: 'rotated-token', devices: [device],
      })),
    } as unknown as VigilDesktopApi;
    const client = createDesktopClient(desktop, 'test-session');
    expect(await client.listPairedDevices!()).toEqual([device]);
    expect(await client.revokePairedDevice!('dev-1')).toEqual({ ok: true, devices: [] });
    expect(await client.rotatePairedDeviceToken!('dev-2')).toEqual({
      ok: true, deviceId: 'dev-2', deviceToken: 'rotated-token', devices: [device],
    });
    expect(desktop.revokePairedDevice).toHaveBeenCalledWith('dev-1');
    expect(desktop.rotatePairedDeviceToken).toHaveBeenCalledWith('dev-2');

    const legacy = createDesktopClient({} as VigilDesktopApi, 'test-session');
    expect(legacy.listPairedDevices).toBeUndefined();
    expect(legacy.revokePairedDevice).toBeUndefined();
    expect(legacy.rotatePairedDeviceToken).toBeUndefined();
  });
});
