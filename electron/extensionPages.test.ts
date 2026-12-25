import path from 'node:path';
import { expect, it } from 'vitest';
import { extensionLaunch } from './extensionPages';

const env = { ProgramFiles: path.resolve('Apps') };

it.each([
  ['chrome', 'chrome.exe', ['https://chromewebstore.google.com/category/extensions']],
  ['edge', 'msedge.exe', ['https://microsoftedge.microsoft.com/addons/']],
  ['firefox', 'firefox.exe', ['-new-tab', 'https://addons.mozilla.org/firefox/addon/f66c8835570e48b1aee4/']],
])('maps %s to a fixed executable and extension store page', (id, file, args) => {
  const target = extensionLaunch(id, true, env, () => true);
  expect(path.basename(target!.file)).toBe(file);
  expect(target!.args).toEqual(args);
});

it('opens the Firefox extension manager directly', () => {
  const target = extensionLaunch('firefox', false, env, () => true);
  expect(path.basename(target!.file)).toBe('firefox.exe');
  expect(target!.args).toEqual(['-new-tab', 'about:addons']);
});

it('rejects untrusted arguments, relative paths and missing installations', () => {
  for (const id of ['__proto__', 'firefox --help', 'https://example.org', {}, null]) {
    expect(extensionLaunch(id, true, env, () => true)).toBeNull();
  }
  expect(extensionLaunch('edge', true, { ProgramFiles: '.' }, () => true)).toBeNull();
  expect(extensionLaunch('chrome', true, env, () => false)).toBeNull();
});
