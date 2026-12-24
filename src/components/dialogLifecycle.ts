// Native <dialog> methods are not idempotent: calling showModal() on an open
// dialog throws InvalidStateError (for example under React StrictMode double
// effects). Route every open/close through these guards.
export function showDialog(
  el: HTMLDialogElement | null | undefined,
  mode: 'modal' | 'show' = 'modal',
): boolean {
  if (!el || el.open) return false;
  if (mode === 'show') el.show();
  else el.showModal();
  return true;
}

export function closeDialog(el: HTMLDialogElement | null | undefined): boolean {
  if (!el || !el.open) return false;
  el.close();
  return true;
}
