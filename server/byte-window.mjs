/**
 * Retain one contiguous window even when the network delivers tiny chunks.
 * Borrow the first chunk read-only. Only append into our own allocation.
 */
export class ByteWindow {
  constructor(limit) {
    this.limit = limit;
    this.clear();
  }

  clear() {
    this.buffer = null;
    this.length = 0;
    this.owned = false;
  }

  append(chunk, reserve) {
    if (!chunk.length) return true;
    const size = this.length + chunk.length;
    if (size > this.limit) return false;
    if (!this.buffer) {
      reserve?.(chunk.length);
      this.buffer = chunk;
    } else {
      if (!this.owned || size > this.buffer.length) {
        const capacity = Math.min(this.limit, Math.max(size, 1024, this.buffer.length * 2));
        reserve?.(capacity - this.buffer.length);
        const next = Buffer.allocUnsafeSlow(capacity);
        this.buffer.copy(next, 0, 0, this.length);
        this.buffer = next;
        this.owned = true;
      }
      chunk.copy(this.buffer, this.length);
    }
    this.length = size;
    return true;
  }

  consume(size) {
    const bytes = this.buffer.subarray(0, size);
    this.length -= size;
    if (!this.length) this.clear();
    else {
      this.buffer = this.buffer.subarray(size);
      // A short trailing header must not keep a multi-megabyte frame alive.
      if (this.buffer.buffer.byteLength > 65536 && this.length < 4096) {
        this.buffer = Buffer.from(this.buffer.subarray(0, this.length));
        this.owned = true;
      }
    }
    return bytes;
  }
}
