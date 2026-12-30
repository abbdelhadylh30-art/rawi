/**
 * Rawi worker: the capture engine exposed as a small HTTP API for the hosted studio.
 * Runs in a Docker container (Playwright + Chromium + FFmpeg) on Railway or any host.
 *
 *   POST /api/jobs              submit a capture  { url, devices, mode, narration, creative?, ... }
 *   GET  /api/jobs              job list (only the caller's jobs, see the owner token below)
 *   GET  /api/jobs/:id          job status + manifest
 *   GET  /api/jobs/:id/events   live progress (SSE)
 *   POST /api/jobs/:id/approve  record the chosen scenes, optionally with an edited script
 *   POST /api/jobs/:id/script   rewrite the script with new creative direction
 *   POST /api/jobs/:id/render   re-edit the footage without re-recording
 *   POST /api/jobs/:id/cancel   stop a queued or running capture
 *   GET  /api/jobs/:id/media/*  screenshots, videos, manifest
 *   DELETE /api/jobs/:id        delete a run
 *   POST /api/manual            open a live manual session  { url, layout: 'desktop' | 'mobile' }
 *   GET  /api/manual            the caller's manual sessions
 *   GET  /api/manual/:id        session state (current address, clips, screenshots, notes)
 *   POST /api/manual/:id/screenshot | record | stop | layout | navigate | back | forward | reload | close
 *   GET  /api/manual/:id/files/:name   a clip or screenshot (owner only)
 *   WS   /api/manual/:id/ws     live frames and input; the first message is { t: 'hello', owner }
 *   DELETE /api/manual/:id      close and delete a session
 *   GET  /healthz               health check
 *
 * Every job belongs to the client that created it. Clients send a random token in the
 * `x-rawi-owner` header (or `?o=` for media URLs); the worker stores only its hash, so
 * one visitor can never list, watch or delete another visitor's captures.
 *
 * Configure with env vars:
 *   RAWI_DATA_DIR            where runs and jobs.json live (mount a volume here)
 *   RAWI_MAX_JOBS_PER_HOUR   per-client submission cap (default 12)
 *   RAWI_MAX_RUNS            finished runs kept on disk (default 40)
 *   RAWI_RETENTION_HOURS     age at which finished runs are deleted (default 72)
 *   RAWI_JOB_TIMEOUT_MIN     hard limit for one job (default 20)
 *   RAWI_MANUAL              'off' disables manual mode (on by default)
 *   RAWI_MANUAL_SESSION_MIN  longest a manual session stays open (default 15)
 *   RAWI_MANUAL_IDLE_SEC     closed after this long without input (default 300)
 *   RAWI_MANUAL_RECORD_SEC   longest single manual recording (default 180)
 *   RAWI_MANUAL_CLIPS / RAWI_MANUAL_SHOTS   per session (default 10 / 40)
 *   RAWI_WS_ORIGIN           where the studio opens the live socket when /api is reached through a proxy
 *                           that does not carry sockets (e.g. wss://worker.up.railway.app); defaults to
 *                           RAILWAY_PUBLIC_DOMAIN when set
 *   RAWI_STUDIO_ORIGINS      browser origins allowed to open the live socket (comma-separated), e.g.
 *                           https://studio.example; the worker's own address is always allowed
 *   RAWI_LLM_BASE_URL / RAWI_LLM_API_KEY / RAWI_LLM_MODEL   optional scriptwriting model
 *   RAWI_PROXY_KEY            shared secret the front proxy sends as `x-rawi-proxy`; only then is
 *                             `x-vercel-forwarded-for` trusted (optional; without it the edge address pays)
 *   RAWI_TRUSTED_PROXY_IPS    comma-separated front-proxy addresses whose claim is trusted (optional)
 *   RAWI_PROXY_CIDRS          comma-separated proxy ranges (IPv4 CIDR): claims are charged to the claimed address
 *                             and the hop's budget is capped at 20× the limit (optional)
 *   PORT                     listen port (Railway sets this)
 */
import { mkdirSync } from 'node:fs';
import { createApp } from '../src/server.ts';

const dataDir = process.env.RAWI_DATA_DIR ?? 'data';
mkdirSync(dataDir, { recursive: true });

const num = (name: string, fallback: number) => (Number.isFinite(Number(process.env[name])) && Number(process.env[name]) > 0 ? Number(process.env[name]) : fallback);
const list = (name: string) => (process.env[name] ?? '').split(',').map((s) => s.trim()).filter(Boolean);

const app = createApp({
  dataDir,
  host: process.env.RAWI_HOST ?? '0.0.0.0',
  port: process.env.PORT ? Number(process.env.PORT) : 3000,
  expose: true,
  cors: true,
  // The hosted worker never captures private-network addresses, even if a client asks.
  allowPrivate: false,
  maxJobsPerHour: num('RAWI_MAX_JOBS_PER_HOUR', 12),
  maxRuns: num('RAWI_MAX_RUNS', 40),
  retentionHours: num('RAWI_RETENTION_HOURS', 72),
  jobTimeoutMs: Math.round(num('RAWI_JOB_TIMEOUT_MIN', 20) * 60_000),
  proxyKey: process.env.RAWI_PROXY_KEY,
  trustedProxyIps: list('RAWI_TRUSTED_PROXY_IPS'),
  proxyCidrs: list('RAWI_PROXY_CIDRS'),
  manual: process.env.RAWI_MANUAL !== 'off',
  manualLimits: {
    ...(Number(process.env.RAWI_MANUAL_SESSION_MIN) > 0 ? { maxSessionSec: Number(process.env.RAWI_MANUAL_SESSION_MIN) * 60 } : {}),
    ...(Number(process.env.RAWI_MANUAL_IDLE_SEC) > 0 ? { idleSec: Number(process.env.RAWI_MANUAL_IDLE_SEC) } : {}),
    ...(Number(process.env.RAWI_MANUAL_RECORD_SEC) > 0 ? { maxRecordingSec: Number(process.env.RAWI_MANUAL_RECORD_SEC) } : {}),
    ...(Number(process.env.RAWI_MANUAL_CLIPS) > 0 ? { maxClips: Number(process.env.RAWI_MANUAL_CLIPS) } : {}),
    ...(Number(process.env.RAWI_MANUAL_SHOTS) > 0 ? { maxShots: Number(process.env.RAWI_MANUAL_SHOTS) } : {}),
  },
  studioOrigins: list('RAWI_STUDIO_ORIGINS'),
  manualWsUrl: wsUrl(process.env.RAWI_WS_ORIGIN || (process.env.RAILWAY_PUBLIC_DOMAIN ? `wss://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '')),
});

/** Only a ws:// or wss:// origin is ever handed to the studio. */
function wsUrl(value: string): string {
  try {
    const url = new URL(value);
    return url.protocol === 'wss:' || url.protocol === 'ws:' ? `${url.protocol}//${url.host}` : '';
  } catch {
    return '';
  }
}

// On SIGTERM (a redeploy) live sessions end cleanly so a recording in progress is finished, not lost.
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  setTimeout(() => process.exit(0), 8_000).unref();
  void app.manual?.shutdown().finally(() => process.exit(0));
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

const recovered = app.runner.recover();
if (recovered.interrupted) console.log(JSON.stringify({ ts: new Date().toISOString(), event: 'jobs.recovered', count: recovered.interrupted }));
if (recovered.pruned.length) console.log(JSON.stringify({ ts: new Date().toISOString(), event: 'jobs.pruned', count: recovered.pruned.length }));
// Jobs from before ownership existed are orphaned: assign them a random owner so nobody, not even an
// anonymous caller, can ever list, read or delete them. Server-side access is strict regardless.
const quarantined = app.store.quarantineLegacy();
if (quarantined) console.log(JSON.stringify({ ts: new Date().toISOString(), event: 'jobs.quarantined', count: quarantined }));

const url = await app.listen();
console.log(`Rawi worker → ${url}  (data in ${dataDir})`);
