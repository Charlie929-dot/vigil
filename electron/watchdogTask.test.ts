import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getWatchdogRunnerPath, isWatchdogTaskCurrent } from './watchdogTask';

const runnerSource = 'current runner script';
const baseOpts = {
  runnerPath: 'C:\\Users\\HP\\AppData\\Local\\Vigil-Watchdog\\watchdog-runner.ps1',
  runnerSource,
  exePath: 'C:\\Users\\HP\\AppData\\Local\\Programs\\VIGIL\\VIGIL.exe',
  userDataDir: 'C:\\Users\\HP\\AppData\\Roaming\\vigil-focus-pact',
  exists: () => true,
  readFile: () => runnerSource,
};

const currentXml = `<?xml version="1.0" encoding="UTF-16"?>
<Task><Actions><Exec><Command>conhost.exe</Command>
<Arguments>--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${baseOpts.runnerPath}" -ExePath "${baseOpts.exePath}" -UserDataDir "${baseOpts.userDataDir}"</Arguments>
</Exec></Actions></Task>`;

describe('watchdog task repair detection', () => {
  it('resolves the per-user watchdog runner path', () => {
    expect(getWatchdogRunnerPath('C:\\Users\\HP\\AppData\\Local')).toBe(
      path.join('C:\\Users\\HP\\AppData\\Local', 'Vigil-Watchdog', 'watchdog-runner.ps1'),
    );
  });

  it('accepts a task that points at the current runner, executable and data directory', () => {
    expect(isWatchdogTaskCurrent(currentXml, baseOpts)).toBe(true);
  });

  it('rejects legacy ProgramData watchdog task paths', () => {
    const legacyXml = currentXml
      .replaceAll(baseOpts.runnerPath, 'C:\\ProgramData\\Vigil\\watchdog-runner.ps1')
      .replaceAll(baseOpts.userDataDir, 'C:\\Users\\HP\\AppData\\Roaming\\vigil-focus-pact');
    expect(isWatchdogTaskCurrent(legacyXml, baseOpts)).toBe(false);
  });

  it('rejects stale runner script content even when task paths match', () => {
    expect(isWatchdogTaskCurrent(currentXml, { ...baseOpts, readFile: () => 'old runner script' })).toBe(false);
  });

  it('rejects missing runner files, wrong executable paths and malformed XML', () => {
    expect(isWatchdogTaskCurrent(currentXml, { ...baseOpts, exists: () => false })).toBe(false);
    expect(isWatchdogTaskCurrent(currentXml, { ...baseOpts, exePath: 'C:\\Old\\VIGIL.exe' })).toBe(false);
    expect(isWatchdogTaskCurrent('', baseOpts)).toBe(false);
  });

  it('rejects disabled tasks and exec blocks with extra or missing arguments', () => {
    const disabledXml = currentXml.replace('<Task>', '<Task><Settings><Enabled>false</Enabled></Settings>');
    expect(isWatchdogTaskCurrent(disabledXml, baseOpts)).toBe(false);
    const missingArgs = currentXml.replace(/ -UserDataDir "[^"]+"/, '');
    expect(isWatchdogTaskCurrent(missingArgs, baseOpts)).toBe(false);
    const wrongCommand = currentXml.replace('<Command>conhost.exe</Command>', '<Command>cmd.exe</Command>');
    expect(isWatchdogTaskCurrent(wrongCommand, baseOpts)).toBe(false);
  });

  it('rejects tasks that launch powershell.exe directly and pop up a console window', () => {
    const legacyXml = `<?xml version="1.0" encoding="UTF-16"?><Task><Actions><Exec><Command>powershell.exe</Command>
<Arguments>-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${baseOpts.runnerPath}" -ExePath "${baseOpts.exePath}" -UserDataDir "${baseOpts.userDataDir}"</Arguments>
</Exec></Actions></Task>`;
    expect(isWatchdogTaskCurrent(legacyXml, baseOpts)).toBe(false);
    const noHeadless = currentXml.replace('--headless powershell.exe', 'powershell.exe');
    expect(isWatchdogTaskCurrent(noHeadless, baseOpts)).toBe(false);
    const notPowerShell = currentXml.replace('--headless powershell.exe', '--headless cmd.exe');
    expect(isWatchdogTaskCurrent(notPowerShell, baseOpts)).toBe(false);
  });

  it('matches XML-escaped paths', () => {
    const opts = {
      ...baseOpts,
      userDataDir: 'C:\\Users\\A&B\\vigil-focus-pact',
    };
    const escapedXml = `<Task><Actions><Exec><Command>conhost.exe</Command><Arguments>--headless powershell.exe -NoProfile -File "${opts.runnerPath}" -ExePath "${opts.exePath}" -UserDataDir "C:\\Users\\A&amp;B\\vigil-focus-pact"</Arguments></Exec></Actions></Task>`;
    expect(isWatchdogTaskCurrent(escapedXml, opts)).toBe(true);
  });
});

describe('watchdog script contracts', () => {
  const root = path.resolve(__dirname, '..');
  const read = (file: string) => fs.readFileSync(path.join(root, 'scripts', file), 'utf8');

  it('exits the watchdog loop after an authorized quit marker', () => {
    const runner = read('watchdog-runner.ps1');
    expect(runner).toMatch(/if \(Test-Path -LiteralPath \$authFlag\) \{\s*break\s*\}/);
    expect(runner).not.toMatch(/if \(Test-Path -LiteralPath \$authFlag\) \{\s*Start-Sleep -Seconds \$PollSeconds\s*continue\s*\}/);
  });

  it('stops old runner loops and removes legacy daemon autostart during installation', () => {
    const install = read('install-watchdog.ps1');
    expect(install).toContain("*watchdog-runner.ps1*");
    expect(install).toContain('Stop-Process -Id $_.ProcessId -Force');
    expect(install).toContain("Get-ScheduledTask -TaskName 'VIGIL-Guardian-Daemon'");
    expect(install).toContain("Unregister-ScheduledTask -Confirm:$false");
    expect(install).toContain('vigil-guardian.vbs');
  });

  it('registers the watchdog task through headless conhost so no console window appears', () => {
    const install = read('install-watchdog.ps1');
    expect(install).toContain("New-ScheduledTaskAction -Execute 'conhost.exe'");
    expect(install).toContain('--headless powershell.exe');
    expect(install).not.toContain("New-ScheduledTaskAction -Execute 'powershell.exe'");
    const actionLine = install.split('\n').find((line) => line.includes('$actionArgs =')) || '';
    expect(actionLine).toContain('--headless powershell.exe');
    expect(actionLine).not.toContain('-WindowStyle');
  });

  it('removes legacy daemon task and startup fallback during uninstall', () => {
    const uninstall = read('uninstall-vigil.ps1');
    expect(uninstall).toContain("Get-ScheduledTask -TaskName 'VIGIL-Guardian-Daemon'");
    expect(uninstall).toContain('vigil-guardian.vbs');
  });
});
