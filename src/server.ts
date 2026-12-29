import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { open } from 'node:fs/promises';
import { DEFAULTS, PROJECT_ROOT } from './config.ts';
import { normalizeInput } from './capture.ts';
import { VOICES, edgeTtsAvailable } from './narrate.ts';
import { JobRunner } from './runner.ts';
import { JobStore } from './store.ts';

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
  /** Max capture submissions per IP per hour (hosted mode). 0 disables the limit. */
  maxJobsPerHour?: number;
}

export function createApp(options: ServerOptions) {
  const store = new JobStore(options.dataDir);
  const runner = new JobRunner(store, options.dataDir);
  const publicDir = join(PROJECT_ROOT, 'public');
  const jobCounts = new Map<string, { count: number; resetAt: number }>();

  const tooManyJobs = (ip: string): boolean => {
    const limit = options.maxJobsPerHour ?? 0;
    if (!limit) return false;
    const now = Date.now();
    const entry = jobCounts.get(ip);
    if (!entry || entry.resetAt < now) {
      jobCounts.set(ip, { count: 1, resetAt: now + 3_600_000 });
      return false;
    }
    entry.count += 1;
    if (jobCounts.size > 5_000) jobCounts.clear();
    return entry.count > limit;
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const method = req.method ?? 'GET';
    const path = decodeURIComponent(url.pathname);
    try {
      if (!options.expose && !isLocalHostHeader(req.headers.host)) throw new HttpError(403, 'Only local access is allowed.');
      if (options.cors) {
        res.setHeader('access-control-allow-origin', '*');
        res.setHeader('access-control-allow-headers', 'content-type');
        res.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS');
        if (method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }
      }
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
          sendJson(res, 200, { jobs: store.list().map(summary) });
          return;
        }
        if (path === '/api/jobs' && method === 'POST') {
          const ip = (req.socket.remoteAddress ?? 'unknown').replace(/^::ffff:/, '');
          if (tooManyJobs(ip)) throw new HttpError(429, `Rate limit reached: ${options.maxJobsPerHour} captures per hour. Try again later.`);
          const body = await readJson(req);
          const input = normalizeInput(body as Record<string, never>);
          if (!String(body.url ?? '').trim()) throw new HttpError(400, 'Enter a website address.');
          const job = runner.submit(input);
          sendJson(res, 201, { job });
          return;
        }
        const events = /^\/api\/jobs\/([A-Za-z0-9-]+)(\/events|\/approve|\/render|\/media\/.+)?$/.exec(path);
        if (events) {
          const job = store.get(events[1]);
          if (!job) throw new HttpError(404, 'Unknown capture.');
          if (events[2] === '/events' && method === 'GET') {
            res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
            const write = (j: typeof job) => res.write(`event: job\ndata: ${JSON.stringify(j)}\n\n`);
            write(job);
            const unsubscribe = runner.subscribe(job.id, write);
            const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
            req.on('close', () => {
              clearInterval(heartbeat);
              unsubscribe();
            });
            return;
          }
          if (events[2]?.startsWith('/media/') && method === 'GET') {
            const relative = normalize(events[2].slice('/media/'.length)).replace(/^(\.\.[/\\])+/, '');
            const root = resolve(runner.runDir(job.id));
            const filePath = resolve(join(root, relative));
            if (!filePath.startsWith(root + sep) && filePath !== root) throw new HttpError(403, 'Forbidden.');
            await serveFile(res, filePath);
            return;
          }
          if (events[2] === '/approve' && method === 'POST') {
            const body = await readJson(req);
            const ids = Array.isArray(body.sceneIds) ? body.sceneIds.map(String) : undefined;
            const updated = runner.approve(job.id, ids);
            sendJson(res, 200, { job: updated });
            return;
          }
          if (events[2] === '/render' && method === 'POST') {
            const body = await readJson(req);
            const narration = body.narration === 'en' || body.narration === 'ar' || body.narration === 'none' ? body.narration : undefined;
            const updated = runner.render(job.id, { narration, voice: typeof body.voice === 'string' ? body.voice : undefined });
            sendJson(res, 200, { job: updated });
            return;
          }
          if (!events[2] && method === 'GET') {
            sendJson(res, 200, { job });
            return;
          }
          if (!events[2] && method === 'DELETE') {
            runner.remove(job.id);
            sendJson(res, 200, { ok: true });
            return;
          }
        }
        if (path === '/api/config' && method === 'GET') {
          sendJson(res, 200, {
            version: 1,
            limits: { maxPages: 5 },
            defaults: { maxPages: DEFAULTS.maxPages },
            voices: VOICES,
            edgeTts: await edgeTtsAvailable(),
            narrationConfigured: { azure: Boolean(process.env.AZURE_SPEECH_KEY && process.env.AZURE_SPEECH_REGION), elevenlabs: Boolean(process.env.ELEVENLABS_API_KEY) },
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

function summary(job: ReturnType<JobStore['list']>[number]) {
  const { manifest, ...rest } = job;
  return {
    ...rest,
    siteName: manifest?.siteName,
    devices: manifest ? Object.values(manifest.devices).map((d) => ({ name: d.name, status: d.status })) : undefined,
  };
}
