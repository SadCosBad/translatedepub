// Continue a saved book: work out which chapters on the site come after the
// ones already in the book, and append them to the same job so the title,
// name glossary, language and selectors are reused.
import { getJob, putJob, listChapters, putChapters } from './db.js';

// The same chapter can be linked slightly differently on a later visit.
const urlKey = (u) => String(u).replace(/#.*$/, '').replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '');

const lastNumber = (u) => { const m = u.match(/(\d+)(?!.*\d)/); return m ? Number(m[1]) : 0; };

/**
 * Compare the site's chapter list with the book.
 * @returns list: site chapters in the book's reading order, each with `inBook`;
 *          matched: how many are in the book; nextFrom: 1-based position of the
 *          first chapter after the last one in the book (may be list.length + 1).
 */
export function planContinuation(existing, found, { keepOrder = false } = {}) {
  const order = new Map(existing.map((c, i) => [urlKey(c.url), i]));
  const marked = found.map((c) => ({ url: c.url, title: c.title, inBook: order.has(urlKey(c.url)) }));
  const matched = marked.filter((c) => c.inBook).length;
  // The list may be newest-first, or the user may have reordered it when the
  // book was made: use the order in which the book's own chapters ascend.
  let list = marked;
  if (!keepOrder && matched > 1) {
    const byNumber = [...marked].sort((a, b) => lastNumber(a.url) - lastNumber(b.url));
    const ascending = (l) => {
      const at = l.filter((c) => c.inBook).map((c) => order.get(urlKey(c.url)));
      return at.filter((v, i) => i && v > at[i - 1]).length;
    };
    for (const option of [[...marked].reverse(), byNumber, [...byNumber].reverse()]) {
      if (ascending(option) > ascending(list)) list = option;
    }
  }
  let nextFrom;
  if (matched) nextFrom = list.findLastIndex((c) => c.inBook) + 2;
  else nextFrom = list.length > existing.length ? existing.length + 1 : 1;
  return { list, matched, nextFrom };
}

// Remember where each added range starts, so it can be exported on its own.
function addPart(job, start) {
  job.parts = [...new Set([...(job.parts || [1]), start])].sort((a, b) => a - b);
}

// Append chapters ({url, title}) to a book; ones it already has are skipped.
// Returns how many were added.
export async function appendChapters(jobId, picked, { sourceUrl } = {}) {
  const job = await getJob(jobId);
  if (!job) throw new Error('Book not found');
  const existing = await listChapters(jobId);
  const have = new Set(existing.map((c) => urlKey(c.url)));
  const rows = [];
  for (const c of picked) {
    const key = urlKey(c.url);
    if (have.has(key)) continue;
    have.add(key);
    rows.push({ jobId, index: existing.length + rows.length, url: c.url, titleHint: c.title, status: 'pending' });
  }
  if (!rows.length) return 0;
  await putChapters(rows);
  addPart(job, existing.length + 1);
  if (sourceUrl) job.sourceUrl = sourceUrl;
  job.updatedAt = Date.now();
  await putJob(job);
  return rows.length;
}

// Books made by following "Next chapter" links: raise the limit and look at
// the last chapter again, which may have a next link by now.
export async function extendFollow(jobId, more) {
  const job = await getJob(jobId);
  if (!job) throw new Error('Book not found');
  const total = (await listChapters(jobId)).length;
  job.maxChapters = total + more;
  job.recheckNext = true;
  addPart(job, total + 1);
  job.updatedAt = Date.now();
  await putJob(job);
}

// Start and end chapter of each part, e.g. [[1, 300], [301, 500]].
export function bookParts(job, total) {
  const starts = (job.parts || [1]).filter((s) => s <= total);
  return starts.map((s, i) => [s, (starts[i + 1] || total + 1) - 1]);
}
