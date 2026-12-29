import { chromium, type Browser } from 'playwright';
import { mkdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { DEVICES, DEFAULTS, LIMITS } from './config.ts';
import { collectEvidenceInPage, collectLinksInPage, pageInfoInPage, rankLinks, captionFor, siteNameFor } from './discover.ts';
import { assertSafeUrl, normalizeUrl, UrlGuardError } from './guard.ts';
import { collectCandidatesInPage, buildPlan } from './director.ts';
import { contextOptions, dismissOverlays, documentMetrics, guardContext, settle } from './browser.ts';
import { recordPages, recordScenes } from './record.ts';
import { assembleVideo, extractSocialCard, renderVideoOverlays, type SegmentSpec, type VideoStyle } from './post.ts';
import { narrate, PERFORMANCE_BY_MODE, type Voice, resolveVoice } from './narrate.ts';
import { writeScript, type PageEvidence } from './creative/index.ts';
import { evaluateTechnical, releaseBlockersOf } from './creative/evaluate.ts';
import { openingLine } from './creative/rules.ts';
import { actionSeconds, fitLines, fitTimeline, stretchScene, tightenScene, type Timeline } from './timeline.ts';
import { AnalysisStore, copyShotsInto } from './intelligence/index.ts';
import { scriptBlockers } from './creative/ground.ts';
import { knownUrlsOf } from './ai/director.ts';
import type { WebsiteAnalysis } from './intelligence/types.ts';
import type { CaptionCue, CaptureInput, CreativeOptions, DeviceName, DeviceResult, Evaluation, JobMetrics, NarrationLang, PageRecord, Plan, ProgressEvent, QualityIssue, RunManifest, Scene, SceneRecord, Script } from './types.ts';

export { UrlGuardError };

export const DEFAULT_CREATIVE: CreativeOptions = { mode: 'professional', duration: 45, platform: 'web', captionStyle: 'subtitle' };

export function normalizeInput(input: Partial<CaptureInput>): CaptureInput {
  const devices = (Array.isArray(input.devices) ? input.devices : ['desktop', 'mobile']).filter((d): d is DeviceName => d in DEVICES);
  const narration: NarrationLang = input.narration === 'en' || input.narration === 'ar' ? input.narration : 'none';
  const c: Partial<CreativeOptions> = input.creative ?? {};
  const creative: CreativeOptions = {
    mode: c.mode === 'viral' || c.mode === 'story' ? c.mode : 'professional',
    duration: [15, 30, 45, 60, 90].includes(Number(c.duration)) ? (Number(c.duration) as CreativeOptions['duration']) : DEFAULT_CREATIVE.duration,
    platform: ['web', 'reels', 'shorts', 'youtube'].includes(String(c.platform)) ? (c.platform as CreativeOptions['platform']) : 'web',
    audience: c.audience?.trim().slice(0, 120) || undefined,
    tone: c.tone?.trim().slice(0, 60) || undefined,
    captionStyle: c.captionStyle === 'kicker' || c.captionStyle === 'none' ? c.captionStyle : 'subtitle',
  };
  return {
    url: String(input.url ?? ''),
    devices: devices.length ? Array.from(new Set(devices)) : ['desktop'],
    maxPages: Math.min(LIMITS.maxPages, Math.max(LIMITS.minPages, Math.round(Number(input.maxPages) || DEFAULTS.maxPages))),
    allowPrivate: Boolean(input.allowPrivate),
    mode: input.mode === 'directed' || input.mode === 'analyze' ? input.mode : 'scroll',
    director: input.director === 'ai' ? 'ai' : input.director === 'rules' ? 'rules' : undefined,
    refreshAnalysis: Boolean(input.refreshAnalysis),
    narration,
    voice: input.voice?.trim() || undefined,
    tts: input.tts === 'azure' || input.tts === 'elevenlabs' ? input.tts : undefined,
    autoApprove: Boolean(input.autoApprove),
    sceneIds: Array.isArray(input.sceneIds) ? input.sceneIds.map(String) : undefined,
    title: input.title?.trim() || undefined,
    accent: /^#[0-9a-f]{6}$/i.test(input.accent ?? '') ? input.accent : DEFAULTS.accent,
    vertical: input.vertical ?? false,
    creative,
  };
}

/** Keeps the free bytes on the data volume above a floor so a recording never dies half-written. */
export function assertStorageAvailable(dir: string, minFreeBytes = 300 * 1024 * 1024): void {
  try {
    const s = statfsSync(dir);
    const free = s.bavail * s.bsize;
    if (free < minFreeBytes) throw new Error(`The worker is out of storage (${Math.round(free / 1024 / 1024)} MB free). Delete older captures or add a volume.`);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('The worker is out of storage')) throw err;
    /* statfs unsupported: skip the check rather than block captures */
  }
}

export interface SiteInfo {
  title: string;
  description: string;
  siteName: string;
  finalUrl: string;
  pages: string[];
  plan?: Plan;
  evidence: PageEvidence;
  voice?: Voice;
}

/** Reads the entry page: brand, main pages, verbatim evidence and (for directed runs) a plan of scenes. */
export async function readSite(browser: Browser, entry: URL, input: CaptureInput, onProgress: (e: ProgressEvent) => void): Promise<SiteInfo> {
  onProgress({ stage: 'discover', message: input.mode === 'directed' ? 'Reading the site and looking for things worth showing…' : 'Reading the site and finding its main pages…', progress: 0.02 });
  const context = await browser.newContext(contextOptions(DEVICES.desktop));
  await guardContext(context, input.allowPrivate);
  const page = await context.newPage();
  try {
    await page.goto(entry.href, { waitUntil: 'domcontentloaded', timeout: DEFAULTS.navigationTimeoutMs });
    await settle(page);
    await dismissOverlays(page);
    const evidence = await page.evaluate(collectEvidenceInPage);
    const info = await page.evaluate(pageInfoInPage);
    const metrics = await documentMetrics(page);
    let plan: Plan | undefined;
    if (input.mode === 'directed') {
      const candidates = await page.evaluate(collectCandidatesInPage);
      plan = buildPlan({
        url: entry.href,
        siteName: siteNameFor(info, entry.hostname),
        headline: info.headings.find((h) => h.level === 'H1')?.text ?? '',
        description: info.description,
        candidates,
        pageLang: info.lang,
        scrollable: metrics.scrollHeight > DEVICES.desktop.viewport.height + 200,
      });
    }
    const links = await page.evaluate(collectLinksInPage);
    await context.close();
    return {
      title: info.title,
      description: info.description,
      siteName: siteNameFor(info, entry.hostname),
      finalUrl: page.url(),
      pages: [entry.href, ...rankLinks(entry, links, input.maxPages - 1 + 3)],
      plan,
      evidence,
    };
  } catch (err) {
    await context.close().catch(() => {});
    throw err;
  }
}

/** Writes the script for a directed, narrated run. Silent and scroll-through runs need no script. */
export async function writeScriptFor(site: SiteInfo, input: CaptureInput, url: string): Promise<Script | undefined> {
  if (input.mode !== 'directed' || input.narration === 'none' || !site.plan) return undefined;
  return writeScript({ evidence: site.evidence, plan: site.plan, options: input.creative ?? DEFAULT_CREATIVE, url, language: input.narration });
}

/** Lines for recording: the script's narration replaces the plan's placeholder lines. */
export function scenesWithScript(plan: Plan, input: CaptureInput, script?: Script, sceneIds?: string[]): Scene[] {
  let scenes = plan.scenes;
  if (sceneIds?.length) scenes = scenes.filter((s) => sceneIds.includes(s.id));
  if (!script) return scenes;
  const lines = new Map(script.scenes.map((s) => [s.id, s.narration]));
  return scenes.map((s) => (lines.has(s.id) ? { ...s, narration: lines.get(s.id) as Scene['narration'] } : s));
}

/** Turns scenes into video segments; holds are stretched to fit the narration. */
function sceneSegments(scenes: SceneRecord[], script: Script | undefined, lang: NarrationLang, fillSec: Record<string, number> = {}): SegmentSpec[] {
  return scenes
    .filter((s) => typeof s.actionStart === 'number' && typeof s.actionEnd === 'number')
    .map((s, i) => {
      const line = script?.scenes.find((x) => x.id === s.id);
      return {
        start: s.actionStart as number,
        end: s.actionEnd as number,
        caption: line?.onScreenText || s.caption || s.title,
        sub: script ? `${i + 1} / ${scenes.length}` : `Scene ${i + 1} of ${scenes.length}`,
        kicker: line?.onScreenText,
        captions: lang === 'none' ? undefined : s.captions,
        focus: s.focus,
        narrationFile: s.narrationFile,
        narrationDuration: s.narrationDuration,
        // Spoken line plus its padding, held longer when the timeline needs to fill the target.
        minDuration: s.narrationDuration ? s.narrationDuration + 0.6 + (fillSec[s.id] ?? 0) : undefined,
      };
    });
}

/** The scene priority the timeline uses to decide what to drop first when time is short. */
const KIND_PRIORITY: Record<Scene['kind'], number> = { intro: 10, journey: 9, listing: 8, feature: 7, detail: 6, toggle: 6, theme: 5, tabs: 5, language: 4, tour: 3, navigate: 3, gallery: 2, search: 2, custom: 1 };

/** Sizes the narrated storyboard to the target once the real clip lengths are known, and trims scenes whose actions outrun their lines. */
export function applyTimeline(narrated: NarratedScene[], script: Script | undefined, input: CaptureInput): { scenes: NarratedScene[]; script?: Script; timeline?: Timeline } {
  if (!narrated.length || input.narration === 'none' || !input.creative) return { scenes: narrated, script };
  const mode = input.creative.mode;
  const timeline = fitTimeline(
    narrated.map((s) => ({ id: s.id, priority: s.rationale?.priority ?? KIND_PRIORITY[s.kind] ?? 1, narrationSec: s.narrationDuration ?? 0, actionSec: actionSeconds(s) })),
    { mode, targetSec: input.creative.duration },
  );
  const kept = narrated.filter((s) => timeline.keptIds.includes(s.id));
  const scenes = kept.map((s) => {
    if (s.narrationDuration && actionSeconds(s) > s.narrationDuration + 0.9) return tightenScene(s, s.narrationDuration);
    // Fill becomes real footage: slower scrolls and a longer live hold rather than a frozen last frame.
    const fill = timeline.fillSec[s.id] ?? 0;
    return fill > 0 ? stretchScene(s, (s.narrationDuration ?? 0) + 0.6 + fill) : s;
  });
  const dropped = narrated.length - kept.length;
  const notes = dropped ? [`${dropped} scene${dropped === 1 ? '' : 's'} left out so the video meets the ${input.creative.duration}s target: ${narrated.filter((s) => timeline.droppedIds.includes(s.id)).map((s) => `“${s.title}”`).join(', ')}.`] : [];
  const tightened = kept.filter((s) => s.narrationDuration && actionSeconds(s) > s.narrationDuration + 0.9).length;
  if (tightened) notes.push(`${tightened} scene${tightened === 1 ? '' : 's'} had waits shortened so their footage plays at normal speed.`);
  const stretched = kept.filter((s) => (timeline.fillSec[s.id] ?? 0) > 0).length;
  if (stretched) notes.push(`${stretched} scene${stretched === 1 ? ' was' : 's were'} played longer than their lines (slower scrolls and longer holds) so the video reaches the ${input.creative.duration}s target.`);
  return {
    scenes,
    timeline,
    script: script ? { ...script, scenes: script.scenes.filter((s) => timeline.keptIds.includes(s.id)), warnings: [...script.warnings.filter((w) => !/left out to respect/.test(w)), ...notes] } : script,
  };
}

function pageSegments(pages: PageRecord[]): SegmentSpec[] {
  const usable = pages.filter((p) => typeof p.actionStart === 'number' && typeof p.actionEnd === 'number');
  return usable.map((p, i) => {
    const path = new URL(p.finalUrl || p.url).pathname.replace(/\/$/, '') || '/';
    return { start: p.actionStart as number, end: p.actionEnd as number, caption: p.caption || p.title, kicker: p.caption || p.title, sub: `${path} · ${i + 1} / ${usable.length}` };
  });
}

async function inspectShot(file: string): Promise<string | null> {
  try {
    const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'scale=16:16,format=gray', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 20 });
    const pixels = Array.from(raw.subarray(0, 256));
    const mean = pixels.reduce((a, b) => a + b, 0) / pixels.length;
    const variance = pixels.reduce((a, b) => a + (b - mean) ** 2, 0) / pixels.length;
    if (Math.sqrt(variance) < 3) return mean > 240 ? 'screenshot is almost entirely blank (white)' : 'screenshot is almost entirely blank';
    return null;
  } catch {
    return null;
  }
}

const ERROR_TITLE = /\b(404|403|500|not found|access denied|forbidden|just a moment|attention required|error|untitled)\b/i;

async function qualityChecks(devices: RunManifest['devices'], runDir: string, site: SiteInfo): Promise<QualityIssue[]> {
  const issues: QualityIssue[] = [];
  if (ERROR_TITLE.test(site.title) && site.title.length < 40) issues.push({ level: 'warn', message: `The page title looks like an error page: "${site.title}".` });
  for (const device of Object.values(devices)) {
    if (device.status !== 'done') continue;
    for (const file of [device.files.hero, device.files.full]) {
      if (!file) continue;
      const problem = await inspectShot(join(runDir, file));
      if (problem) issues.push({ level: 'warn', device: device.name, page: file, message: `${device.label} ${problem}: ${file}` });
    }
    const page = device.pages.find((p) => !p.error);
    if (page?.error) issues.push({ level: 'info', device: device.name, message: `${device.label}: ${page.error}` });
    for (const scene of device.scenes ?? []) {
      if (scene.error) issues.push({ level: 'info', device: device.name, message: `${device.label}, "${scene.title}": ${scene.error}` });
    }
  }
  return issues;
}

export type NarratedScene = Scene & { narrationFile?: string; narrationDuration?: number; captions?: CaptionCue[]; narrationError?: string };

async function synthesizeScenes(scenes: Scene[], input: CaptureInput, cacheDir: string, onProgress: (e: ProgressEvent) => void): Promise<NarratedScene[]> {
  if (input.narration === 'none') return scenes;
  mkdirSync(cacheDir, { recursive: true });
  const voice = resolveVoice(input.narration, input.voice);
  const performance = PERFORMANCE_BY_MODE[input.creative?.mode ?? 'professional'];
  const pacing = input.creative?.mode === 'viral' ? 0.7 : 1;
  const out = [];
  for (const [i, scene] of scenes.entries()) {
    onProgress({ stage: 'narrate', message: `Writing the narration (${input.narration === 'ar' ? 'Arabic' : 'English'}) · scene ${i + 1} of ${scenes.length}`, progress: 0.06 + (0.04 * i) / scenes.length });
    try {
      const audio = await narrate(scene.narration[input.narration], input.narration, { voice: voice.name, provider: input.tts, cacheDir, performance });
      out.push({ ...scene, narrationFile: audio.file, narrationDuration: audio.duration, captions: audio.captions, holdMs: Math.max(Math.round(scene.holdMs * pacing), Math.round((audio.duration + 0.5 + performance.pauseAfterMs / 1000) * 1000)) });
    } catch (err) {
      out.push({ ...scene, narrationError: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}

function videoStyle(input: CaptureInput, script?: Script): VideoStyle {
  return {
    mode: input.creative?.mode ?? 'professional',
    captionStyle: input.creative?.captionStyle ?? 'subtitle',
    openingText: script && input.narration !== 'none' ? openingLine(script, input.narration) : undefined,
    ctaText: script && input.narration !== 'none' ? script.cta[input.narration] : undefined,
  };
}

export interface CaptureOptions {
  outDir: string;
  onProgress?: (e: ProgressEvent) => void;
  plan?: Plan;
  script?: Script;
  /** Aborts recording between scenes when the runner gives up on the job. */
  signal?: AbortSignal;
  /** The website map the plan was directed from: `navigate` steps may only go to its discovered pages,
   *  and its screenshots are kept in the run folder next to the footage. */
  analysis?: WebsiteAnalysis;
}

export async function captureSite(rawInput: CaptureInput, options: CaptureOptions): Promise<RunManifest> {
  const input = normalizeInput(rawInput);
  const onProgress = options.onProgress ?? (() => {});
  const startedAt = new Date();
  const id = `${startedAt.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-${Math.random().toString(36).slice(2, 6)}`;
  const outDir = options.outDir;
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  assertStorageAvailable(outDir);
  const warnings: string[] = [];

  const entry = normalizeUrl(input.url);
  await assertSafeUrl(entry, { allowPrivate: input.allowPrivate });

  let browser: Browser | null = await chromium.launch();
  try {
    const site = await readSite(browser, entry, input, onProgress);
    const directed = input.mode === 'directed';
    const plan = directed ? (options.plan ?? site.plan) : undefined;
    let script = options.script ?? (plan ? await writeScriptFor(site, input, entry.href) : undefined);
    let scenes = plan ? scenesWithScript(plan, input, script, input.sceneIds) : [];
    // Lines are fitted to their fair share of the target before anything is spoken, so the storyboard keeps its
    // scenes; the script's notes say which lines were shortened.
    if (script && plan && scenes.length > 1 && input.narration !== 'none' && input.creative) {
      script = fitLines(script, scenes.map((s) => s.id), input.creative, input.narration).script;
      scenes = scenesWithScript(plan, input, script, input.sceneIds);
    }
    const captureStarted = Date.now();
    const knownUrls = options.analysis ? knownUrlsOf(options.analysis) : [];
    const narratedAll = directed ? await synthesizeScenes(scenes, input, join(outDir, 'narration'), onProgress) : [];
    const narrationErrors = narratedAll.filter((s): s is typeof s & { narrationError: string } => 'narrationError' in s).map((s) => s.narrationError);
    if (narrationErrors.length) warnings.push(`Narration unavailable: ${narrationErrors[0]}`);
    // With the real clip lengths known, size the storyboard to the target before anything is recorded.
    const sized = applyTimeline(narratedAll, script, input);
    const narrated = sized.scenes;
    script = sized.script ?? script;
    const timeline = sized.timeline;
    if (timeline?.droppedIds.length) warnings.push(`${timeline.droppedIds.length} scene${timeline.droppedIds.length === 1 ? '' : 's'} left out to meet the ${input.creative?.duration}s target.`);
    if (timeline && !timeline.withinTolerance) warnings.push(`The ${input.creative?.duration}s target cannot be met exactly: about ${timeline.projectedSec}s expected.`);
    const spokenLang: 'en' | 'ar' = input.narration === 'ar' ? 'ar' : 'en';
    const narrationChars = directed && input.narration !== 'none' ? narrated.reduce((a, s) => a + s.narration[spokenLang].length, 0) : 0;
    const narrationProvider = directed && input.narration !== 'none' ? resolveVoice(input.narration, input.voice).provider : undefined;
    const siteName = input.title || site.siteName;
    const devices: RunManifest['devices'] = {};
    const deviceList = input.devices;
    const share = directed ? 0.82 / deviceList.length : 0.9 / deviceList.length;

    for (const [i, name] of deviceList.entries()) {
      options.signal?.throwIfAborted();
      // The browser is closed after each device's overlay rendering to free memory for ffmpeg.
      browser = browser ?? await chromium.launch();
      const profile = DEVICES[name];
      const from = 0.1 + share * i;
      const deviceDir = join(outDir, name);
      mkdirSync(deviceDir, { recursive: true });
      let pages: PageRecord[] = [];
      let scenesOut: SceneRecord[] = [];
      let shots: { hero: string; full: string } | undefined;
      try {
        onProgress({ stage: `record:${name}`, message: `Opening the ${profile.label.toLowerCase()} browser…`, progress: from });
        const raw = directed
          ? await recordScenes(browser as Browser, profile, narrated, deviceDir, input, onProgress, [from, from + share * 0.7], options.signal, knownUrls)
          : await recordPages(browser as Browser, profile, site.pages, deviceDir, input, onProgress, [from, from + share * 0.65], options.signal);
        pages = raw.pages;
        scenesOut = raw.scenes;
        shots = raw.shots;
        options.signal?.throwIfAborted();
        onProgress({ stage: `edit:${name}`, message: `Editing the ${profile.label.toLowerCase()} walkthrough…`, progress: from + share * 0.7 });
        const segments = directed ? sceneSegments(scenesOut, script, input.narration, timeline?.fillSec) : pageSegments(pages);
        const overlays = await renderVideoOverlays(browser as Browser, {
          rawVideoPath: raw.videoPath,
          profile,
          segments,
          site: { name: siteName, url: entry.href.replace(/\/$/, ''), hostname: entry.hostname, accent: input.accent ?? DEFAULTS.accent },
          outDir: deviceDir,
          vertical: name === 'mobile' && input.vertical,
          style: videoStyle(input, script),
        });
        // Chromium is closed before any ffmpeg work: rendering runs inside the container's
        // remaining memory on its own.
        await browser?.close().catch(() => {});
        browser = null;
        const video = await assembleVideo({
          rawVideoPath: raw.videoPath,
          profile,
          segments,
          site: { name: siteName, url: entry.href.replace(/\/$/, ''), hostname: entry.hostname, accent: input.accent ?? DEFAULTS.accent },
          outDir: deviceDir,
          vertical: name === 'mobile' && input.vertical,
          style: videoStyle(input, script),
          onProgress: (p) => onProgress({ stage: `edit:${name}`, message: p.message, progress: from + share * (0.7 + 0.28 * p.progress) }),
        }, overlays);
        onProgress({ stage: `edit:${name}`, message: 'Checking the rendered video…', progress: from + share * 0.98 });
        const evaluation: Evaluation = await evaluateTechnical(video.file, { width: profile.video.width, height: profile.video.height, narrationExpected: input.narration !== 'none', script, targetSec: directed ? input.creative?.duration : undefined });
        const firstOk = directed ? (shots ? { screenshots: shots } : undefined) : pages.find((p) => !p.error && p.screenshots);
        const rel = (p?: string) => (p ? relative(outDir, p) : undefined);
        const result: DeviceResult = {
          name,
          label: profile.label,
          status: 'done',
          width: profile.video.width,
          height: profile.video.height,
          files: { video: rel(video.file), poster: rel(video.poster), vertical: rel(video.vertical), hero: rel(firstOk?.screenshots?.hero), full: rel(firstOk?.screenshots?.full) },
          videoDuration: video.duration,
          chapters: video.chapters,
          pages: pages.map((p) => ({ ...p, screenshots: p.screenshots ? { hero: rel(p.screenshots.hero), full: rel(p.screenshots.full) } : undefined })),
          scenes: scenesOut.map((s) => ({ ...s, narrationFile: rel(s.narrationFile) })),
          evaluation,
        };
        if (name === 'desktop' && firstOk?.screenshots?.hero) result.files.social = rel(await extractSocialCard(firstOk.screenshots.hero, deviceDir));
        devices[name] = result;
        const failed = directed ? scenesOut.filter((s) => s.error && typeof s.actionStart !== 'number') : pages.filter((p) => p.error);
        if (failed.length) warnings.push(`${profile.label}: ${failed.length} ${directed ? 'scene(s)' : 'page(s)'} could not be recorded.`);
        const failedChecks = evaluation.checks.filter((c) => !c.passed);
        if (failedChecks.length) warnings.push(`${profile.label}: ${failedChecks.map((c) => c.label).join(', ')} below target.`);
      } catch (err) {
        if (options.signal?.aborted) throw err;
        devices[name] = {
          name, label: profile.label, status: 'error', error: err instanceof Error ? err.message : String(err),
          width: profile.video.width, height: profile.video.height, files: {}, chapters: [], pages, scenes: scenesOut,
        };
        warnings.push(`${profile.label} capture failed: ${devices[name].error}`);
      }
    }

    if (!Object.values(devices).some((d) => d.status === 'done')) {
      const reasons = Object.values(devices).map((d) => `${d.label}: ${d.error ?? 'unknown error'}`).join(' | ');
      throw new Error(`No video could be produced. ${reasons}`);
    }

    const finishedAt = new Date();
    const manifest: RunManifest = {
      version: 1,
      id,
      url: entry.href,
      finalUrl: site.finalUrl,
      title: site.title,
      description: site.description,
      siteName,
      accent: input.accent ?? DEFAULTS.accent,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - startedAt.getTime(),
      maxPages: input.maxPages,
      pages: directed ? [] : (Object.values(devices)[0]?.pages ?? []).filter((p) => !p.error).map((p) => ({ url: p.finalUrl || p.url, title: p.caption || p.title })),
      devices,
      warnings,
      quality: [],
      plan,
      mode: directed ? 'directed' : 'scroll',
      narration: input.narration,
      script,
      ...(timeline ? { timeline: { targetSec: timeline.targetSec, projectedSec: timeline.projectedSec, withinTolerance: timeline.withinTolerance, droppedSceneIds: timeline.droppedIds, fillSec: timeline.fillSec } } : {}),
      metrics: {
        captureMs: Date.now() - captureStarted,
        ...(narrationChars ? { narrationChars, narrationProvider } : {}),
        ...(script?.usage?.completionTokens ? { llmTokens: (script.usage.promptTokens ?? 0) + (script.usage.completionTokens ?? 0) } : {}),
      },
    };
    manifest.quality = await qualityChecks(devices, outDir, site);
    manifest.release = releaseOf(manifest);
    // The run folder was wiped at the start; put the map's screenshots back so the storyboard keeps its thumbnails.
    if (options.analysis) copyShotsInto(new AnalysisStore(dirname(dirname(resolve(outDir)))), options.analysis, outDir);
    writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    onProgress({ stage: 'done', message: 'Done', progress: 1 });
    return manifest;
  } finally {
    await browser?.close().catch(() => {});
  }
}

/** Approval state of a finished capture: every blocking technical check on every device must pass. */
export function releaseOf(manifest: RunManifest): NonNullable<RunManifest['release']> {
  const blockers = Object.values(manifest.devices).flatMap((d) => (d.status === 'done' ? releaseBlockersOf(d.evaluation).map((b) => `${d.label}: ${b}`) : d.status === 'error' ? [`${d.label}: capture failed (${d.error ?? 'unknown'})`] : []));
  // The gate judges the script as it was spoken, not the writer's notes: a warning that an ungrounded model
  // line was replaced says the system worked, not that the cut carries an unsupported claim.
  const ungrounded = manifest.script ? scriptBlockers(manifest.script, manifest.plan).map((b) => `Script: ${b}`) : [];
  return { approved: blockers.length === 0 && ungrounded.length === 0, blockers: [...blockers, ...ungrounded], ...(manifest.release?.overridden ? { overridden: true } : {}) };
}

/** Re-edits a finished capture from its raw footage, e.g. with another narration language or an edited script. No re-recording. */
export async function rerender(previous: RunManifest, input: Partial<CaptureInput>, options: CaptureOptions & { rerender: { narration: NarrationLang; voice?: string; script?: Script } }): Promise<RunManifest> {
  const runDir = options.outDir;
  const onProgress = options.onProgress ?? (() => {});
  const manifest: RunManifest = JSON.parse(JSON.stringify(previous));
  const narration: NarrationLang = options.rerender.narration;
  const merged: CaptureInput = { ...normalizeInput({ ...previousInput(previous, input), narration }), ...(input.creative ? { creative: normalizeInput({ creative: input.creative }).creative } : {}) };
  let script = options.rerender.script ?? previous.script;
  let browser: Browser | null = await chromium.launch();
  try {
    const approved = new Set((Object.values(previous.devices)[0]?.scenes ?? []).map((s) => s.id));
    let scenes = scenesWithScript({ version: 1, scenes: previous.plan?.scenes ?? [], notes: [], skipped: [] }, merged, script, Array.from(approved));
    if (script && scenes.length > 1 && merged.narration !== 'none' && merged.creative) {
      script = fitLines(script, scenes.map((s) => s.id), merged.creative, merged.narration).script;
      scenes = scenesWithScript({ version: 1, scenes: previous.plan?.scenes ?? [], notes: [], skipped: [] }, merged, script, Array.from(approved));
    }
    const narratedAll = await synthesizeScenes(scenes, merged, join(runDir, 'narration'), (e) => onProgress({ ...e, progress: 0.05 + e.progress * 0.5 }));
    const sized = applyTimeline(narratedAll, script ?? undefined, merged);
    const narrated = sized.scenes;
    script = sized.script ?? script;
    const timeline = sized.timeline;
    if (script) manifest.script = script;
    if (timeline) manifest.timeline = { targetSec: timeline.targetSec, projectedSec: timeline.projectedSec, withinTolerance: timeline.withinTolerance, droppedSceneIds: timeline.droppedIds, fillSec: timeline.fillSec };
    const byId = new Map(narrated.map((s) => [s.id, s]));
    const names = Object.keys(previous.devices) as DeviceName[];
    for (const [i, name] of names.entries()) {
      options.signal?.throwIfAborted();
      const before = previous.devices[name];
      if (!before || before.status !== 'done') continue;
      const profile = DEVICES[name];
      const deviceDir = join(runDir, name);
      onProgress({ stage: `edit:${name}`, message: `Re-editing the ${profile.label.toLowerCase()} cut…`, progress: 0.1 + (0.9 * i) / names.length });
      const scenesOut: SceneRecord[] = (before.scenes ?? []).map((s) => {
        const n = byId.get(s.id) as NarratedScene | undefined;
        return { ...s, narrationFile: n?.narrationFile, narrationDuration: n?.narrationDuration, captions: n?.captions };
      });
      const overlays = await renderVideoOverlays(browser as Browser, {
        rawVideoPath: join(runDir, 'raw', `${name}.webm`),
        profile,
        segments: sceneSegments(scenesOut, script, narration, timeline?.fillSec),
        site: { name: previous.siteName, url: previous.url.replace(/\/$/, ''), hostname: new URL(previous.url).hostname, accent: previous.accent },
        outDir: deviceDir,
        vertical: Boolean(before.files.vertical),
        style: videoStyle(merged, script),
      });
      await browser?.close().catch(() => {});
      browser = null;
      const video = await assembleVideo({
        rawVideoPath: join(runDir, 'raw', `${name}.webm`),
        profile,
        segments: sceneSegments(scenesOut, script, narration, timeline?.fillSec),
        site: { name: previous.siteName, url: previous.url.replace(/\/$/, ''), hostname: new URL(previous.url).hostname, accent: previous.accent },
        outDir: deviceDir,
        vertical: Boolean(before.files.vertical),
        style: videoStyle(merged, script),
        onProgress: (p) => onProgress({ stage: `edit:${name}`, message: p.message, progress: 0.1 + (0.9 * (i + p.progress)) / names.length }),
      }, overlays);
      if (names[i + 1]) browser = await chromium.launch();
      const evaluation = await evaluateTechnical(video.file, { width: profile.video.width, height: profile.video.height, narrationExpected: narration !== 'none', script, targetSec: merged.creative?.duration });
      const rel = (p?: string) => (p ? relative(runDir, p) : undefined);
      manifest.devices[name] = {
        ...before,
        files: { ...before.files, video: rel(video.file), poster: rel(video.poster), vertical: rel(video.vertical) },
        videoDuration: video.duration,
        chapters: video.chapters,
        scenes: scenesOut.map((s) => ({ ...s, narrationFile: rel(s.narrationFile) })),
        evaluation,
      };
    }
    manifest.narration = narration;
    if (script) manifest.script = script;
    const m = manifest.metrics ?? {};
    const spokenLang: 'en' | 'ar' = narration === 'ar' ? 'ar' : 'en';
    manifest.metrics = { ...m, ...(narration !== 'none' ? { narrationChars: narrated.reduce((a, s) => a + s.narration[spokenLang].length, 0), narrationProvider: resolveVoice(narration, merged.voice).provider } : { narrationChars: 0 }) };
    manifest.finishedAt = new Date().toISOString();
    manifest.warnings = [];
    if (timeline?.droppedIds.length) manifest.warnings.push(`${timeline.droppedIds.length} scene${timeline.droppedIds.length === 1 ? '' : 's'} left out to meet the ${timeline.targetSec}s target.`);
    const errors = narrated.filter((s): s is typeof s & { narrationError: string } => 'narrationError' in s).map((s) => s.narrationError);
    if (errors.length) manifest.warnings.push(`Narration unavailable: ${errors[0]}`);
    manifest.release = releaseOf(manifest);
    writeFileSync(join(runDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    onProgress({ stage: 'done', message: 'Done', progress: 1 });
    return manifest;
  } finally {
    await browser?.close().catch(() => {});
  }
}

function previousInput(previous: RunManifest, input: Partial<CaptureInput>): Partial<CaptureInput> {
  return { url: previous.url, narration: input.narration ?? previous.narration, voice: input.voice, tts: input.tts, ...(previous.script ? { creative: { ...(DEFAULT_CREATIVE ?? {}), mode: previous.script.mode, duration: previous.script.duration, platform: previous.script.platform } } : {}) };
}

export function loadManifest(runDir: string): RunManifest {
  return JSON.parse(readFileSync(join(runDir, 'manifest.json'), 'utf8'));
}
