import { api, getSettings } from '../lib/util.js';

const managerUrl = (q) => api.runtime.getURL(`src/manager/manager.html${q}`);
const open = async (q) => { await api.tabs.create({ url: managerUrl(q) }); window.close(); };

const [tab] = await api.tabs.query({ active: true, currentWindow: true });
document.getElementById('url').textContent = tab?.url || '';
const usable = tab && /^https?:/.test(tab.url || '');
for (const mode of ['toc', 'follow', 'single']) {
  const b = document.getElementById(mode);
  b.disabled = !usable;
  b.onclick = () => open(`?tab=${tab.id}&mode=${mode}&url=${encodeURIComponent(tab.url)}`);
}
if (!usable) {
  const w = document.getElementById('warn');
  w.hidden = false;
  w.textContent = 'Open a web page (http/https) to make a book from it.';
}
document.getElementById('jobs').onclick = (e) => { e.preventDefault(); open(''); };
document.getElementById('settings').onclick = (e) => { e.preventDefault(); open('#settings'); };

const s = await getSettings();
if (!s.apiKey && s.targetLang !== 'none') {
  const w = document.getElementById('warn');
  w.hidden = false;
  const a = document.createElement('a');
  a.href = '#';
  a.id = 'setkey';
  a.textContent = 'Add one in Settings';
  w.replaceChildren('No Gemini API key yet. ', a, ' to enable translation.');
  document.getElementById('setkey').onclick = (e) => { e.preventDefault(); open('#settings'); };
}
