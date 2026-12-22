import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { extensionPages, type ExtensionBrowser } from '../src/engine/extensionPages';

const executables: Record<ExtensionBrowser, string> = {
  chrome: 'Google/Chrome/Application/chrome.exe',
  edge: 'Microsoft/Edge/Application/msedge.exe',
  firefox: 'Mozilla Firefox/firefox.exe',
};

// Only fixed executables and arguments are accepted. Never route internal URLs to the default browser.
export function extensionLaunch(id: unknown, store: boolean, env = process.env, exists = existsSync) {
  const page = extensionPages.find(entry => entry.id === id);
  if (!page || (!store && page.id !== 'firefox')) return null;
  const url = store ? page.store : page.url;
  for (const root of [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA]) {
    if (!root || !path.isAbsolute(root)) continue;
    const file = path.join(root, executables[page.id]);
    if (exists(file)) {
      return { file, args: page.id === 'firefox' ? ['-new-tab', url] : [url] };
    }
  }
  return null;
}

export async function openExtensionPage(id: unknown, store: boolean): Promise<boolean> {
  if (process.platform !== 'win32') return false;
  const target = extensionLaunch(id, store);
  if (!target) return false;
  return new Promise(resolve => {
    const child = spawn(target.file, target.args, { shell: false, stdio: 'ignore', detached: true });
    child.once('error', () => resolve(false));
    child.once('spawn', () => {
      child.unref();
      resolve(true);
    });
  });
}
