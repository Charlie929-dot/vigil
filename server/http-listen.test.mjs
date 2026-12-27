import { expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { listenHttp } from './http-helpers.mjs';

function listener(...ports) {
  const server = new EventEmitter();
  server.listen = vi.fn(() => queueMicrotask(() => server.emit('listening')));
  server.address = () => ({ port: ports.shift() ?? 10080 });
  server.close = vi.fn();
  server.closeAllConnections = vi.fn();
  return server;
}

it('discards Fetch-blocked dynamic ports before publishing a URL', async () => {
  const server = listener(6666, 10080, 32805);
  expect(await listenHttp(server, 0, '127.0.0.1')).toBe(32805);
  expect(server.close).toHaveBeenCalledTimes(2);
  expect(server.closeAllConnections).toHaveBeenCalledTimes(2);
  expect(server.listenerCount('error')).toBe(0);
});

it('bounds dynamic allocations and never silently moves a configured listener', async () => {
  const server = listener();
  await expect(listenHttp(server, 0, '127.0.0.1')).rejects.toThrow('Fetch-compatible');
  expect(server.close).toHaveBeenCalledTimes(8);
  const fixed = listener(10080);
  expect(await listenHttp(fixed, 10080, '127.0.0.1')).toBe(10080);
  expect(fixed.close).not.toHaveBeenCalled();
});

it('propagates binding failures without trying another address', async () => {
  const server = listener();
  server.listen.mockImplementation(() => queueMicrotask(() => server.emit('error', new Error('EADDRINUSE'))));
  await expect(listenHttp(server, 0, '127.0.0.1')).rejects.toThrow('EADDRINUSE');
  expect(server.listen).toHaveBeenCalledOnce();
});
