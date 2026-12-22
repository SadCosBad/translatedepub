// Minimal background script. All long-running work happens in the Manager page
// (src/manager/manager.html), which stays alive while it is open and does not
// get suspended like an MV3 service worker would during long rate-limit waits.
const api = globalThis.browser ?? globalThis.chrome;

api.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    api.tabs.create({ url: api.runtime.getURL('src/manager/manager.html#settings') });
  }
});
