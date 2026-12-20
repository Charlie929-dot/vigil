import { describe, expect, it } from 'vitest';
import {
  compareSemver,
  DEFAULT_GITHUB_RELEASE_FEED,
  isAllowedDownloadUrl,
  parseSha256Sums,
  resolveUpdateFeedUrl,
  selectWindowsAsset,
} from './updater';

describe('in-app GitHub Releases updater helpers', () => {
  it('compares semantic versions with optional v prefix and prereleases', () => {
    expect(compareSemver('v2.3.0', '2.2.0')).toBe(1);
    expect(compareSemver('2.2.0', 'v2.2.0')).toBe(0);
    expect(compareSemver('2.1.9', '2.2.0')).toBe(-1);
    expect(compareSemver('2.3.0', '2.3.0-beta.1')).toBe(1);
    expect(compareSemver('2.3.0-beta.2', '2.3.0-beta.1')).toBe(1);
  });

  it('parses SHA256SUMS.txt lines cleanly and normalizes lowercase hashes', () => {
    const hashA = 'A'.repeat(64);
    const hashB = 'b'.repeat(64);
    const map = parseSha256Sums(`
      # comment
      ${hashA}  VIGIL-Setup-2.3.0.exe
      ${hashB} *release/VIGIL-Portable-2.3.0.exe
      not-a-valid-line
    `);
    expect(map.get('VIGIL-Setup-2.3.0.exe')).toBe('a'.repeat(64));
    expect(map.get('VIGIL-Portable-2.3.0.exe')).toBe('b'.repeat(64));
    expect(map.size).toBe(2);
  });

  it('selects matching NSIS Setup vs Portable Windows asset and SHA256SUMS.txt', () => {
    const assets = [
      { name: 'VIGIL-Setup-2.3.0.exe', browser_download_url: 'https://github.com/x/VIGIL-Setup-2.3.0.exe' },
      { name: 'VIGIL-Portable-2.3.0.exe', browser_download_url: 'https://github.com/x/VIGIL-Portable-2.3.0.exe' },
      { name: 'SHA256SUMS.txt', browser_download_url: 'https://github.com/x/SHA256SUMS.txt' },
    ];
    const nsis = selectWindowsAsset(assets, false);
    expect(nsis.installer?.name).toBe('VIGIL-Setup-2.3.0.exe');
    expect(nsis.checksums?.name).toBe('SHA256SUMS.txt');

    const portable = selectWindowsAsset(assets, true);
    expect(portable.installer?.name).toBe('VIGIL-Portable-2.3.0.exe');
    expect(portable.checksums?.name).toBe('SHA256SUMS.txt');
  });

  it('enforces GitHub HTTPS download hosts, ignores VIGIL_UPDATE_URL when packaged, and allows loopback only in unpackaged override', () => {
    expect(isAllowedDownloadUrl('https://github.com/org/repo/releases/download/v2.3.0/app.exe', false)).toBe(true);
    expect(isAllowedDownloadUrl('https://objects.githubusercontent.com/github-production-release-asset/app.exe', false)).toBe(true);
    expect(isAllowedDownloadUrl('https://release-assets.githubusercontent.com/app.exe', false)).toBe(true);
    expect(isAllowedDownloadUrl('https://evil.example.com/app.exe', false)).toBe(false);
    expect(isAllowedDownloadUrl('http://example.com/app.exe', false)).toBe(false);
    expect(isAllowedDownloadUrl('http://127.0.0.1:8080/latest.json', false)).toBe(false);
    expect(isAllowedDownloadUrl('http://127.0.0.1:8080/latest.json', true)).toBe(true);

    expect(resolveUpdateFeedUrl(undefined, false)).toEqual({
      url: DEFAULT_GITHUB_RELEASE_FEED,
      allowLoopback: false,
    });
    expect(resolveUpdateFeedUrl('http://127.0.0.1:8080/release.json', false)).toEqual({
      url: 'http://127.0.0.1:8080/release.json',
      allowLoopback: true,
    });
    expect(resolveUpdateFeedUrl('http://127.0.0.1:8080/release.json', true)).toEqual({
      url: DEFAULT_GITHUB_RELEASE_FEED,
      allowLoopback: false,
    });
    expect(resolveUpdateFeedUrl('https://evil.example.com/release.json', false)).toEqual({
      url: DEFAULT_GITHUB_RELEASE_FEED,
      allowLoopback: false,
    });
  });
});
