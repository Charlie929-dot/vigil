import { describe, expect, it } from 'vitest';
import {
  fetchAllowedReleaseUrl,
  isAllowedReleaseUrl,
  readBoundedResponseText,
  resolveReleaseUrl,
} from './releaseFetch';

const DEFAULT_URL = 'https://github.com/Charlie929-dot/vigil/releases/latest/download/latest.json';

describe('electron/releaseFetch', () => {
  it('enforces trusted GitHub HTTPS hosts and restricts HTTP loopback to explicit dev override', () => {
    expect(isAllowedReleaseUrl('https://github.com/org/repo/releases/download/v1/a.json')).toBe(true);
    expect(isAllowedReleaseUrl('https://objects.githubusercontent.com/a.bin')).toBe(true);
    expect(isAllowedReleaseUrl('https://release-assets.githubusercontent.com/a.bin')).toBe(true);
    expect(isAllowedReleaseUrl('https://evil.example/a.json')).toBe(false);
    expect(isAllowedReleaseUrl('http://github.com/a.json', true)).toBe(false);
    expect(isAllowedReleaseUrl('http://127.0.0.1:8080/a.json', false)).toBe(false);
    expect(isAllowedReleaseUrl('http://127.0.0.1:8080/a.json', true)).toBe(true);
    expect(isAllowedReleaseUrl('http://localhost:8080/a.json', true)).toBe(true);
    expect(isAllowedReleaseUrl('not-a-url', true)).toBe(false);
  });

  it('ignores envUrl in packaged builds and rejects untrusted envUrl in dev', () => {
    expect(resolveReleaseUrl(DEFAULT_URL, 'http://127.0.0.1:9000/latest.json', true)).toEqual({
      url: DEFAULT_URL,
      allowLoopback: false,
    });
    expect(resolveReleaseUrl(DEFAULT_URL, 'http://127.0.0.1:9000/latest.json', false)).toEqual({
      url: 'http://127.0.0.1:9000/latest.json',
      allowLoopback: true,
    });
    expect(resolveReleaseUrl(DEFAULT_URL, 'https://evil.example/latest.json', false)).toEqual({
      url: DEFAULT_URL,
      allowLoopback: false,
    });
  });

  it('follows trusted redirects manually and rejects untrusted, empty, or excessive redirects', async () => {
    const visited: string[] = [];
    const okRes = await fetchAllowedReleaseUrl(DEFAULT_URL, {
      send: async (url, init) => {
        visited.push(url);
        expect(init.redirect).toBe('manual');
        if (visited.length === 1) {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://objects.githubusercontent.com/asset.json' },
          });
        }
        return new Response('ok', { status: 200 });
      },
    });
    expect(okRes.status).toBe(200);
    expect(visited).toEqual([DEFAULT_URL, 'https://objects.githubusercontent.com/asset.json']);

    await expect(
      fetchAllowedReleaseUrl(DEFAULT_URL, {
        label: '主题包',
        send: async () =>
          new Response(null, { status: 302, headers: { location: 'https://evil.example/x' } }),
      }),
    ).rejects.toThrow(/主题包地址不在受信任的 GitHub 发布域名白名单内/);

    await expect(
      fetchAllowedReleaseUrl(DEFAULT_URL, {
        send: async () => new Response(null, { status: 302 }),
      }),
    ).rejects.toThrow(/无效重定向/);

    await expect(
      fetchAllowedReleaseUrl(DEFAULT_URL, {
        maxRedirects: 1,
        send: async () =>
          new Response(null, { status: 302, headers: { location: DEFAULT_URL } }),
      }),
    ).rejects.toThrow(/重定向次数过多/);
  });

  it('reads bounded response text and aborts when exceeding byte limit', async () => {
    expect(await readBoundedResponseText(new Response('hello'), 5)).toBe('hello');
    await expect(
      readBoundedResponseText(new Response('123456'), 5, { tooLargeMessage: '超过上限' }),
    ).rejects.toThrow('超过上限');
    await expect(
      readBoundedResponseText(new Response(null), 5, { emptyMessage: '空内容' }),
    ).rejects.toThrow('空内容');
  });
});
