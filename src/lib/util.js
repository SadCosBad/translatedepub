export const api = globalThis.browser ?? globalThis.chrome;

export const LANGUAGES = [
  ['none', '— No translation (keep original) —'],
  ['en', 'English'], ['es', 'Spanish'], ['fr', 'French'], ['de', 'German'],
  ['pt', 'Portuguese'], ['pt-BR', 'Portuguese (Brazil)'], ['it', 'Italian'],
  ['nl', 'Dutch'], ['pl', 'Polish'], ['ru', 'Russian'], ['uk', 'Ukrainian'],
  ['tr', 'Turkish'], ['ar', 'Arabic'], ['fa', 'Persian'], ['hi', 'Hindi'],
  ['bn', 'Bengali'], ['id', 'Indonesian'], ['ms', 'Malay'], ['vi', 'Vietnamese'],
  ['th', 'Thai'], ['fil', 'Filipino'], ['ja', 'Japanese'], ['ko', 'Korean'],
  ['zh-Hans', 'Chinese (Simplified)'], ['zh-Hant', 'Chinese (Traditional)'],
  ['sv', 'Swedish'], ['no', 'Norwegian'], ['da', 'Danish'], ['fi', 'Finnish'],
  ['cs', 'Czech'], ['el', 'Greek'], ['he', 'Hebrew'], ['hu', 'Hungarian'],
  ['ro', 'Romanian'], ['custom', 'Other (type below)…'],
];

// Free-tier text models listed on the Gemini pricing page (Dec 2026). The user
// can also load the live list for their key from the Settings page.
export const DEFAULT_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.6-flash',
  'gemini-3.8-flash',
  'gemini-3.1-flash-lite',
  'gemini-3-flash-preview',
];

export const DEFAULT_SETTINGS = {
  settingsVersion: 3,
  apiKey: '',
  model: 'gemini-3.5-flash-lite',
  fallbackModels: ['gemini-3.1-flash-lite', 'gemini-3.6-flash'],
  targetLang: 'en',
  customLang: '',
  rpm: 10,
  concurrency: 4,
  chunkChars: 8000,
  thinking: 'minimal',
  bilingual: false,
  extraInstructions: '',
  fetchDelayMs: 800,
  fetchMode: 'fetch',
  autoGlossary: true,
};

const SETTINGS_VERSION = 3;

export async function getSettings() {
  const stored = await api.storage.local.get('settings');
  const s = { ...DEFAULT_SETTINGS, ...(stored.settings || {}) };
  const version = stored.settings ? stored.settings.settingsVersion || 1 : SETTINGS_VERSION;
  if (version < SETTINGS_VERSION) {
    // v2: faster defaults (minimal thinking, bigger requests, adaptive parallelism).
    if (version < 2) {
      if (s.thinking === 'low') s.thinking = 'minimal';
      if (Number(s.chunkChars) === 6000) s.chunkChars = 8000;
      if (Number(s.concurrency) <= 2) s.concurrency = 4;
    }
    // v3: smaller requests; Gemini skipped or repeated lines in very long ones.
    if (Number(s.chunkChars) === 12000) s.chunkChars = 8000;
    s.settingsVersion = SETTINGS_VERSION;
    await api.storage.local.set({ settings: s });
  }
  return s;
}

export async function saveSettings(patch) {
  const cur = await getSettings();
  const next = { ...cur, ...patch };
  await api.storage.local.set({ settings: next });
  return next;
}

export function langName(code, custom) {
  if (code === 'custom') return custom || 'English';
  const hit = LANGUAGES.find(([c]) => c === code);
  return hit ? hit[1] : code;
}

export function langCode(code, custom) {
  if (code === 'custom') {
    // Best effort: if the user typed a BCP-47 tag use it, otherwise "und".
    return /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test((custom || '').trim()) ? custom.trim() : 'und';
  }
  return code;
}

export const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
  const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); };
  signal?.addEventListener('abort', onAbort, { once: true });
});

export function escapeXml(s) {
  return String(s ?? '')
    // strip characters that are illegal in XML 1.0
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

export function sanitizeFilename(s) {
  return String(s || 'book').replace(/[\\/:*?"<>|\u0000-\u001F]+/g, ' ').replace(/\s+/g, ' ').replace(/^[\s.]+|[\s.]+$/g, '').slice(0, 120) || 'book';
}

export function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export function fmtDuration(ms) {
  if (!isFinite(ms) || ms < 0) return '—';
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${sec}s`;
  return `${sec}s`;
}
