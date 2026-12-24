import { preferences } from './tourFrame';

export type ZenLayerId = 'timer' | 'goals';

export interface ZenLayers {
  timer: boolean;
  goals: boolean;
}

export const ZEN_LAYERS_KEY = 'vigil-zen-layers-v1';

export const ZEN_LAYER_META: ReadonlyArray<{ id: ZenLayerId; label: string; detail: string }> = [
  { id: 'timer', label: '倒计时与进度', detail: '计时数字、模式切换、节律提示与进度条' },
  { id: 'goals', label: '本轮目标', detail: '本轮目标清单与自由专注入口' },
];

// Default clean view keeps the countdown; the user's own choice is remembered afterwards.
export const DEFAULT_ZEN_LAYERS: ZenLayers = { timer: true, goals: false };

export const ZEN_CHROME_IDLE_MS = 3200;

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
