/**
 * Functions in this file run inside the captured page (serialised by Playwright's
 * `page.evaluate`) plus the Node-side link ranking.
 */

export interface RawLink {
  href: string;
  text: string;
  nav: boolean;
  header: boolean;
  footer: boolean;
}

export function collectLinksInPage(): RawLink[] {
  const seen = new Set<string>();
  const out: RawLink[] = [];
  for (const a of Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]'))) {
    const href = a.href;
    if (!href || seen.has(href)) continue;
    seen.add(href);
    const text = (a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    out.push({
      href,
      text,
      nav: !!a.closest('nav, [role="navigation"]'),
      header: !!a.closest('header'),
      footer: !!a.closest('footer'),
    });
  }
  return out;
}

export function pageInfoInPage() {
  const meta = (selector: string) =>
    document.querySelector(selector)?.getAttribute('content')?.trim() || '';
  const icon = document.querySelector<HTMLLinkElement>('link[rel*="icon"]');
  const headings = Array.from(document.querySelectorAll('h1, h2'))
    .slice(0, 40)
    .map((h) => ({
      level: h.tagName,
      text: (h.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 100),
      y: Math.round(h.getBoundingClientRect().top + window.scrollY),
    }))
    .filter((h) => h.text);
  return {
    title: document.title.trim(),
    description: meta('meta[name="description"]'),
    siteName: meta('meta[property="og:site_name"]'),
    ogTitle: meta('meta[property="og:title"]'),
    ogImage: meta('meta[property="og:image"]'),
    lang: document.documentElement.lang || '',
    favicon: icon?.href || '',
    scrollHeight: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0),
    wordCount: (document.body?.innerText || '').split(/\s+/).filter(Boolean).length,
    headings,
  };
}

/**
 * Verbatim evidence for the scriptwriter: the page's own words, nothing inferred.
 * Runs inside the page, so it must stay self-contained (no calls to sibling functions).
 */
export function collectEvidenceInPage() {
  const meta = (selector: string) => document.querySelector(selector)?.getAttribute('content')?.trim() || '';
  const icon = document.querySelector<HTMLLinkElement>('link[rel*="icon"]');
  const headingEls = Array.from(document.querySelectorAll('h1, h2')).slice(0, 40);
  const headings = headingEls.map((h) => ({ level: h.tagName, text: (h.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 100) })).filter((h) => h.text);
  const base = {
    title: document.title.trim(),
    description: meta('meta[name="description"]'),
    siteName: meta('meta[property="og:site_name"]'),
    ogTitle: meta('meta[property="og:title"]'),
    lang: document.documentElement.lang || '',
    favicon: icon?.href || '',
    scrollHeight: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0),
    wordCount: (document.body?.innerText || '').split(/\s+/).filter(Boolean).length,
  };
  const text = (el: Element) => ((el.textContent || el.getAttribute('aria-label') || '') as string).replace(/\s+/g, ' ').trim();
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    return r.width > 4 && r.height > 4;
  };
  const unique = (items: string[]) => Array.from(new Set(items.filter(Boolean)));
  const inNav = Array.from(document.querySelectorAll('nav a[href], nav button, header a[href], [role="navigation"] a[href], [role="navigation"] button'));
  const actions = Array.from(document.querySelectorAll('a[href], button')).filter((el) => !el.closest('nav, header, footer, [role="navigation"]'));
  const paragraphs = Array.from(document.querySelectorAll('main p, article p, section p, p')).filter((p) => !p.closest('nav, header, footer'));
  const items = Array.from(document.querySelectorAll('main li, article li, section li, li')).filter((li) => !li.closest('nav, header, footer'));
  return {
    ...base,
    headline: headings.find((h) => h.level === 'H1')?.text ?? '',
    headings: headings.map((h) => h.text),
    nav: unique(inNav.filter(visible).map(text)).filter((t) => t.length <= 40).slice(0, 10),
    ctas: unique(actions.filter(visible).map(text)).filter((t) => t.length >= 3 && t.length <= 40).slice(0, 8),
    paragraphs: unique(paragraphs.filter(visible).map(text)).filter((t) => t.length >= 30 && t.length <= 400).slice(0, 6),
    listItems: unique(items.filter(visible).map(text)).filter((t) => t.length >= 4 && t.length <= 120).slice(0, 10),
  };
}

/**
 * Clicks "accept"-style buttons inside overlay-like containers (cookie banners,
 * consent walls, newsletter popups). Never clicks anything that looks like a
 * form submission, sign-in, purchase or account action.
 */
export function dismissBannersInPage(): string[] {
  const ACCEPT = /^(accept|agree|allow|okay|ok|got it|i agree|i understand|i accept|i'm ok|yes, i accept|yes|continue without|no thanks|reject all|reject|close|dismiss|not now|maybe later|skip)/i;
  const DANGER = /(sign in|log ?in|register|sign up|subscribe|buy|purchase|delete|remove|checkout|pay|send|order|create account|start free trial|get started|download)/i;
  const CONTAINER = /(cookie|consent|gdpr|privacy|notice|banner|toast|dialog|modal|popup|lightbox|newsletter|subscribe|alert|snackbar)/i;
  const visible = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    return r.width > 8 && r.height > 8 && r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth;
  };
  const fixedLike = (el: Element) => {
    const cs = getComputedStyle(el);
    return cs.position === 'fixed' || cs.position === 'sticky';
  };
  const candidates = Array.from(document.querySelectorAll<HTMLElement>('button, a, [role="button"], input[type="button"], input[type="submit"]'));
  const scored: Array<{ el: HTMLElement; text: string; score: number }> = [];
  for (const el of candidates) {
    const value = (el as HTMLInputElement).value || '';
    const text = (el.textContent || value || '').replace(/\s+/g, ' ').trim();
    if (!text || !ACCEPT.test(text) || DANGER.test(text)) continue;
    let node: Element | null = el;
    let depth = 0;
    let inOverlay = false;
    let overlayDepth = 99;
    while (node && depth < 10) {
      const marker = `${node.id || ''} ${(node as HTMLElement).className?.toString?.() || ''} ${node.getAttribute('aria-label') || ''}`;
      if (CONTAINER.test(marker) || fixedLike(node)) {
        inOverlay = true;
        overlayDepth = depth;
        break;
      }
      node = node.parentElement;
      depth++;
    }
    if (!inOverlay || !visible(el)) continue;
    scored.push({ el, text, score: 10 - overlayDepth });
  }
  scored.sort((a, b) => b.score - a.score);
  const clicked: string[] = [];
  for (const c of scored.slice(0, 2)) {
    try {
      c.el.click();
      clicked.push(c.text.slice(0, 40));
    } catch {
      /* ignore */
    }
  }
  return clicked;
}

export function documentHeight(): number {
  return Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0);
}

/** Eased scroll used for the recorded walkthrough. Resolves when the motion ends. */
export function smoothScrollToInPage(args: { y: number; ms: number }): Promise<void> {
  const targetY = args.y;
  const durationMs = args.ms;
  return new Promise((resolve) => {
    const startY = window.scrollY;
    const delta = targetY - startY;
    const start = performance.now();
    const ease = (t: number) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / durationMs);
      window.scrollTo(0, startY + delta * ease(t));
      if (t < 1) requestAnimationFrame(step);
      else resolve();
    };
    requestAnimationFrame(step);
  });
}

/** Fast top-to-bottom-and-back sweep that triggers lazy-loaded images and reveal animations. */
export async function warmupScrollInPage(): Promise<void> {
  const max = () => Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const step = Math.max(400, Math.round(window.innerHeight * 0.75));
  for (let y = 0; y <= max(); y += step) {
    window.scrollTo(0, y);
    await pause(140);
  }
  window.scrollTo(0, max());
  await pause(350);
  window.scrollTo(0, 0);
}

export function maxScroll(): number {
  return Math.max(0, Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0) - window.innerHeight);
}

const SKIP_EXTENSION = /\.(pdf|zip|gz|rar|7z|jpe?g|png|gif|svg|webp|avif|mp4|mov|webm|mp3|wav|csv|xlsx?|docx?|pptx?|xml|rss|atom|json|txt|ics)$/i;
const SKIP_PATH = /\/(logout|sign-?out|log-?in|sign-?in|sign-?up|register|cart|checkout|account|my-?account|admin|wp-admin|api)(\/|$|\?)/i;
const TRACKING_PARAMS = /^(utm_|fbclid$|gclid$|ref$|source$|mc_|_ga|hsua|igshid|yclid$|mc_eid$|vero_conv$|vero_id$)/i;

/** Picks the most "menu-like" internal links to visit after the entry page. */
export function rankLinks(entry: URL, links: RawLink[], limit: number): string[] {
  const scored: Array<{ url: string; score: number; path: string }> = [];
  const seen = new Set<string>();
  for (const link of links) {
    let u: URL;
    try {
      u = new URL(link.href, entry.href);
    } catch {
      continue;
    }
    if (u.origin !== entry.origin) continue;
    if (u.pathname.match(SKIP_EXTENSION) || u.pathname.match(SKIP_PATH) || u.search.match(SKIP_PATH)) continue;
    for (const key of Array.from(u.searchParams.keys())) {
      if (TRACKING_PARAMS.test(key)) u.searchParams.delete(key);
    }
    u.hash = '';
    const key = u.href.replace(/\/(\?|$)/, '$1');
    if (key === entry.href.replace(/\/(\?|$)/, '$1') || seen.has(key)) continue;
    seen.add(key);
    const path = u.pathname + u.search;
    let score = 0;
    if (link.nav) score += 4;
    if (link.header) score += 3;
    if (link.footer) score += 1;
    if (link.text) score += 1;
    if (u.search) score -= 2;
    if (/\/(pricing|features|product|about|services|solutions|how-it-works|docs|tour|demo)/i.test(path)) score += 2;
    score -= Math.min(4, path.split('/').filter(Boolean).length);
    if (link.text && link.text.length <= 24) score += 1;
    scored.push({ url: u.href, score, path });
  }
  scored.sort((a, b) => b.score - a.score || a.path.length - b.path.length);
  // Pick for variety: first one page per top-level section, then per sub-section, then fill.
  const segments = (p: string) => p.split('?')[0].split('/').filter(Boolean);
  const picked: typeof scored = [];
  for (const depth of [1, 2, 99]) {
    for (const item of scored) {
      if (picked.length >= limit) break;
      if (picked.includes(item)) continue;
      const key = segments(item.path).slice(0, depth).join('/');
      if (picked.some((p) => segments(p.path).slice(0, depth).join('/') === key)) continue;
      picked.push(item);
    }
    if (picked.length >= limit) break;
  }
  return picked.slice(0, limit).map((s) => s.url);
}

/** Short, readable caption for a page: prefer a concise title, strip common suffixes. */
export function captionFor(info: { title: string; ogTitle: string; siteName: string }, url: string): string {
  const base = (info.ogTitle || info.title || '').replace(/\s+/g, ' ').trim();
  const parts = base.split(/\s+[|–—»-]\s+|\s*[|·•]\s*/).map((s) => s.trim()).filter(Boolean);
  const withoutSite = parts.length > 1 ? parts.find((p) => p.toLowerCase() !== info.siteName.toLowerCase()) ?? parts[0] : parts[0];
  const text = (withoutSite || new URL(url).hostname).trim();
  return text.length > 64 ? `${text.slice(0, 61)}…` : text;
}

/** Brand name: og:site_name, else the first chunk of the title, else the hostname. */
export function siteNameFor(info: { title: string; siteName: string }, hostname: string): string {
  if (info.siteName) return info.siteName.trim();
  const first = info.title.split(/\s+[|–—»·•-]\s+|\s*[|·•]\s*/)[0]?.trim();
  return first && first.length <= 48 ? first : hostname;
}
