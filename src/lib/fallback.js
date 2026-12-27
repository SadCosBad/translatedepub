// Backup translator for the odd paragraph Gemini will not translate:
// Chrome's built-in Translator API (desktop Chrome 138+). It runs on the
// user's computer, needs no account or key, and is only used at the very
// end, paragraph by paragraph. Firefox and older Chrome don't have it.
//
// Creating a translator may need to download a language model first, and
// that needs a user click: call createFallback() from the Start/Resume click
// handler. Once the model is on the computer, it also works without a click.

const SOURCE = { Chinese: 'zh', Japanese: 'ja', Korean: 'ko' };

export function fallbackSource(langName) { return SOURCE[langName] || ''; }

export function fallbackTarget(code) {
  const c = String(code || '');
  if (/^zh-Hant/i.test(c)) return 'zh-Hant';
  return c.split('-')[0].toLowerCase();
}

export function fallbackSupported() {
  return typeof globalThis.Translator?.create === 'function';
}

// Resolves to a translator, or null if this browser can't (with the reason logged).
export function createFallback(sourceLanguage, targetLanguage, log = () => {}) {
  if (!fallbackSupported() || !sourceLanguage || !targetLanguage || sourceLanguage === targetLanguage) return Promise.resolve(null);
  let lastPct = -1;
  return globalThis.Translator.create({
    sourceLanguage,
    targetLanguage,
    monitor(m) {
      m.addEventListener?.('downloadprogress', (e) => {
        const pct = Math.round((e.loaded || 0) * 100);
        if (pct >= lastPct + 25 || pct === 100) { lastPct = pct; log(`Downloading Chrome's built-in translator (${sourceLanguage} → ${targetLanguage}): ${pct}%`); }
      });
    },
  }).catch((e) => {
    log(`Chrome's built-in translator is not available (${e.name || e.message}); paragraphs Gemini won't translate stay in the original language.`, 'warn');
    return null;
  });
}

// Put the book's glossary names in first, so the backup translator keeps
// them the same as the rest of the book (longest names first).
export function applyGlossary(text, glossary) {
  let out = String(text);
  const terms = (glossary || []).filter((g) => g.source && g.target && out.includes(g.source))
    .sort((a, b) => b.source.length - a.source.length);
  for (const g of terms) out = out.split(g.source).join(` ${g.target} `);
  return out.replace(/ {2,}/g, ' ').trim();
}

// Translate one paragraph, splitting it at sentence ends if it is over the
// translator's input limit.
export async function fallbackTranslate(tr, text) {
  const fits = async (t) => {
    if (typeof tr.measureInputUsage !== 'function' || !Number.isFinite(tr.inputQuota)) return true;
    return (await tr.measureInputUsage(t)) <= tr.inputQuota;
  };
  if (await fits(text)) return tr.translate(text);
  const parts = text.match(/[^。！？!?.]+[。！？!?.]*["”」』]?/g) || [text];
  const out = [];
  for (const p of parts) out.push(await tr.translate(p));
  return out.join(' ');
}
