export interface DragLift {
  el: HTMLElement;
  left: number;
  top: number;
  sources: HTMLElement[];
}

const CLONE_ATTRS = [
  'data-app-chip',
  'data-drop-app',
  'data-drop-app-zone',
  'data-drop-before',
  'data-dragging',
  'data-lifted',
  'data-tool',
  'tabindex',
  'title',
  'aria-selected',
  'id',
];
const SCOPED_VARS = [
  '--rule-drag-accent',
  '--rule-focus',
  '--rule-warning',
  '--accent',
  '--accent-ink',
  '--surface',
  '--border',
  '--ink',
  '--ink-secondary',
  '--ink-tertiary',
  '--crimson',
  '--surface-muted',
];

/** Picks the chip itself up: an inert copy keeps the grab point while the original slot stays reserved but invisible. */
export function liftChip(source: HTMLElement, companions: HTMLElement[], count: number): DragLift {
  const rect = source.getBoundingClientRect();
  const el = source.cloneNode(true) as HTMLElement;
  for (const name of CLONE_ATTRS) el.removeAttribute(name);
  for (const node of el.querySelectorAll<HTMLElement>('[id],[tabindex],[data-tool]')) {
    node.removeAttribute('id');
    node.removeAttribute('tabindex');
    node.removeAttribute('data-tool');
  }
  el.classList.add('rule-drag-lift');
  el.setAttribute('aria-hidden', 'true');
  el.inert = true;
  const computed = getComputedStyle(source);
  for (const name of SCOPED_VARS) {
    const value = computed.getPropertyValue(name);
    if (value) el.style.setProperty(name, value);
  }
  el.style.left = `${rect.left}px`;
  el.style.top = `${rect.top}px`;
  el.style.width = `${rect.width}px`;
  el.style.height = `${rect.height}px`;
  if (count > 1) {
    const badge = document.createElement('span');
    badge.className = 'rule-ghost-count';
    badge.textContent = String(count);
    el.append(badge);
  }
  document.body.append(el);
  const sources = [source, ...companions];
  for (const node of sources) node.setAttribute('data-lifted', 'true');
  return { el, left: rect.left, top: rect.top, sources };
}

export function moveLift(lift: DragLift, dx: number, dy: number) {
  lift.el.style.transform = `translate3d(${Math.round(dx)}px, ${Math.round(dy)}px, 0)`;
}

export function markLiftInvalid(lift: DragLift, invalid: boolean) {
  if (invalid) lift.el.setAttribute('data-invalid', 'true');
  else lift.el.removeAttribute('data-invalid');
}

export function dropLift(lift: DragLift) {
  lift.el.remove();
  for (const node of lift.sources) node.removeAttribute('data-lifted');
}
