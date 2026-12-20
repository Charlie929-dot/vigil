import { afterEach, describe, expect, it, vi } from 'vitest';
import { advanceTimer, changeTimer, clockLabel, deadlineLabel, deadlineTimer, DEFAULT_TIMER_DURATIONS,
  durationLabel, elapsedFocusMs, flowRestMinutes, freshFlow, freshTimer, hasProgress, isCountUp,
  loadTimerDurations, MAX_SESSION_SECONDS, nextDeadline, saveTimerDurations, secondsLeft, timerDue } from './focusTimer';

describe('分秒倒计时', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('保留旧的分钟设置，秒数经过存储、暂停和重置后仍然精确', () => {
    let raw = JSON.stringify({ focus: 15, short: 3, long: 10 });
    vi.stubGlobal('localStorage', {
      getItem: () => raw,
      setItem: (_: string, value: string) => { raw = value; },
    });
    expect(durationLabel(loadTimerDurations().focus)).toBe('15m');
    saveTimerDurations({ ...loadTimerDurations(), focus: 1055 / 60, short: 61 / 60 });
    const config = loadTimerDurations();
    expect(durationLabel(config.focus)).toBe('17:35');
    expect(durationLabel(config.short)).toBe('01:01');
    const idle = freshTimer('focus', config);
    expect(hasProgress(idle)).toBe(false);
    const running = changeTimer(idle, 'start', 1000, config);
    const paused = changeTimer(running, 'pause', 6000, config);
    expect(clockLabel(paused.seconds)).toBe('17:30');
    expect(hasProgress(paused)).toBe(true);
    const resumed = changeTimer(paused, 'start', 8000, config);
    expect(secondsLeft(resumed, 1058000)).toBe(0);
    expect(changeTimer(paused, 'reset', 9000, config)).toEqual(idle);
    for (let seconds = 300; seconds <= 7200; seconds++) {
      const timer = freshTimer('focus', { ...config, focus: seconds / 60 });
      if (timer.totalSeconds !== seconds) throw Error('Incorrect timer for ' + seconds);
    }
  });

  it('校验三个模式的时长边界', () => {
    vi.stubGlobal('localStorage', { setItem: vi.fn() });
    expect(saveTimerDurations({ focus: 121, short: 0, long: 61 })).toMatchObject({ focus: 120, short: 1, long: 60 });
    expect(saveTimerDurations({ focus: 1, short: 31, long: 2 })).toMatchObject({ focus: 5, short: 30, long: 5 });
  });

  it('轻量番茄跳过专注不计入轮次，完整完成才推进循环', () => {
    const cfg = { ...DEFAULT_TIMER_DURATIONS };
    const focus = freshTimer('focus', cfg);
    const skipped = advanceTimer(focus, 1, cfg, 1000, true);
    expect(skipped.next.mode).toBe('short');
    expect(skipped.cycle).toBe(1);
    expect(skipped.focusSeconds).toBe(0);

    const completed = advanceTimer(focus, 1, cfg, 1000, false);
    expect(completed.next.mode).toBe('short');
    expect(completed.cycle).toBe(2);
    expect(completed.focusSeconds).toBe(25 * 60);

    const beforeLong = advanceTimer(focus, 3, cfg, 1000, false);
    expect(beforeLong.next.mode).toBe('long');
    expect(beforeLong.cycle).toBe(4);
  });

  it('自由心流正计时暂停冻结累计，按实际专注建议休息并遵守 4 小时上限', () => {
    const cfg = { ...DEFAULT_TIMER_DURATIONS };
    const idle = freshFlow();
    expect(isCountUp(idle)).toBe(true);
    expect(hasProgress(idle)).toBe(false);
    expect(secondsLeft(idle, 0)).toBe(0);

    const started = changeTimer(idle, 'start', 1000, cfg);
    expect(hasProgress(started)).toBe(true);
    expect(secondsLeft(started, 1000 + 15 * 60 * 1000)).toBe(15 * 60);

    const paused = changeTimer(started, 'pause', 1000 + 15 * 60 * 1000, cfg);
    expect(secondsLeft(paused, 1000 + 30 * 60 * 1000)).toBe(15 * 60);

    const resumed = changeTimer(paused, 'start', 1000 + 30 * 60 * 1000, cfg);
    const finished = changeTimer(resumed, 'finish', 1000 + 40 * 60 * 1000, cfg);
    expect(timerDue(finished, 1000 + 40 * 60 * 1000)).toBe(true);
    expect(elapsedFocusMs(finished, 1000 + 40 * 60 * 1000)).toBe(25 * 60 * 1000);

    const adv = advanceTimer(finished, 0, cfg, 1000 + 40 * 60 * 1000);
    expect(adv.focusSeconds).toBe(25 * 60);
    expect(adv.next.kind).toBe('flow');
    expect(adv.next.mode).toBe('short');
    expect(adv.next.totalSeconds).toBe(5 * 60);

    expect(flowRestMinutes(60)).toBe(3);
    expect(flowRestMinutes(25 * 60)).toBe(5);
    expect(flowRestMinutes(120 * 60)).toBe(15);

    const shortRun = changeTimer(started, 'finish', 1000 + 30 * 1000, cfg);
    const shortAdv = advanceTimer(shortRun, 0, cfg, 1000 + 30 * 1000);
    expect(shortAdv.next).toEqual(freshFlow());

    const cap = 1000 + (MAX_SESSION_SECONDS + 600) * 1000;
    expect(elapsedFocusMs(started, cap)).toBe(MAX_SESSION_SECONDS * 1000);
    expect(timerDue(started, cap)).toBe(true);
  });

  it('按时结束固定截止时刻，暂停仅停止累计专注，到点返回原模式并支持跨午夜', () => {
    const cfg = { ...DEFAULT_TIMER_DURATIONS };
    const base = new Date(2026, 11, 20, 23, 30, 0, 0).getTime();
    const afterMidnight = nextDeadline(0, 15, base);
    expect(deadlineLabel(afterMidnight)).toBe('00:15');
    expect(afterMidnight - base).toBe(45 * 60 * 1000);

    const draft = deadlineTimer(afterMidnight, base, true);
    expect(hasProgress(draft)).toBe(false);
    expect(secondsLeft(draft, base)).toBe(45 * 60);

    const running = changeTimer(draft, 'start', base, cfg);
    expect(hasProgress(running)).toBe(true);
    const paused = changeTimer(running, 'pause', base + 20 * 60 * 1000, cfg);
    expect(secondsLeft(paused, base + 30 * 60 * 1000)).toBe(15 * 60);
    expect(elapsedFocusMs(paused, base + 30 * 60 * 1000)).toBe(20 * 60 * 1000);
    expect(timerDue(paused, afterMidnight)).toBe(true);

    const adv = advanceTimer(paused, 2, cfg, afterMidnight);
    expect(adv.focusSeconds).toBe(20 * 60);
    expect(adv.cycle).toBe(2);
    expect(adv.next).toEqual(freshFlow());

    const fromPomodoro = deadlineTimer(afterMidnight, base, false);
    const advPomo = advanceTimer(changeTimer(fromPomodoro, 'start', base, cfg), 1, cfg, afterMidnight);
    expect(advPomo.next).toEqual(freshTimer('focus', cfg));

    const tooFar = deadlineTimer(base + (MAX_SESSION_SECONDS + 60) * 1000, base, false);
    expect(changeTimer(tooFar, 'start', base, cfg)).toBe(tooFar);
  });
});
