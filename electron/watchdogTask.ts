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
  const decoded = decodeXmlText(taskXml);
  // A disabled task provides no watchdog protection; treat it as stale so it is repaired.
  if (/<Enabled>\s*false\s*<\/Enabled>/i.test(decoded)) return false;
  const execBlocks = [...decoded.matchAll(/<(?:[A-Za-z0-9_]+:)?Exec\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?Exec>/gi)];
  if (execBlocks.length === 0) return false;
  const expected = [
    `-File "${opts.runnerPath}"`,
    `-ExePath "${opts.exePath}"`,
    `-UserDataDir "${opts.userDataDir}"`,
  ].map((token) => token.toLowerCase());
  return execBlocks.some((block) => {
    const body = block[1] || '';
    const command = /<(?:[A-Za-z0-9_]+:)?Command\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?Command>/i.exec(body)?.[1]?.trim() || '';
    const args = /<(?:[A-Za-z0-9_]+:)?Arguments\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?Arguments>/i.exec(body)?.[1]?.trim() || '';
    // Only headless conhost is accepted; launching powershell.exe directly pops up a
    // Windows Terminal window when Windows Terminal is the default console host.
    const commandOk = /^(?:.*[\\/])?conhost(?:\.exe)?$/i.test(command);
    const headlessPowerShell = /^--headless\s+(?:"[^"]*(?:powershell|pwsh)(?:\.exe)?"|(?:[^\s"]*[\\/])?(?:powershell|pwsh)(?:\.exe)?)(?=\s|$)/i.test(args);
    if (!commandOk || !headlessPowerShell) return false;
    const normalizedArgs = args.toLowerCase();
    return expected.every((token) => normalizedArgs.includes(token));
  });
}
