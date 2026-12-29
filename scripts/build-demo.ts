/**
 * Builds a standalone demo page: the dashboard plus one finished capture with every
 * image and video embedded as data URLs, so the page works with no server.
 *
 *   node scripts/build-demo.ts <run-dir> <out.html> [desktop-video-width]
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DeviceResult, RunManifest } from '../src/types.ts';

const [runDir, outFile, widthArg] = process.argv.slice(2);
if (!runDir || !outFile) {
  console.error('Usage: node scripts/build-demo.ts <run-dir> <out.html> [desktop-video-width]');
  process.exit(1);
}
const manifest = JSON.parse(readFileSync(join(runDir, 'manifest.json'), 'utf8')) as RunManifest;
const tmp = mkdtempSync(join(tmpdir(), 'sitereel-demo-'));
const media: Record<string, string> = {};
const toData = (file: string, mime: string) => `data:${mime};base64,${readFileSync(file).toString('base64')}`;
const ffmpeg = (args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-y', '-loglevel', 'error', ...args], { stdio: 'inherit' });

function image(rel: string, maxWidth: number, quality: number) {
  const src = join(runDir, rel);
  const out = join(tmp, `${Object.keys(media).length}.jpg`);
  ffmpeg(['-i', src, '-vf', `scale='min(${maxWidth},iw)':-2`, '-q:v', String(quality), out]);
  media[rel] = toData(out, 'image/jpeg');
}

function video(rel: string, maxHeight: number) {
  const src = join(runDir, rel);
  const out = join(tmp, `${Object.keys(media).length}.mp4`);
  ffmpeg(['-i', src, '-vf', `scale=-2:'min(${maxHeight},ih)'`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an', out]);
  media[rel] = toData(out, 'video/mp4');
}

for (const device of Object.values(manifest.devices) as DeviceResult[]) {
  if (device.status !== 'done') continue;
  const desktop = device.name === 'desktop';
  for (const key of ['hero', 'full'] as const) {
    const rel = device.files[key];
    if (rel) image(rel, key === 'full' ? (desktop ? 560 : 300) : desktop ? 1000 : 650, key === 'full' ? 9 : 6);
  }
  if (device.files.social) image(device.files.social, 1200, 4);
  if (device.files.poster) media[device.files.poster] = toData(join(runDir, device.files.poster), 'image/jpeg');
  for (const page of device.pages) {
    for (const shot of [page.screenshots?.hero, page.screenshots?.full]) if (shot && !media[shot]) image(shot, shot.endsWith('full.png') ? (desktop ? 560 : 300) : desktop ? 1000 : 650, shot.endsWith('full.png') ? 9 : 6);
  }
  if (device.files.video) video(device.files.video, desktop ? Number(widthArg ?? 450) : 844);
  if (device.files.vertical && process.argv.includes('--vertical')) video(device.files.vertical, 960);
}

const job = {
  id: manifest.id,
  input: { url: manifest.url, devices: Object.keys(manifest.devices), maxPages: manifest.maxPages, allowPrivate: false, vertical: false },
  status: 'completed',
  stage: 'done',
  message: 'Done',
  progress: 1,
  createdAt: manifest.startedAt,
  updatedAt: manifest.finishedAt,
  manifest,
};
const demo = JSON.stringify({ job, media }).replace(/<\//g, '<\\/');
const dashboard = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const marker = dashboard.indexOf('<script>\n(() => {');
if (marker < 0) throw new Error('Dashboard script start not found.');
const html = `${dashboard.slice(0, marker)}<script>window.SITEREEL_DEMO=${demo};</script>\n${dashboard.slice(marker)}`;
writeFileSync(outFile, html);
rmSync(tmp, { recursive: true, force: true });
console.log(`Wrote ${outFile} (${(html.length / 1024 / 1024).toFixed(1)} MB, ${Object.keys(media).length} embedded files)`);
