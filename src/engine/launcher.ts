import { validPhoto } from './controlPhoto';
import { validLauncherStyle, launcherAreas, palettes, shapes, type LauncherArea, type LauncherLook, type Look } from './themeOptions';
import type { Timer } from './focusTimer';
import { sanitizeLauncherThoughts, type LauncherThought } from './thoughts';

const statuses = ['验签异常', '应急放行中', '服务未连接', '执行器未就绪',
  '用量待同步', '正在审批', '助手待确认', '规则待确认', '等待补充', '待配置守护者', '待确认', '守护中'] as const;
const tones = ['normal', 'focus', 'attention', 'fault', 'partial', 'pending', 'low'] as const;
export const launcherMoods = ['calm', 'happy', 'sleepy', 'focus', 'alert'] as const;
export type LauncherMood = typeof launcherMoods[number];
export const launcherTabs = ['today', 'guardian', 'rules', 'review'] as const;
export const launcherControls = ['start', 'pause', 'reset', 'focus', 'short', 'long', 'finish', 'pomodoro', 'flow', 'deadline', 'earlier', 'later'] as const;
export type LauncherControl = typeof launcherControls[number];
export type LauncherTab = typeof launcherTabs[number];
export function pickedLauncherArea(action: string, fromBall: boolean): LauncherArea | undefined {
  if (fromBall) return action === 'pick:ball' ? 'ball' : undefined;
  if (action === 'pick:panel') return 'panel';
  if (action === 'pick:panelDial') return 'panelDial';
  if (action === 'pick:panelButton') return 'panelButton';
}

export type LauncherState = LauncherLook & {
  picking?: boolean;
  status: typeof statuses[number];
  tone: typeof tones[number];
  timer: Timer;
  night: boolean;
  tasks: number;
  focus: number;
  local: boolean;
  remaining: number | null;
  modal: boolean;
  update?: 'available' | 'ready';
  rounds?: number;
  goalUnread?: boolean;
  mood?: LauncherMood;
  thoughts?: LauncherThought[];
  thoughtsBelow?: boolean;
};

function sanitizeLook(input: Look): Look {
  const look: Look = {};
  if (typeof input.palette === 'string' && Object.hasOwn(palettes, input.palette)) look.palette = input.palette;
  if (typeof input.shape === 'string' && Object.hasOwn(shapes, input.shape)) look.shape = input.shape;
  return look;
}

// Rebuild from an allowlist. Never forward a renderer object, task text or approval data.
export function launcherSummary(input: LauncherState | null): LauncherState | null {
  if (!input || !statuses.includes(input.status) || !tones.includes(input.tone)) return null;
  const timer = input.timer;
  if (!timer || !['focus', 'short', 'long'].includes(timer.mode)) return null;
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0 ? n : 0;
  const summary: LauncherState = {
    status: input.status, tone: input.tone, night: !!input.night,
    tasks: count(input.tasks), focus: count(input.focus), local: !!input.local,
    remaining: input.remaining == null ? null : count(input.remaining), modal: !!input.modal,
    timer: {
      mode: timer.mode,
      seconds: count(timer.seconds),
      endsAt: count(timer.endsAt),
      ...(typeof timer.totalSeconds === 'number' ? { totalSeconds: count(timer.totalSeconds) } : {}),
    },
  };
  if (input.picking === true && !summary.modal) summary.picking = true;
  Object.assign(summary, sanitizeLook(input));
  for (const area of Object.keys(launcherAreas) as LauncherArea[]) {
    const value = input[area];
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const look = sanitizeLook(value);
    if (validLauncherStyle(area, value.custom)) look.custom = { ...value.custom };
    if (validPhoto(value.photo)) look.photo = value.photo;
    if (look.palette || look.shape || look.custom || look.photo) summary[area] = look;
  }
  if (timer.pausedAtStart === true && timer.mode === 'focus' && !timer.kind && !timer.endsAt) {
    summary.timer.pausedAtStart = true;
  }
  if (timer.autoPaused === 'offTarget' || timer.autoPaused === 'device') {
    summary.timer.autoPaused = timer.autoPaused;
  }
  if (timer.kind === 'flow' || timer.kind === 'deadline') {
    summary.timer.kind = timer.kind;
    for (const key of ['activeSince', 'elapsedMs', 'deadlineAt'] as const) {
      if (typeof timer[key] === 'number') summary.timer[key] = count(timer[key]);
    }
  }
  if (input.update === 'available' || input.update === 'ready') summary.update = input.update;
  if (input.goalUnread === true) summary.goalUnread = true;
  if (typeof input.rounds === 'number' && Number.isSafeInteger(input.rounds) && input.rounds >= 0) {
    summary.rounds = Math.min(24, input.rounds);
  }
  if (input.mood && launcherMoods.includes(input.mood)) {
    summary.mood = input.mood;
  }
  if (!summary.modal && Array.isArray(input.thoughts)) {
    const thoughts = sanitizeLauncherThoughts(input.thoughts);
    if (thoughts.length) summary.thoughts = thoughts;
  }
  return summary;
}
