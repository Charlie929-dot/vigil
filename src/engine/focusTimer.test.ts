import { afterEach, describe, expect, it, vi } from 'vitest';
import { advanceTimer, autoPauseTimer, autoResumeTimer, changeTimer, clockLabel, deadlineLabel,
  deadlineTimer, DEFAULT_TIMER_DURATIONS, durationLabel, elapsedFocusMs, flowRestMinutes, freshFlow,
  freshTimer, hasProgress, isCountUp, loadTimerDurations, MAX_SESSION_SECONDS, nextDeadline,
  saveTimerDurations, secondsLeft, timerDue } from './focusTimer';
import { launcherControls, launcherSummary } from './launcher';

describe('目标清空后的普通暂停', () => {
  it.each([freshFlow(), freshTimer('focus'), deadlineTimer(90000, 1000)])('解除偏离状态后仅手动继续 %#', initial => {
    const running = changeTimer(initial, 'start', 1000);
    const held = autoPauseTimer(running, 'offTarget', 11000);
    const paused = changeTimer(held, 'pause', 12000);
    expect(paused.autoPaused).toBeUndefined();
    expect(paused.endsAt).toBe(0);
    expect(autoResumeTimer(paused, 18000)).toBe(paused);
    const next = changeTimer(paused, 'start', 21000);
    expect(next.endsAt).toBe(initial.deadlineAt ?? running.endsAt + 10000);
    if (initial.kind) expect(elapsedFocusMs(next, 22000)).toBe(11000);
  });
});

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

  it('番茄钟自动暂停冻结剩余时间，暂停时开始无效，按事件时刻恢复', () => {
    const cfg = { ...DEFAULT_TIMER_DURATIONS };
    let t = changeTimer(freshTimer('focus', cfg), 'start', 1000, cfg);
    t = autoPauseTimer(t, 'offTarget', 61000, cfg);
    expect(t).toMatchObject({ autoPaused: 'offTarget', endsAt: 0 });
    expect(secondsLeft(t, 90000)).toBe(1440);
    expect(changeTimer(t, 'start', 70000, cfg)).toBe(t);
    const resumed = autoResumeTimer(t, 70000, cfg);
    expect(resumed.autoPaused).toBeUndefined();
    expect(resumed.endsAt).toBe(70000 + 1440 * 1000);
    expect(secondsLeft(resumed, 70000 + 1440 * 1000)).toBe(0);
  });

  it('自动暂停的番茄钟即使尚未走满 1 秒也保持进行中，手工操作仍可恢复或结束', () => {
    const cfg = { ...DEFAULT_TIMER_DURATIONS };
    const started = changeTimer(freshTimer('focus', cfg), 'start', 1000, cfg);
    const held = autoPauseTimer(started, 'device', 1000, cfg);
    expect(held).toMatchObject({ autoPaused: 'device', endsAt: 0, seconds: 25 * 60 });
    expect(hasProgress(held)).toBe(true);
    expect(hasProgress(held, cfg)).toBe(true);
    expect(changeTimer(held, 'start', 1500, cfg)).toBe(held);

    // Already auto-paused timers only swap the hold reason, never re-run pause math.
    expect(autoPauseTimer(held, 'offTarget', 1500, cfg)).toMatchObject({
      autoPaused: 'offTarget', endsAt: 0, seconds: 25 * 60,
    });

    expect(changeTimer(held, 'reset', 2000, cfg)).toEqual(freshTimer('focus', cfg));
    const manual = changeTimer(held, 'pause', 2000, cfg);
    expect(manual).toMatchObject({ endsAt: 0, seconds: 25 * 60 });
    expect(manual.autoPaused).toBeUndefined();
    const finished = changeTimer(held, 'finish', 2000, cfg);
    expect(finished).toMatchObject({ endsAt: 0 });
    expect(finished.autoPaused).toBeUndefined();
    const resumed = autoResumeTimer(held, 3000, cfg);
    expect(resumed.endsAt).toBe(3000 + 25 * 60 * 1000);
    const advanced = advanceTimer(resumed, 0, cfg, 3000);
    expect(advanced.focusSeconds).toBe(25 * 60);
    expect(advanced.next.mode).toBe('short');

    // Even a zero-second pause keeps the current round.
    const pausedAtStart = changeTimer(started, 'pause', 1000, cfg);
    expect(pausedAtStart).toMatchObject({ seconds: 25 * 60, endsAt: 0 });
    expect(hasProgress(pausedAtStart, cfg)).toBe(true);
    expect(hasProgress({ ...pausedAtStart, autoPaused: 'device' }, cfg)).toBe(true);
  });

  it('自动暂停原因升级或降级不改变冻结的有效时长，手动操作清除标记', () => {
    const cfg = { ...DEFAULT_TIMER_DURATIONS };
    let flow = changeTimer(freshFlow(), 'start', 1000, cfg);
    flow = autoPauseTimer(flow, 'offTarget', 31000, cfg);
    expect(elapsedFocusMs(flow, 99000)).toBe(30000);
    expect(autoPauseTimer(flow, 'device', 40000, cfg)).toMatchObject({ autoPaused: 'device' });
    expect(elapsedFocusMs(autoPauseTimer(flow, 'device', 40000, cfg), 99000)).toBe(30000);
    const downgraded = autoPauseTimer(autoPauseTimer(flow, 'device', 40000, cfg), 'offTarget', 50000, cfg);
    expect(downgraded).toMatchObject({ autoPaused: 'offTarget', elapsedMs: 30000 });
    expect(elapsedFocusMs(downgraded, 99000)).toBe(30000);
    const resumed = autoResumeTimer(autoPauseTimer(flow, 'device', 40000, cfg), 130000, cfg);
    expect(elapsedFocusMs(resumed, 160000)).toBe(60000);
    expect(changeTimer(flow, 'reset', 40000, cfg)).toEqual(freshFlow());
    expect(changeTimer(flow, 'pause', 40000, cfg)).toMatchObject({ elapsedMs: 30000, activeSince: undefined, endsAt: 0 });
    expect(changeTimer(flow, 'pause', 40000, cfg).autoPaused).toBeUndefined();
    expect(changeTimer(flow, 'finish', 40000, cfg)).toMatchObject({ elapsedMs: 30000 });
    expect(changeTimer(flow, 'finish', 40000, cfg).autoPaused).toBeUndefined();
    expect(changeTimer(flow, 'pomodoro', 40000, cfg).autoPaused).toBeUndefined();
    expect(changeTimer(flow, 'focus', 40000, cfg).autoPaused).toBeUndefined();
    expect(advanceTimer(flow, 0, cfg, 90000).next.autoPaused).toBeUndefined();
  });

  it('自由心流在满四小时后自动暂停再恢复会直接标记完成以便结算', () => {
    const cfg = { ...DEFAULT_TIMER_DURATIONS };
    const capped = {
      ...freshFlow(),
      elapsedMs: MAX_SESSION_SECONDS * 1000,
      activeSince: undefined,
      endsAt: 0,
      autoPaused: 'offTarget' as const,
    };
    const done = autoResumeTimer(capped, 900000, cfg);
    expect(done.autoPaused).toBeUndefined();
    expect(done.finished).toBe(true);
    expect(timerDue(done, 900000)).toBe(true);
    const advanced = advanceTimer(done, 0, cfg, 900000);
    expect(advanced.focusSeconds).toBe(MAX_SESSION_SECONDS);
    expect(advanced.next.mode).toBe('short');
  });

  it('按时结束自动暂停冻结累计且截止时刻不变，到点后仍按时完结', () => {
    const cfg = { ...DEFAULT_TIMER_DURATIONS };
    const deadlineAt = 100000;
    const running = changeTimer(deadlineTimer(deadlineAt, 1000), 'start', 1000, cfg);
    expect(autoPauseTimer(running, 'device', deadlineAt, cfg)).toBe(running);
    const held = autoPauseTimer(running, 'device', 11000, cfg);
    expect(held).toMatchObject({ autoPaused: 'device', elapsedMs: 10000, activeSince: undefined, endsAt: 0 });
    expect(elapsedFocusMs(held, 60000)).toBe(10000);
    expect(secondsLeft(held, 60000)).toBe(40);
    expect(timerDue(held, deadlineAt)).toBe(true);
    const dueResumed = autoResumeTimer(held, deadlineAt, cfg);
    expect(dueResumed).toMatchObject({ autoPaused: undefined, elapsedMs: 10000, activeSince: undefined, endsAt: 0 });
    expect(timerDue(dueResumed, deadlineAt)).toBe(true);

    const resumed = autoResumeTimer(held, 50000, cfg);
    expect(resumed).toMatchObject({ activeSince: 50000, endsAt: deadlineAt, elapsedMs: 10000 });
    expect(elapsedFocusMs(resumed, 60000)).toBe(20000);
    expect(timerDue(resumed, deadlineAt)).toBe(true);
  });

  it('手动暂停和无进度计时不受自动暂停或恢复影响，模式切换清除标记', () => {
    const cfg = { ...DEFAULT_TIMER_DURATIONS };
    const running = changeTimer(freshTimer('focus', cfg), 'start', 1000, cfg);
    const manual = changeTimer(running, 'pause', 6000, cfg);
    expect(autoPauseTimer(manual, 'offTarget', 7000, cfg)).toBe(manual);
    expect(autoResumeTimer(manual, 7000, cfg)).toBe(manual);
    expect(autoResumeTimer(running, 7000, cfg)).toBe(running);

    const idle = freshTimer('focus', cfg);
    const idleFlow = freshFlow();
    expect(autoPauseTimer(idle, 'offTarget', 7000, cfg)).toBe(idle);
    expect(autoPauseTimer(idleFlow, 'offTarget', 7000, cfg)).toBe(idleFlow);

    const manualFlow = changeTimer(changeTimer(freshFlow(), 'start', 1000, cfg), 'pause', 5000, cfg);
    expect(autoPauseTimer(manualFlow, 'offTarget', 6000, cfg)).toBe(manualFlow);
    expect(autoResumeTimer(manualFlow, 6000, cfg)).toBe(manualFlow);

    const restFlow = { ...freshTimer('short', { ...cfg, short: 4 }), kind: 'flow' as const };
    const restFlowHeld = autoPauseTimer(changeTimer(restFlow, 'start', 1000, cfg), 'offTarget', 4000, cfg);
    expect(changeTimer(restFlowHeld, 'reset', 5000, cfg)).toEqual(restFlow);
    expect(changeTimer(restFlowHeld, 'start', 5000, cfg)).toBe(restFlowHeld);

    const pomoHeld = autoPauseTimer(running, 'offTarget', 5000, cfg);
    expect(changeTimer(pomoHeld, 'short', 6000, cfg)).toEqual(freshTimer('short', cfg));
    expect(changeTimer(pomoHeld, 'flow', 6000, cfg)).toEqual(freshFlow());
    expect(changeTimer(pomoHeld, 'reset', 6000, cfg)).toEqual(freshTimer('focus', cfg));
    expect(changeTimer(pomoHeld, 'finish', 6000, cfg).autoPaused).toBeUndefined();

    const deadlineHeld = autoPauseTimer(
      changeTimer(deadlineTimer(100000, 1000), 'start', 1000, cfg), 'device', 11000, cfg,
    );
    expect(changeTimer(deadlineHeld, 'reset', 12000, cfg)).toEqual(deadlineTimer(100000, 12000, false));

    const baseLauncherState = { status: '守护中', tone: 'normal', timer: freshTimer('focus'),
      tasks: 1, focus: 0, night: false, local: true, remaining: 5, modal: false } as const;
    expect(launcherSummary({ ...baseLauncherState, timer: { ...freshTimer('focus'), autoPaused: 'offTarget' } })?.timer.autoPaused).toBe('offTarget');
    expect(launcherSummary({ ...baseLauncherState, timer: { ...freshTimer('focus'), autoPaused: 'bad' as never } })?.timer.autoPaused).toBeUndefined();
  });
});

it('悬浮球传递全部计时方式和结束时间微调', () => {
  expect(launcherControls).toEqual(expect.arrayContaining(['pomodoro','flow','deadline','short','long','earlier','later']));
});
