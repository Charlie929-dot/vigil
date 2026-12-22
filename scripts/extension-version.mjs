export function extensionVersion(value) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,4})(\.(0|[1-9]\d{0,4})){2}$/.test(value)
      || value === '0.0.0' || value.split('.').some(n => Number(n) > 65535)) {
    throw new Error('Invalid extension/manifest.json version. Use three numbers from 0 to 65535.');
  }
  return value;
}

export function publicationPlan(current, previous, changed) {
  const next = extensionVersion(current);
  if (!previous) return 'first';
  const old = extensionVersion(previous);
  if (next === old) {
    if (changed) throw new Error('Extension changed. Increment extension/manifest.json before publishing.');
    return 'skip';
  }
  const parts = old.split('.').map(Number);
  const delta = next.split('.').map((n, i) => Number(n) - parts[i]).find(n => n !== 0);
  if (delta < 0) throw new Error('Refusing to publish an older extension version.');
  return 'update';
}
