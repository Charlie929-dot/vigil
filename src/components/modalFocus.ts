// React 19 callback ref. Keep Tab in the topmost overlay and restore its opener.
export function modalFocus(root: HTMLDivElement | null) {
  if (!root) return;
  const opener = document.activeElement;
  const visible = (el: HTMLElement) =>
    el.tabIndex >= 0 && !el.matches(':disabled') && el.getClientRects().length > 0;
  const controls = () => Array.from(root.querySelectorAll<HTMLElement>(
    'button, input, textarea, select, summary, a[href], [tabindex]',
  )).filter(visible);
  const preferred = root.querySelector<HTMLElement>('[data-autofocus], [autofocus]');
  const field = Array.from(root.querySelectorAll<HTMLElement>(
    'input:not([type="hidden"]), textarea, select',
  )).find(visible);
  (preferred ?? field ?? controls()[0])?.focus({ preventScroll: true });
  function trap(e: KeyboardEvent) {
    if (e.key !== 'Tab') return;
    const openDialog = document.querySelector('dialog[open]');
    if (openDialog && !(typeof openDialog.contains === 'function' && openDialog.contains(root))) return;
    const dialogs = document.querySelectorAll('[aria-modal=true]');
    if (dialogs[dialogs.length - 1] !== root) return;
    const items = controls();
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (index < 0 || (e.shiftKey ? index === 0 : index === items.length - 1)) {
      e.preventDefault();
      items[e.shiftKey ? items.length - 1 : 0]?.focus();
    }
  }
  document.addEventListener('keydown', trap);
  return () => {
    document.removeEventListener('keydown', trap);
    if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
  };
}
