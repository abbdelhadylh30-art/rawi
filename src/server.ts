import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { open } from 'node:fs/promises';
import { isIP } from 'node:net';
import { DEFAULTS, PROJECT_ROOT } from './config.ts';
import { normalizeInput } from './capture.ts';
import { VOICES, edgeTtsAvailable } from './narrate.ts';
import { JobRunner } from './runner.ts';
import { JobStore } from './store.ts';
import { llmConfigured } from './creative/llm.ts';
import { AuditLog, ipFingerprint, ownerFingerprint } from './audit.ts';
import { isPrivateAddress } from './guard.ts';
import { ApprovalBlocked } from './planning.ts';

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

const PROXY_HEADER = 'x-rawi-proxy';
/** A trusted front proxy (Vercel) serves many visitors, so its own hop gets a proportionally larger budget. */
const PROXY_HOP_FACTOR = 20;
const cleanIp = (value: string) => value.trim().replace(/^(\[|\])$/g, '');
const validIp = (value: string) => isIP(cleanIp(value)) !== 0;
const lastIp = (header: string) => header.split(',').pop() ?? '';
const firstIp = (header: string) => header.split(',')[0] ?? '';
const headerStr = (value: string | string[] | undefined): string => (typeof value === 'string' ? value : '');

/** Constant-time comparison of equal-length secrets; a length mismatch is a mismatch, not an error. */
export function secretMatches(candidate: string, secret: string): boolean {
  const a = Buffer.from(candidate);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface AddressOptions {
  /** Trust forwarded headers at all. Unset: only when the socket peer is itself a private address (Railway's edge). */
  trustForwardedFor?: boolean;
  /** Shared secret a front proxy sends as `x-rawi-proxy`. Only then is its `x-vercel-forwarded-for` honoured. */
  proxyKey?: string;
  /** Addresses of front proxies whose `x-vercel-forwarded-for` is honoured without a secret. */
  trustedProxyIps?: string[];
  /** Front-proxy ranges (IPv4 CIDR) whose claims are charged to the claimed address while the hop's budget is capped. */
  proxyCidrs?: string[];
}

/** True when `ip` is in `cidr` (`a.b.c.d` or `a.b.c.d/n`, IPv4 only) — for proxy egress pools. */
export function ipInRange(ip: string, cidr: string): boolean {
  const [base, bitsRaw] = cidr.trim().split('/');
  const octets = base.split('.').map(Number);
  if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return false;
  const target = ip.split('.').map(Number);
  if (target.length !== 4 || target.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return false;
  const bits = bitsRaw === undefined ? 32 : Number(bitsRaw);
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  const toInt = (o: number[]) => (((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0);
  return (toInt(octets) & mask) === (toInt(target) & mask);
}

export interface ClientAddress {
  /** The address the budget is counted against and the audit log records. */
  client: string;
  /** The address the nearest proxy (Railway's edge) observed, which rewrites `x-forwarded-for` / `x-real-ip`. */
  hop: string;
  /** What a front proxy claimed on the caller's behalf, when present. */
  claimed?: string;
  proxy: 'none' | 'trusted' | 'untrusted';
  /** How trust was established: a shared secret, an exact allowlist entry or a proxy range. */
  via?: 'secret' | 'allowlist' | 'range';
}

/**
 * Resolves the client address behind Railway's edge and (optionally) Vercel's rewrite proxy.
 *
 * Railway's edge overwrites `x-forwarded-for` and `x-real-ip` with the address it saw, so the last
 * entry of `x-forwarded-for` is trustworthy whoever calls. `x-vercel-forwarded-for` is set by Vercel
 * (which overwrites whatever the caller sent) but passes through Railway untouched, so a direct
 * caller can forge it: it is only honoured when the request proves it came through the proxy
 * (shared `x-rawi-proxy` secret, or a hop in the allowlist). Without that proof the forged claim is
 * ignored and the edge-observed address pays the budget.
 */
export function clientAddress(req: IncomingMessage, options: AddressOptions = {}): ClientAddress {
  const rawPeer = req.socket.remoteAddress ?? 'unknown';
  const peer = rawPeer.replace(/^::ffff:/, '');
  const trust = options.trustForwardedFor ?? isPrivateAddress(rawPeer);
  if (!trust) return { client: peer, hop: peer, proxy: 'none' };
  const h = req.headers;
  const hopCandidate = lastIp(headerStr(h['x-forwarded-for'])) || headerStr(h['x-real-ip']).trim();
  const hop = validIp(hopCandidate) ? cleanIp(hopCandidate) : peer;
  const claimed = firstIp(headerStr(h['x-vercel-forwarded-for'])).trim();
  if (!claimed || !validIp(claimed)) return { client: hop, hop, proxy: 'none' };
  const sent = headerStr(h[PROXY_HEADER]);
  const viaSecret = Boolean(options.proxyKey) && Boolean(sent) && secretMatches(sent, options.proxyKey as string);
  if (viaSecret) return { client: cleanIp(claimed), hop, claimed: cleanIp(claimed), proxy: 'trusted', via: 'secret' };
  const allowlisted = (options.trustedProxyIps ?? []).some((range) => (range.includes('/') ? ipInRange(hop, range) : range.trim() === hop));
  if (allowlisted) return { client: cleanIp(claimed), hop, claimed: cleanIp(claimed), proxy: 'trusted', via: 'allowlist' };
  // Inside a configured proxy range the claim is charged to the claimed address, and the hop's own
  // budget (capped at the factor) still applies, so even a forged claim cannot exceed that ceiling.
  if ((options.proxyCidrs ?? []).some((range) => ipInRange(hop, range))) return { client: cleanIp(claimed), hop, claimed: cleanIp(claimed), proxy: 'trusted', via: 'range' };
  return { client: hop, hop, claimed: cleanIp(claimed), proxy: 'untrusted' };
}

/** Bucket keys for the submission budget: the resolved client, and (behind a trusted proxy) the proxy's own hop. */
export function rateKeys(address: ClientAddress, ownerHash: string, limit: number): Array<{ key: string; limit: number }> {
  return [
    { key: `ip:${address.client}`, limit },
    ...(address.proxy === 'trusted' ? [{ key: `ip:${address.hop}`, limit: limit * PROXY_HOP_FACTOR }] : []),
    { key: `owner:${ownerHash}`, limit },
  ];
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
  /** Shared secret a front proxy sends as `x-rawi-proxy`; only then is `x-vercel-forwarded-for` honoured. */
  proxyKey?: string;
  /** Front-proxy addresses whose `x-vercel-forwarded-for` claim is honoured without a secret. */
  trustedProxyIps?: string[];
  /** Front-proxy ranges (IPv4 CIDR): claims from these hops are charged to the claimed address *and* the
   *  hop's own budget is capped at PROXY_HOP_FACTOR × the limit, so a forged claim can never exceed that ceiling. */
  proxyCidrs?: string[];
}

export function createApp(options: ServerOptions) {
  const store = new JobStore(options.dataDir);
  const runner = new JobRunner(store, options.dataDir, { maxRuns: options.maxRuns, retentionHours: options.retentionHours, jobTimeoutMs: options.jobTimeoutMs });
  const publicDir = join(PROJECT_ROOT, 'public');
  const jobCounts = new Map<string, { count: number; resetAt: number }>();
  const audit = new AuditLog(options.dataDir);
  const addressOptions: AddressOptions = { trustForwardedFor: options.trustForwardedFor, proxyKey: options.proxyKey, trustedProxyIps: options.trustedProxyIps, proxyCidrs: options.proxyCidrs };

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
  const auditEvent = (event: Parameters<AuditLog['write']>[0], req?: IncomingMessage, owner?: string, address?: ClientAddress) => {
    const addr = address ?? (req ? clientAddress(req, addressOptions) : undefined);
    audit.write(event, {
      ...(owner ? { ownerToken: owner } : {}),
      ...(addr ? { ip: addr.client, ...(addr.hop !== addr.client ? { hop: addr.hop } : {}), ...(addr.proxy !== 'none' ? { proxy: addr.proxy } : {}), ...(addr.proxy === 'untrusted' && addr.claimed ? { claimed: addr.claimed } : {}), ...(addr.via ? { via: addr.via } : {}) } : {}),
    });
  };
  const limitOf = () => options.maxJobsPerHour ?? 0;

  /** Charges every bucket; the first one already at its limit refuses the request without charging any. */
  const tooMany = (keys: Array<{ key: string; limit: number }>): string | null => {
    if (!limitOf()) return null;
    const now = Date.now();
    for (const { key, limit } of keys) {
      if (!limit) continue;
      const entry = jobCounts.get(key);
      if (!entry || entry.resetAt < now) continue;
      if (entry.count + 1 > limit) return key.split(':')[0];
    }
    for (const { key, limit } of keys) {
      if (!limit) continue;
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
  /** A job is reachable only by the client whose token hashes to its owner hash. No owner, no access. */
  const canAccess = (job: { ownerHash?: string }, token?: string): boolean => Boolean(job.ownerHash) && Boolean(token) && hashOwner(token as string) === job.ownerHash;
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
          // Without a token there is nothing to list: owner-less jobs belong to nobody and are never exposed.
          const hash = token ? hashOwner(token) : undefined;
          const jobs = hash ? store.list().filter((j) => j.ownerHash === hash) : [];
          sendJson(res, 200, { jobs: jobs.map(publicJob) });
          return;
        }
        if (path === '/api/jobs' && method === 'POST') {
          const address = clientAddress(req, addressOptions);
          const issued = !token;
          const owner = token ?? randomBytes(24).toString('base64url');
          const body = await readJson(req);
          if (!String(body.url ?? '').trim()) throw new HttpError(400, 'Enter a website address.');
          // Only well-formed requests count against the budget.
          const limited = tooMany(rateKeys(address, hashOwner(owner), limitOf()));
          if (limited) { auditEvent({ event: 'rate.limited', scope: limited as 'ip' | 'owner' }, req, owner, address); throw new HttpError(429, `Rate limit reached: ${options.maxJobsPerHour} captures per hour per ${limited}. Try again later.`); }
          // Hosted workers never follow a request into a private network, whatever the client asks for.
          const input = normalizeInput({ ...(body as Record<string, never>), allowPrivate: options.allowPrivate === true ? Boolean(body.allowPrivate) : false });
          const job = runner.submit(input, hashOwner(owner));
          auditEvent({ event: 'job.created', jobId: job.id }, req, owner, address);
          sendJson(res, 201, { job: ownJob(job), ...(issued ? { owner } : {}) });
          return;
        }
        const events = /^\/api\/jobs\/([A-Za-z0-9-]+)(\/events|\/approve|\/render|\/script|\/cancel|\/evaluation|\/retry|\/download-links|\/direct|\/analyze|\/media\/.+)?$/.exec(path);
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
            const override = body.override === true;
            try {
              const approved = runner.approve(job.id, ids, body.script && typeof body.script === 'object' ? (body.script as never) : undefined, override);
              auditEvent({ event: 'job.approved', jobId: job.id, scenes: ids?.length }, req, token);
              if (override && approved.review?.overridden) auditEvent({ event: 'approval.overridden', jobId: job.id, blockers: approved.review.blockers.length }, req, token);
              sendJson(res, 200, { job: ownJob(approved) });
            } catch (err) {
              if (!(err instanceof ApprovalBlocked)) throw err;
              // Unsupported claims stop approval until the user has read them and explicitly overrides.
              auditEvent({ event: 'access.denied', path: `/api/jobs/${job.id}/approve`, reason: 'no-token' }, req, token);
              sendJson(res, 409, { error: err.message, blockers: err.blockers });
            }
            return;
          }
          if (events[2] === '/direct' && method === 'POST') {
            const body = await readJson(req);
            const directed = runner.direct(job.id, body as never, (body.creative && typeof body.creative === 'object' ? body.creative : {}) as never);
            auditEvent({ event: 'job.directed', jobId: job.id, director: job.input.director ?? 'ai', scenes: 0, note: 'queued' }, req, token);
            sendJson(res, 200, { job: ownJob(directed) });
            return;
          }
          if (events[2] === '/analyze' && method === 'POST') {
            const body = await readJson(req);
            sendJson(res, 200, { job: ownJob(runner.reanalyze(job.id, body.refresh !== false)) });
            return;
          }
          if (events[2] === '/render' && method === 'POST') {
            const body = await readJson(req);
            const address = clientAddress(req, addressOptions);
            const limited = tooMany(rateKeys(address, hashOwner(token ?? 'anonymous'), limitOf()));
            if (limited) throw new HttpError(429, `Rate limit reached: ${options.maxJobsPerHour} renders per hour per ${limited}. Try again later.`);
            const narration = body.narration === 'en' || body.narration === 'ar' || body.narration === 'none' ? body.narration : undefined;
            const rendered = runner.render(job.id, { narration, voice: typeof body.voice === 'string' ? body.voice : undefined, script: body.script && typeof body.script === 'object' ? (body.script as never) : undefined });
            auditEvent({ event: 'job.renderQueued', jobId: job.id }, req, token);
            sendJson(res, 200, { job: ownJob(rendered) });
            return;
          }
          if (events[2] === '/script' && method === 'POST') {
            const body = await readJson(req);
            const address = clientAddress(req, addressOptions);
            const limited = tooMany(rateKeys(address, hashOwner(token ?? 'anonymous'), limitOf()));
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
            // A finished cut with a failed blocking check is not approved for export until the user overrides.
            const release = job.manifest?.release;
            if (release && !release.approved && body.override !== true) {
              auditEvent({ event: 'access.denied', path: `/api/jobs/${job.id}/download-links`, reason: 'no-token' }, req, token);
              sendJson(res, 409, { error: `Export blocked: ${release.blockers.slice(0, 3).join(' · ')}`, blockers: release.blockers });
              return;
            }
            if (release && !release.approved && body.override === true) {
              release.overridden = true;
              job.manifest && (job.manifest.release = release);
              store.update(job.id, { manifest: job.manifest });
              auditEvent({ event: 'release.overridden', jobId: job.id, blockers: release.blockers.length }, req, token);
            }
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
        if (path === '/api/whoami' && method === 'GET') {
          // Diagnostic: shows the caller how the worker resolved their address, so proxy trust can be verified live.
          const address = clientAddress(req, addressOptions);
          sendJson(res, 200, { ...address, peer: (req.socket.remoteAddress ?? 'unknown').replace(/^::ffff:/, ''), headersTrusted: options.trustForwardedFor ?? isPrivateAddress(req.socket.remoteAddress ?? '') });
          return;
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
            director: { ai: llmConfigured(), rules: true },
            analysis: { maxPages: 12, maxDepth: 2 },
            tolerance: 'max(1.5s, 5%)',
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
  const { manifest, analysis, review, ...rest } = job;
  return {
    ...rest,
    ...(analysis ? { analysisSummary: { id: analysis.id, siteName: analysis.siteName, productCategory: analysis.productCategory, pages: analysis.pages.length, segments: analysis.segments.length } } : {}),
    ...(review ? { reviewSummary: { source: review.source, score: review.score, blockers: review.blockers.length } } : {}),
    release: manifest?.release,
    siteName: manifest?.siteName ?? analysis?.siteName,
    devices: manifest ? Object.values(manifest.devices).map((d) => ({ name: d.name, status: d.status })) : undefined,
  };
}
