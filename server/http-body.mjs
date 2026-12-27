import { ByteWindow } from './byte-window.mjs';
import { MAX_HTTP_BODY_POOL_BYTES } from './limits.js';

// Account for live input capacity per listening server, including chunked uploads.
const reserved = new WeakMap();

export async function readBody(req, limit, tooLarge) {
  const server = req.socket?.server ?? req;
  const bytes = new ByteWindow(limit);
  let held = 0;
  function reserve(delta) {
    const total = (reserved.get(server) ?? 0) + delta;
    if (total > MAX_HTTP_BODY_POOL_BYTES) {
      throw Object.assign(new Error('Request body capacity exceeded'), { statusCode: 503 });
    }
    reserved.set(server, total);
    held += delta;
  }
  try {
    if (Number(req.headers?.['content-length']) > limit) throw Object.assign(new Error(tooLarge), { statusCode: 413 });
    // Keep the socket writable for the error response on early rejection.
    for await (const chunk of req.iterator?.({ destroyOnReturn: false }) ?? req) {
      if (!bytes.append(chunk, reserve)) throw Object.assign(new Error(tooLarge), { statusCode: 413 });
    }
    return { text: bytes.buffer?.toString('utf8', 0, bytes.length) ?? '', size: bytes.length };
  } catch (error) {
    req.resume?.();
    throw error;
  } finally {
    if (held) reserved.set(server, reserved.get(server) - held);
  }
}
