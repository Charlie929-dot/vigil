import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

// Acquire before identity generation, state migration, timers or listeners. Kernel
// ownership disappears even on hard termination. No stale PID removal race.
/** @param {string} dir */
export async function acquireDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const real = fs.realpathSync.native(dir);
  const key = crypto.createHash('sha256').update(process.platform === 'win32' ? real.toLowerCase() : real).digest('hex');
  const endpoint = process.platform === 'win32' ? '\\\\.\\pipe\\vigil-' + key :
    process.platform === 'linux' ? '\0vigil-' + key : path.join(real, '.vigil.sock');
  const lock = net.createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => {
    lock.once('error', reject);
    lock.listen(endpoint, resolve);
  });
  return () => new Promise(resolve => lock.close(() => resolve(undefined)));
}
