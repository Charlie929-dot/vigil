import { spawn } from 'node:child_process';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export function updateScript(
  pid: number,
  exe: string,
  file: string,
  sha: string,
  log: string,
  portable = false,
) {
  if (!/^[a-f0-9]{64}$/i.test(sha) || !Number.isSafeInteger(pid) || pid < 1) throw Error('更新校验信息无效');
  const quote = (s: string) => "'" + s.replace(/'/g, "''") + "'";
  return [
    "$ErrorActionPreference='Stop'",
    '$exe=' + quote(exe),
    '$file=' + quote(file),
    '$log=' + quote(log),
    "function TraceUpdate($msg){ try { if (!(Test-Path -LiteralPath $log) -or (Get-Item -LiteralPath $log).Length -lt 131072) {Add-Content -LiteralPath $log -Value ((Get-Date -Format o)+' '+$msg) -Encoding UTF8} }catch{} }",
    "function ReportFailure { Add-Type -AssemblyName PresentationFramework; [void][System.Windows.MessageBox]::Show(('VIGIL 更新失败，请检查安装状态和日志 '+$log),'VIGIL') }",
    "function Remove-VigilPackage {",
    " for ($i=0; $i -lt 10; $i++) {",
    "  try { if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force -ErrorAction Stop } } catch {}",
    "  if (!(Test-Path -LiteralPath $file)) { return }",
    "  Start-Sleep -Milliseconds 200",
    " }",
    " TraceUpdate 'package cleanup failed'",
    "}",
    "$locked=[IO.File]::Open($file,'Open','Read','Read')",
    "$digest=[BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($locked)).Replace('-','')",
    "if ($digest -ne '" + sha + "') {throw 'Package verification failed'}",
    '$old=Get-Process -Id ' + pid,
    '[void]$old.Handle',
    "TraceUpdate 'ready'",
    '[void]$ready.Set()',
    "if (!$old.WaitForExit(45000)) { TraceUpdate 'exit timeout'; exit 1 }",
    'try {',
    ...(portable
      ? [
          ' $portable=Start-Process -FilePath $file -PassThru',
          ' $locked.Dispose()',
          " if ($portable.WaitForExit(4000)) {throw 'Portable startup failed'}",
          ' exit 0',
        ]
      : []),
    " TraceUpdate 'installing'",
    " $setup=Start-Process -FilePath $file -ArgumentList '/S' -PassThru",
    " $locked.Dispose(); if (!$setup.WaitForExit(180000)) { TraceUpdate 'Installer timeout'; $timedOut=$true; ReportFailure; exit 1 }",
    " TraceUpdate ('installer exit '+$setup.ExitCode)",
    " Remove-VigilPackage",
    " if ($setup.ExitCode -ne 0) { throw 'Installer failed' }",
    '} catch { if ($timedOut) {exit 1}; TraceUpdate $_.Exception.Message; $failed=$true }',
    'try {',
    ' $next=Start-Process -FilePath $exe -PassThru',
    " if ($next.WaitForExit(4000)) { throw 'App exited during startup' }",
    " TraceUpdate 'restarted'",
    '} catch { TraceUpdate $_.Exception.Message; $failed=$true }',
    'if ($failed) { ReportFailure }',
  ].join('\r\n');
}

// Do not authorize an exit until the independent process has verified the file and opened the parent handle.
export function waitForInstaller(script: string) {
  return new Promise<void>((resolve, reject) => {
    // A separate hidden console keeps the installer alive when the old desktop closes.
    const event = 'vigil-ready-' + randomUUID();
    const worker = "$ready=[Threading.EventWaitHandle]::OpenExisting('" + event + "')\r\n" + script;
    const encoded = Buffer.from(worker, 'utf16le').toString('base64');
    const bootstrap = [
      "$ErrorActionPreference='Stop'",
      "$ready=[Threading.EventWaitHandle]::new($false,'ManualReset','" + event + "')",
      "$worker=Start-Process -WindowStyle Hidden -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList '-NoProfile -NonInteractive -EncodedCommand " +
        encoded +
        "' -PassThru",
      "for($i=0;$i -lt 150;$i++){if($ready.WaitOne(100)){[Console]::Out.WriteLine('READY');exit 0};if($worker.HasExited){exit 1}}",
      '$worker.Kill();exit 1',
    ].join('; ');
    const child = spawn(
      path.join(
        process.env.SystemRoot || 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      ),
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', bootstrap],
      { detached: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    let settled = false,
      text = '';
    const timeout = setTimeout(() => finish(new Error('安装助手启动超时')), 20000);
    function finish(error?: Error) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      child.stdout.destroy();
      if (error) {
        child.kill();
        reject(error);
      } else {
        child.unref();
        resolve();
      }
    }
    child.once('error', finish);
    child.once('close', () => finish(new Error('安装助手未就绪，请检查安装包和系统脚本权限')));
    child.stdout.on('error', finish);
    child.stdout.on('data', (chunk) => {
      text += chunk.toString();
      if (/^READY\r?\n/.test(text)) finish();
      else if (text.length > 256) finish(new Error('安装助手响应异常'));
    });
  });
}
