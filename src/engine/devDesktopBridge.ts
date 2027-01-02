/// <reference types="vite/client" />
import { inTour, tourId } from './tourFrame';
import type { GoalState } from './goals';
import type { DesktopNavigation } from '../types';
import type { LauncherControl, LauncherState } from './launcher';
import type { AppChangeEvent, OrbTransitionEvent } from '../types';

export interface DevStageState {
  minimized: boolean;
  ballPos: { x: number; y: number };
  launcherState: LauncherState | null;
}

type OrbTransitionListener = (evt: OrbTransitionEvent) => void;
type OrbControlListener = (action: LauncherControl) => void;
type PreviewNavigation = DesktopNavigation & { pickedLauncherArea?: import('./themeOptions').LauncherArea; explore?: boolean | 'extension' | 'appGroups'; simulateUpdate?: boolean; simulateUpdateRestart?: boolean };
type NavigateListener = (nav: PreviewNavigation) => void;
type AppChangesListener = (events: AppChangeEvent[]) => void;
type StateListener = (state: LauncherState | null) => void;
type MinimizeListener = (reason?: 'background') => void;

export type DevTaskInput = string | {
  id?: string;
  name: string;
  done?: boolean;
  note?: string;
  ordered?: boolean;
  backlog?: boolean;
  plannedDay?: string;
  plan?: number;
  planEnd?: number;
  remind?: number[];
  repeat?: 'daily' | 'weekly';
  treeMode?: 'goal' | 'task';
  deadline?: string;
  targetUnits?: number;
  progress?: Array<{ units: number; note?: string; daysAgo?: number }>;
  children?: DevTaskInput[];
  expectedApps?: string[];
  expectedDomains?: string[];
};
export type DevCommand =
  | { type: 'inject-due-task'; multiple?: boolean; done?: (undo: () => Promise<void>) => void; fail?: (error: unknown) => void }
  | { type: 'emergency-decision'; decision: 'receive' | 'approve' | 'deny' | 'timeout' }
  | { type: 'browser-missing'; missing: boolean }
  | { type: 'preview-update'; restart: boolean; remember: (restore: () => void) => void }
  | { type: 'preview-timer'; action: 'start' | 'pause' }
  | { type: 'advance-timer' }
  | { type: 'assistant-tools' }
  | { type: 'feedback'; message: string }
  | { type: 'theme'; theme: 'day' | 'night' }
  | { type: 'enter-app' }
  | { type: 'reset-fresh' }
  | { type: 'toast'; tone: 'emerald' | 'amber' | 'crimson' | 'slate'; title: string; detail?: string };
type CommandListener = (command: DevCommand) => void;

class DevDesktopBridge {
  private transitionListeners = new Set<OrbTransitionListener>();
  private controlListeners = new Set<OrbControlListener>();
  private navigateListeners = new Set<NavigateListener>();
  private stateListeners = new Set<StateListener>();
  private minimizeListeners = new Set<MinimizeListener>();
  private demoRoundListeners = new Set<() => void>();
  private appChangesListeners = new Set<AppChangesListener>();
  private commandListeners = new Set<CommandListener>();
  public latestState: LauncherState | null = null;
  public latestAppChanges: AppChangeEvent[] = [];

  setOrbState(state: LauncherState | null): void {
    this.latestState = state;
    for (const fn of this.stateListeners) fn(state);
  }

  onOrbState(fn: StateListener): () => void {
    this.stateListeners.add(fn);
    fn(this.latestState);
    return () => this.stateListeners.delete(fn);
  }

  requestMinimize(reason?: 'background'): void {
    for (const fn of this.minimizeListeners) fn(reason);
  }

  onMinimizeRequest(fn: MinimizeListener): () => void {
    this.minimizeListeners.add(fn);
    return () => this.minimizeListeners.delete(fn);
  }

  emitTransition(evt: OrbTransitionEvent): void {
    for (const fn of this.transitionListeners) fn(evt);
  }

  onOrbTransition(fn: OrbTransitionListener): () => void {
    this.transitionListeners.add(fn);
    return () => this.transitionListeners.delete(fn);
  }

  emitControl(action: LauncherControl): void {
    for (const fn of this.controlListeners) fn(action);
  }

  onOrbControl(fn: OrbControlListener): () => void {
    this.controlListeners.add(fn);
    return () => this.controlListeners.delete(fn);
  }

  emitNavigate(nav: PreviewNavigation): void {
    for (const fn of this.navigateListeners) fn(nav);
  }

  onNavigate(fn: NavigateListener): () => void {
    this.navigateListeners.add(fn);
    return () => this.navigateListeners.delete(fn);
  }

  emitAppChanges(events: AppChangeEvent[]): void {
    this.latestAppChanges = events;
    for (const fn of this.appChangesListeners) fn(events);
  }

  onAppChanges(fn: AppChangesListener): () => void {
    this.appChangesListeners.add(fn);
    if (this.latestAppChanges.length > 0) fn(this.latestAppChanges);
    return () => this.appChangesListeners.delete(fn);
  }

  emitDemoRound(): void {
    for (const fn of this.demoRoundListeners) fn();
  }

  onDemoRound(fn: () => void): () => void {
    this.demoRoundListeners.add(fn);
    return () => this.demoRoundListeners.delete(fn);
  }

  private goalEdit?: (edit: (state: GoalState) => void) => Promise<void>;

  bindGoalEdit(edit: NonNullable<typeof this.goalEdit>) {
    this.goalEdit = edit;
    return () => { if (this.goalEdit === edit) this.goalEdit = undefined; };
  }

  async editGoal(edit: (state: GoalState) => void) {
    if (!this.goalEdit) throw Error('目标列表尚未就绪');
    await this.goalEdit(edit);
  }

  private goalWriter?: (tasks: DevTaskInput[], append: boolean) => Promise<() => Promise<void>>;

  bindGoalWriter(writer: NonNullable<typeof this.goalWriter>) {
    this.goalWriter = writer;
    return () => { if (this.goalWriter === writer) this.goalWriter = undefined; };
  }

  async writeGoals(tasks: DevTaskInput[], append = false) {
    if (!this.goalWriter) throw Error('目标列表尚未就绪，请稍后重试');
    return this.goalWriter(tasks, append);
  }

  emitCommand(command: DevCommand): void {
    for (const fn of this.commandListeners) fn(command);
  }

  onCommand(fn: CommandListener): () => void {
    this.commandListeners.add(fn);
    return () => this.commandListeners.delete(fn);
  }
}

export const devDesktopBridge =
  (inTour
    ? tourId === 'zen' || tourId === 'updates' || tourId === 'thoughts'
    : import.meta.env.DEV && typeof window !== 'undefined' && !window.vigilDesktop)
    ? new DevDesktopBridge()
    : null;

export function hasMinimizeAction(): boolean {
  return Boolean((typeof window !== 'undefined' && window.vigilDesktop) || devDesktopBridge);
}

export function triggerMinimizeAction(reason?: 'background'): void {
  if (typeof window !== 'undefined' && window.vigilDesktop) {
    void window.vigilDesktop.minimizeOrb(reason);
    return;
  }
  devDesktopBridge?.requestMinimize(reason);
}
