export const extensionPages = [
  { id: 'chrome', name: 'Chrome', url: 'chrome://extensions/', store: 'https://chromewebstore.google.com/category/extensions' },
  { id: 'edge', name: 'Edge', url: 'edge://extensions/', store: 'https://microsoftedge.microsoft.com/addons/' },
  { id: 'firefox', name: 'Firefox', url: 'about:addons', store: 'https://addons.mozilla.org/firefox/addon/f66c8835570e48b1aee4/' },
] as const;

export type ExtensionBrowser = typeof extensionPages[number]['id'];
