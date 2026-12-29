import { chromium, type Browser } from 'playwright';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { execFileSync } from 'node:child_process';
import { DEVICES, DEFAULTS, LIMITS } from './config.ts';
import { collectLinksInPage, pageInfoInPage, rankLinks, captionFor, siteNameFor } from './discover.ts';
import { assertSafeUrl, normalizeUrl, UrlGuardError } from './guard.ts';
import { collectCandidatesInPage, buildPlan } from './director.ts';
import { contextOptions, dismissOverlays, documentMetrics, guardContext, settle } from './browser.ts';
import { recordPages, recordScenes } from './record.ts';
import { produceVideo, extractSocialCard, type SegmentSpec } from './post.ts';
import { narrate, type Voice, resolveVoice } from './narrate.ts';
import type { CaptureInput, DeviceName, DeviceResult, NarrationLang, PageRecord, Plan, ProgressEvent, QualityIssue, RunManifest, Scene, SceneRecord } from './types.ts';

export { UrlGuardError };

export function normalizeInput(input: Partial<CaptureInput>): CaptureInput {
  const devices = (Array.isArray(input.devices) ? input.devices : ['desktop', 'mobile']).filter((d): d is DeviceName => d in DEVICES);
  const narration: NarrationLang = input.narration === 'en' || input.narration === 'ar' ? input.narration : 'none';
  return {
    url: String(input.url ?? ''),
    devices: devices.length ? Array.from(new Set(devices)) : ['desktop'],
    maxPages: Math.min(LIMITS.maxPages, Math.max(LIMITS.minPages, Math.round(Number(input.maxPages) || DEFAULTS.maxPages))),
    allowPrivate: Boolean(input.allowPrivate),
    mode: input.mode === 'directed' ? 'directed' : 'scroll',
    narration,
    voice: input.voice?.trim() || undefined,
    tts: input.tts === 'azure' || input.tts === 'elevenlabs' ? input.tts : undefined,
    autoApprove: Boolean(input.autoApprove),
    sceneIds: Array.isArray(input.sceneIds) ? input.sceneIds.map(String) : undefined,
    title: input.title?.trim() || undefined,
    accent: /^#[0-9a-f]{6}$/i.test(input.accent ?? '') ? input.accent : DEFAULTS.accent,
    vertical: input.vertical ?? false,
  };
}

export interface SiteInfo {
  title: string;
  description: string;
  siteName: string;
  finalUrl: string;
  pages: string[];
  plan?: Plan;
  voice?: Voice;
}

/** Reads the entry page: brand, main pages, and (for directed runs) a plan of scenes. */
export async function readSite(browser: Browser, entry: URL, input: CaptureInput, onProgress: (e: ProgressEvent) => void): Promise<SiteInfo> {
  onProgress({ stage: 'discover', message: input.mode === 'directed' ? 'Reading the site and looking for things worth showing…' : 'Reading the site and finding its main pages…', progress: 0.02 });
  const context = await browser.newContext(contextOptions(DEVICES.desktop));
  await guardContext(context, input.allowPrivate);
  const page = await context.newPage();
  try {
    await page.goto(entry.href, { waitUntil: 'domcontentloaded', timeout: DEFAULTS.navigationTimeoutMs });
    await settle(page);
    await dismissOverlays(page);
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
    };
  } catch (err) {
    await context.close().catch(() => {});
    throw err;
  }
}

/** Turns scenes into video segments; holds are stretched to fit the narration. */
function sceneSegments(scenes: SceneRecord[], total: number): SegmentSpec[] {
  return scenes
    .filter((s) => typeof s.actionStart === 'number' && typeof s.actionEnd === 'number')
    .map((s, i) => ({
      start: s.actionStart as number,
      end: s.actionEnd as number,
      caption: s.caption || s.title,
      sub: `Scene ${i + 1} of ${total}`,
      focus: s.focus,
      narrationFile: s.narrationFile,
      minDuration: s.narrationDuration ? s.narrationDuration + 1.1 : undefined,
    }));
}

function pageSegments(pages: PageRecord[]): SegmentSpec[] {
  const usable = pages.filter((p) => typeof p.actionStart === 'number' && typeof p.actionEnd === 'number');
  return usable.map((p, i) => {
    const path = new URL(p.finalUrl || p.url).pathname.replace(/\/$/, '') || '/';
    return { start: p.actionStart as number, end: p.actionEnd as number, caption: p.caption || p.title, sub: `${path} · ${i + 1} / ${usable.length}` };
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

export type NarratedScene = Scene & { narrationFile?: string; narrationDuration?: number; narrationError?: string };

async function synthesizeScenes(scenes: Plan['scenes'], input: CaptureInput, cacheDir: string, onProgress: (e: ProgressEvent) => void): Promise<NarratedScene[]> {
  if (input.narration === 'none') return scenes;
  mkdirSync(cacheDir, { recursive: true });
  const voice = resolveVoice(input.narration, input.voice);
  const out = [];
  for (const [i, scene] of scenes.entries()) {
    onProgress({ stage: 'narrate', message: `Writing the narration (${input.narration === 'ar' ? 'Arabic' : 'English'}) · scene ${i + 1} of ${scenes.length}`, progress: 0.06 + (0.04 * i) / scenes.length });
    try {
      const audio = await narrate(scene.narration[input.narration], input.narration, { voice: voice.name, provider: input.tts, cacheDir });
      out.push({ ...scene, narrationFile: audio.file, narrationDuration: audio.duration, holdMs: Math.max(scene.holdMs, Math.round((audio.duration + 0.9) * 1000)) });
    } catch (err) {
      out.push({ ...scene, narrationError: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}

export async function captureSite(rawInput: CaptureInput, options: { outDir: string; onProgress?: (e: ProgressEvent) => void; plan?: Plan }): Promise<RunManifest> {
  const input = normalizeInput(rawInput);
  const onProgress = options.onProgress ?? (() => {});
  const startedAt = new Date();
  const id = `${startedAt.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-${Math.random().toString(36).slice(2, 6)}`;
  const outDir = options.outDir;
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const warnings: string[] = [];

  const entry = normalizeUrl(input.url);
  await assertSafeUrl(entry, { allowPrivate: input.allowPrivate });

  const browser = await chromium.launch();
  try {
    const site = await readSite(browser, entry, input, onProgress);
    const directed = input.mode === 'directed';
    const plan = directed ? (options.plan ?? site.plan) : undefined;
    let scenes = plan?.scenes ?? [];
    if (directed && input.sceneIds?.length) scenes = scenes.filter((s) => input.sceneIds?.includes(s.id));
    const narrated = directed ? await synthesizeScenes(scenes, input, join(outDir, 'narration'), onProgress) : [];
    const narrationErrors = narrated.filter((s): s is typeof s & { narrationError: string } => 'narrationError' in s).map((s) => s.narrationError);
    if (narrationErrors.length) warnings.push(`Narration unavailable: ${narrationErrors[0]}`);
    const siteName = input.title || site.siteName;
    const devices: RunManifest['devices'] = {};
    const deviceList = input.devices;
    const share = directed ? 0.82 / deviceList.length : 0.9 / deviceList.length;

    for (const [i, name] of deviceList.entries()) {
      const profile = DEVICES[name];
      const from = (directed ? 0.1 : 0.1) + share * i;
      const deviceDir = join(outDir, name);
      mkdirSync(deviceDir, { recursive: true });
      let pages: PageRecord[] = [];
      let scenesOut: SceneRecord[] = [];
      let shots: { hero: string; full: string } | undefined;
      try {
        onProgress({ stage: `record:${name}`, message: `Opening the ${profile.label.toLowerCase()} browser…`, progress: from });
        const raw = directed
          ? await recordScenes(browser, profile, narrated, deviceDir, input, onProgress, [from, from + share * 0.7])
          : await recordPages(browser, profile, site.pages, deviceDir, input, onProgress, [from, from + share * 0.65]);
        pages = raw.pages;
        scenesOut = raw.scenes;
        shots = raw.shots;
        onProgress({ stage: `edit:${name}`, message: `Editing the ${profile.label.toLowerCase()} walkthrough…`, progress: from + share * 0.7 });
        const segments = directed ? sceneSegments(scenesOut, scenesOut.length) : pageSegments(pages);
        const video = await produceVideo(browser, {
          rawVideoPath: raw.videoPath,
          profile,
          segments,
          site: { name: siteName, url: entry.href.replace(/\/$/, ''), hostname: entry.hostname, accent: input.accent ?? DEFAULTS.accent },
          outDir: deviceDir,
          vertical: name === 'mobile' && input.vertical,
          onProgress: (p) => onProgress({ stage: `edit:${name}`, message: p.message, progress: from + share * (0.7 + 0.28 * p.progress) }),
        });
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
        };
        if (name === 'desktop' && firstOk?.screenshots?.hero) result.files.social = rel(await extractSocialCard(firstOk.screenshots.hero, deviceDir));
        devices[name] = result;
        const failed = directed ? scenesOut.filter((s) => s.error && typeof s.actionStart !== 'number') : pages.filter((p) => p.error);
        if (failed.length) warnings.push(`${profile.label}: ${failed.length} ${directed ? 'scene(s)' : 'page(s)'} could not be recorded.`);
      } catch (err) {
        devices[name] = {
          name, label: profile.label, status: 'error', error: err instanceof Error ? err.message : String(err),
          width: profile.video.width, height: profile.video.height, files: {}, chapters: [], pages, scenes: scenesOut,
        };
        warnings.push(`${profile.label} capture failed: ${devices[name].error}`);
      }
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
    };
    manifest.quality = await qualityChecks(devices, outDir, site);
    writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    onProgress({ stage: 'done', message: 'Done', progress: 1 });
    return manifest;
  } finally {
    await browser.close();
  }
}

/** Re-edits a finished capture from its raw footage, e.g. with narration in another language. No re-recording. */
export async function rerender(previous: RunManifest, input: Partial<CaptureInput>, options: { outDir: string; onProgress?: (e: ProgressEvent) => void }): Promise<RunManifest> {
  const runDir = options.outDir;
  const onProgress = options.onProgress ?? (() => {});
  const manifest: RunManifest = JSON.parse(JSON.stringify(previous));
  const narration: NarrationLang = input.narration === 'en' || input.narration === 'ar' ? input.narration : 'none';
  const browser = await chromium.launch();
  try {
    const approved = new Set((Object.values(previous.devices)[0]?.scenes ?? []).map((s) => s.id));
    const scenes = (previous.plan?.scenes ?? []).filter((s) => approved.has(s.id));
    const narrated = await synthesizeScenes(scenes, { ...normalizeInput(previousInput(previous, input)), narration }, join(runDir, 'narration'), (e) => onProgress({ ...e, progress: 0.05 + e.progress * 0.5 }));
    const byId = new Map(narrated.map((s) => [s.id, s]));
    const names = Object.keys(previous.devices) as DeviceName[];
    for (const [i, name] of names.entries()) {
      const before = previous.devices[name];
      if (!before || before.status !== 'done') continue;
      const profile = DEVICES[name];
      const deviceDir = join(runDir, name);
      onProgress({ stage: `edit:${name}`, message: `Re-editing the ${profile.label.toLowerCase()} cut…`, progress: 0.1 + (0.9 * i) / names.length });
      const scenesOut: SceneRecord[] = (before.scenes ?? []).map((s) => {
        const n = byId.get(s.id) as NarratedScene | undefined;
        return { ...s, narrationFile: n?.narrationFile, narrationDuration: n?.narrationDuration };
      });
      const video = await produceVideo(browser, {
        rawVideoPath: join(runDir, 'raw', `${name}.webm`),
        profile,
        segments: sceneSegments(scenesOut, scenesOut.length),
        site: { name: previous.siteName, url: previous.url.replace(/\/$/, ''), hostname: new URL(previous.url).hostname, accent: previous.accent },
        outDir: deviceDir,
        vertical: Boolean(before.files.vertical),
        onProgress: (p) => onProgress({ stage: `edit:${name}`, message: p.message, progress: 0.1 + (0.9 * (i + p.progress)) / names.length }),
      });
      const rel = (p?: string) => (p ? relative(runDir, p) : undefined);
      manifest.devices[name] = {
        ...before,
        files: { ...before.files, video: rel(video.file), poster: rel(video.poster), vertical: rel(video.vertical) },
        videoDuration: video.duration,
        chapters: video.chapters,
        scenes: scenesOut.map((s) => ({ ...s, narrationFile: rel(s.narrationFile) })),
      };
    }
    manifest.narration = narration;
    manifest.finishedAt = new Date().toISOString();
    manifest.warnings = [];
    const errors = narrated.filter((s): s is typeof s & { narrationError: string } => 'narrationError' in s).map((s) => s.narrationError);
    if (errors.length) manifest.warnings.push(`Narration unavailable: ${errors[0]}`);
    writeFileSync(join(runDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    onProgress({ stage: 'done', message: 'Done', progress: 1 });
    return manifest;
  } finally {
    await browser.close();
  }
}

function previousInput(previous: RunManifest, input: Partial<CaptureInput>): Partial<CaptureInput> {
  return { url: previous.url, narration: input.narration ?? previous.narration, voice: input.voice, tts: input.tts };
}

export function loadManifest(runDir: string): RunManifest {
  return JSON.parse(readFileSync(join(runDir, 'manifest.json'), 'utf8'));
}
