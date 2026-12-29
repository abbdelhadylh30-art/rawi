import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { open } from 'node:fs/promises';
import { DEFAULTS, PROJECT_ROOT } from './config.ts';
import { normalizeInput } from './capture.ts';
import { VOICES, edgeTtsAvailable } from './narrate.ts';
import { JobRunner } from './runner.ts';
import { JobStore } from './store.ts';
import { llmConfigured } from './creative/llm.ts';
import { AuditLog, ipFingerprint, ownerFingerprint } from './audit.ts';
import { isPrivateAddress } from './guard.ts';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.json': 'application/json; charset=utf-8',
};

const MAX_BODY = 64 * 1024;
const OWNER_HEADER = 'x-rawi-owner';
const OWNER_RE = /^[A-Za-z0-9_-]{16,128}$/;

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(data), 'cache-control': 'no-store' });
  res.end(data);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const type = String(req.headers['content-type'] ?? '');
  if (!type.startsWith('application/json')) throw new HttpError(415, 'Expected a JSON request.');
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, 'Request body too large.');
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new HttpError(400, 'Invalid JSON.');
  }
}

function isLocalHostHeader(host: string | undefined): boolean {
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host ?? '');
}

/** Client IP behind Vercel's rewrite and Railway's edge, falling back to the socket peer. */
export function clientIp(req: IncomingMessage, trustForwardedFor = true): string {
  const peer = (req.socket.remoteAddress ?? 'unknown').replace(/^::ffff:/, '');
  if (!trustForwardedFor) return peer;
  const h = req.headers;
  const vercel = h['x-vercel-forwarded-for'];
  if (typeof vercel === 'string' && vercel.trim()) return vercel.split(',')[0].trim();
  const real = h['x-real-ip'];
  if (typeof real === 'string' && real.trim()) return real.trim();
  const forwarded = h['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) return forwarded.split(',')[0].trim();
  return (req.socket.remoteAddress ?? 'unknown').replace(/^::ffff:/, '');
}

const hashOwner = (token: string) => createHash('sha256').update(token).digest('hex');

/** Serves a media file with HTTP Range support so videos can seek. */
async function serveFile(res: ServerResponse, filePath: string): Promise<void> {
  if (!existsSync(filePath) || !statSync(filePath).isFile()) throw new HttpError(404, 'Not found');
  const { size } = statSync(filePath);
  const type = MIME[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(res.req.headers.range ?? ''));
  const headers = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'no-cache' };
  if (range) {
    const start = range[1] ? Number(range[1]) : 0;
    const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start > end || start >= size) {
      res.writeHead(416, { 'content-range': `bytes */${size}` });
      res.end();
      return;
    }
    res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1 });
    const handle = await open(filePath, 'r');
    const stream = handle.createReadStream({ start, end });
    stream.on('close', () => handle.close());
    stream.on('error', () => res.destroy());
    stream.pipe(res);
    return;
  }
  res.writeHead(200, { ...headers, 'content-length': size });
  createReadStream(filePath).on('error', () => res.destroy()).pipe(res);
}

export interface ServerOptions {
  dataDir: string;
  port?: number;
  host?: string;
  /** Expose the API on non-local interfaces. Off by default: the browser is a security boundary. */
  expose?: boolean;
  /** Allow cross-origin API calls (used when the frontend is hosted separately). */
  cors?: boolean;
  /** Max capture submissions per client per hour (hosted mode). 0 disables the limit. */
  maxJobsPerHour?: number;
  /** Permit private-network targets. Only honoured when set explicitly; hosted workers must leave this off. */
  allowPrivate?: boolean;
  /** Finished runs kept on disk. */
  maxRuns?: number;
  /** Hours before a finished run is deleted. */
  retentionHours?: number;
  /** Hard limit for one job before it is stopped. */
  jobTimeoutMs?: number;
  /** Trust the forwarded headers for client addresses. When unset, headers are trusted only
   * from requests whose socket peer is itself a private address (Railway's edge connects
   * over the internal network), so a direct public caller cannot forge its address. */
  trustForwardedFor?: boolean;
}

export function createApp(options: ServerOptions) {
  const store = new JobStore(options.dataDir);
  const runner = new JobRunner(store, options.dataDir, { maxRuns: options.maxRuns, retentionHours: options.retentionHours, jobTimeoutMs: options.jobTimeoutMs });
  const publicDir = join(PROJECT_ROOT, 'public');
  const jobCounts = new Map<string, { count: number; resetAt: number }>();
  const audit = new AuditLog(options.dataDir);

  // HMAC secret for short-lived download links, persisted per worker so links survive restarts.
  const secretDir = join(options.dataDir, '.secrets');
  mkdirSync(secretDir, { recursive: true });
  const secretFile = join(secretDir, 'media-hmac');
  if (!existsSync(secretFile)) writeFileSync(secretFile, randomBytes(32).toString('hex'), { mode: 0o600 });
  const mediaSecret = readFileSync(secretFile, 'utf8').trim();
  const signMedia = (jobId: string, rel: string, ttlSec: number) => {
    const e = Date.now() + Math.min(Math.max(ttlSec, 30), 3600) * 1000;
    const k = createHmac('sha256', mediaSecret).update(`${jobId}|${rel}|${e}`).digest('hex').slice(0, 32);
    return `e=${e}&k=${k}`;
  };
  const verifyMedia = (jobId: string, rel: string, query: URLSearchParams): 'ok' | 'no-token' | 'expired' | 'bad-signature' => {
    const e = Number(query.get('e') ?? 0);
    const k = query.get('k') ?? '';
    if (!e || !k) return 'no-token';
    if (Date.now() > e) return 'expired';
    const expected = createHmac('sha256', mediaSecret).update(`${jobId}|${rel}|${e}`).digest('hex').slice(0, 32);
    return k.length === expected.length && k === expected ? 'ok' : 'bad-signature';
  };
  const auditEvent = (event: Parameters<AuditLog['write']>[0], req?: IncomingMessage, owner?: string) =>
    audit.write(event, { ...(owner ? { ownerToken: owner } : {}), ...(req ? { ip: clientIp(req, trustForwarded(req)) } : {}) });
  const trustForwarded = (req: IncomingMessage) => options.trustForwardedFor ?? isPrivateAddress(req.socket.remoteAddress ?? '');

  const tooMany = (keys: string[]): string | null => {
    const limit = options.maxJobsPerHour ?? 0;
    if (!limit) return null;
    const now = Date.now();
    for (const key of keys) {
      const entry = jobCounts.get(key);
      if (!entry || entry.resetAt < now) continue;
      if (entry.count + 1 > limit) return key.split(':')[0];
    }
    for (const key of keys) {
      const entry = jobCounts.get(key);
      if (!entry || entry.resetAt < now) jobCounts.set(key, { count: 1, resetAt: now + 3_600_000 });
      else entry.count += 1;
    }
    if (jobCounts.size > 10_000) jobCounts.clear();
    return null;
  };

  const ownerToken = (req: IncomingMessage, url: URL): string | undefined => {
    const header = req.headers[OWNER_HEADER];
    if (typeof header === 'string' && header.trim()) return header.trim();
    const query = url.searchParams.get('o');
    return query ? query : undefined;
  };
  const canAccess = (job: { ownerHash?: string }, token?: string): boolean => !job.ownerHash || (Boolean(token) && hashOwner(token as string) === job.ownerHash);
  /** Full job without the owner hash, for endpoints that return one job. */
  const ownJob = (job: import('./types.ts').Job) => { const { ownerHash: _owner, ...rest } = job; void _owner; return rest; };
  /** Job without its manifest, for the history list. */
  const publicJob = (job: import('./types.ts').Job) => summary(ownJob(job));
  const requireAccess = (id: string, token: string | undefined, req?: IncomingMessage) => {
    const job = store.get(id);
    if (!job || !canAccess(job, token)) {
      auditEvent({ event: 'access.denied', path: `/api/jobs/${id}`, reason: job ? 'wrong-owner' : 'no-token' }, req, token);
      throw new HttpError(404, 'Unknown capture.');
    }
    return job;
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const method = req.method ?? 'GET';
    const path = decodeURIComponent(url.pathname);
    let token: string | undefined;
    try {
      if (!options.expose && !isLocalHostHeader(req.headers.host)) throw new HttpError(403, 'Only local access is allowed.');
      if (options.cors) {
        res.setHeader('access-control-allow-origin', '*');
        res.setHeader('access-control-allow-headers', 'content-type, ' + OWNER_HEADER);
        res.setHeader('access-control-expose-headers', 'content-range, accept-ranges, content-length');
        res.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS');
        if (method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }
      }
      token = ownerToken(req, url);
      if (token && !OWNER_RE.test(token)) throw new HttpError(400, 'The owner token is malformed.');
      if (path === '/healthz') {
        sendJson(res, 200, { ok: true, version: 1, uptimeSec: Math.round(process.uptime()) });
        return;
      }
      if (path === '/' || path === '/index.html') {
        const file = join(publicDir, 'index.html');
        if (!existsSync(file)) throw new HttpError(500, 'Dashboard is missing: public/index.html');
        res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-store' });
        createReadStream(file).pipe(res);
        return;
      }
      if (path.startsWith('/api/')) {
        const origin = req.headers.origin;
        if (!options.cors && method !== 'GET' && origin && origin !== `http://${req.headers.host}`) throw new HttpError(403, 'Cross-origin requests are not allowed.');
        if (path === '/api/jobs' && method === 'GET') {
          const hash = token ? hashOwner(token) : undefined;
          const jobs = store.list().filter((j) => (hash ? j.ownerHash === hash : !j.ownerHash));
          sendJson(res, 200, { jobs: jobs.map(publicJob) });
          return;
        }
        if (path === '/api/jobs' && method === 'POST') {
          const ip = clientIp(req, trustForwarded(req));
          const issued = !token;
          const owner = token ?? randomBytes(24).toString('base64url');
          const body = await readJson(req);
          if (!String(body.url ?? '').trim()) throw new HttpError(400, 'Enter a website address.');
          // Only well-formed requests count against the budget.
          const limited = tooMany([`ip:${ip}`, `owner:${hashOwner(owner)}`]);
          if (limited) { auditEvent({ event: 'rate.limited', scope: limited as 'ip' | 'owner' }, req, owner); throw new HttpError(429, `Rate limit reached: ${options.maxJobsPerHour} captures per hour per ${limited}. Try again later.`); }
          // Hosted workers never follow a request into a private network, whatever the client asks for.
          const input = normalizeInput({ ...(body as Record<string, never>), allowPrivate: options.allowPrivate === true ? Boolean(body.allowPrivate) : false });
          const job = runner.submit(input, hashOwner(owner));
          auditEvent({ event: 'job.created', jobId: job.id }, req, owner);
          sendJson(res, 201, { job: ownJob(job), ...(issued ? { owner } : {}) });
          return;
        }
        const events = /^\/api\/jobs\/([A-Za-z0-9-]+)(\/events|\/approve|\/render|\/script|\/cancel|\/evaluation|\/retry|\/download-links|\/media\/.+)?$/.exec(path);
        if (events) {
          // A signed, time-boxed link is itself the authorisation for a download; everything
          // else requires the owner token.
          if (events[2]?.startsWith('/media/') === true && method === 'GET') {
            const mediaJob = store.get(events[1]);
            if (!mediaJob) throw new HttpError(404, 'Unknown capture.');
            const relative = normalize(events[2].slice('/media/'.length)).replace(/^(\.[\/\\])+/, '');
            const verdict = verifyMedia(mediaJob.id, relative, url.searchParams);
            if (verdict !== 'ok') {
              auditEvent({ event: 'access.denied', path: `/api/jobs/${mediaJob.id}/media/${relative}`, reason: verdict }, req, token);
              throw new HttpError(404, verdict === 'expired' ? 'This download link has expired. Open the capture again for a fresh one.' : 'Unknown capture.');
            }
            const root = resolve(runner.runDir(mediaJob.id));
            const filePath = resolve(join(root, relative));
            if (!filePath.startsWith(root + sep) && filePath !== root) throw new HttpError(403, 'Forbidden.');
            await serveFile(res, filePath);
            return;
          }
          const job = requireAccess(events[1], token, req);
          if (events[2] === '/events' && method === 'GET') {
            res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
            const write = (j: typeof job) => res.write(`event: job\ndata: ${JSON.stringify(ownJob(j))}\n\n`);
            write(job);
            const unsubscribe = runner.subscribe(job.id, write);
            const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
            req.on('close', () => {
              clearInterval(heartbeat);
              unsubscribe();
            });
            return;
          }
          if (events[2] === '/approve' && method === 'POST') {
            const body = await readJson(req);
            const ids = Array.isArray(body.sceneIds) ? body.sceneIds.map(String) : undefined;
            const approved = runner.approve(job.id, ids, body.script && typeof body.script === 'object' ? (body.script as never) : undefined);
            auditEvent({ event: 'job.approved', jobId: job.id, scenes: ids?.length }, req, token);
            sendJson(res, 200, { job: ownJob(approved) });
            return;
          }
          if (events[2] === '/render' && method === 'POST') {
            const body = await readJson(req);
            const limited = tooMany([`ip:${clientIp(req, trustForwarded(req))}`, `owner:${hashOwner(token ?? 'anonymous')}`]);
            if (limited) throw new HttpError(429, `Rate limit reached: ${options.maxJobsPerHour} renders per hour per ${limited}. Try again later.`);
            const narration = body.narration === 'en' || body.narration === 'ar' || body.narration === 'none' ? body.narration : undefined;
            const rendered = runner.render(job.id, { narration, voice: typeof body.voice === 'string' ? body.voice : undefined, script: body.script && typeof body.script === 'object' ? (body.script as never) : undefined });
            auditEvent({ event: 'job.renderQueued', jobId: job.id }, req, token);
            sendJson(res, 200, { job: ownJob(rendered) });
            return;
          }
          if (events[2] === '/script' && method === 'POST') {
            const body = await readJson(req);
            const limited = tooMany([`ip:${clientIp(req, trustForwarded(req))}`, `owner:${hashOwner(token ?? 'anonymous')}`]);
            if (limited) throw new HttpError(429, `Rate limit reached: ${options.maxJobsPerHour} rewrites per hour per ${limited}. Try again later.`);
            const patch: Record<string, unknown> = {};
            for (const key of ['mode', 'duration', 'platform', 'audience', 'tone', 'captionStyle', 'language', 'hooksOnly']) if (key in body) patch[key] = body[key];
            const rewritten = await runner.rewriteScript(job.id, patch as never);
            auditEvent({ event: 'job.rewritten', jobId: job.id }, req, token);
            sendJson(res, 200, { job: ownJob(rewritten) });
            return;
          }
          if (events[2] === '/download-links' && method === 'POST') {
            const body = await readJson(req);
            const paths = Array.isArray(body.paths) ? body.paths.map(String).slice(0, 40) : [];
            const ttlSec = Math.min(Math.max(Number(body.ttlSec) || 600, 30), 3600);
            const links: Record<string, string> = {};
            for (const rel of paths) {
              const clean = normalize(rel).replace(/^(\.\.[/\\])+/, '');
              if (!clean || clean.startsWith('.')) continue;
              links[clean] = `/api/jobs/${job.id}/media/${clean}?${signMedia(job.id, clean, ttlSec)}`;
            }
            auditEvent({ event: 'media.signed', jobId: job.id, paths: Object.keys(links).length, ttlSec }, req, token);
            sendJson(res, 200, { links, expiresInSec: ttlSec });
            return;
          }
          if (events[2] === '/retry' && method === 'POST') {
            sendJson(res, 200, { job: ownJob(runner.retry(job.id)) });
            return;
          }
          if (events[2] === '/cancel' && method === 'POST') {
            const cancelled = runner.cancel(job.id) ?? job;
            auditEvent({ event: 'job.cancelled', jobId: job.id }, req, token);
            sendJson(res, 200, { job: ownJob(cancelled) });
            return;
          }
          if (events[2] === '/evaluation' && method === 'POST') {
            const body = await readJson(req);
            const scores = body.scores && typeof body.scores === 'object' ? (body.scores as Record<string, unknown>) : {};
            const updated = runner.judge(job.id, scores as never, 'human');
            sendJson(res, 200, { job: ownJob(updated ?? job) });
            return;
          }
          if (!events[2] && method === 'GET') {
            sendJson(res, 200, { job: ownJob(job) });
            return;
          }
          if (!events[2] && method === 'DELETE') {
            runner.remove(job.id);
            auditEvent({ event: 'job.deleted', jobId: job.id }, req, token);
            sendJson(res, 200, { ok: true });
            return;
          }
        }
        if (path === '/api/config' && method === 'GET') {
          sendJson(res, 200, {
            version: 2,
            limits: { maxPages: 5 },
            defaults: { maxPages: DEFAULTS.maxPages },
            voices: VOICES,
            edgeTts: await edgeTtsAvailable(),
            narrationConfigured: { azure: Boolean(process.env.AZURE_SPEECH_KEY && process.env.AZURE_SPEECH_REGION), elevenlabs: Boolean(process.env.ELEVENLABS_API_KEY) },
            allowPrivate: options.allowPrivate === true,
            llm: llmConfigured(),
            creative: {
              modes: [{ id: 'professional', label: 'Professional' }, { id: 'viral', label: 'Viral-style' }, { id: 'story', label: 'Brand story' }],
              durations: [15, 30, 45, 60, 90],
              platforms: [{ id: 'web', label: 'Web' }, { id: 'reels', label: 'Reels' }, { id: 'shorts', label: 'Shorts' }, { id: 'youtube', label: 'YouTube' }],
              captionStyles: [{ id: 'subtitle', label: 'Subtitles' }, { id: 'kicker', label: 'Scene labels' }, { id: 'none', label: 'No captions' }],
            },
          });
          return;
        }
        throw new HttpError(404, 'Not found.');
      }
      throw new HttpError(404, 'Not found.');
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (!res.headersSent) sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
      else res.destroy();
    }
  });

  return {
    server,
    runner,
    store,
    listen(): Promise<string> {
      const host = options.host ?? '127.0.0.1';
      const port = options.port ?? DEFAULTS.port;
      return new Promise((resolvePromise, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => resolvePromise(`http://${host}:${port}`));
      });
    },
  };
}

function summary(job: import('./types.ts').Job) {
  const { manifest, ...rest } = job;
  return {
    ...rest,
    siteName: manifest?.siteName,
    devices: manifest ? Object.values(manifest.devices).map((d) => ({ name: d.name, status: d.status })) : undefined,
  };
}
