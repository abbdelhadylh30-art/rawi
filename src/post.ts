import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser } from 'playwright';
import type { Chapter, DeviceProfile } from './types.ts';

const TRANSITION = 0.5;
const TITLE_DURATION = 2.8;
const OUTRO_DURATION = 2.4;
const FPS = 25;
const FONT = `'Inter', 'Segoe UI', system-ui, -apple-system, 'Liberation Sans', 'Nimbus Sans', Arial, sans-serif`;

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
      else reject(new Error(`${command} exited with code ${code}\n${stderr.trim().split('\n').slice(-8).join('\n')}`));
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
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2 });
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

function cardHtml(site: CardSite, w: number, h: number, kind: 'title' | 'outro', meta: { label: string; pages: number }): string {
  const s = Math.min(w, 1440) / 1440;
  const nameSize = Math.max(30, Math.round(92 * s));
  const pillSize = Math.max(11, Math.round(15 * s));
  const urlSize = Math.max(13, Math.round(20 * s));
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  *{box-sizing:border-box}html,body{margin:0;width:${w}px;height:${h}px;overflow:hidden}
  body{font-family:${FONT};background:#0a0e1c;color:#fff;position:relative}
  .glow{position:absolute;inset:-20%;background:
    radial-gradient(45% 55% at 22% 30%, ${site.accent}cc 0%, transparent 62%),
    radial-gradient(40% 50% at 82% 85%, #22d3ee66 0%, transparent 60%),
    linear-gradient(135deg,#0a0e1c 0%,#121a33 100%)}
  .grid{position:absolute;inset:0;background-image:linear-gradient(#ffffff0d 1px,transparent 1px),linear-gradient(90deg,#ffffff0d 1px,transparent 1px);background-size:${Math.round(72 * s)}px ${Math.round(72 * s)}px;mask-image:radial-gradient(70% 70% at 50% 50%,#000 20%,transparent 90%)}
  .wrap{position:absolute;inset:0;display:flex;flex-direction:column;justify-content:center;padding:0 ${Math.round(w * 0.09)}px}
  .pill{display:inline-flex;align-items:center;gap:${Math.round(8 * s)}px;font-size:${pillSize}px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:#ffffffcc;background:#ffffff14;border:1px solid #ffffff2e;border-radius:999px;padding:${Math.round(8 * s)}px ${Math.round(14 * s)}px;width:max-content}
  .dot{width:${Math.round(8 * s)}px;height:${Math.round(8 * s)}px;border-radius:50%;background:${site.accent};box-shadow:0 0 12px ${site.accent}}
  h1{margin:${Math.round(22 * s)}px 0 0;font-size:${nameSize}px;line-height:1.05;font-weight:700;letter-spacing:-0.02em;max-width:88%;overflow-wrap:anywhere}
  .url{margin-top:${Math.round(18 * s)}px;font-size:${urlSize}px;color:#ffffff99;font-weight:500}
  .bar{margin-top:${Math.round(28 * s)}px;height:${Math.max(3, Math.round(4 * s))}px;width:${Math.round(120 * s)}px;border-radius:99px;background:linear-gradient(90deg,${site.accent},#22d3ee)}
  .foot{position:absolute;left:${Math.round(w * 0.09)}px;bottom:${Math.round(h * 0.08)}px;font-size:${Math.max(11, Math.round(13 * s))}px;color:#ffffff66;letter-spacing:.06em;text-transform:uppercase;font-weight:600}
  </style></head><body>
  <div class="glow"></div><div class="grid"></div>
  <div class="wrap">
    <div class="pill"><span class="dot"></span>${escapeHtml(meta.label)}</div>
    <h1>${escapeHtml(site.name)}</h1>
    <div class="url">${escapeHtml(site.hostname)}</div>
    <div class="bar"></div>
  </div>
  <div class="foot">${kind === 'title' ? `Website walkthrough · ${meta.pages} page${meta.pages === 1 ? '' : 's'}` : 'Directed by Rawi'}</div>
  </body></html>`;
}

function captionHtml(site: CardSite, w: number, h: number, caption: string, path: string, index: number, total: number): string {
  const s = Math.min(w, 1440) / 1440;
  const title = Math.max(15, Math.round(24 * s));
  const sub = Math.max(12, Math.round(14 * s));
  const pad = Math.max(10, Math.round(16 * s));
  const gap = Math.max(8, Math.round(12 * s));
  const left = Math.max(14, Math.round(56 * s));
  const bottom = Math.max(14, Math.round(48 * s));
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  *{box-sizing:border-box}html,body{margin:0;width:${w}px;height:${h}px;overflow:hidden;background:transparent}
  body{font-family:${FONT}}
  .box{position:absolute;left:${left}px;bottom:${bottom}px;max-width:${w - left * 2}px;display:flex;gap:${gap}px;align-items:stretch;background:rgba(8,11,24,0.74);border:1px solid rgba(255,255,255,0.14);border-radius:${Math.max(10, Math.round(14 * s))}px;padding:${pad}px ${pad + Math.round(4 * s)}px ${pad}px 0;box-shadow:0 12px 40px rgba(0,0,0,0.35)}
  .bar{width:${Math.max(4, Math.round(5 * s))}px;background:${site.accent};border-radius:0 99px 99px 0;margin-left:0}
  .text{display:flex;flex-direction:column;justify-content:center;min-width:0}
  .title{font-size:${title}px;font-weight:650;color:#fff;line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .sub{font-size:${sub}px;color:rgba(255,255,255,0.7);margin-top:${Math.round(4 * s)}px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  </style></head><body>
  <div class="box"><div class="bar"></div><div class="text"><div class="title">${escapeHtml(caption)}</div><div class="sub">${escapeHtml(path)} &nbsp;·&nbsp; ${index + 1} / ${total}</div></div></div>
  </body></html>`;
}

/** One cut of the final video: a range of the raw recording plus how to present it. */
export interface SegmentSpec {
  /** Seconds into the raw recording. */
  start: number;
  end: number;
  caption: string;
  sub: string;
  /** Viewport point (CSS px) to zoom toward, and the local second (from segment start) to start zooming. */
  focus?: { x: number; y: number; at: number };
  /** Audio to play under this segment, starting `audioOffset` seconds in. */
  narrationFile?: string;
  audioOffset?: number;
  /** Keep the last frame this long if the recording is shorter (for longer narrations). */
  minDuration?: number;
}

export interface ProduceOptions {
  rawVideoPath: string;
  profile: DeviceProfile;
  segments: SegmentSpec[];
  site: CardSite;
  outDir: string;
  vertical?: boolean;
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

export async function produceVideo(browser: Browser, opts: ProduceOptions): Promise<ProducedVideo> {
  const { profile, site, outDir } = opts;
  const w = profile.video.width;
  const h = profile.video.height;
  const onProgress = opts.onProgress ?? (() => {});
  const raw = await probe(opts.rawVideoPath);
  const leadIn = 0.15;
  const DIP = 0.35;

  const segments = opts.segments
    .map((s) => {
      const start = Math.max(0, s.start - leadIn);
      const end = Math.min(raw.duration, s.end - leadIn);
      const recorded = Math.max(0, Math.round((end - start) * FPS) / FPS);
      const duration = Math.round(Math.max(recorded, s.minDuration ?? 0) * FPS) / FPS;
      return { ...s, start, recorded, duration };
    })
    .filter((s) => s.duration >= 1.5);
  if (!segments.length) throw new Error('Nothing usable was recorded.');

  const label = `${profile.label} walkthrough`;
  const clips: string[] = [];
  const cleanup: string[] = [];
  const workDir = join(outDir, '.clips');
  mkdirSync(workDir, { recursive: true });

  // Each clip is rendered on its own so memory stays flat no matter how many scenes there are.
  const renderClip = async (file: string, duration: number, vf: string, inputs: string[]) => {
    let lastReport = 0;
    await run('ffmpeg', [
      '-hide_banner', '-y', '-loglevel', 'error', '-stats', ...inputs,
      '-filter_complex', vf, '-map', '[v]', '-t', duration.toFixed(3),
      '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-pix_fmt', 'yuv420p', '-r', String(FPS), file,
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
  const cardDips = `,fade=t=in:st=0:d=0.4,fade=t=out:st=${(TITLE_DURATION - DIP).toFixed(3)}:d=${DIP}`;

  const total = TITLE_DURATION + segments.reduce((a, s) => a + s.duration, 0) + OUTRO_DURATION;
  let done = 0;
  const weight = (d: number) => d / total;
  const report = (p: number, message: string) => onProgress({ progress: Math.min(0.99, done + p), message });

  // Title card with a slow push-in.
  const titlePng = join(outDir, '.title.png');
  const outroPng = join(outDir, '.outro.png');
  await renderHtml(browser, titlePng, w, h, cardHtml(site, w, h, 'title', { label, pages: segments.length }), false);
  await renderHtml(browser, outroPng, w, h, cardHtml(site, w, h, 'outro', { label, pages: segments.length }), false);
  const zoom = 0.035;
  const onTitle = (p: { progress: number; message: string }) => report(weight(TITLE_DURATION) * p.progress, p.message);
  const savedProgress = onProgress;
  onProgressOverride(onTitle);
  await renderClip(
    join(workDir, '00-title.mp4'),
    TITLE_DURATION,
    `[0:v]scale=w='trunc(iw*(1+${zoom}*t/${TITLE_DURATION})/2)*2':h='trunc(ih*(1+${zoom}*t/${TITLE_DURATION})/2)*2':eval=frame,crop=${w * 2}:${h * 2},scale=${w}:${h}:flags=lanczos,fps=${FPS},format=yuv420p${cardDips}[v]`,
    ['-loop', '1', '-framerate', String(FPS), '-t', String(TITLE_DURATION), '-i', titlePng],
  );
  onProgressOverride(savedProgress);
  done += weight(TITLE_DURATION);
  cleanup.push(titlePng, outroPng);

  const chapters: Chapter[] = [];
  let offset = TITLE_DURATION;
  for (const [i, seg] of segments.entries()) {
    const capOut = Math.max(0.9, Math.min(3.4, seg.duration - 1.0));
    const pad = Math.max(0, seg.duration - seg.recorded).toFixed(3);
    let bg = `[0:v]trim=start=0:end=${seg.recorded.toFixed(3)},setpts=PTS-STARTPTS`;
    if (Number(pad) > 0) bg += `,tpad=stop_mode=clone:stop_duration=${pad}`;
    if (seg.focus) {
      const zin = Math.max(0, seg.focus.at - 0.25);
      const zout = Math.max(zin + 0.8, seg.duration - 0.9);
      const z = zoomExpr(zin, zout, 0.3);
      bg += `,scale=w='iw*${z}':h='ih*${z}':eval=frame:flags=bicubic`;
      bg += `,crop=${w}:${h}:x='clip(${seg.focus.x}*${z}-${w / 2},0,in_w-${w})':y='clip(${seg.focus.y}*${z}-${h / 2},0,in_h-${h})'`;
    }
    bg += `,fps=${FPS},format=yuv420p[bg]`;
    const capPng = join(outDir, `.caption-${i}.png`);
    await renderHtml(browser, capPng, w, h, captionHtml(site, w, h, seg.caption || site.hostname, seg.sub, i, segments.length), true);
    cleanup.push(capPng);
    const vf = `${bg};[1:v]fps=${FPS},scale=${w}:${h}:flags=lanczos,format=rgba,fade=t=in:st=0.5:d=0.35:alpha=1,fade=t=out:st=${capOut}:d=0.35:alpha=1[cap];` +
      `[bg][cap]overlay=0:0:format=auto,fps=${FPS},format=yuv420p,fade=t=in:st=0:d=${DIP},fade=t=out:st=${(seg.duration - DIP).toFixed(3)}:d=${DIP}[v]`;
    const startProgress = done;
    const clipWeight = weight(seg.duration);
    onProgressOverride((p: { progress: number; message: string }) => onProgress({ progress: Math.min(0.99, startProgress + clipWeight * p.progress), message: p.message }));
    await renderClip(join(workDir, `${String(i + 1).padStart(2, '0')}-scene.mp4`), seg.duration, vf, [
      '-ss', seg.start.toFixed(3), '-i', opts.rawVideoPath,
      '-loop', '1', '-framerate', '1', '-t', String(Math.ceil(seg.duration)), '-i', capPng,
    ]);
    onProgressOverride(savedProgress);
    done = startProgress + clipWeight;
    chapters.push({ title: seg.caption, start: Math.round(offset * 10) / 10, end: Math.round((offset + seg.duration) * 10) / 10 });
    offset += seg.duration;
  }

  await renderClip(
    join(workDir, `${String(segments.length + 1).padStart(2, '0')}-outro.mp4`),
    OUTRO_DURATION,
    `[0:v]fps=${FPS},scale=${w}:${h}:flags=lanczos,format=yuv420p,fade=t=in:st=0:d=0.4,fade=t=out:st=${(OUTRO_DURATION - DIP).toFixed(3)}:d=${DIP}[v]`,
    ['-loop', '1', '-framerate', '1', '-t', String(Math.ceil(OUTRO_DURATION)), '-i', outroPng],
  );

  // Join the clips without re-encoding, then lay the narration under them.
  const listFile = join(workDir, 'clips.txt');
  writeFileSync(listFile, clips.map((c) => `file '${c}'`).join('\n'));
  const silent = join(workDir, 'silent.mp4');
  await run('ffmpeg', ['-hide_banner', '-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', '-movflags', '+faststart', silent]);
  const narration = segments.map((s, i) => ({ file: s.narrationFile, start: chapters[i].start })).filter((n): n is { file: string; start: number } => Boolean(n.file));
  const outFile = join(outDir, 'walkthrough.mp4');
  if (narration.length) {
    const inputs = ['-i', silent];
    const filters = narration.map((n, i) => `[${i + 1}:a]aresample=48000,aformat=channel_layouts=stereo,adelay=${Math.round((n.start + 0.5) * 1000)}|${Math.round((n.start + 0.5) * 1000)}[a${i}]`);
    for (const n of narration) inputs.push('-i', n.file);
    filters.push(`${narration.map((_, i) => `[a${i}]`).join('')}amix=inputs=${narration.length}:normalize=0:dropout_transition=0,apad=whole_dur=${total.toFixed(3)}[a]`);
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
    await run('ffmpeg', ['-hide_banner', '-y', '-loglevel', 'error', '-i', outFile, '-filter_complex', vf, '-map', '[v]', '-map', '0:a?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', vertical]);
  }
  rmSync(workDir, { recursive: true, force: true });
  for (const f of cleanup) if (existsSync(f)) unlinkSync(f);
  return { file: outFile, poster, vertical, duration: final.duration, chapters };
}

/** 1200x630 Open Graph card cropped from the desktop hero screenshot. */
export async function extractSocialCard(hero: string, outDir: string): Promise<string> {
  const out = join(outDir, 'social-card.jpg');
  await run('ffmpeg', ['-hide_banner', '-y', '-loglevel', 'error', '-i', hero, '-vf', 'scale=1200:-2,crop=1200:630:0:50', '-q:v', '3', out]);
  return out;
}
