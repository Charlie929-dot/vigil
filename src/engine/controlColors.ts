export function controlColors(el: Element): Record<string, string> {
  const computed = getComputedStyle(el);
  const canvas = document.createElement('canvas').getContext('2d');
  if (!canvas) return {};
  const sphere = el.matches('.desktop-launcher') && el.querySelector('.sphere');
  const eye = sphere && sphere.querySelector('.eyes i');
  const tag = sphere && el.closest('.launcher-surface')?.querySelector('.desktop-launcher-tag');
  // Idle artwork has no single fill. Use its paired status surface instead of transparent black.
  const background = tag ? getComputedStyle(tag).backgroundColor : computed.backgroundColor;
  const ink = eye ? getComputedStyle(eye).backgroundColor : computed.color;
  const edge = sphere ? getComputedStyle(sphere, '::after').borderTopColor : computed.borderTopColor;
  const hex = (value: string) => {
    canvas.clearRect(0, 0, 1, 1);
    canvas.fillStyle = value;
    canvas.fillRect(0, 0, 1, 1);
    const rgb = canvas.getImageData(0, 0, 1, 1).data;
    return '#' + Array.from(rgb.slice(0, 3), c => c.toString(16).padStart(2, '0')).join('');
  };
  return { color: hex(ink), 'background-color': hex(background), 'border-color': hex(edge) };
}
