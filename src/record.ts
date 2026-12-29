import type { Browser, Page } from 'playwright';
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULTS } from './config.ts';
import { captionFor, dismissBannersInPage, pageInfoInPage, smoothScrollToInPage, maxScroll } from './discover.ts';
import { CURSOR_INIT_SCRIPT, cursorClick, cursorHide, cursorMoveTo, locateTargetInPage, unsafeReason } from './director.ts';
import { contextOptions, dismissOverlays, guardContext, keyOf, settle, sleep, triggerLazyContent } from './browser.ts';
import { normalizeUrl } from './guard.ts';
import type { CaptureInput, DeviceProfile, PageRecord, ProgressEvent, Scene, SceneRecord } from './types.ts';

export interface RawRecording {
  profile: DeviceProfile;
  pages: PageRecord[];
  scenes: SceneRecord[];
  /** Raw footage, kept so the video can be re-edited without re-recording. */
  videoPath: string;
  videoDir: string;
  shots?: { hero: string; full: string };
}

async function screenshots(page: Page, dir: string): Promise<{ hero: string; full: string }> {
  mkdirSync(dir, { recursive: true });
  const hero = join(dir, 'hero.png');
  const full = join(dir, 'full.png');
  await page.screenshot({ path: hero });
  await page.screenshot({ path: full, fullPage: true });
  return { hero, full };
}

async function openRecording(browser: Browser, profile: DeviceProfile, input: CaptureInput, cursor: boolean, outDir: string) {
  // Keep the raw footage on the same filesystem as the run folder: /tmp may be a
  // different device from a mounted data volume, and rename() cannot cross devices.
  const videoDir = mkdtempSync(join(outDir, '.video-'));
  const context = await browser.newContext(contextOptions(profile, videoDir));
  if (cursor) await context.addInitScript(CURSOR_INIT_SCRIPT);
  await guardContext(context, input.allowPrivate);
  const page = await context.newPage();
  return { context, page, videoDir, video: page.video(), startedAt: Date.now() };
}

async function finishRecording(recording: Awaited<ReturnType<typeof openRecording>>, outDir: string, name: string) {
  await recording.context.close();
  const tempPath = recording.video ? await recording.video.path() : undefined;
  if (!tempPath) throw new Error('Recording failed: no video was produced.');
  const rawDir = join(outDir, '..', 'raw');
  mkdirSync(rawDir, { recursive: true });
  const videoPath = join(rawDir, `${name}.webm`);
  try {
    renameSync(tempPath, videoPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    copyFileSync(tempPath, videoPath);
    unlinkSync(tempPath);
  }
  rmSync(recording.videoDir, { recursive: true, force: true });
  return videoPath;
}

async function scrollTo(page: Page, to: 'top' | 'bottom' | number, ms?: number): Promise<void> {
  const target = to === 'bottom' ? await page.evaluate(maxScroll) : to === 'top' ? 0 : to;
  if (target < 4 && to !== 'bottom') {
    await page.evaluate(() => window.scrollTo(0, 0));
    return;
  }
  const duration = ms ?? Math.min(12_000, Math.max(1_500, target * 2.5));
  await page.evaluate(smoothScrollToInPage, { y: target, ms: duration });
}

/** Scroll mode: visits up to N pages, screenshots each, then films a slow top-to-bottom scroll. */
export async function recordPages(
  browser: Browser,
  profile: DeviceProfile,
  candidates: string[],
  outDir: string,
  input: CaptureInput,
  onProgress: (e: ProgressEvent) => void,
  progressRange: [number, number],
  signal?: AbortSignal,
): Promise<RawRecording> {
  const recording = await openRecording(browser, profile, input, false, outDir);
  const { page, startedAt } = recording;
  const records: PageRecord[] = [];
  const visited = new Set<string>();

  for (const url of candidates) {
    signal?.throwIfAborted();
    const done = records.filter((r) => !r.error).length;
    if (done >= input.maxPages) break;
    const [from, to] = progressRange;
    const position = done + 1;
    onProgress({
      stage: `record:${profile.name}`,
      message: `Recording ${profile.label.toLowerCase()} · page ${position} of ${input.maxPages}`,
      progress: from + ((to - from) * (position - 1)) / input.maxPages,
    });
    const index = records.length;
    const dir = join(outDir, `page-${position}`);
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: DEFAULTS.navigationTimeoutMs });
      const finalUrl = page.url();
      if (visited.has(keyOf(finalUrl))) continue;
      visited.add(keyOf(finalUrl));
      await settle(page);
      await dismissOverlays(page);
      const info = await page.evaluate(pageInfoInPage);
      await triggerLazyContent(page);
      const shots = await screenshots(page, dir);

      const actionStart = (Date.now() - startedAt) / 1000;
      await sleep(1_800);
      const distance = await page.evaluate(maxScroll);
      const duration = Math.min(12_000, Math.max(2_200, (distance / profile.scrollSpeed) * 1000));
      if (distance > 4) await page.evaluate(smoothScrollToInPage, { y: distance, ms: duration });
      await sleep(1_200);
      const actionEnd = (Date.now() - startedAt) / 1000;

      records.push({ ...info, url, finalUrl, index, caption: captionFor(info, url), actionStart, actionEnd, screenshots: shots });
    } catch (err) {
      visited.add(keyOf(url));
      records.push({
        url, finalUrl: url, index, caption: new URL(url).hostname, title: '', description: '', siteName: '', ogTitle: '', ogImage: '', lang: '', favicon: '',
        scrollHeight: 0, wordCount: 0, headings: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const videoPath = await finishRecording(recording, outDir, profile.name);
  return { profile, pages: records, scenes: [], videoPath, videoDir: '' };
}

/** Directed mode: performs the approved scenes with a visible cursor, zoom targets and timed holds. */
export async function recordScenes(
  browser: Browser,
  profile: DeviceProfile,
  scenes: Array<Scene & { narrationFile?: string; narrationDuration?: number; captions?: import('./types.ts').CaptionCue[] }>,
  outDir: string,
  input: CaptureInput,
  onProgress: (e: ProgressEvent) => void,
  progressRange: [number, number],
  signal?: AbortSignal,
  /** Pages the explorer discovered; `navigate` steps may only go to these. */
  knownUrls?: string[],
): Promise<RawRecording> {
  const recording = await openRecording(browser, profile, input, true, outDir);
  const { page, startedAt } = recording;
  const records: SceneRecord[] = [];
  const entry = new URL(scenes[0]?.url ?? input.url);
  const recordingUrls = knownUrls ? new Set(knownUrls.map(keyOf)) : undefined;
  // "Never leaves the site", enforced while recording and not only by label: a button may open another site
  // through script however harmless it is named. Main-frame navigations to other origins are aborted and
  // pop-ups are closed at once; everything else falls through to the address guard.
  await page.route('**/*', (route) => {
    const request = route.request();
    if (request.isNavigationRequest() && request.frame() === page.mainFrame() && new URL(request.url()).origin !== entry.origin) return route.abort('blockedbyclient');
    return route.fallback();
  });
  recording.context.on('page', (popup) => { void popup.close().catch(() => {}); });
  let shots: { hero: string; full: string } | undefined;

  for (const [index, scene] of scenes.entries()) {
    signal?.throwIfAborted();
    const [from, to] = progressRange;
    onProgress({
      stage: `record:${profile.name}`,
      message: `Directing ${profile.label.toLowerCase()} · scene ${index + 1} of ${scenes.length}: ${scene.title}`,
      progress: from + ((to - from) * index) / scenes.length,
    });
    const record: SceneRecord = { id: scene.id, title: scene.title, caption: scene.title, index, url: scene.url, finalUrl: '' };
    try {
      if (index === 0 || (scene.url && keyOf(page.url()) !== keyOf(scene.url))) {
        await page.goto(scene.url ?? entry.href, { waitUntil: 'domcontentloaded', timeout: DEFAULTS.navigationTimeoutMs });
        await settle(page);
        await dismissOverlays(page);
      }
      if (!shots) {
        await triggerLazyContent(page);
        shots = await screenshots(page, join(outDir, 'page-1'));
      }
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.evaluate(dismissBannersInPage);
      await sleep(500);

      const actionStart = (Date.now() - startedAt) / 1000;
      let focus: SceneRecord['focus'];
      const problems: string[] = [];
      for (const step of scene.steps) {
        if (step.action === 'wait') {
          await sleep(step.ms);
          continue;
        }
        if (step.action === 'scroll') {
          await page.evaluate(cursorHide);
          await scrollTo(page, step.to, step.ms);
          continue;
        }
        if (step.action === 'press') {
          await page.keyboard.press(step.key);
          continue;
        }
        if (step.action === 'navigate') {
          // Only discovered pages of the same site reach here (the validator saw to it); re-check the guard anyway.
          const target = normalizeUrl(step.url);
          if (keyOf(target.href) === keyOf(page.url())) continue;
          if (target.origin !== entry.origin || (recordingUrls && !recordingUrls.has(keyOf(target.href)))) {
            problems.push(`skipped navigation to ${step.url} (not a discovered page of this site)`);
            continue;
          }
          await page.evaluate(cursorHide);
          await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: DEFAULTS.navigationTimeoutMs });
          await settle(page);
          await dismissOverlays(page);
          if (step.ms) await sleep(Math.min(8_000, Math.max(500, step.ms)));
          continue;
        }
        const located = await page.evaluate(locateTargetInPage, step.target);
        if (!located.found) {
          problems.push(`could not find "${step.label}"`);
          continue;
        }
        await sleep(300);
        const pos = await page.evaluate(locateTargetInPage, step.target);
        if (!pos.found) continue;
        const unsafe = unsafeReason(pos.label || step.label, pos.href, entry.origin);
        if (unsafe) {
          problems.push(`skipped "${step.label}" (${unsafe})`);
          continue;
        }
        if (pos.covered) {
          problems.push(`"${step.label}" is covered by another element`);
          continue;
        }
        await page.evaluate(cursorMoveTo, { x: pos.x, y: pos.y, ms: 520 });
        await sleep(200);
        await page.mouse.move(pos.x, pos.y);
        if (step.action === 'hover') {
          await sleep(Math.min(5_000, Math.max(400, step.ms ?? 1200)));
          continue;
        }
        await page.evaluate(cursorClick);
        await page.mouse.click(pos.x, pos.y);
        if (!focus) focus = { x: Math.round(pos.x), y: Math.round(pos.y), at: Math.round(((Date.now() - startedAt) / 1000 - actionStart) * 10) / 10 };
        if (step.action === 'type' || step.action === 'search') {
          // Typing is limited to search boxes the plan validator approved; a field that turns out to be something else is left alone.
          const field = await page.evaluate(() => {
            const el = document.activeElement as HTMLInputElement | null;
            return el ? { type: (el.type || el.tagName).toLowerCase(), name: el.name || el.id || el.placeholder || '' } : null;
          });
          const searchable = field && (field.type === 'search' || /search|query|q\b|بحث/i.test(field.name));
          if (searchable) await page.keyboard.type(step.text, { delay: 60 });
          else problems.push(`did not type into "${step.label}" (not a search field)`);
          if (step.action === 'search' && searchable) {
            await page.keyboard.press('Enter');
            await sleep(1_800);
            await dismissOverlays(page);
          }
        }
        await sleep(650);
      }
      // Hold so the result can be seen; if narration is longer than the actions, wait for it to finish.
      const elapsed = (Date.now() - startedAt) / 1000 - actionStart;
      const hold = Math.max(scene.holdMs / 1000, (scene.narrationDuration ?? 0) + 1.0 - elapsed);
      await sleep(hold * 1000);
      const actionEnd = (Date.now() - startedAt) / 1000;
      await page.screenshot({ path: join(outDir, `.scene-${index + 1}.png`) }).catch(() => {});
      Object.assign(record, { actionStart, actionEnd, finalUrl: page.url(), focus, narrationFile: scene.narrationFile, narrationDuration: scene.narrationDuration, captions: scene.captions });
      if (problems.length) record.error = problems.join('; ');
    } catch (err) {
      record.error = err instanceof Error ? err.message : String(err);
    }
    records.push(record);
  }
  const videoPath = await finishRecording(recording, outDir, profile.name);
  return { profile, pages: [], scenes: records, videoPath, videoDir: '', shots };
}

export type { RawRecording as Recording };
