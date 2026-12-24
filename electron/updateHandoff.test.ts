import { it, expect } from 'vitest';
import { updateScript, waitForInstaller } from './updateHandoff';
const hash = 'a'.repeat(64);
it('requires a verified package and a parent process before signalling readiness', () => {
  expect(() => updateScript(0, 'old', 'new', hash, 'log')).toThrow();
  expect(() => updateScript(1, 'old', 'new', 'invalid', 'log')).toThrow();
  const script = updateScript(1, "D:/User's/VIGIL.exe", 'new', hash, 'log');
  expect(script).toContain("User''s");
  expect(script.indexOf('ComputeHash')).toBeLessThan(script.indexOf('$ready.Set'));
  expect(script.indexOf('WaitForExit(45000)')).toBeLessThan(script.indexOf('$setup=Start-Process'));
  expect(script).toContain('ReportFailure; exit 1');
  expect(script.indexOf('WaitForExit(180000)')).toBeLessThan(script.lastIndexOf(' Remove-VigilPackage'));
  expect(script.lastIndexOf(' Remove-VigilPackage')).toBeLessThan(script.indexOf("throw 'Installer failed'"));
  expect(script).not.toContain('RunAs');
});
it.runIf(process.platform === 'win32')(
  'fails closed when the worker cannot open its package',
  async () => {
    await expect(waitForInstaller(updateScript(process.pid, '', '', hash, ''))).rejects.toThrow();
  },
  25000,
);
