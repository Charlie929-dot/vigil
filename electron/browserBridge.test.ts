import { expect, it, vi } from 'vitest';
import { BrowserBridgeServer } from './browserBridge';

function makeBridge() {
  return new BrowserBridgeServer({
    sync: { getSnapshot: () => null, serverOnline: true, recordBlockedAttempt: vi.fn(), requestGrace: vi.fn(), isPrivacyMode: () => true },
    enforcer: { isGraceActive: () => false, recordBrowserActivity: vi.fn(), activateGrace: vi.fn() },
    bridgeToken: 'paired', onFocusMain: vi.fn(), onOpenNegotiate: vi.fn(), onOpenEmergency: vi.fn(), onStatusChange: vi.fn(),
  });
}

it('tracks authenticated browser identities independently and expires them after sleep', async () => {
  const bridge = makeBridge();
  await bridge.start(0);
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const poll = async (browser: string, token = 'paired') => {
    const response = await fetch(`http://127.0.0.1:${bridge.getPort()}/v1/browser/policy?browser=${browser}`,
      { headers: { 'X-Vigil-Bridge-Token': token } });
    await response.json();
    return response.status;
  };
  try {
    await poll('unknown');
    await poll('');
    expect(bridge.isBrowserConnected('chrome')).toBe(false);
    expect(await poll('chrome')).toBe(200);
    expect(bridge.isBrowserConnected('chrome.exe')).toBe(true);
    expect(await poll('edge', 'wrong')).toBe(403);
    expect(bridge.isBrowserConnected('msedge')).toBe(false);
    now += 44_999;
    await poll('edge');
    expect(bridge.isBrowserConnected('chrome')).toBe(true);
    now++;
    expect(bridge.isBrowserConnected('chrome')).toBe(false);
    expect(bridge.isBrowserConnected('msedge')).toBe(true);
  } finally {
    clock.mockRestore();
    bridge.stop();
  }
  expect(bridge.isBrowserConnected('msedge')).toBe(false);
});

it('recovers the same port after the previous instance exits and cancels retries on stop', async () => {
  const previous = makeBridge(), next = makeBridge(), cancelled = makeBridge();
  await previous.start(0);
  const port = previous.getPort();
  try {
    await next.start(port);
    await cancelled.start(port);
    expect(next.bindError).toContain('EADDRINUSE');
    cancelled.stop();
    previous.stop();
    await vi.waitFor(() => expect(next.getPort()).toBe(port), { timeout: 3000 });
    expect(next.bindError).toBe('');
    expect(cancelled.getPort()).toBe(0);
  } finally {
    previous.stop();
    next.stop();
    cancelled.stop();
  }
});
