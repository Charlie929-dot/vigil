// Elements that must keep mouse input inside the transparent VIGIL window.
// Anything else on the bare home surface passes clicks through to the app behind it.
export const orbInteractiveSelector = [
  'button',
  '.orbit-tools',
  '.orbit-brand',
  '.health-popover',
  '.workspace',
  '.onboarding-card',
  '.emergency-strip',
  '.tour-card',
  '.plan-reminder',
  '.app-change-banner',
  '.verdict-pill',
  '.tour-clipboard',
  '[role="dialog"]',
].join(', ');

export function orbPassThrough(
  target: { closest(selector: string): unknown } | null,
  modalOpen: () => boolean,
): boolean {
  // Only bare desktop space needs a document-wide overlay check on mousemove.
  return !!target && !target.closest(orbInteractiveSelector) && !modalOpen();
}
