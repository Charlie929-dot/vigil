import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { DesktopEnforcer } from './enforcer';

vi.mock('electron', () => ({ app: { getAppPath: () => '.' }, BrowserWindow: class {}, screen: {} }));
vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

function setup() {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'hrtime'] });
  vi.spyOn(fs, 'existsSync').mockReturnValue(true);
  const child = () => Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn(),
  });
  const children: ReturnType<typeof child>[] = [];
  vi.mocked(spawn).mockImplementation(() => {
    const next = child();
    children.push(next);
    return next as unknown as ReturnType<typeof spawn>;
  });
  const changed = vi.fn();
  const sync = Object.assign(new EventEmitter(), {
    recordLocalComponentCrash: vi.fn(), recordLocalComponentRecovered: vi.fn(),
  });
  const enforcer = new DesktopEnforcer({ sync, onWatcherStateChange: changed } as any);
  vi.spyOn(enforcer as any, 'evaluateCurrent').mockImplementation(() => {});
  vi.spyOn(enforcer as any, 'refreshBackground').mockImplementation(() => {});
  enforcer.start();
  const sample = () => children.at(-1)!.stdout.write(JSON.stringify({
    type: 'foreground', hwnd: 1, pid: 2, title: '', process: 'example', host: null,
    rect: { x: 0, y: 0, width: 1, height: 1 }, minimized: false,
  }) + '\n');
  return { children, enforcer, changed, sync, sample };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('requires fresh foreground samples and broadcasts each transition once', () => {
  const { enforcer, children, changed, sample } = setup();
  const child = children[0];
  child.emit('spawn');
  child.stdout.write('bad\n{"type":"foreground"}\n{"type":"windows","windows":[]}\n');
  expect(enforcer.watcherReady).toBe(false);
  sample();
  vi.advanceTimersByTime(3000);
  expect(enforcer.watcherReady).toBe(true);
  vi.advanceTimersByTime(3000);
  expect(enforcer.watcherReady).toBe(false);
  expect(changed).toHaveBeenCalledTimes(2);
  sample();
  expect(enforcer.watcherReady).toBe(true);
  expect(changed).toHaveBeenCalledTimes(3);
  enforcer.stop();
  sample();
  expect(enforcer.watcherReady).toBe(false);
});

it('bounds rapid crashes even after a sample and permits manual recovery', () => {
  const { enforcer, children, sync, sample } = setup();
  for (let i = 0; i < 3; i++) {
    sample();
    children[i].emit('error', new Error('exit'));
    children[i].emit('close');
    vi.advanceTimersByTime(2500);
  }
  vi.advanceTimersByTime(60000);
  expect(children).toHaveLength(3);
  expect(sync.recordLocalComponentCrash).toHaveBeenCalledTimes(3);
  enforcer.restartWatcher();
  sample();
  expect(enforcer.watcherReady).toBe(true);
  children[3].emit('close');
  vi.advanceTimersByTime(2500);
  expect(children).toHaveLength(5);
  children[4].emit('close');
  enforcer.stop();
  vi.advanceTimersByTime(5000);
  expect(children).toHaveLength(5);
});

it('restores the retry budget after sustained sampling', () => {
  const { enforcer, children, sample } = setup();
  for (const i of [0, 1]) {
    children[i].emit('close');
    vi.advanceTimersByTime(2500);
  }
  sample();
  for (let i = 0; i < 60; i++) {
    vi.advanceTimersByTime(2000);
    sample();
  }
  children[2].emit('close');
  vi.advanceTimersByTime(2500);
  expect(children).toHaveLength(4);
  enforcer.stop();
});
