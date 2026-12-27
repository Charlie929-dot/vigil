import fs from 'node:fs';
import path from 'node:path';

const MAX_PENDING_WRITES = 128;
const MAX_WRITE_BYTES = 4 * 1024 * 1024;
const BATCH_ROWS = 32;
const BATCH_BYTES = 256 * 1024;

// One ordered writer per Bridge. Account for queued and in-flight rows together.
export function createBridgeLog(threadFile, eventsLog, onCapacity, onError) {
  const directories = [...new Set([path.dirname(threadFile), path.dirname(eventsLog)])];
  const queue = [];
  let pendingRows = 0;
  let pendingBytes = 0;
  let running;
  let ready = false;
  let failure;

  async function drain() {
    while (queue.length) {
      let count = 0;
      let bytes = 0;
      while (count < queue.length && count < BATCH_ROWS) {
        const next = queue[count].bytes;
        if (count && bytes + next > BATCH_BYTES) break;
        bytes += next;
        count++;
      }
      const batch = queue.splice(0, count);
      try {
        if (!ready) {
          for (const dir of directories) await fs.promises.mkdir(dir, { recursive: true });
          ready = true;
        }
        const options = { encoding: 'utf8', mode: 0o600, flush: true };
        // Wait for both writes even when one fails. Never replay an ambiguous
        // append: the other file may already contain the entire batch.
        const results = await Promise.allSettled([
          fs.promises.appendFile(threadFile, batch.map(row => row.thread).join(''), options),
          fs.promises.appendFile(eventsLog, batch.map(row => row.log).join(''), options),
        ]);
        const failed = results.find(result => result.status === 'rejected');
        if (failed) throw failed.reason;
      } catch (error) {
        ready = false;
        if (!failure) {
          failure = new Error('Bridge log write failed: ' + (error?.code ?? 'I/O error'));
          onError(failure);
        }
      } finally {
        pendingRows -= count;
        pendingBytes -= bytes;
        onCapacity();
      }
    }
    running = undefined;
  }

  return {
    get full() {
      return pendingRows >= MAX_PENDING_WRITES || pendingBytes >= MAX_WRITE_BYTES;
    },
    append(thread, log) {
      const bytes = Buffer.byteLength(thread) + Buffer.byteLength(log);
      queue.push({ thread, log, bytes });
      pendingRows++;
      pendingBytes += bytes;
      running ??= Promise.resolve().then(drain);
      onCapacity();
    },
    async flush() {
      while (running) await running;
      if (failure) {
        const error = failure;
        failure = undefined;
        throw error;
      }
    },
  };
}
