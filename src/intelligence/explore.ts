/**
 * The website explorer: a bounded, same-origin crawl that reads the structure of each page it
 * reaches. It never submits forms, never logs in, follows robots.txt for the Rawi user agent and
 * stops at the configured page, depth and time limits.
 */
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Browser, BrowserContext, Page } from 'playwright';
import { DEVICES } from '../config.ts';
import type { ProgressEvent } from '../types.ts';
import { dismissOverlays, guardContext, keyOf, sleep } from '../browser.ts';
import { assertSafeUrl } from '../guard.ts';
import { collectStructureInPage, type RawStructure } from './extract.ts';
import { classifyPage, signInScreen } from './classify.ts';
import { canonicalUrl } from './url.ts';
export { canonicalUrl };
import type { Control, Framework, PageStructure } from './types.ts';

export interface ExploreOptions {
  /** Most pages to read, including the entry page. */
  maxPages?: number;
  /** Link depth from the entry page. 1 = pages linked from the entry page. */
  maxDepth?: number;
  /** Wall-clock budget for the whole exploration. */
  timeBudgetMs?: number;
  /** Write hero screenshots here (relative paths are stored in the analysis). */
  outDir?: string;
  /** Permit private-network targets. Only honoured when set explicitly; hosted workers must leave this off. */
  allowPrivate?: boolean;
  onProgress?: (e: ProgressEvent) => void;
  signal?: AbortSignal;
}

export interface Exploration {
  pages: PageStructure[];
  stats: { pagesFound: number; pagesVisited: number; durationMs: number };
  limits: { maxPages: number; maxDepth: number; timeBudgetMs: number; robotsRespected: boolean };
  warnings: string[];
  skipped: Array<{ url: string; reason: string }>;
}

const DEFAULTS = { maxPages: 12, maxDepth: 2, timeBudgetMs: 150_000 };
export const EXPLORE_LIMITS = { maxPages: 30, maxDepth: 3, timeBudgetMs: 600_000 };

const SKIP_EXTENSION = /\.(pdf|zip|gz|rar|7z|jpe?g|png|gif|svg|webp|avif|mp4|mov|webm|mp3|wav|csv|xlsx?|docx?|pptx?|xml|rss|atom|json|txt|ics|js|css|map|woff2?|ttf)$/i;
const SKIP_PATH = /\/(logout|sign-?out|log-?in|sign-?in|login|sign-?up|register|forgot-password|reset-password|cart|checkout|account|my-?account|admin|wp-admin|api|auth)(\/|$|\?)/i;
/** Pagination and sort/filter variants are the same page for discovery purposes. */
const VARIANT = /^(page|p|pg|sort|order|orderby|view|per_page|limit|offset|cursor)$/i;

/** Why a link is not worth a visit, or null. */
export function skipReason(url: string, entry: URL): string | null {
  const u = new URL(url);
  if (u.origin !== entry.origin) return 'other site';
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'not a web page';
  if (SKIP_EXTENSION.test(u.pathname)) return 'file, not a page';
  if (SKIP_PATH.test(u.pathname) || SKIP_PATH.test(u.search)) return 'account, cart or API area';
  for (const [k, v] of u.searchParams) if (VARIANT.test(k) && v && v !== '1' && v.toLowerCase() !== 'default') return `a ${k} variant of another page`;
  // A bare locale path such as /ar or /en/ is the entry page in another language, not another page to show.
  if (/^\/[a-z]{2,3}(-[a-z]{2,4})?\/?$/i.test(u.pathname) && (/^\/?$/.test(entry.pathname) || /^\/[a-z]{2,3}(-[a-z]{2,4})?\/?$/i.test(entry.pathname))) return 'a locale twin of the entry page';
  if (/\/page\/[2-9]\d*($|\/)/i.test(u.pathname)) return 'deep pagination';
  return null;
}

/** Parses robots.txt for the `*` group and the Rawi user agent. */
export function parseRobots(text: string, userAgent = 'Rawi'): { disallowed: string[]; allowed: string[] } {
  const lines = text.replace(/#\.*$/gm, '').split(/\r?\n/).map((l) => l.trim());
  const groups: Array<{ agents: string[]; rules: Array<{ allow: boolean; path: string }> }> = [];
  for (const line of lines) {
    const m = /^(allow|disallow)\s*:\s*(.*)$/i.exec(line) || /^(user-agent)\s*:\s*(.*)$/i.exec(line);
    if (!m) continue;
    const [, keyRaw, value] = m;
    const key = keyRaw.toLowerCase();
    if (key === 'user-agent') {
      const last = groups[groups.length - 1];
      if (last && last.rules.length === 0) last.agents.push(value.toLowerCase());
      else groups.push({ agents: [value.toLowerCase()], rules: [] });
    } else if (groups.length) groups[groups.length - 1].rules.push({ allow: key === 'allow', path: value });
  }
  const matches = groups.filter((g) => g.agents.some((a) => a === '*' || a === userAgent.toLowerCase()));
  const disallowed: string[] = [];
  const allowed: string[] = [];
  for (const g of matches) for (const r of g.rules) (r.allow ? allowed : disallowed).push(r.path);
  return { disallowed, allowed };
}

export function robotsAllows(robots: { disallowed: string[]; allowed: string[] }, url: URL): boolean {
  const path = url.pathname + url.search;
  const longest = (prefixes: string[]) => prefixes.filter((p) => path.startsWith(p)).sort((a, b) => b.length - a.length)[0]?.length ?? -1;
  return longest(robots.allowed) >= longest(robots.disallowed);
}

async function settleFast(page: Page): Promise<void> {
  await Promise.race([page.waitForLoadState('load'), sleep(8_000)]);
  await Promise.race([page.evaluate(() => document.fonts.ready.then(() => undefined)), sleep(1_500)]);
  await Promise.race([page.waitForLoadState('networkidle'), sleep(2_500)]);
  // Client-rendered pages (React and Next.js front ends) can still be an empty shell after `load` while they
  // fetch their data: give them a moment to put words on the page before anything is read.
  // Only a shell waits: no words and almost nothing clickable yet. A small page that is complete does not.
  await Promise.race([
    page.waitForFunction(() => !(document.documentElement.scrollHeight < 300 && document.body.innerText.trim().length < 20 && document.querySelectorAll('a[href], button, input').length < 3), undefined, { polling: 250, timeout: 8_000 }).catch(() => {}),
    sleep(8_500),
  ]);
}

/** Quick top-to-bottom sweep so lazy content is in the DOM before it is read. */
async function warmup(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const max = () => Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    const step = Math.max(400, Math.round(window.innerHeight * 0.75));
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    for (let y = 0; y <= max(); y += step) {
      window.scrollTo(0, y);
      await pause(90);
    }
    window.scrollTo(0, 0);
  }).catch(() => {});
  await sleep(250);
}

const hashOf = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);

function toControl(raw: RawStructure['controls'][number], pageId: string, index: number): Control {
  const { unsafeReason, ...rest } = raw;
  return {
    ...rest,
    kind: rest.kind as Control['kind'],
    id: `${pageId}-c${index + 1}`,
    selector: raw.id || undefined,
    safe: !unsafeReason,
    ...(unsafeReason ? { unsafeReason } : {}),
  };
}

/** Turns one raw extraction into a page record (exported for tests). */
export function toPageStructure(raw: RawStructure, args: { id: string; url: string; finalUrl: string; depth: number; status: PageStructure['status']; httpStatus?: number; error?: string; loadMs: number; screenshot?: PageStructure['screenshot'] }): PageStructure {
  const url = new URL(args.finalUrl || args.url);
  const { type, confidence } = classifyPage(url, raw);
  const controls = raw.controls.slice(0, 120).map((c, i) => toControl(c, args.id, i));
  return {
    id: args.id,
    url: args.url,
    finalUrl: args.finalUrl || args.url,
    depth: args.depth,
    status: args.status,
    ...(args.httpStatus ? { httpStatus: args.httpStatus } : {}),
    ...(args.error ? { error: args.error } : {}),
    title: raw.title,
    description: raw.description,
    lang: raw.lang,
    wordCount: raw.wordCount,
    scrollHeight: raw.scrollHeight,
    type,
    typeConfidence: confidence,
    // A sign-in form somewhere on a page (a header account form, a footer, a modal) does not make the page
    // private: only a page that is little more than a sign-in screen needs credentials — an auth/account path,
    // or a page with a password form and almost nothing else to visit (no item cards, at most a few links).
    // Password fields are never typed into either way.
    authRequired: type === 'auth' || type === 'account' || signInScreen(raw),
    contentHash: hashOf([raw.title, ...raw.headings.map((h) => h.text), ...raw.sections.map((s) => s.text)].join('\n')),
    loadMs: args.loadMs,
    headings: raw.headings,
    sections: raw.sections.slice(0, 25),
    nav: raw.nav,
    footerLinks: raw.footerLinks,
    ctas: raw.ctas,
    forms: raw.forms,
    controls,
    cards: raw.cards,
    links: raw.links.map((l) => ({ ...l, href: canonicalUrl(l.href) })),
    externalLinkCount: raw.externalLinkCount,
    imageCount: raw.imageCount,
    framework: raw.framework as Framework,
    hasMobileMenu: raw.hasMobileMenu,
    ...(args.screenshot ? { screenshot: args.screenshot } : {}),
  };
}

/**
 * Explores the site behind `entry`: breadth-first from the entry page through its own links,
 * header and navigation first, within page, depth and time limits.
 */
export async function exploreWebsite(browser: Browser, entry: URL, options: ExploreOptions = {}): Promise<Exploration> {
  const limits = {
    maxPages: Math.min(EXPLORE_LIMITS.maxPages, Math.max(1, options.maxPages ?? DEFAULTS.maxPages)),
    maxDepth: Math.min(EXPLORE_LIMITS.maxDepth, Math.max(1, options.maxDepth ?? DEFAULTS.maxDepth)),
    timeBudgetMs: Math.min(EXPLORE_LIMITS.timeBudgetMs, Math.max(5_000, options.timeBudgetMs ?? DEFAULTS.timeBudgetMs)),
  };
  const onProgress = options.onProgress ?? (() => {});
  const started = Date.now();
  const warnings: string[] = [];
  const skipped: Exploration['skipped'] = [];
  await assertSafeUrl(entry, { allowPrivate: options.allowPrivate });

  const context = await browser.newContext({ viewport: DEVICES.desktop.viewport, deviceScaleFactor: 1, locale: 'en-US', timezoneId: 'UTC', colorScheme: 'light' });
  await guardContext(context, options.allowPrivate === true);
  // The site is read as a normal desktop visitor; the page's own robots.txt is honoured for the crawl.
  const robots = { disallowed: [] as string[], allowed: [] as string[] };
  let hasRobots = false;
  try {
    const res = await context.request.get(`${entry.origin}/robots.txt`, { timeout: 8_000 }).catch(() => null);
    if (res?.ok()) { Object.assign(robots, parseRobots(await res.text())); hasRobots = true; }
  } catch {
    /* no robots.txt: nothing to honour */
  }
  if (options.outDir) mkdirSync(join(options.outDir, 'pages'), { recursive: true });

  const pages: PageStructure[] = [];
  const ids = new Map<string, string>();
  const queued = new Set<string>();
  type Candidate = { url: string; key: string; depth: number; priority: number };
  const queue: Candidate[] = [];
  const enqueue = (href: string, depth: number, priority: number) => {
    if (depth > limits.maxDepth) return;
    let url: URL;
    try { url = new URL(href, entry.href); } catch { return; }
    const reason = skipReason(url.href, entry);
    if (reason) { skipped.push({ url: url.href.slice(0, 200), reason }); return; }
    // Linked pages are only followed when the site's robots.txt allows them. The entry page is the
    // user's explicit request and is read regardless, but nothing further is crawled from it.
    if (hasRobots && !robotsAllows(robots, url)) { skipped.push({ url: url.href.slice(0, 200), reason: 'robots.txt disallows it' }); return; }
    const key = keyOf(canonicalUrl(url.href));
    if (ids.has(key) || queued.has(key)) return;
    queued.add(key);
    if (!ids.has(key)) ids.set(key, `p${ids.size + 1}`);
    queue.push({ url: canonicalUrl(url.href), key, depth, priority });
    queue.sort((a, b) => a.priority - b.priority || a.depth - b.depth);
  };
  // A family of links that share a path pattern (e.g. /items/<slug>): two dead links stop the rest being tried.
  const deadFamily = new Map<string, number>();
  const familyOf = (url: string) => {
    const segments = new URL(url).pathname.split('/').filter(Boolean);
    return segments.length >= 2 ? `${segments.slice(0, -1).join('/')}/\u2217` : '';
  };
  const entryKey = keyOf(canonicalUrl(entry.href));
  ids.set(entryKey, 'p1');
  queue.push({ url: canonicalUrl(entry.href), key: entryKey, depth: 0, priority: 0 });
  queued.add(entryKey);

  let mobileShot: string | undefined;
  while (queue.length && pages.length < limits.maxPages && Date.now() - started < limits.timeBudgetMs) {
    options.signal?.throwIfAborted();
    const next = queue.shift() as Candidate;
    const pageId = ids.get(next.key) as string;
    onProgress({ stage: 'explore', message: `Reading page ${pages.length + 1} of ${limits.maxPages}: ${new URL(next.url).pathname.slice(0, 60)}`, progress: 0.02 + (0.28 * pages.length) / limits.maxPages });
    const family = familyOf(next.url);
    if (family && (deadFamily.get(family) ?? 0) >= 2) {
      skipped.push({ url: next.url.slice(0, 200), reason: 'sibling links of the same pattern answered 404 twice' });
      continue;
    }
    const page = await context.newPage();
    const loadStarted = Date.now();
    let record: PageStructure;
    try {
      // Serverless and cold-started sites can take longer than half a minute to deliver their document; a
      // second attempt waits for the response headers only and lets `settleFast` wait for the content.
      let response: Awaited<ReturnType<Page['goto']>> | null = null;
      try {
        response = await page.goto(next.url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      } catch (err) {
        if (options.signal?.aborted) throw err;
        await sleep(2_000);
        response = await page.goto(next.url, { waitUntil: 'commit', timeout: 45_000 });
      }
      const httpStatus = response?.status();
      await settleFast(page);
      await dismissOverlays(page);
      await warmup(page);
      const raw = await page.evaluate(collectStructureInPage);
      const finalUrl = page.url();
      const status = httpStatus && httpStatus >= 400 ? (httpStatus === 401 || httpStatus === 403 ? 'blocked' : 'error') : (raw.title.match(/\b(404|not found|access denied|forbidden|just a moment)\b/i) && raw.wordCount < 120 ? 'error' : 'ok');
      let screenshot: PageStructure['screenshot'];
      if (options.outDir) {
        const file = join(options.outDir, 'pages', `${pageId}-hero.png`);
        await page.screenshot({ path: file }).catch(() => {});
        screenshot = { hero: relative(options.outDir, file) };
        if (!mobileShot && pages.length === 0) {
          const mobile = await browser.newContext({ ...DEVICES.mobile, viewport: DEVICES.mobile.viewport, deviceScaleFactor: 2, locale: 'en-US', colorScheme: 'light' });
          await guardContext(mobile, options.allowPrivate === true);
          try {
            const m = await mobile.newPage();
            await m.goto(finalUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
            await settleFast(m);
            await dismissOverlays(m);
            const mobileFile = join(options.outDir, 'pages', `${pageId}-mobile.png`);
            await m.screenshot({ path: mobileFile }).catch(() => {});
            mobileShot = relative(options.outDir, mobileFile);
            screenshot = { ...screenshot, mobileHero: mobileShot };
          } finally { await mobile.close().catch(() => {}); }
        }
      }
      record = toPageStructure(raw, { id: pageId, url: next.url, finalUrl, depth: next.depth, status, ...(httpStatus ? { httpStatus } : {}), loadMs: Date.now() - loadStarted, ...(screenshot ? { screenshot } : {}) });
      if (status !== 'ok') warnings.push(`${new URL(next.url).pathname.slice(0, 80)} answered ${httpStatus ?? 'an error page'} and was left out of the map.`);
    } catch (err) {
      options.signal?.throwIfAborted();
      const raw = err instanceof Error ? err.message.split('\n')[0].slice(0, 160) : String(err);
      const message = /timeout|timed out/i.test(raw) ? 'the site took too long to answer' : /net::ERR_(NAME_NOT_RESOLVED|CONNECTION_REFUSED|CONNECTION_RESET|CONNECTION_CLOSED)/.test(raw) ? 'the site could not be reached' : raw;
      record = toPageStructure(emptyStructure(), { id: pageId, url: next.url, finalUrl: next.url, depth: next.depth, status: 'error', error: message, loadMs: Date.now() - loadStarted });
      warnings.push(`${new URL(next.url).pathname.slice(0, 80)} could not be read (${message}).`);
    } finally { await page.close().catch(() => {}); }
    pages.push(record);
    if (record.status !== 'ok' && family) deadFamily.set(family, (deadFamily.get(family) ?? 0) + 1);

    if (record.status === 'ok' && record.depth < limits.maxDepth) {
      for (const link of record.links) {
        // Navigation and header first, then links inside the content, then the footer's legal links.
        if (link.href.startsWith(entry.origin + '/')) enqueue(link.href, next.depth + 1, link.inHeader ? 0 : link.inFooter ? 2 : 1);
      }
    }
  }
  const robotsRespected = true;
  if (hasRobots && skipped.some((s) => s.reason === 'robots.txt disallows it')) warnings.push('Some pages are disallowed by the site\u2019s robots.txt and were not read.');
  if (queue.length) warnings.push(`${queue.length} more page${queue.length === 1 ? '' : 's'} were found but not read (page, depth or time limit reached).`);
  await context.close().catch(() => {});
  const stats = { pagesFound: ids.size, pagesVisited: pages.length, durationMs: Date.now() - started };
  return { pages, stats, limits: { ...limits, robotsRespected }, warnings, skipped };
}

/** An empty extraction, used for pages that could not be read. */
export function emptyStructure(): RawStructure {
  return { title: '', description: '', siteName: '', lang: '', wordCount: 0, scrollHeight: 0, viewportWidth: 0, headings: [], sections: [], nav: [], footerLinks: [], ctas: [], forms: [], controls: [], cards: [], links: [], externalLinkCount: 0, imageCount: 0, framework: 'unknown', hasMobileMenu: false };
}
