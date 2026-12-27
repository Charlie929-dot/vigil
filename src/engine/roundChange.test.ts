import { afterEach, expect, it, vi } from 'vitest';
import { changeTimer, freshTimer, hasProgress, timerVerb } from './focusTimer';
import { launcherSummary } from './launcher';
import { leaveRound, roundSeconds } from './roundChange';

const task = { id: 'a', name: '阅读', done: false, estimatedRounds: 1, completedRounds: 0, createdAt: 0 };
function setup() {
  vi.useFakeTimers();
  vi.setSystemTime(1000);
  const state = { token: Symbol(), members: [task], timer: changeTimer(freshTimer('focus'), 'start', 1000) };
  const save = vi.fn(async () => true);
  const apply = vi.fn();
  const leave = (id = 'a', action: 'complete' | 'remove' | 'reminder' = 'reminder') =>
    leaveRound(id, action, () => ({ ...state }), save, apply);
  return { state, save, apply, leave };
}
afterEach(() => { vi.useRealTimers(); });

it.each([0, 100, 999, 1000])('首秒清空仍可继续，悬浮球一致 %i ms', async ms => {
  const { leave, save, apply, state } = setup();
  vi.setSystemTime(1000 + ms);
  await leave();
  expect(save).toHaveBeenCalledWith({ type: 'leaveRound', id: 'a', complete: true });
  expect(apply).toHaveBeenCalledWith([], state.timer, 1000 + ms);
  const paused = changeTimer(state.timer, 'pause', 1000 + ms);
  expect(timerVerb(paused)).toBe('继续');
  const summary = launcherSummary({ status: '守护中', tone: 'normal', timer: paused,
    tasks: 0, focus: 0, night: false, local: true, remaining: null, modal: false });
  expect(hasProgress(summary!.timer)).toBe(true);
  expect(changeTimer(paused, 'start', 3000).pausedAtStart).toBeUndefined();
  expect(hasProgress(changeTimer(paused, 'reset', 3000))).toBe(false);
});

it('非本轮提醒只完成待办，失败不改变本轮', async () => {
  const { save, apply, leave } = setup();
  expect(await leave('b')).toBe(true);
  expect(save).toHaveBeenCalledWith({ type: 'toggle', id: 'b' });
  save.mockResolvedValue(false);
  expect(await leave()).toBe(false);
  expect(apply).not.toHaveBeenCalled();
});

it.each(['newRound', 'removed', 'expired'])('保存期间状态变化不影响新一轮 %s', async reason => {
  const { state, leave, apply } = setup();
  const pending = leave('a', 'complete');
  if (reason === 'newRound') state.token = Symbol();
  if (reason === 'removed') state.members = [];
  if (reason === 'expired') vi.setSystemTime(state.timer.endsAt);
  await pending;
  expect(apply).not.toHaveBeenCalled();
});

it('保存跨秒按返回时刻计入目标，保留并发加入的其他目标', async () => {
  const { leave, state, apply } = setup();
  vi.setSystemTime(60900);
  const pending = leave('a', 'remove');
  const added = { ...task, id: 'b' };
  state.members = [task, added];
  vi.setSystemTime(61100);
  await pending;
  expect(apply).toHaveBeenCalledWith([added], state.timer, 61100);
  const [, timer, at] = apply.mock.calls[0];
  expect(roundSeconds(timer, at)).toBe(60);
  expect(roundSeconds(changeTimer(timer, 'pause', at), 65000)).toBe(60);
});
