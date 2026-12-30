import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser } from 'playwright';
import type { CaptionStyle, CaptionCue, Chapter, CreativeMode, DeviceProfile } from './types.ts';

const DIP = 0.35;
/** Silence before the voice starts in each scene, and after it ends before the cut. */
const AUDIO_LEAD = 0.3;
const AUDIO_TAIL = 0.4;
/** Footage is never played faster than this, even when a scene was recorded much longer than its line.
 *  Storyboards are sized to the target before recording (see timeline.ts), so a higher cap is not needed. */
// x264's lookahead and reference frames are its memory: bounded in every encode, so an edit fits a small
// container (the first live edit of a heavy site was killed mid-encode on the hosted worker).
const X264_SMALL = ['-x264-params', 'bframes=0:rc-lookahead=10:ref=1'];
export const MAX_SPEED = 1.5;
/** A scene may run this much longer than its narration before the rest is trimmed. */
export const FIT_SLACK = 0.6;
const TITLE_SECONDS: Record<CreativeMode, number> = { professional: 2.8, story: 2.2, viral: 0 };
const OUTRO_SECONDS: Record<CreativeMode, number> = { professional: 2.4, story: 2.4, viral: 1.8 };
const FPS = 25;
const FONT = `'Inter', 'Segoe UI', system-ui, -apple-system, 'Liberation Sans', 'Nimbus Sans', Arial, sans-serif`;
const ARABIC_FONT = `'Noto Naskh Arabic', 'Noto Sans Arabic', 'Segoe UI', 'Tahoma', 'DejaVu Sans', Arial, sans-serif`;
const isRtlText = (s: string) => /[\u0600-\u06FF]/.test(s);

function run(command: string, args: string[], onLine?: (line: string) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => {
      const text = d.toString();
      stderr += text;
      onLine?.(text);
    });
    child.on('error', (err) => reject(new Error(`${command} could not start: ${err.message}`)));
    child.on('close', (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`${command} exited with code ${code}\n${stderr.trim().split('\n').slice(-8).join('\n')}\ncommand: ${command} ${args.join(' ').slice(0, 1200)}`));
    });
  });
}

export async function probe(file: string): Promise<{ duration: number; width: number; height: number }> {
  const out = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-show_entries', 'stream=width,height', '-of', 'json', file]);
  const json = JSON.parse(out);
  const stream = json.streams?.[0] ?? {};
  return { duration: Number(json.format?.duration ?? 0), width: stream.width ?? 0, height: stream.height ?? 0 };
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

async function renderHtml(browser: Browser, file: string, width: number, height: number, html: string, transparent: boolean): Promise<void> {
  // 1x: every overlay is decoded inside an ffmpeg filter graph next to a running
  // Chromium, and 2x bitmaps made renders out-of-memory on small containers.
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
  try {
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await page.screenshot({ path: file, omitBackground: transparent });
  } finally {
    await context.close();
  }
}

interface CardSite {
  name: string;
  url: string;
  hostname: string;
  accent: string;
}

/** How the final cut is presented. Everything except `mode` is optional so plain scroll-throughs keep working. */
export interface VideoStyle {
  mode: CreativeMode;
  captionStyle: CaptionStyle;
  /** `cut` joins scenes with a hard cut; `dip` fades to black and back between scenes. */
  transition?: 'cut' | 'dip';
  /** Spoken opening line, shown as a cold-open card when there is no title card. */
  openingText?: string;
  /** Call to action shown on the outro card. */
  ctaText?: string;
}

function cardHtml(site: CardSite, w: number, h: number, kind: 'title' | 'outro' | 'cta', meta: { label: string; pages: number; text?: string }): string {
  const s = Math.min(w, 1440) / 1440;
  const nameSize = Math.max(30, Math.round((kind === 'cta' ? 56 : 92) * s));
  const pillSize = Math.max(11, Math.round(15 * s));
  const urlSize = Math.max(13, Math.round(20 * s));
  const rtl = kind === 'cta' && isRtlText(meta.text ?? '');
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  *{box-sizing:border-box}html,body{margin:0;width:${w}px;height:${h}px;overflow:hidden}
  body{font-family:${rtl ? ARABIC_FONT : FONT};background:#0a0e1c;color:#fff;position:relative;direction:${rtl ? 'rtl' : 'ltr'}}
  .glow{position:absolute;inset:-20%;background:
    radial-gradient(45% 55% at 22% 30%, ${site.accent}cc 0%, transparent 62%),
    radial-gradient(40% 50% at 82% 85%, #22d3ee66 0%, transparent 60%),
    linear-gradient(135deg,#0a0e1c 0%,#121a33 100%)}
  .grid{position:absolute;inset:0;background-image:linear-gradient(#ffffff0d 1px,transparent 1px),linear-gradient(90deg,#ffffff0d 1px,transparent 1px);background-size:${Math.round(72 * s)}px ${Math.round(72 * s)}px;mask-image:radial-gradient(70% 70% at 50% 50%,#000 20%,transparent 90%)}
  .wrap{position:absolute;inset:0;display:flex;flex-direction:column;justify-content:center;padding:0 ${Math.round(w * 0.09)}px}
  .pill{display:inline-flex;align-items:center;gap:${Math.round(8 * s)}px;font-size:${pillSize}px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:#ffffffcc;background:#ffffff14;border:1px solid #ffffff2e;border-radius:999px;padding:${Math.round(8 * s)}px ${Math.round(14 * s)}px;width:max-content}
  .dot{width:${Math.round(8 * s)}px;height:${Math.round(8 * s)}px;border-radius:50%;background:${site.accent};box-shadow:0 0 12px ${site.accent}}
  h1{margin:${Math.round(22 * s)}px 0 0;font-size:${nameSize}px;line-height:1.15;font-weight:700;letter-spacing:-0.02em;max-width:88%;overflow-wrap:anywhere}
  .url{margin-top:${Math.round(18 * s)}px;font-size:${urlSize}px;color:#ffffff99;font-weight:500}
  .bar{margin-top:${Math.round(28 * s)}px;height:${Math.max(3, Math.round(4 * s))}px;width:${Math.round(120 * s)}px;border-radius:99px;background:linear-gradient(90deg,${site.accent},#22d3ee)}
  .foot{position:absolute;left:${Math.round(w * 0.09)}px;bottom:${Math.round(h * 0.08)}px;font-size:${Math.max(11, Math.round(13 * s))}px;color:#ffffff66;letter-spacing:.06em;text-transform:uppercase;font-weight:600}
  </style></head><body>
  <div class="glow"></div><div class="grid"></div>
  <div class="wrap">
    <div class="pill"><span class="dot"></span>${escapeHtml(meta.label)}</div>
    <h1>${escapeHtml(kind === 'cta' ? meta.text ?? site.name : site.name)}</h1>
    ${kind === 'cta' ? `<div class="url">${escapeHtml(site.hostname)}</div>` : `<div class="url">${escapeHtml(site.hostname)}</div><div class="bar"></div>`}
  </div>
  <div class="foot">${kind === 'title' ? `Website walkthrough · ${meta.pages} page${meta.pages === 1 ? '' : 's'}` : 'Directed by Rawi'}</div>
  </body></html>`;
}

/** Small top-left label naming the scene, shown for the first seconds of each cut. */
function kickerHtml(w: number, h: number, title: string, sub: string, accent: string): string {
  const s = Math.min(w, 1440) / 1440;
  const titleSize = Math.max(13, Math.round(22 * s));
  const subSize = Math.max(11, Math.round(14 * s));
  const rtl = isRtlText(title);
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  *{box-sizing:border-box}html,body{margin:0;width:${w}px;height:${h}px;overflow:hidden;background:transparent}
  body{font-family:${rtl ? ARABIC_FONT : FONT};direction:${rtl ? 'rtl' : 'ltr'}}
  .box{position:absolute;top:${Math.round(h * 0.045)}px;${rtl ? 'right' : 'left'}:${Math.round(w * 0.04)}px;max-width:${Math.round(w * 0.7)}px;display:flex;gap:${Math.max(8, Math.round(10 * s))}px;align-items:stretch;background:rgba(8,11,24,0.74);border:1px solid rgba(255,255,255,0.14);border-radius:${Math.max(8, Math.round(12 * s))}px;padding:${Math.max(6, Math.round(8 * s))}px ${Math.max(10, Math.round(14 * s))}px ${Math.max(6, Math.round(8 * s))}px 0;box-shadow:0 12px 40px rgba(0,0,0,.35)}
  .bar{width:${Math.max(4, Math.round(4 * s))}px;background:${accent};border-radius:0 99px 99px 0;margin-left:0}
  .text{display:flex;flex-direction:column;justify-content:center;min-width:0}
  .title{font-size:${titleSize}px;font-weight:650;color:#fff;line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .sub{font-size:${subSize}px;color:rgba(255,255,255,0.7);margin-top:${Math.round(3 * s)}px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  </style></head><body>
  <div class="box"><div class="bar"></div><div class="text"><div class="title">${escapeHtml(title)}</div>${sub ? `<div class="sub">${escapeHtml(sub)}</div>` : ''}</div></div>
  </body></html>`;
}

/** Splits a line into at most two balanced lines so it stays readable on small frames. */
export function wrapLines(text: string, maxChars: number): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  if (text.length <= maxChars) return [text];
  let best = 1;
  let bestDiff = Infinity;
  for (let i = 1; i < words.length; i++) {
    const a = words.slice(0, i).join(' ');
    const b = words.slice(i).join(' ');
    if (a.length > maxChars) break;
    const diff = Math.abs(a.length - b.length);
    if (diff < bestDiff) { bestDiff = diff; best = i; }
  }
  return [words.slice(0, best).join(' '), words.slice(best).join(' ')];
}

/** Narration subtitle at the bottom, sized to stay legible after the 9:16 cut. */
function subtitleHtml(w: number, h: number, text: string): string {
  const rtl = isRtlText(text);
  const size = Math.max(17, Math.min(32, Math.round(w * 0.022)));
  const maxChars = Math.max(20, Math.round(w / (size * 0.52)));
  const lines = wrapLines(text, maxChars).slice(0, 2);
  const pad = Math.round(size * 0.5);
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  *{box-sizing:border-box}html,body{margin:0;width:${w}px;height:${h}px;overflow:hidden;background:transparent}
  body{font-family:${rtl ? ARABIC_FONT : FONT}}
  .box{position:absolute;left:${Math.round(w * 0.05)}px;right:${Math.round(w * 0.05)}px;bottom:${Math.round(h * 0.07)}px;display:flex;justify-content:center;pointer-events:none}
  .line{display:inline-block;background:rgba(8,11,24,0.78);border:1px solid rgba(255,255,255,0.14);border-radius:${Math.round(size * 0.4)}px;padding:${Math.round(pad * 0.55)}px ${pad}px;color:#fff;font-size:${size}px;line-height:1.3;font-weight:600;text-align:center;direction:${rtl ? 'rtl' : 'ltr'};max-width:100%;overflow-wrap:anywhere}
  </style></head><body><div class="box"><div class="line">${lines.map((l) => escapeHtml(l)).join('<br>')}</div></div></body></html>`;
}

/**
 * How a recorded scene is fitted to its narration. The footage is sped up (never past
 * `maxSpeed`) so the scene lasts about as long as the line; anything still longer than
 * the line plus `slack` is trimmed. Scenes without narration play at normal speed.
 */
export function fitScene(recordedSec: number, narrationSec: number | undefined): { duration: number; speed: number } {
  const round = (n: number) => Math.round(n * 100) / 100;
  if (!narrationSec) return { duration: round(recordedSec), speed: 1 };
  const wanted = round(narrationSec + AUDIO_LEAD + AUDIO_TAIL);
  if (recordedSec <= wanted) return { duration: wanted, speed: 1 };
  const speed = round(Math.min(MAX_SPEED, recordedSec / wanted));
  const duration = round(Math.min(recordedSec / speed, wanted + FIT_SLACK));
  return { duration, speed };
}

/** One cut of the final video: a range of the raw recording plus how to present it. */
export interface SegmentSpec {
  /** Seconds into the raw recording. */
  start: number;
  end: number;
  /** Fallback label when there is no kicker. */
  caption: string;
  sub: string;
  /** Short top-left label naming this cut. */
  kicker?: string;
  /** Narration subtitles timed from the start of the narration. */
  captions?: CaptionCue[];
  /** Viewport point (CSS px) to zoom toward, and the local second (from segment start) to start zooming. */
  focus?: { x: number; y: number; at: number };
  /** Audio to play under this segment, starting `audioOffset` seconds in. */
  narrationFile?: string;
  audioOffset?: number;
  /** Keep the last frame this long if the recording is shorter (for longer narrations). */
  minDuration?: number;
  /** Spoken length of this scene's narration; when set, the footage is fitted to it. */
  narrationDuration?: number;
}

export interface ProduceOptions {
  rawVideoPath: string;
  profile: DeviceProfile;
  segments: SegmentSpec[];
  site: CardSite;
  outDir: string;
  vertical?: boolean;
  style?: VideoStyle;
  onProgress?: (p: { progress: number; message: string }) => void;
}

export interface ProducedVideo {
  file: string;
  poster: string;
  vertical?: string;
  duration: number;
  chapters: Chapter[];
}

let activeOnProgress: ((p: { progress: number; message: string }) => void) | null = null;
const onProgressOverride = (fn: typeof activeOnProgress) => { activeOnProgress = fn; };
const ease = (u: string) => `((${u})*(${u})*(3-2*(${u})))`;
/** Zoom factor over local time: eases in at `zin`, eases out at `zout`. */
const zoomExpr = (zin: number, zout: number, amount: number) =>
  `1+${amount}*${ease(`clip((t-${zin.toFixed(3)})/0.7,0,1)`)}*(1-${ease(`clip((t-${zout.toFixed(3)})/0.6,0,1)`)})`;

export interface OverlayAssets {
  segments: Array<{ start: number; recorded: number; duration: number; speed: number; kicker?: string; captions?: CaptionCue[]; sub: string; caption: string; focus?: { x: number; y: number; at: number }; narrationFile?: string; minDuration?: number }>;
  titleSeconds: number;
  outroSeconds: number;
  titlePng?: string;
  outroPng: string;
  kickers: string[];
  cuePngs: string[][];
}

/** Renders every overlay bitmap (cards, scene labels, subtitle cues). The browser is closed before any ffmpeg work so the two never share the container's memory. */
export async function renderVideoOverlays(browser: Browser, opts: ProduceOptions): Promise<OverlayAssets> {
  const { profile, site, outDir } = opts;
  const style: VideoStyle = { mode: 'professional', captionStyle: 'subtitle', transition: 'cut', ...opts.style };
  const w = profile.video.width;
  const h = profile.video.height;
  const raw = await probe(opts.rawVideoPath);
  const leadIn = 0.15;

  const segments = opts.segments
    .map((seg) => {
      const start = Math.max(0, seg.start - leadIn);
      const end = Math.min(raw.duration, seg.end - leadIn);
      const recorded = Math.max(0, Math.round((end - start) * FPS) / FPS);
      const fit = fitScene(recorded, seg.narrationDuration);
      const duration = Math.max(fit.duration, Math.round((seg.minDuration ?? 0) * FPS) / FPS);
      return { ...seg, start, recorded, duration, speed: fit.speed };
    })
    .filter((seg) => seg.duration >= 1.5);
  if (!segments.length) throw new Error('Nothing usable was recorded.');

  const label = `${profile.label} walkthrough`;
  const titleSeconds = style.mode === 'viral' && style.openingText ? 0 : TITLE_SECONDS[style.mode];
  const outroSeconds = OUTRO_SECONDS[style.mode];
  const workDir = join(outDir, '.clips');
  mkdirSync(workDir, { recursive: true });
  const assets: OverlayAssets = { segments, titleSeconds, outroSeconds, outroPng: '', kickers: [], cuePngs: [] };

  if (titleSeconds > 0) {
    const titlePng = join(outDir, '.title.png');
    await renderHtml(browser, titlePng, w, h, cardHtml(site, w, h, 'title', { label, pages: segments.length }), false);
    assets.titlePng = titlePng;
  }
  const outroPng = join(outDir, '.outro.png');
  await renderHtml(browser, outroPng, w, h, cardHtml(site, w, h, style.ctaText && style.mode === 'viral' ? 'cta' : 'outro', { label: style.ctaText && style.mode === 'viral' ? 'Your turn' : 'Directed by Rawi', pages: segments.length, text: style.ctaText }), false);
  assets.outroPng = outroPng;

  for (const [i, seg] of segments.entries()) {
    const kickerPng = join(outDir, `.kicker-${i}.png`);
    const kicker = (seg.kicker || seg.caption || site.hostname).slice(0, 60);
    await renderHtml(browser, kickerPng, w, h, kickerHtml(w, h, style.captionStyle === 'none' ? '' : kicker, style.captionStyle === 'none' ? '' : seg.sub, site.accent), true);
    assets.kickers.push(kickerPng);
    const cues: string[] = [];
    if (style.captionStyle === 'subtitle') {
      for (const [c, cue] of (seg.captions ?? []).slice(0, 6).entries()) {
        const cuePng = join(outDir, `.cue-${i}-${c}.png`);
        await renderHtml(browser, cuePng, w, h, subtitleHtml(w, h, cue.text), true);
        cues.push(cuePng);
      }
    }
    assets.cuePngs.push(cues);
  }
  return assets;
}

/** Joins the pre-rendered overlays with the raw footage and the narration track. Pure ffmpeg: no browser open. */
export async function assembleVideo(opts: ProduceOptions, assets: OverlayAssets): Promise<ProducedVideo> {
  const { profile, site, outDir } = opts;
  const style: VideoStyle = { mode: 'professional', captionStyle: 'subtitle', transition: 'cut', ...opts.style };
  const w = profile.video.width;
  const h = profile.video.height;
  const onProgress = opts.onProgress ?? (() => {});
  const segments = assets.segments;
  const titleSeconds = assets.titleSeconds;
  const outroSeconds = assets.outroSeconds;
  const label = `${profile.label} walkthrough`;
  const clips: string[] = [];
  const cleanup: string[] = [...(assets.titlePng ? [assets.titlePng] : []), assets.outroPng, ...assets.kickers, ...assets.cuePngs.flat()];
  const workDir = join(outDir, '.clips');
  mkdirSync(workDir, { recursive: true });

  const renderClip = async (file: string, duration: number, vf: string, inputs: string[]) => {
    let lastReport = 0;
    await run('ffmpeg', [
      '-hide_banner', '-y', '-loglevel', 'error', '-stats', '-threads', '2', '-filter_complex_threads', '2', ...inputs,
      '-filter_complex', vf, '-map', '[v]', '-t', duration.toFixed(3),
      '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', ...X264_SMALL, '-pix_fmt', 'yuv420p', '-r', String(FPS), file,
    ], (text) => {
      const m = text.match(/time=(\d+):(\d+):(\d+\.\d+)/);
      if (!m) return;
      const seconds = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
      if (seconds - lastReport > 0.5 || seconds < 0.5) {
        lastReport = seconds;
        (activeOnProgress ?? onProgress)({ progress: Math.min(0.99, seconds / Math.max(0.1, duration)), message: `Rendering ${label.toLowerCase()} clip (${Math.min(100, Math.round((seconds / Math.max(0.1, duration)) * 100))}%)` });
      }
    });
    clips.push(file);
    cleanup.push(file);
  };
  const cardDips = (duration: number) => `,fade=t=in:st=0:d=0.4,fade=t=out:st=${(duration - DIP).toFixed(3)}:d=${DIP}`;

  const total = titleSeconds + segments.reduce((a, s) => a + s.duration, 0) + outroSeconds;
  let done = 0;
  const weight = (d: number) => d / total;
  const report = (p: number, message: string) => onProgress({ progress: Math.min(0.99, done + p), message });
  let offset = 0;
  const chapters: Chapter[] = [];

  if (titleSeconds > 0 && assets.titlePng) {
    const zoom = 0.035;
    const onTitle = (p: { progress: number; message: string }) => report(weight(titleSeconds) * p.progress, p.message);
    const savedProgress = onProgress;
    onProgressOverride(onTitle);
    await renderClip(
      join(workDir, '00-title.mp4'),
      titleSeconds,
      `[0:v]scale=w='trunc(iw*(1+${zoom}*t/${titleSeconds}))':h='trunc(ih*(1+${zoom}*t/${titleSeconds}))':eval=frame,crop='trunc(iw/2)*2':'trunc(ih/2)*2',scale=${w}:${h}:flags=lanczos,fps=${FPS},format=yuv420p${cardDips(titleSeconds)}[v]`,
      ['-loop', '1', '-framerate', String(FPS), '-t', String(titleSeconds), '-i', assets.titlePng],
    );
    onProgressOverride(savedProgress);
    done += weight(titleSeconds);
    offset = titleSeconds;
  }

  for (const [i, seg] of segments.entries()) {
    const played = seg.recorded / seg.speed;
    const pad = Math.max(0, seg.duration - played).toFixed(3);
    let bg = `[0:v]trim=start=0:end=${seg.recorded.toFixed(3)},setpts=(PTS-STARTPTS)/${seg.speed}`;
    if (Number(pad) > 0) bg += `,tpad=stop_mode=clone:stop_duration=${pad}`;
    if (seg.focus) {
      const zin = Math.max(0, seg.focus.at / seg.speed - 0.25);
      const zout = Math.max(zin + 0.8, seg.duration - 0.9);
      const z = zoomExpr(zin, zout, 0.3);
      bg += `,scale=w='iw*${z}':h='ih*${z}':eval=frame:flags=bicubic`;
      bg += `,crop=${w}:${h}:x='clip(${seg.focus.x}*${z}-${w / 2},0,in_w-${w})':y='clip(${seg.focus.y}*${z}-${h / 2},0,in_h-${h})'`;
    }
    bg += `,fps=${FPS},format=yuv420p[bg0]`;

    const overlays: Array<{ png: string; enable: string }> = [];
    const inputs = ['-ss', seg.start.toFixed(3), '-i', opts.rawVideoPath];
    if (style.captionStyle !== 'none') {
      overlays.push({ png: assets.kickers[i], enable: `between(t,0.45,${Math.max(1.2, Math.min(3.8, seg.duration - 0.5)).toFixed(2)})` });
      if (style.captionStyle === 'subtitle') {
        for (const [c, cue] of (seg.captions ?? []).slice(0, 6).entries()) {
          const from = AUDIO_LEAD + cue.start;
          overlays.push({ png: assets.cuePngs[i][c], enable: `between(t,${from.toFixed(2)},${Math.min(seg.duration - 0.2, AUDIO_LEAD + cue.end).toFixed(2)})` });
        }
      }
    }
    let chain = bg;
    overlays.forEach((o, k) => {
      const idx = k + 1;
      inputs.push('-loop', '1', '-framerate', '1', '-t', String(Math.ceil(seg.duration)), '-i', o.png);
      chain += `;[${idx}:v]fps=${FPS},scale=${w}:${h}:flags=lanczos,format=rgba[o${idx}];[bg${idx - 1}][o${idx}]overlay=0:0:format=auto:enable='${o.enable}'[bg${idx}]`;
    });
    const dips = style.transition === 'dip' ? `,fade=t=in:st=0:d=${DIP},fade=t=out:st=${(seg.duration - DIP).toFixed(3)}:d=${DIP}` : '';
    chain += `;[bg${overlays.length}]fps=${FPS},format=yuv420p${dips}[v]`;
    const startProgress = done;
    const clipWeight = weight(seg.duration);
    onProgressOverride((p: { progress: number; message: string }) => onProgress({ progress: Math.min(0.99, startProgress + clipWeight * p.progress), message: p.message }));
    await renderClip(join(workDir, `${String(i + 1).padStart(2, '0')}-scene.mp4`), seg.duration, chain, inputs);
    onProgressOverride(onProgress);
    done = startProgress + clipWeight;
    chapters.push({ title: seg.kicker || seg.caption, start: Math.round(offset * 10) / 10, end: Math.round((offset + seg.duration) * 10) / 10 });
    offset += seg.duration;
  }

  await renderClip(
    join(workDir, `${String(segments.length + 1).padStart(2, '0')}-outro.mp4`),
    outroSeconds,
    `[0:v]fps=${FPS},scale=${w}:${h}:flags=lanczos,format=yuv420p,fade=t=in:st=0:d=0.4,fade=t=out:st=${(outroSeconds - DIP).toFixed(3)}:d=${DIP}[v]`,
    ['-loop', '1', '-framerate', '1', '-t', String(Math.ceil(outroSeconds)), '-i', assets.outroPng],
  );

  const listFile = join(workDir, 'clips.txt');
  writeFileSync(listFile, clips.map((c) => `file '${c}'`).join('\n'));
  const silent = join(workDir, 'silent.mp4');
  await run('ffmpeg', ['-hide_banner', '-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', '-movflags', '+faststart', silent]);
  const narration = segments.map((s, i) => ({ file: s.narrationFile, start: chapters[i].start })).filter((n): n is { file: string; start: number } => Boolean(n.file));
  const outFile = join(outDir, 'walkthrough.mp4');
  if (narration.length) {
    const inputs = ['-i', silent];
    const filters = narration.map((n, i) => `[${i + 1}:a]aresample=48000,aformat=channel_layouts=stereo,adelay=${Math.round((n.start + AUDIO_LEAD) * 1000)}|${Math.round((n.start + AUDIO_LEAD) * 1000)}[a${i}]`);
    for (const n of narration) inputs.push('-i', n.file);
    filters.push(`${narration.map((_, i) => `[a${i}]`).join('')}amix=inputs=${narration.length}:normalize=0:dropout_transition=0,loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000,apad=whole_dur=${total.toFixed(3)}[a]`);
    await run('ffmpeg', ['-hide_banner', '-y', '-loglevel', 'error', ...inputs, '-filter_complex', filters.join(';'), '-map', '0:v', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k', '-shortest', '-movflags', '+faststart', outFile]);
  } else {
    await run('ffmpeg', ['-hide_banner', '-y', '-loglevel', 'error', '-i', silent, '-c', 'copy', '-movflags', '+faststart', outFile]);
  }
  onProgress({ progress: 1, message: 'Rendered' });

  const final = await probe(outFile);
  const poster = join(outDir, 'poster.jpg');
  await run('ffmpeg', ['-hide_banner', '-y', '-loglevel', 'error', '-ss', String(chapters[0].start + 0.6), '-i', outFile, '-frames:v', '1', '-q:v', '3', poster]);

  let vertical: string | undefined;
  if (opts.vertical) {
    vertical = join(outDir, 'walkthrough-vertical.mp4');
    const vh = 1920;
    const vf = [
      `[0:v]scale=270:480,gblur=sigma=18,scale=1080:${vh},eq=brightness=-0.14:saturation=0.85[bg]`,
      `[0:v]scale=-2:1660[fg]`,
      `[bg][fg]overlay=(W-w)/2:(H-h)/2,format=yuv420p[v]`,
    ].join(';');
    // The 1080x1920 encode runs beside nothing else in a small container: bound x264's
    // lookahead and reference buffers so the composite fits.
    await run('ffmpeg', ['-hide_banner', '-y', '-loglevel', 'error', '-threads', '2', '-filter_complex_threads', '2', '-i', outFile, '-filter_complex', vf, '-map', '[v]', '-map', '0:a?', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', ...X264_SMALL, '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', vertical]);
  }
  rmSync(workDir, { recursive: true, force: true });
  for (const f of cleanup) if (existsSync(f)) unlinkSync(f);
  return { file: outFile, poster, vertical, duration: final.duration, chapters };
}

export async function produceVideo(browser: Browser, opts: ProduceOptions): Promise<ProducedVideo> {
  const assets = await renderVideoOverlays(browser, opts);
  return assembleVideo(opts, assets);
}

/** 1200x630 Open Graph card cropped from the desktop hero screenshot. */
export async function extractSocialCard(hero: string, outDir: string): Promise<string> {
  const out = join(outDir, 'social-card.jpg');
  await run('ffmpeg', ['-hide_banner', '-y', '-loglevel', 'error', '-i', hero, '-vf', 'scale=1200:-2,crop=1200:630:0:50', '-q:v', '3', out]);
  return out;
}
