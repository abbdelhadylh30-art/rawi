/**
 * Orchestrates website understanding: explore → deterministic analysis → optional model
 * refinement → validation → storage. The stored map is reusable website intelligence, kept
 * separately from production jobs, with a freshness check against the live entry page and an
 * explicit refresh option.
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Browser } from 'playwright';
import type { ProgressEvent } from '../types.ts';
import { DEVICES } from '../config.ts';
import { guardContext } from '../browser.ts';
import { assertSafeUrl } from '../guard.ts';
import type { LlmConfig } from '../creative/llm.ts';
import { assembleAnalysis } from './classify.ts';
export { assembleAnalysis, buildSegments, detectFeatures, detectWorkflows, inferCategory, classifyPage } from './classify.ts';
export { collectStructureInPage } from './extract.ts';
export { exploreWebsite, canonicalUrl, skipReason, parseRobots, robotsAllows } from './explore.ts';
export { applyRefinement, refineAnalysis } from './refine.ts';
export { defaultSelection } from '../planning.ts';
import { exploreWebsite } from './explore.ts';
import { collectStructureInPage } from './extract.ts';
import { refineAnalysis } from './refine.ts';
import type { WebsiteAnalysis } from './types.ts';

/** After this the stored map is stale and the entry page is re-checked before reuse. */
export const ANALYSIS_MAX_AGE_HOURS = 7 * 24;

const sha = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 20);

/** Storage key for a site: hostname plus normalised path. */
export function analysisKey(url: URL): string {
  return sha(`${url.hostname.toLowerCase()}|${url.pathname.replace(/\/$/, '')}`);
}

export class AnalysisStore {
  readonly dir: string;
  constructor(dataDir: string) {
    this.dir = join(dataDir, 'analyses');
    mkdirSync(this.dir, { recursive: true });
  }
  private fileFor(key: string) { return join(this.dir, `${key}.json`); }
  load(key: string): WebsiteAnalysis | undefined {
    const file = this.fileFor(key);
    if (!existsSync(file)) return undefined;
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as WebsiteAnalysis;
    } catch {
      return undefined;
    }
  }
  save(analysis: WebsiteAnalysis): void {
    const key = analysisKey(new URL(analysis.entryUrl));
    const file = this.fileFor(key);
    writeFileSync(`${file}.tmp`, JSON.stringify(analysis, null, 1));
    renameSync(`${file}.tmp`, file);
    // Screenshots live next to the record so a reused map keeps its thumbnails.
    const shots = join(this.dir, key, 'pages');
    mkdirSync(shots, { recursive: true });
  }
  /** Screenshot files of a stored map, relative to its own folder. */
  shotsDir(key: string): string { return join(this.dir, key, 'pages'); }
  /** Removes maps that are far too old to be useful. */
  prune(maxAgeHours = 30 * 24): number {
    let removed = 0;
    const now = Date.now();
    for (const f of readdirSync(this.dir)) {
      if (!f.endsWith('.json')) continue;
      const file = join(this.dir, f);
      try {
        if (now - statSync(file).mtimeMs > maxAgeHours * 3_600_000) { rmSync(file); rmSync(join(this.dir, f.replace(/\.json$/, '')), { recursive: true, force: true }); removed++; }
      } catch { /* ignore unreadable files */ }
    }
    return removed;
  }
}

/** Structural validation of an analysis: references resolve, values are in range, text is sane. */
export function validateAnalysis(a: WebsiteAnalysis): string[] {
  const issues: string[] = [];
  const pageIds = new Set(a.pages.map((p) => p.id));
  const featureIds = new Set(a.features.map((f) => f.id));
  const evidenceIds = new Set(a.evidence.map((e) => e.id));
  const controlIds = new Set(a.pages.flatMap((p) => p.controls.map((c) => c.id)));
  const origin = new URL(a.entryUrl).origin;
  if (a.version !== 1) issues.push('unknown version');
  if (!a.pages.length) issues.push('no pages were read');
  if (pageIds.size !== a.pages.length) issues.push('duplicate page ids');
  for (const p of a.pages) {
    if (new URL(p.finalUrl || p.url).origin !== origin) issues.push(`${p.id}: page is on another site`);
    if (p.contentHash.length !== 16) issues.push(`${p.id}: content hash missing`);
  }
  const refs = (label: string, ids: string[] | undefined, set: Set<string>, optional = false) => { if (!ids) { if (!optional) issues.push(`${label}: missing`); return; } for (const id of ids) if (!set.has(id)) issues.push(`${label}: unknown reference ${id}`); };
  const range = (label: string, n: number) => { if (!(n >= 0 && n <= 1)) issues.push(`${label}: confidence ${n} out of range`); };
  for (const s of a.segments) {
    refs(`segment ${s.id}.pageIds`, s.pageIds, pageIds);
    refs(`segment ${s.id}.featureIds`, s.featureIds, featureIds);
    refs(`segment ${s.id}.interactionIds`, s.interactionIds, controlIds);
    refs(`segment ${s.id}.evidenceIds`, s.evidenceIds, evidenceIds);
    range(`segment ${s.id}`, s.confidence);
    if (!s.title || s.title.length > 80) issues.push(`segment ${s.id}: title length`);
    if (s.selected && !s.accessible) issues.push(`segment ${s.id}: selected but inaccessible`);
  }
  for (const f of a.features) {
    refs(`feature ${f.id}.pageIds`, f.pageIds, pageIds);
    refs(`feature ${f.id}.controlIds`, f.controlIds, controlIds);
    refs(`feature ${f.id}.evidenceIds`, f.evidenceIds, evidenceIds);
    range(`feature ${f.id}`, f.confidence);
    if (f.demonstrable && f.risk === 'unsafe') issues.push(`feature ${f.id}: unsafe but marked demonstrable`);
  }
  for (const w of a.workflows) {
    for (const s of w.steps) { refs(`workflow ${w.id}.steps`, [s.pageId], pageIds); refs(`workflow ${w.id}.step controlIds`, s.controlIds, controlIds, true); }
    refs(`workflow ${w.id}.evidenceIds`, w.evidenceIds, evidenceIds);
    range(`workflow ${w.id}`, w.confidence);
  }
  refs('purpose.evidenceIds', a.purpose.evidenceIds, evidenceIds, true);
  refs('audience.evidenceIds', a.audience.evidenceIds, evidenceIds, true);
  refs('recommendations.segmentIds', a.recommendations.segmentIds, new Set(a.segments.map((s) => s.id)));
  for (const s of a.segments) for (const shot of s.screenshotIds) if (/^(\.\.|\/)/.test(shot)) issues.push(`segment ${s.id}: screenshot path escapes the run folder`);
  const text = JSON.stringify([a.purpose.text, a.audience.text, ...a.segments.map((s) => s.title + s.purpose), ...a.features.map((f) => f.title + f.description)]);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) issues.push('control characters in text');
  return issues;
}

export interface AnalyzeOptions {
  dataDir: string;
  /** Reuse a stored map for this site when it is fresh, unless `refresh` is set. */
  refresh?: boolean;
  maxPages?: number;
  maxDepth?: number;
  llm?: LlmConfig | null;
  onProgress?: (e: ProgressEvent) => void;
  signal?: AbortSignal;
  /** Local studio / tests only: capture a private-network target. Never set on the hosted worker. */
  allowPrivate?: boolean;
}

/** Re-reads the entry page and tells whether its visible text still matches the stored map. */
async function entryStillMatches(browser: Browser, analysis: WebsiteAnalysis, allowPrivate = false): Promise<boolean> {
  const first = analysis.pages[0];
  if (!first) return false;
  const context = await browser.newContext({ viewport: DEVICES.desktop.viewport, deviceScaleFactor: 1, locale: 'en-US', colorScheme: 'light' });
  await guardContext(context, allowPrivate);
  try {
    const page = await context.newPage();
    await page.goto(first.finalUrl || first.url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await Promise.race([page.waitForLoadState('load'), new Promise((r) => setTimeout(r, 8_000))]);
    await Promise.race([page.waitForLoadState('networkidle'), new Promise((r) => setTimeout(r, 2_500))]);
    const raw = await page.evaluate(collectStructureInPage);
    const hash = createHash('sha256').update([raw.title, ...raw.headings.map((h) => h.text), ...raw.sections.map((s) => s.text)].join('\n')).digest('hex').slice(0, 16);
    return hash === first.contentHash;
  } catch {
    return false;
  } finally { await context.close().catch(() => {}); }
}

/** Copies a stored map's screenshots into a run directory so the job's media route can serve them. */
export function copyShotsInto(store: AnalysisStore, analysis: WebsiteAnalysis, runDir: string): void {
  const key = analysisKey(new URL(analysis.entryUrl));
  for (const page of analysis.pages) for (const rel of [page.screenshot?.hero, page.screenshot?.mobileHero]) {
    if (!rel) continue;
    const from = join(store.shotsDir(key), rel.replace(/^pages\//, ''));
    const to = join(runDir, 'analysis', rel);
    if (!existsSync(from)) continue;
    mkdirSync(join(runDir, 'analysis', 'pages'), { recursive: true });
    copyFileSync(from, to);
  }
}

/** Returns a fresh stored map for the site, or undefined when there is none, it is old, or the page changed. */
export async function reuseStored(browser: Browser, entry: URL, store: AnalysisStore, options: { refresh?: boolean; signal?: AbortSignal; allowPrivate?: boolean }): Promise<{ analysis: WebsiteAnalysis; reused: true } | undefined> {
  if (options.refresh) return undefined;
  const key = analysisKey(entry);
  const stored = store.load(key);
  if (!stored) return undefined;
  if (Date.now() > new Date(stored.expiresAt).getTime()) return undefined;
  options.signal?.throwIfAborted();
  // A freshness check that cannot reach the site proves nothing: fall through to a fresh exploration,
  // which reports the site's state clearly instead of failing on an inner timeout.
  if (!(await entryStillMatches(browser, stored, options.allowPrivate).catch(() => false))) return undefined;
  return { analysis: stored, reused: true };
}

/** Runs a full exploration and analysis of the site behind `entry`. */
export async function analyzeSite(browser: Browser, entry: URL, options: AnalyzeOptions): Promise<WebsiteAnalysis> {
  await assertSafeUrl(entry, { allowPrivate: options.allowPrivate });
  const store = new AnalysisStore(options.dataDir);
  const outDir = join(store.dir, analysisKey(entry));
  rmSync(outDir, { recursive: true, force: true });
  const started = Date.now();
  const exploration = await exploreWebsite(browser, entry, {
    maxPages: options.maxPages, maxDepth: options.maxDepth, outDir, onProgress: options.onProgress, signal: options.signal, allowPrivate: options.allowPrivate,
  });
  if (!exploration.pages.some((p) => p.status === 'ok')) throw new Error(exploration.pages[0]?.error ? `The site could not be read: ${exploration.pages[0].error}` : 'The site could not be read.');
  options.onProgress?.({ stage: 'analyze', message: 'Understanding the site…', progress: 0.35 });
  let analysis = assembleAnalysis({ entry, pages: exploration.pages, stats: { ...exploration.stats, durationMs: Date.now() - started }, limits: exploration.limits, warnings: exploration.warnings });
  analysis = await refineAnalysis(analysis, { llm: options.llm ?? null });
  const issues = validateAnalysis(analysis);
  if (issues.length) analysis.warnings = [...analysis.warnings, `Analysis validation flagged ${issues.length} issue(s): ${issues.slice(0, 5).join('; ')}.`];
  analysis.stats.durationMs = Date.now() - started;
  store.save(analysis);
  return analysis;
}

/** Entry point: reuse a fresh map when possible, otherwise explore again. */
export async function understandWebsite(browser: Browser, entry: URL, options: AnalyzeOptions): Promise<{ analysis: WebsiteAnalysis; reused: boolean }> {
  options.signal?.throwIfAborted();
  const store = new AnalysisStore(options.dataDir);
  const stored = await reuseStored(browser, entry, store, options);
  if (stored) return { ...stored, analysis: { ...stored.analysis, warnings: [`Reused the map made on ${new Date(stored.analysis.createdAt).toISOString().slice(0, 16).replace('T', ' ')} (the page has not changed since).`] } };
  return { analysis: await analyzeSite(browser, entry, options), reused: false };
}

/** Screenshot paths of an analysis as they appear inside a job's run directory (`analysis/pages/...`). */
export function analysisShotRel(pageId: string, kind: 'hero' | 'mobileHero'): string | undefined {
  return `analysis/pages/${pageId}-${kind === 'hero' ? 'hero' : 'mobile'}.png`;
}

export const relOf = (base: string, file: string) => relative(base, file);
