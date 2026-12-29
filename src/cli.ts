import { parseArgs } from 'node:util';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULTS } from './config.ts';
import { captureSite } from './capture.ts';
import { createApp } from './server.ts';
import type { DeviceName } from './types.ts';

const HELP = `
Rawi — give it a website; it directs a demo and narrates it.

Usage
  node src/cli.ts <url> [options]     capture a site into ./out/<timestamp>/
  node src/cli.ts serve [options]     start the local dashboard

Capture options
  --directed                 plan interactive scenes first (adds a cursor, zooms and captions)
  --auto-approve             with --directed: record every planned scene without review
  --narration en|ar|none     narrate the scenes in English or Arabic (default: none)
  --voice <name>             a specific voice, e.g. ar-EG-ShakirNeural or en-GB-RyanNeural
  --tts edge|azure|elevenlabs  narration provider (default: edge, the free Microsoft voices)
  --devices desktop,mobile   which viewports to record (default: both)
  --pages <1-5>              how many pages to visit (default: ${DEFAULTS.maxPages})
  --vertical                 also render a 9:16 cut of the mobile video
  --title "<name>"           override the site name on the title card
  --accent "#6366f1"         accent colour for cards and captions
  --allow-private            allow localhost / private network addresses
  --out <dir>                capture output folder (default: ./out)
  --data <dir>               dashboard data folder (default: ./data)

Server options
  --port <number>            default ${DEFAULTS.port}
  --allow-private            enable the "Allow local addresses" option
`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    devices: { type: 'string', default: 'desktop,mobile' },
    pages: { type: 'string', default: String(DEFAULTS.maxPages) },
    vertical: { type: 'boolean', default: false },
    directed: { type: 'boolean', default: false },
    'auto-approve': { type: 'boolean', default: false },
    narration: { type: 'string', default: 'none' },
    voice: { type: 'string' },
    tts: { type: 'string' },
    title: { type: 'string' },
    accent: { type: 'string' },
    'allow-private': { type: 'boolean', default: false },
    out: { type: 'string', default: 'out' },
    data: { type: 'string', default: 'data' },
    port: { type: 'string', default: String(DEFAULTS.port) },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

if (values.help || positionals.length === 0) {
  console.log(HELP);
  process.exit(0);
}

const [command] = positionals;
const devices = String(values.devices)
  .split(',')
  .map((d) => d.trim())
  .filter((d): d is DeviceName => d === 'desktop' || d === 'mobile');

if (command === 'serve') {
  const dataDir = resolve(String(values.data));
  mkdirSync(dataDir, { recursive: true });
  // Local studio: only reachable from this machine, so capturing localhost targets stays allowed.
  const app = createApp({ dataDir, port: Number(values.port), allowPrivate: true });
  const url = await app.listen();
  console.log(`Rawi studio → ${url}\nPress Ctrl+C to stop.`);
} else {
  const outDir = join(resolve(String(values.out)), new Date().toISOString().replace(/[:.]/g, '-'));
  const manifest = await captureSite(
    {
      url: command,
      devices,
      mode: values.directed ? 'directed' : 'scroll',
      autoApprove: Boolean(values['auto-approve']),
      narration: values.narration === 'en' || values.narration === 'ar' ? values.narration : 'none',
      voice: values.voice,
      tts: values.tts as 'edge' | 'azure' | 'elevenlabs' | undefined,
      maxPages: Number(values.pages) || DEFAULTS.maxPages,
      allowPrivate: Boolean(values['allow-private']),
      vertical: values.vertical,
      title: values.title,
      accent: values.accent,
    },
    {
      outDir,
      onProgress: (e) => process.stdout.write(`\r${String(Math.round(e.progress * 100)).padStart(3)}%  ${e.message.slice(0, 70).padEnd(70)}`),
    },
  );
  console.log(`\nSaved to ${outDir}`);
  for (const device of Object.values(manifest.devices)) {
    if (device.status === 'done') console.log(`  ${device.label.padEnd(8)} video ${device.videoDuration?.toFixed(1)}s  ${device.files.video}`);
    else console.log(`  ${device.label.padEnd(8)} failed: ${device.error}`);
  }
}
