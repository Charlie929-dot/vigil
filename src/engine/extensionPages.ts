export const extensionPages = [
  { id: 'chrome', name: 'Chrome', url: 'chrome://extensions/', store: 'https://chromewebstore.google.com/category/extensions' },
  { id: 'edge', name: 'Edge', url: 'edge://extensions/', store: 'https://microsoftedge.microsoft.com/addons/' },
  { id: 'firefox', name: 'Firefox', url: 'about:addons', store: 'https://addons.mozilla.org/firefox/extensions/' },
] as const;

export type ExtensionBrowser = typeof extensionPages[number]['id'];
