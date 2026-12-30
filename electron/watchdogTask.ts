import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export type WatchdogTaskQueryStatus = 'unknown' | 'installed' | 'missing' | 'error';

export type WatchdogTaskQueryResult =
  | { status: 'installed'; xml: string }
  | { status: 'missing' }
  | { status: 'error'; error: string };

export interface WatchdogExecResult {
  code: number | string | null;
  stdout: string;
  stderr: string;
  error?: string;
}

export type WatchdogCommandRunner = (
  file: string,
  args: string[],
  options: { windowsHide: boolean; timeout: number; maxBuffer: number },
) => Promise<WatchdogExecResult>;

const TASK_NAME_RE = /^[A-Za-z0-9._-]+$/;
const QUERY_TIMEOUT_MS = 15_000;
const QUERY_MAX_BUFFER = 1024 * 1024;
const MISSING_TASK_EXIT_CODE = 3;

function stringifyOutput(value: string | Buffer | undefined): string {
  return typeof value === 'string' ? value : Buffer.isBuffer(value) ? value.toString('utf8') : '';
}

const defaultCommandRunner: WatchdogCommandRunner = (file, args, options) =>
  new Promise((resolve) => {
    execFile(file, args, options, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' || typeof err.code === 'string' ? err.code : 1) : 0,
        stdout: stringifyOutput(stdout),
        stderr: stringifyOutput(stderr),
        error: err?.message,
      });
    });
  });

export function getWatchdogRunnerPath(localAppData = process.env.LOCALAPPDATA || ''): string {
  return path.join(localAppData, 'Vigil-Watchdog', 'watchdog-runner.ps1');
}

export function shouldPromptWatchdogAutoInstall(opts: {
  isPackaged: boolean;
  platform: NodeJS.Platform;
  protectedByAuthority: boolean;
  alreadyPrompted: boolean;
  taskStatus: WatchdogTaskQueryStatus;
}): boolean {
  return (
    opts.isPackaged &&
    opts.platform === 'win32' &&
    opts.protectedByAuthority &&
    !opts.alreadyPrompted &&
    opts.taskStatus === 'missing'
  );
}

// Query via Windows Task Scheduler 2.0 COM API first (matches PowerShell ScheduledTasks used
// by install-watchdog.ps1, emits explicit UTF-8 XML for non-ASCII usernames/paths, and avoids
// false negatives when security software blocks schtasks.exe with exit code -1).
export async function queryWatchdogTask(
  taskName = 'VIGIL-Watchdog',
  runCommand: WatchdogCommandRunner = defaultCommandRunner,
): Promise<WatchdogTaskQueryResult> {
  if (!TASK_NAME_RE.test(taskName)) {
    return { status: 'error', error: 'Invalid watchdog task name' };
  }
  const execOpts = {
    windowsHide: true,
    timeout: QUERY_TIMEOUT_MS,
    maxBuffer: QUERY_MAX_BUFFER,
  };
  const psCommand = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
    '$svc = New-Object -ComObject Schedule.Service;',
    '$svc.Connect();',
    `try { $t = $svc.GetFolder('\\').GetTask('${taskName}');`,
    'if ([string]::IsNullOrWhiteSpace($t.Xml)) { exit 4 };',
    '[Console]::Out.Write($t.Xml) }',
    'catch [System.IO.FileNotFoundException] { exit 3 }',
    'catch { $hr = $_.Exception.HResult; if ($hr -eq -2147024894 -or $hr -eq -2147024893) { exit 3 }; throw }',
  ].join(' ');

  const psResult = await runCommand(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psCommand],
    execOpts,
  );
  if (psResult.code === 0 && psResult.stdout.trim()) {
    return { status: 'installed', xml: psResult.stdout };
  }
  if (psResult.code === MISSING_TASK_EXIT_CODE) {
    return { status: 'missing' };
  }

  const schtasksResult = await runCommand(
    'schtasks.exe',
    ['/Query', '/TN', taskName, '/XML'],
    execOpts,
  );
  if (schtasksResult.code === 0 && schtasksResult.stdout.trim()) {
    return { status: 'installed', xml: schtasksResult.stdout };
  }

  return {
    status: 'error',
    error: psResult.error || psResult.stderr.trim() || schtasksResult.error || schtasksResult.stderr.trim() || 'Unable to query watchdog task',
  };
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
