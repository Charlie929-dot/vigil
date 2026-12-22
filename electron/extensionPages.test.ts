import path from 'node:path';
import { expect, it } from 'vitest';
import { extensionLaunch } from './extensionPages';

const env = { ProgramFiles: path.resolve('Apps') };

it.each([
  ['chrome', 'chrome.exe', ['https://chromewebstore.google.com/category/extensions']],
  ['edge', 'msedge.exe', ['https://microsoftedge.microsoft.com/addons/']],
  ['firefox', 'firefox.exe', ['-new-tab', 'about:addons']],
])('maps %s to a fixed executable and extension page', (id, file, args) => {
  const target = extensionLaunch(id, id !== 'firefox', env, () => true);
  expect(path.basename(target!.file)).toBe(file);
  expect(target!.args).toEqual(args);
});

it('rejects untrusted arguments, relative paths and missing installations', () => {
  for (const id of ['__proto__', 'firefox --help', 'https://example.org', {}, null]) {
    expect(extensionLaunch(id, true, env, () => true)).toBeNull();
  }
  expect(extensionLaunch('edge', true, { ProgramFiles: '.' }, () => true)).toBeNull();
  expect(extensionLaunch('chrome', true, env, () => false)).toBeNull();
});
