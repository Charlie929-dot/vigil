export type TourLiveEffect = 'goals-demo' | 'focus-expect-demo' | 'breath-overlay' | 'orbit-palette';

// Fixed seed goal id so the isolated tour snapshot can carry a matching simulated credential.
export const TOUR_FOCUS_EXPECT_GOAL_ID = 'tour-focus-expect-goal';

type Listener = (effect: TourLiveEffect | null) => void;

let currentEffect: TourLiveEffect | null = null;
const listeners = new Set<Listener>();

export const tourLive = {
  get(): TourLiveEffect | null {
    return currentEffect;
  },
  set(next: TourLiveEffect | null) {
    if (currentEffect === next) return;
    currentEffect = next;
    for (const listener of listeners) {
      listener(currentEffect);
    }
  },
  subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};
