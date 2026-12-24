import fs from 'node:fs';
import path from 'node:path';

export function getWatchdogRunnerPath(localAppData = process.env.LOCALAPPDATA || ''): string {
  return path.join(localAppData, 'Vigil-Watchdog', 'watchdog-runner.ps1');
}

function decodeXmlText(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

export function isWatchdogTaskCurrent(
  taskXml: string,
  opts: {
    runnerPath: string;
    runnerSource: string;
    exePath: string;
    userDataDir: string;
    exists?: (filePath: string) => boolean;
    readFile?: (filePath: string) => string;
  },
): boolean {
  if (!taskXml || !opts.runnerPath || !opts.runnerSource || !opts.exePath || !opts.userDataDir) return false;
  const exists = opts.exists ?? fs.existsSync;
  const readFile = opts.readFile ?? ((filePath: string) => fs.readFileSync(filePath, 'utf8'));
  if (!exists(opts.runnerPath)) return false;
  try {
    if (readFile(opts.runnerPath) !== opts.runnerSource) return false;
  } catch {
    return false;
  }
  const normalized = decodeXmlText(taskXml).toLowerCase();
  return [opts.runnerPath, opts.exePath, opts.userDataDir].every((value) => normalized.includes(value.toLowerCase()));
}
