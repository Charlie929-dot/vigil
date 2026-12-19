import { ipcRenderer } from 'electron';

// Keep the launcher isolated from the desktop client's privileged API.
let press: { id: number; x: number; y: number; moved: boolean } | undefined;
window.addEventListener('pointerdown', event => {
  if (event.button !== 0 || !event.isPrimary) return;
  const button = document.querySelector('button');
  if (!button) return;
  button.setPointerCapture(event.pointerId);
  press = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
  ipcRenderer.send('launcher:gesture', 'start');
});
window.addEventListener('pointermove', event => {
  if (!press || press.id !== event.pointerId) return;
  if (Math.hypot(event.clientX - press.x, event.clientY - press.y) >= 4) press.moved = true;
  if (press.moved) ipcRenderer.send('launcher:gesture', 'move');
});
window.addEventListener('pointerup', event => {
  if (!press || press.id !== event.pointerId) return;
  if (!press.moved) ipcRenderer.send('launcher:gesture', 'open');
  press = undefined;
});
window.addEventListener('pointercancel', () => { press = undefined; });

// Only a finite visual status crosses into the isolated launcher partition.
ipcRenderer.on('launcher:tone', (_event, tone: string) => {
  document.documentElement.dataset.tone = tone;
});
