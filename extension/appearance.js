// Local visual preference only. The existing bridge still controls day/night.
(() => {
  const storage = (globalThis.browser ?? globalThis.chrome)?.storage;
  if (!storage?.local) return;
  const picker = document.getElementById('extension-palette');
  const key = 'vigilPalette';
  function render(value) {
    const palette = ['jade', 'slate', 'clay', 'plum'].includes(value) ? value : 'jade';
    document.documentElement.dataset.palette = palette;
    if (picker) picker.value = palette;
  }
  storage.local.get([key]).then(data => render(data[key])).catch(() => render('jade'));
  storage.onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes[key]) render(changes[key].newValue);
  });
  picker?.addEventListener('change', async () => {
    const status = document.getElementById('palette-status');
    try {
      await storage.local.set({ [key]: picker.value });
      render(picker.value);
      status.textContent = '';
    } catch {
      render(document.documentElement.dataset.palette);
      status.textContent = '主题保存失败，请重试。';
    }
  });
})();
