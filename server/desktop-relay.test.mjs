import { it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

vi.mock('./connect.mjs', () => ({
  bridge() {
    return Object.assign(new EventEmitter(), {
      listen(_port, _host, ready) { ready(); },
      address: () => ({port: 50001}), close: vi.fn(),
    });
  },
}));
import { desktopRelay } from './desktop-relay.mjs';

const url = 'http://127.0.0.1:47829';
const config = () => ({info:{expiry: Date.now()+3600000}});
function child() {
  return Object.assign(new EventEmitter(), {stderr:new EventEmitter(), kill:vi.fn()});
}
afterEach(() => vi.useRealTimers());

it('fails closed for missing or expired credentials and non-local targets', () => {
  const launch = vi.fn();
  expect(desktopRelay(() => {throw Error();},launch).status().phase).toBe('missing');
  expect(() => desktopRelay(() => ({info:{expired:true}}),launch).start(url,'key')).toThrow();
  expect(() => desktopRelay(config,launch).start('http://example.org:1234','key')).toThrow();
  expect(launch).not.toHaveBeenCalled();
});

it('waits for the forwarding acknowledgement, retries and drops stale callbacks on stop', () => {
  vi.useFakeTimers();
  const launch = vi.fn(child);
  const relay = desktopRelay(config,launch);
  relay.start(url,'key');
  const first = launch.mock.results[0].value;
  expect(relay.status().phase).toBe('starting');
  first.stderr.emit('data','remote forward success for: listen 127.0.0.1:47831');
  expect(relay.status().phase).toBe('online');
  first.emit('close');
  expect(relay.status().phase).toBe('retry');
  vi.advanceTimersByTime(2000);
  expect(launch).toHaveBeenCalledTimes(2);
  const second = launch.mock.results[1].value;
  relay.check(url,'changed');
  expect(second.kill).toHaveBeenCalledOnce();
  second.emit('close');
  vi.advanceTimersByTime(60000);
  expect(relay.status().phase).toBe('off');
  expect(launch).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

it('limits consecutive SSH failures to six reconnects', () => {
  vi.useFakeTimers();
  const launch = vi.fn(child);
  const relay = desktopRelay(config,launch);
  relay.start(url,'key');
  for (let i=0;i<7;i++) {
    launch.mock.results[i].value.emit('close');
    vi.advanceTimersByTime(30000);
  }
  expect(launch).toHaveBeenCalledTimes(7);
  expect(relay.status().error).toContain('重连失败');
  expect(vi.getTimerCount()).toBe(0);
});
