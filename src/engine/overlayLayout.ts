// Reserve the Windows caption band outside the visible content. Both Electron
// bounds and CSS positions use device-independent pixels.
export const captionInset = 24;
// Leave room for the halo above the ball and a wrapped status below it.
export const ballSize = { width: 96, height: 112 };

type Bounds = { x: number; y: number; width: number; height: number };

export function windowBounds(content: Bounds) {
  return { ...content, y: content.y - captionInset, height: content.height + captionInset };
}

export function contentBounds(window: Bounds) {
  return { ...window, y: window.y + captionInset, height: window.height - captionInset };
}
