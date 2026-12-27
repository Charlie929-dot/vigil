import fs from 'node:fs';

export const BRIDGE_HISTORY_BYTES = 8 * 1024 * 1024;
const BLOCK = 64 * 1024;

// Look for complete line boundaries in bytes, then decode UTF-8 once. A
// truncated prefix must never be interpreted as a separate valid event.
export function readThreadTail(file, count) {
  const fd = fs.openSync(file, 'r');
  try {
    const { size } = fs.fstatSync(fd);
    const floor = Math.max(0, size - BRIDGE_HISTORY_BYTES);
    let offset = size;
    let lines = 0;
    const chunks = [];
    while (offset > floor && lines <= count) {
      const length = Math.min(BLOCK, offset - floor);
      const chunk = Buffer.allocUnsafe(length);
      offset -= length;
      if (fs.readSync(fd, chunk, 0, length, offset) !== length) throw new Error('Bridge history changed during read');
      chunks.push(chunk);
      for (const byte of chunk) if (byte === 10) lines++;
    }
    const data = Buffer.concat(chunks.reverse());
    let start = 0;
    if (offset > 0) {
      const newline = data.indexOf(10);
      if (newline === -1) return [];
      start = newline + 1;
    }
    return data.toString('utf8', start).split('\n').filter(Boolean).slice(-count);
  } finally {
    fs.closeSync(fd);
  }
}

export class ConsumerCursors extends Map {
  set(consumer, seq) {
    this.delete(consumer);
    super.set(consumer, seq);
    if (this.size > 256) this.delete(this.keys().next().value);
    return this;
  }
}
