/** Pure URL helpers for the explorer and the plan validator (no imports beyond node). */
const TRACKING_PARAMS = /^(utm_|fbclid$|gclid$|ref$|ref_src$|source$|mc_|_ga|_gl|hsua|igshid|yclid$|mc_eid$|vero_conv$|vero_id$|share_|si$)/i;

/** Canonical key: no hash, no tracking parameters, trailing slash normalised. */
export function canonicalUrl(url: string): string {
  const u = new URL(url);
  u.hash = '';
  for (const k of Array.from(u.searchParams.keys())) if (TRACKING_PARAMS.test(k)) u.searchParams.delete(k);
  if (u.pathname.endsWith('/') && u.pathname !== '/') u.pathname = u.pathname.slice(0, -1);
  u.hostname = u.hostname.toLowerCase();
  return u.href;
}

/** Key without the hash, trailing slash and the empty-query marker. */
export function keyOfSafe(u: string): string {
  try {
    const url = new URL(u);
    url.hash = '';
    if (url.pathname.endsWith('/') && url.pathname !== '/') url.pathname = url.pathname.slice(0, -1);
    url.search = url.search === '?' ? '' : url.search;
    return url.href;
  } catch {
    return u;
  }
}
