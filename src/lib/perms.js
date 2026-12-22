// Per-site access. The extension does not get blanket access to every website
// at install time: it asks for one site (and its subdomains) when you make a
// book from it.
import { api } from './util.js';

const TWO_LEVEL = /^(com|net|org|gov|edu|co|ac|or|ne|go)$/;

export function sitePattern(url) {
  const u = new URL(url);
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only http(s) pages are supported');
  const host = u.hostname;
  if (/^[\d.]+$/.test(host) || host.includes(':') || !host.includes('.')) return [`*://${host}/*`];
  const parts = host.split('.');
  const n = parts.length >= 3 && TWO_LEVEL.test(parts[parts.length - 2]) && parts[parts.length - 1].length === 2 ? 3 : 2;
  return [`*://*.${parts.slice(-n).join('.')}/*`];
}

export function patternsFor(urls) {
  const set = new Set();
  for (const u of urls) { try { for (const p of sitePattern(u)) set.add(p); } catch { /* skip */ } }
  return [...set];
}

export async function hasAccess(urls) {
  if (!api?.permissions) return true; // test environment
  const origins = patternsFor(urls);
  return !origins.length || api.permissions.contains({ origins });
}

// Must be called directly from a click handler (browsers require a user gesture).
export function requestAccess(urls) {
  if (!api?.permissions) return Promise.resolve(true);
  const origins = patternsFor(urls);
  if (!origins.length) return Promise.resolve(true);
  return api.permissions.request({ origins }).catch((e) => { throw new Error(`The browser refused the permission request: ${e.message}`); });
}

const ALL_SITES = ['*://*/*'];

export async function hasAllSites() {
  if (!api?.permissions) return true;
  return api.permissions.contains({ origins: ALL_SITES });
}

// Opt-in: read any site without asking per site. Call from a click handler.
export function requestAllSites() {
  return api.permissions.request({ origins: ALL_SITES });
}

export function removeAllSites() {
  return api.permissions.remove({ origins: ALL_SITES });
}
