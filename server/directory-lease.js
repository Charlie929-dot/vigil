import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

async function isSocketActive(endpoint) {
  return new Promise(resolve => {
    const probe = net.connect(endpoint);
    probe.once('connect', () => {
      probe.destroy();
      resolve(true);
    });
    probe.once('error', err => {
      probe.destroy();
      resolve(err?.code !== 'ECONNREFUSED' && err?.code !== 'ENOENT');
    });
  });
}

// Acquire before identity generation, state migration, timers or listeners. Kernel
// ownership disappears even on hard termination. No stale PID removal race.
/** @param {string} dir */
export async function acquireDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const real = fs.realpathSync.native(dir);
  const key = crypto.createHash('sha256').update(process.platform === 'win32' ? real.toLowerCase() : real).digest('hex');
  const isFileSocket = process.platform !== 'win32' && process.platform !== 'linux';
  const endpoint = process.platform === 'win32' ? '\\\\.\\pipe\\vigil-' + key :
    process.platform === 'linux' ? '\0vigil-' + key : path.join(real, '.vigil.sock');
  const listenOnce = () => {
    const lock = net.createServer(socket => socket.destroy());
    return new Promise((resolve, reject) => {
      lock.once('error', reject);
      lock.listen(endpoint, () => {
        lock.off('error', reject);
        resolve(lock);
      });
    });
  };
  let lock;
  try {
    lock = await listenOnce();
  } catch (err) {
    if (isFileSocket && err?.code === 'EADDRINUSE' && !(await isSocketActive(endpoint))) {
      try { fs.unlinkSync(endpoint); } catch { /* ignore */ }
      lock = await listenOnce();
    } else {
      throw err;
    }
  }
  return () => new Promise(resolve => lock.close(() => {
    if (isFileSocket) {
      try { fs.unlinkSync(endpoint); } catch { /* ignore */ }
    }
    resolve(undefined);
  }));
}
