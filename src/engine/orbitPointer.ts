// Elements that must keep mouse input inside the transparent VIGIL window.
// Anything else on the bare home surface passes clicks through to the app behind it.
export const orbInteractiveSelector = [
  'button',
  '.orbit-brand',
  '.health-popover',
  '.workspace',
  '.onboarding-card',
  '.emergency-strip',
  '.tour-card',
  '.plan-reminder',
  '.app-change-banner',
  '.update-banner',
  '.verdict-pill',
  '.tour-clipboard',
  '[role="dialog"]',
].join(', ');

export function orbPassThrough(
  target: { closest(selector: string): unknown } | null,
  modalOpen: boolean,
): boolean {
  if (modalOpen || !target) return false;
  return !target.closest(orbInteractiveSelector);
}
