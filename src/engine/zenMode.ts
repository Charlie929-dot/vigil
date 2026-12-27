import { preferences } from './tourFrame';

export type ZenLayerId = 'timer' | 'goals';

export interface ZenLayers {
  timer: boolean;
  goals: boolean;
}

export const ZEN_LAYERS_KEY = 'vigil-zen-layers-v1';
export const ZEN_PREFS_KEY = 'vigil-zen-prefs-v1';

export const ZEN_LAYER_META: ReadonlyArray<{ id: ZenLayerId; label: string; detail: string }> = [
  { id: 'timer', label: '倒计时与进度', detail: '计时数字、模式切换、节律提示与进度条' },
  { id: 'goals', label: '本轮目标', detail: '本轮目标清单与自由专注入口' },
];

// Default clean view keeps the countdown; the user's own choice is remembered afterwards.
export const DEFAULT_ZEN_LAYERS: ZenLayers = { timer: true, goals: false };

export const ZEN_CHROME_IDLE_MS = 3200;

// Hold duration required to unlock a locked fullscreen session (prevents accidental exit while never trapping).
export const ZEN_UNLOCK_HOLD_MS = 1800;

// Show a gentle countdown pill during the last N seconds before auto-entering fullscreen sleep.
export const ZEN_AUTO_ENTER_WARNING_SEC = 10;

export const ZEN_AUTO_ENTER_DELAYS: ReadonlyArray<{ seconds: number; label: string }> = [
  { seconds: 60, label: '1 分钟' },
  { seconds: 180, label: '3 分钟' },
  { seconds: 300, label: '5 分钟' },
  { seconds: 600, label: '10 分钟' },
  { seconds: 900, label: '15 分钟' },
];

export const ZEN_AUTO_ENTER_MIN_SEC = 10;
export const ZEN_AUTO_ENTER_MAX_SEC = 3600;

export interface ZenPreferences {
  /** Silence in-app reminders, OS notifications, toasts, and app-change popups while in fullscreen focus. */
  dnd: boolean;
  /** Engage fullscreen lock automatically when entering fullscreen focus manually. */
  lockOnEnter: boolean;
  /** Auto-enter fullscreen focus after starting focus and staying idle (focus sleep). */
  autoEnter: boolean;
  /** Idle seconds during active focus before auto-entering fullscreen focus. */
  autoEnterDelaySec: number;
  /** Enter pure wallpaper mode automatically on auto-enter sleep. */
  autoEnterPure: boolean;
  /** Also engage fullscreen lock on auto-enter sleep (opt-in). */
  autoEnterLock: boolean;
}

export const DEFAULT_ZEN_PREFERENCES: ZenPreferences = {
  dnd: true,
  lockOnEnter: false,
  autoEnter: true,
  autoEnterDelaySec: 180,
  autoEnterPure: true,
  autoEnterLock: false,
};

function clampAutoDelay(value: unknown): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return DEFAULT_ZEN_PREFERENCES.autoEnterDelaySec;
  return Math.max(ZEN_AUTO_ENTER_MIN_SEC, Math.min(ZEN_AUTO_ENTER_MAX_SEC, n));
}

export function parseZenPreferences(raw: string | null): ZenPreferences {
  if (!raw) return { ...DEFAULT_ZEN_PREFERENCES };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_ZEN_PREFERENCES };
    }
    const r = parsed as Record<string, unknown>;
    return {
      dnd: typeof r.dnd === 'boolean' ? r.dnd : DEFAULT_ZEN_PREFERENCES.dnd,
      lockOnEnter: typeof r.lockOnEnter === 'boolean' ? r.lockOnEnter : DEFAULT_ZEN_PREFERENCES.lockOnEnter,
      autoEnter: typeof r.autoEnter === 'boolean' ? r.autoEnter : DEFAULT_ZEN_PREFERENCES.autoEnter,
      autoEnterDelaySec: r.autoEnterDelaySec !== undefined ? clampAutoDelay(r.autoEnterDelaySec) : DEFAULT_ZEN_PREFERENCES.autoEnterDelaySec,
      autoEnterPure: typeof r.autoEnterPure === 'boolean' ? r.autoEnterPure : DEFAULT_ZEN_PREFERENCES.autoEnterPure,
      autoEnterLock: typeof r.autoEnterLock === 'boolean' ? r.autoEnterLock : DEFAULT_ZEN_PREFERENCES.autoEnterLock,
    };
  } catch {
    return { ...DEFAULT_ZEN_PREFERENCES };
  }
}

export function serializeZenPreferences(prefs: ZenPreferences): string {
  return JSON.stringify({
    dnd: Boolean(prefs.dnd),
    lockOnEnter: Boolean(prefs.lockOnEnter),
    autoEnter: Boolean(prefs.autoEnter),
    autoEnterDelaySec: clampAutoDelay(prefs.autoEnterDelaySec),
    autoEnterPure: Boolean(prefs.autoEnterPure),
    autoEnterLock: Boolean(prefs.autoEnterLock),
  });
}

export function loadZenPreferences(): ZenPreferences {
  try {
    return parseZenPreferences(preferences.getItem(ZEN_PREFS_KEY));
  } catch {
    return { ...DEFAULT_ZEN_PREFERENCES };
  }
}

export function saveZenPreferences(prefs: ZenPreferences): ZenPreferences {
  const clean = parseZenPreferences(serializeZenPreferences(prefs));
  try {
    preferences.setItem(ZEN_PREFS_KEY, serializeZenPreferences(clean));
  } catch {
    // Keep the in-memory choice for this session when storage is unavailable.
  }
  return clean;
}

export function formatAutoEnterDelay(seconds: number): string {
  const clamped = clampAutoDelay(seconds);
  if (clamped < 60) return `${clamped} 秒`;
  const mins = Math.floor(clamped / 60);
  const rem = clamped % 60;
  return rem === 0 ? `${mins} 分钟` : `${mins} 分 ${rem} 秒`;
}

export function shouldAutoEnterZen(state: {
  autoEnter: boolean;
  focusing: boolean;
  zenOpen: boolean;
  blocked: boolean;
}): boolean {
  return state.autoEnter && state.focusing && !state.zenOpen && !state.blocked;
}

export function parseZenLayers(raw: string | null): ZenLayers {
  if (!raw) return { ...DEFAULT_ZEN_LAYERS };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_ZEN_LAYERS };
    }
    const record = parsed as Record<string, unknown>;
    return {
      timer: typeof record.timer === 'boolean' ? record.timer : DEFAULT_ZEN_LAYERS.timer,
      goals: typeof record.goals === 'boolean' ? record.goals : DEFAULT_ZEN_LAYERS.goals,
    };
  } catch {
    return { ...DEFAULT_ZEN_LAYERS };
  }
}

export function serializeZenLayers(layers: ZenLayers): string {
  return JSON.stringify({ timer: Boolean(layers.timer), goals: Boolean(layers.goals) });
}

export function loadZenLayers(): ZenLayers {
  try {
    return parseZenLayers(preferences.getItem(ZEN_LAYERS_KEY));
  } catch {
    return { ...DEFAULT_ZEN_LAYERS };
  }
}

export function saveZenLayers(layers: ZenLayers): void {
  try {
    preferences.setItem(ZEN_LAYERS_KEY, serializeZenLayers(layers));
  } catch {
    // Keep the in-memory choice for this session when storage is unavailable.
  }
}

export function zenPartVisible(
  part: ZenLayerId,
  pure: boolean,
  chromeVisible: boolean,
  layers: ZenLayers,
): boolean {
  if (!pure || chromeVisible) return true;
  return layers[part];
}

export function zenStageStateClass(
  isZen: boolean,
  pure: boolean,
  chromeVisible: boolean,
  layers: ZenLayers,
): string {
  const classes: string[] = [];
  if (isZen && pure) {
    classes.push('is-pure');
    if (!chromeVisible) classes.push('is-pure-chrome-hidden');
    if (!layers.timer) classes.push('is-layer-timer-off');
    if (!layers.goals) classes.push('is-layer-goals-off');
  }
  return classes.join(' ');
}
