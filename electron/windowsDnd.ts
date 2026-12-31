import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer, type Socket } from 'node:net';

// Windows Quiet Hours COM is version-dependent. Verify the effective profile,
// never overwrite an unknown selection, and release on pipe EOF (including a main-process crash).
const script = String.raw`
$ErrorActionPreference = 'Stop'
$pipe = [IO.Pipes.NamedPipeClientStream]::new('.', 'PIPE_NAME', [IO.Pipes.PipeDirection]::InOut)
$pipe.Connect(5000)
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
[ComImport, Guid("6bff4732-81ec-4ffb-ae67-b6c1bc29631f"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IQuiet {
  [return: MarshalAs(UnmanagedType.LPWStr)] string Read();
  void Write([MarshalAs(UnmanagedType.LPWStr)] string value);
  void GetProfile();
  void GetAll();
  void GetDisplay();
  void GetQuietMomentsManager();
  void GetOffProfile();
  void GetQuietMoment();
  void SetQuietMoment();
  [return: MarshalAs(UnmanagedType.LPWStr)] string Active();
}
public static class Quiet {
  static IQuiet settings = (IQuiet)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("f53321fa-34f8-4b7f-b9a3-361877cb94cf")));
  public static string Active() { return settings.Active(); }
  public static string Read() { return settings.Read(); }
  public static void Write(string value) { settings.Write(value); }
}
"@

$target = 'Microsoft.QuietHoursProfile.AlarmsOnly'
$before = [Quiet]::Read()
if ($before -notin @('Microsoft.QuietHoursProfile.Unrestricted', 'Microsoft.QuietHoursProfile.PriorityOnly', $target)) { exit 1 }
if ($pipe.ReadByte() -ne 1) { exit }
$owned = $before -ne $target
try {
  if ($owned) {
    [Quiet]::Write($target)
    # Let Shell finish applying the change before acknowledging or undoing it.
    Start-Sleep -Milliseconds 600
  }
  if ([Quiet]::Read() -ne $target -or [Quiet]::Active() -ne $target) { exit 2 }
  $pipe.WriteByte(1)
  [void]$pipe.ReadByte()
} finally {
  if ($owned -and [Quiet]::Read() -eq $target) {
    [Quiet]::Write($before)
    Start-Sleep -Milliseconds 350
    if ([Quiet]::Read() -eq $target) {
      [Quiet]::Write($before)
      Start-Sleep -Milliseconds 350
      if ([Quiet]::Read() -eq $target) { throw 'Quiet Hours restore failed' }
    }
  }
}
`;

export function startQuietHours() {
  const system32 = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');
  // A detached Windows process survives the parent's Job Object. Its private
  // pipe closes on either a normal stop or an abrupt Electron exit.
  const name = 'vigil-dnd-' + randomUUID();
  let socket: Socket | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  let stopped = false;
  let shutdown: ReturnType<typeof setTimeout> | undefined;
  let report!: (ok: boolean) => void;
  let finish!: () => void;
  const active = new Promise<boolean>(resolve => { report = resolve; });
  const closed = new Promise<void>(resolve => { finish = resolve; });
  const server = createServer(connection => {
    connection.on('error', stop);
    if (stopped || socket) return connection.destroy();
    socket = connection;
    server.close();
    connection.once('data', data => {
      if (stopped || data.length !== 1 || data[0] !== 1) return stop();
      clearTimeout(timer);
      report(true);
    });
    connection.write(Buffer.from([1]));
  });
  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    report(false);
    if (server.listening) server.close();
    socket?.destroy();
    if (!child) return finish();
    // Killing cmd alone would let a stale PowerShell restore over the next session.
    shutdown = setTimeout(() => {
      if (!child?.pid || child.exitCode !== null) return;
      execFile(path.join(system32, 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'],
        { windowsHide: true, timeout: 5000, maxBuffer: 16384 }, error => {
          if (error) console.warn('Quiet Hours helper shutdown could not be confirmed');
        });
    }, 15000);
    shutdown.unref();
  }
  const timer = setTimeout(stop, 10000);
  server.once('error', stop);
  server.listen('\\\\.\\pipe\\' + name, () => {
    if (stopped) return server.close();
    const command = Buffer.from(script.replace('PIPE_NAME', name), 'utf16le').toString('base64');
    try {
      // Windows PowerShell requires a console host when launched detached. Only fixed arguments and base64 enter cmd.
      child = spawn(path.join(system32, 'cmd.exe'), ['/d', '/c', 'WindowsPowerShell\\v1.0\\powershell.exe',
        '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', command],
        { cwd: system32, detached: true, windowsHide: true, stdio: 'ignore' });
      child.once('error', stop);
      child.once('close', code => {
        child = undefined;
        stop();
        clearTimeout(shutdown);
        if (code !== 0) console.warn('Windows Quiet Hours helper exited', code);
        finish();
      });
    } catch { stop(); }
  });
  return { active, closed, stop };
}

export function createWindowsDnd(start = startQuietHours) {
  let current: ReturnType<typeof start> | undefined;
  let wanted = false;
  let pending: Promise<boolean> | undefined;
  let closing = Promise.resolve();
  return (enabled: boolean): Promise<boolean> => {
    if (enabled === wanted) return pending ?? Promise.resolve(false);
    wanted = enabled;
    if (!enabled) {
      current?.stop();
      current = undefined;
      pending = undefined;
      return Promise.resolve(false);
    }
    const request = closing.then(() => {
      if (pending !== request) return false;
      const session = start();
      current = session;
      closing = session.closed.then(() => {
        if (current === session) {
          current = undefined;
          pending = undefined;
          wanted = false;
        }
      });
      return session.active;
    });
    pending = request;
    return request;
  };
}
