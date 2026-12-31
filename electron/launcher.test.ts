import { describe, expect, it } from 'vitest';
import { ballSize, computeBallVector, finishFold, fit, hideToLauncher, panelBounds, panelSize, snapToEdge } from './launcherLayout';

it('hides directly without rewriting the title, ignoring only a stale blur', () => {
  const calls: string[] = [];
  const win = { isFocused: () => true, setTitle: (s: string) => calls.push(s), hide: () => calls.push('hide') };
  expect(hideToLauncher(win, 'blur')).toBe(false);
  expect(hideToLauncher(win, 'minimize')).toBe(true);
  expect(hideToLauncher(win, 'close')).toBe(true);
  win.isFocused = () => false;
  expect(hideToLauncher(win, 'blur')).toBe(true);
  expect(calls).toEqual(['hide', 'hide', 'hide']);
});

it('only reverses an automatic fold when focus returns during the animation', () => {
  expect(finishFold('blur', false)).toBe('hide');
  expect(finishFold('blur', true)).toBe('emerge');
  expect(finishFold('minimize', true)).toBe('hide');
  expect(finishFold('close', true)).toBe('hide');
});
import { launcherSummary, pickedLauncherArea } from '../src/engine/launcher';
import { contentBounds, windowBounds } from '../src/engine/overlayLayout';
import { changeTimer, clockLabel, freshTimer, secondsLeft } from '../src/engine/focusTimer';

describe('minimized launcher', () => {
  it('keeps the ball and panel together on a secondary display, including at the corners', () => {
    const area = { x: -1280, y: -200, width: 1280, height: 768 };
    for (const x of [-1400, -620, -30]) {
      for (const y of [-290, 100, 568]) {
        const ball = fit(area, { x, y }, ballSize);
        const panel = panelBounds(area, ball);
        for (const bounds of [ball, panel]) {
          const frame = windowBounds(bounds);
          expect(frame.y).toBeLessThanOrEqual(bounds.y - 24);
          expect(frame.y + frame.height).toBe(bounds.y + bounds.height);
          expect(contentBounds(frame)).toEqual(bounds);
        }
        expect(panel.x >= -1280 && panel.x + panelSize.width <= 0).toBe(true);
        expect(panel.y >= -200 && panel.y + panelSize.height <= 568).toBe(true);
        expect(panel.x === ball.x + ball.width || panel.x + panelSize.width === ball.x).toBe(true);
      }
    }
  });
  it('does not forward arbitrary strings, task names or nested metadata', () => {
    const timer = freshTimer('short');
    const state = { status: '守护中', tone: 'normal', timer, tasks: 1, focus: 0, night: false,
      local: true, remaining: 5, modal: false } as const;
    const extra = { ...state, name: 'sensitive', timer: { ...timer, detail: 'sensitive' } };
    expect(launcherSummary(extra)).toEqual(state);
    expect(launcherSummary({ ...extra, palette: 'plum', shape: 'round' }))
      .toEqual({ ...state, palette: 'plum', shape: 'round' });
    expect(pickedLauncherArea('pick:ball', true)).toBe('ball');
    expect(pickedLauncherArea('pick:panelDial', false)).toBe('panelDial');
    expect(pickedLauncherArea('pick:ball', false)).toBeUndefined();
    expect(pickedLauncherArea('pick:panelButton', true)).toBeUndefined();
    expect(pickedLauncherArea('pick:unknown', false)).toBeUndefined();
    expect(launcherSummary({ ...extra, modal: false, picking: true })?.picking).toBe(true);
    expect(launcherSummary({ ...extra, modal: true, picking: true })?.picking).toBeUndefined();
    const custom = { diameter: '66px', align: 'left', color: '#aabbcc', 'border-color': '#123456', 'font-size': '14px' };
    expect(launcherSummary({ ...extra, ball: { custom } })).toEqual({ ...state, ball: { custom } });
    for (const invalid of [{ ...custom, css: 'private' }, { diameter: '67px' }, { align: 'top' }, { color: 'url(x)' }, { 'font-size': '99px' }]) {
      expect(launcherSummary({ ...extra, ball: { palette: 'jade', custom: invalid } })?.ball).toEqual({ palette: 'jade' });
    }
    const panel = { palette: 'slate' as const, css: 'private' };
    expect(launcherSummary({ ...extra, panel, panelDial: { palette: 'jade' }, panelButton: { shape: 'round' },
      ball: { palette: 'invalid' as never } })).toEqual({ ...state, panel: { palette: 'slate' },
      panelDial: { palette: 'jade' }, panelButton: { shape: 'round' } });
    expect(launcherSummary({ ...extra, palette: '__proto__' as never, shape: ['round'] as never })).toEqual(state);
    for (const update of ['available', 'ready'] as const) {
      expect(launcherSummary({ ...extra, update })).toEqual({ ...state, update });
    }
    expect(launcherSummary({ ...extra, update: 'untrusted' as never })).toEqual(state);
    expect(launcherSummary({ ...extra, status: '规则待确认' })).toEqual({ ...state, status: '规则待确认' });
    expect(launcherSummary({ ...state, tone: 'unknown' as never })).toBeNull();
    expect(launcherSummary(null)).toBeNull();
  });
  it('forwards only safe auto-pause reasons and strips unknown values', () => {
    const timer = freshTimer('focus');
    const base = { status: '守护中', tone: 'normal', timer, tasks: 1, focus: 0, night: false,
      local: true, remaining: 5, modal: false } as const;
    for (const autoPaused of ['offTarget', 'device'] as const) {
      const summary = launcherSummary({ ...base, timer: { ...timer, autoPaused } });
      expect(summary?.timer).toEqual({ ...timer, autoPaused });
    }
    for (const autoPaused of ['bad', '', 'offTarget ', 1, null, {}]) {
      const summary = launcherSummary({ ...base, timer: { ...timer, autoPaused: autoPaused as never } });
      expect(summary?.timer).toEqual(timer);
      expect('autoPaused' in (summary?.timer ?? {})).toBe(false);
    }
    const withExtra = launcherSummary({ ...base, timer: { ...timer, autoPaused: 'device', detail: 'sensitive' } });
    expect(withExtra?.timer).toEqual({ ...timer, autoPaused: 'device' });
  });
  it('uses one deadline across windows and preserves progress on repeated actions', () => {
    const running = changeTimer(freshTimer('focus'), 'start', 1000);
    expect(changeTimer(running, 'start', 6000)).toBe(running);
    expect(changeTimer(running, 'focus', 6000)).toBe(running);
    const paused = changeTimer(running, 'pause', 6150);
    expect(clockLabel(secondsLeft(paused, 9000))).toBe('24:55');
    const resumed = changeTimer(paused, 'start', 11000);
    expect(secondsLeft(resumed, 11000 + 1495000)).toBe(0);
    expect(changeTimer(resumed, 'pause', resumed.endsAt)).toBe(resumed);
    expect(changeTimer(resumed, 'reset', 20000)).toEqual(freshTimer('focus'));
    expect(changeTimer(resumed, 'long', 20000)).toEqual(freshTimer('long'));
    expect(clockLabel(freshTimer('short').seconds)).toBe('05:00');
  });
  it('snaps the floating ball magnetically near screen edges and computes flood vectors accurately', () => {
    const area = { x: 0, y: 0, width: 1920, height: 1040 };
    expect(snapToEdge(area, { x: 40, y: 300, ...ballSize }).x).toBe(12);
    expect(snapToEdge(area, { x: 1800, y: 300, ...ballSize }).x).toBe(1920 - ballSize.width - 12);
    expect(snapToEdge(area, { x: 800, y: 300, ...ballSize }).x).toBe(800);

    const main = { x: 370, y: 130, width: 1180, height: 780 };
    const ballRight = { x: 1812, y: 474, ...ballSize };
    const vec = computeBallVector(main, ballRight);
    expect(vec.dx).toBeGreaterThan(0);
    expect(vec.originX).toBe(100);
    expect(vec.originY).toBeGreaterThanOrEqual(45);
    expect(vec.originY).toBeLessThanOrEqual(55);
  });
  it('sanitizes launcher thoughts through the same allowlist as orb state', () => {
    const timer = freshTimer('focus');
    const base = { status: '守护中', tone: 'normal', timer, tasks: 1, focus: 0, night: false,
      local: true, remaining: 5, modal: false } as const;
    const summary = launcherSummary({
      ...base,
      thoughts: [
        { id: 'plan:1', kind: 'plan', text: '计划时间到了', action: 'today', detail: 'sensitive', name: 'sensitive' },
        { id: 'bad', kind: 'plan', text: '非法动作', action: 'open-url' },
        { id: 'plan:1', kind: 'plan', text: '重复', action: 'today' },
      ] as never,
    });
    expect(summary?.thoughts).toEqual([{ id: 'plan:1', kind: 'plan', text: '计划时间到了', action: 'today' }]);
    expect(JSON.stringify(summary)).not.toContain('sensitive');
    expect(launcherSummary({ ...base, thoughts: [] as never })).toEqual(base);
  });
});
