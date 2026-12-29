// Each tour gets its own React tree, module singletons and volatile preferences.
// Never decide whether to use a live client based on a feature name supplied in a URL.
export const inTour = typeof window !== 'undefined' && !!window.parent && window.parent !== window
  && new URLSearchParams(window.location.search).has('tour');
export const tourId = inTour ? new URLSearchParams(window.location.search).get('tour') : null;

const memory = new Map<string, string>();
export const preferences = {
  removeItem(key: string) {
    if (inTour) memory.delete(key);
    else localStorage.removeItem(key);
  },
  getItem(key: string) { return inTour ? memory.get(key) ?? null : localStorage.getItem(key); },
  setItem(key: string, value: string) {
    if (inTour) memory.set(key, value);
    else localStorage.setItem(key, value);
  },
};

export function sendTourCommand(command: string) {
  if (!inTour) return;
  const targetOrigin =
    window.location.origin && window.location.origin !== 'null'
      ? window.location.origin
      : '*';
  window.parent.postMessage({ type: 'vigil-tour', command }, targetOrigin);
}

let clipboard = '';
export function readTourClipboard() { return clipboard; }
export async function copyBrowserText(text: string) {
  if (!inTour) return navigator.clipboard.writeText(text);
  clipboard = text;
  window.dispatchEvent(new Event('tour-copy'));
}
