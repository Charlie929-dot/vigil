import { expect, it, vi } from 'vitest';
import { decodeFrame, EvidencePreview, validateSelection, type Application } from './windowEvidence';

const application: Application = { action: 'submit', app: 'steam', minutes: 5, reason: '课程', id: 'test1' };

it('requires a matching selected window, process, PID and protected app', () => {
  const windows = [{ hwnd: 41, pid: 17, title: 'Test', process: 'steam' }];
  validateSelection(application, ['steam.exe'], windows, 41, 17);
  expect(() => validateSelection(application, [], windows, 41, 17)).toThrow();
  expect(() => validateSelection(application, ['steam'], windows, 0, 17)).toThrow();
  expect(() => validateSelection(application, ['steam'], windows, 41, 18)).toThrow();
  expect(() => validateSelection(application, ['steam'], [], 41, 17)).toThrow();
  expect(() => validateSelection({ ...application, app: 'other' }, ['other'], windows, 41, 17)).toThrow();
});

it('accepts only exact, bounded BGRA frames', () => {
  const frame = Buffer.alloc(8 + 16);
  frame.writeUInt32LE(2, 0);
  frame.writeUInt32LE(2, 4);
  expect(decodeFrame(frame).pixels.length).toBe(16);
  expect(() => decodeFrame(frame.subarray(0, 23))).toThrow();
  frame.writeUInt32LE(385, 0);
  expect(() => decodeFrame(frame)).toThrow();
});

it('binds a one-shot preview to the original application, discards on cancellation and expires', () => {
  vi.useFakeTimers();
  try {
    const cache = new EvidencePreview();
    const image = Buffer.from('synthetic');
    const vision = { model: 'visual', url: 'http://127.0.0.1:11434/v1/chat/completions' };
    const input = { ...application };
    const first = cache.prepare(input, vision, image);
    input.app = 'other';
    expect(() => cache.take('other')).toThrow();
    expect(cache.take(first.handle).application.app).toBe('steam');
    expect(() => cache.take(first.handle)).toThrow();
    const next = cache.prepare(application, vision, image);
    cache.discard(next.handle);
    expect(() => cache.take(next.handle)).toThrow();
    const last = cache.prepare(application, vision, image);
    vi.advanceTimersByTime(60001);
    expect(() => cache.take(last.handle)).toThrow();
    expect(() => cache.prepare(application, vision, Buffer.alloc(512001))).toThrow();
  } finally { vi.useRealTimers(); }
});
