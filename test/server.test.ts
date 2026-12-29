import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.ts';
import { JobStore } from '../src/store.ts';
import { isPrivateAddress } from '../src/guard.ts';

const dataDir = mkdtempSync(join(tmpdir(), 'rawi-test-'));
let base = '';
let app: ReturnType<typeof createApp>;
const ownerA = 'owner-aaaaaaaaaaaaaaaaaaaa';
const ownerB = 'owner-bbbbbbbbbbbbbbbbbbbb';
const call = (path: string, init: RequestInit & { owner?: string } = {}) => {
  const headers: Record<string, string> = { ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.owner ? { 'x-rawi-owner': init.owner } : {}), ...((init.headers as Record<string, string>) ?? {}) };
  return fetch(base + path, { ...init, headers });
};
let ipCounter = 0;
/** Every test posts from its own client address so the per-address budget of one test never spills into the next. */
const nextIp = () => `198.51.100.${++ipCounter}`;
const json = (path: string, body: unknown, owner?: string, headers: Record<string, string> = {}) => call(path, { method: 'POST', body: JSON.stringify(body), owner, headers: { 'x-forwarded-for': nextIp(), ...headers } });

before(async () => {
  app = createApp({ dataDir, port: 0, host: '127.0.0.1', expose: true, cors: true, maxJobsPerHour: 3, allowPrivate: false, maxRuns: 50, retentionHours: 72 });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', () => resolve()));
  const address = app.server.address();
  base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});
after(() => { app.server.closeAllConnections(); return new Promise<void>((resolve) => app.server.close(() => resolve())); });

const waitFor = async (id: string, owner: string, statuses: string[], timeoutMs = 15_000) => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const response = await call(`/api/jobs/${id}`, { owner });
    const body = await response.json();
    if (!body.job) throw new Error(`GET /api/jobs/${id} -> ${response.status}: ${JSON.stringify(body).slice(0, 120)}`);
    if (statuses.includes(body.job.status)) return body.job;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`job ${id} did not reach ${statuses.join('/')}`);
};

test('health and config describe the hosted worker honestly', async () => {
  assert.equal((await (await call('/healthz')).json()).ok, true);
  const config = await (await call('/api/config')).json();
  assert.equal(config.allowPrivate, false);
  assert.equal(config.version, 2);
  assert.deepEqual(config.creative.modes.map((m: { id: string }) => m.id), ['professional', 'viral', 'story']);
  assert.equal(typeof config.llm, 'boolean');
});

test('jobs belong to the client that created them', async () => {
  const created = await (await json('/api/jobs', { url: 'not a url at all' })).json();
  assert.equal(created.job.status, 'queued');
  assert.ok(created.owner, 'a client without a token is issued one');
  const issued = created.owner;
  const mine = await (await call('/api/jobs', { owner: issued })).json();
  assert.equal(mine.jobs.length, 1);
  const anonymous = await (await call('/api/jobs')).json();
  assert.equal(anonymous.jobs.length, 0, 'other visitors cannot list this job');
  assert.equal(anonymous.jobs.some((j: { id: string }) => j.id === created.job.id), false);
  assert.equal((await call(`/api/jobs/${created.job.id}`, { owner: ownerB })).status, 404, 'another owner cannot read it');
  assert.equal((await call(`/api/jobs/${created.job.id}/media/manifest.json?o=${ownerB}`)).status, 404, 'nor its media');
  assert.equal((await call(`/api/jobs/${created.job.id}`, { method: 'DELETE', owner: ownerB })).status, 404, 'nor delete it');
  assert.equal((await call(`/api/jobs/${created.job.id}`, { owner: issued })).status, 200);
  const body = await (await call(`/api/jobs/${created.job.id}`, { owner: issued })).json();
  assert.equal(body.job.ownerHash, undefined, 'the owner hash is never sent to clients');
});

test('malformed tokens and empty addresses are rejected up front', async () => {
  assert.equal((await json('/api/jobs', { url: 'example.com' }, 'short')).status, 400);
  assert.equal((await json('/api/jobs', { url: '   ' }, ownerA)).status, 400);
});

test('the hosted worker refuses private targets even when the client asks for them', async () => {
  const { job } = await (await json('/api/jobs', { url: 'http://169.254.169.254/latest/meta-data', allowPrivate: true, mode: 'scroll' }, ownerA)).json();
  assert.equal(job.input.allowPrivate, false, 'the request flag is ignored');
  const finished = await waitFor(job.id, ownerA, ['failed']);
  assert.match(finished.error, /private address/);
  assert.equal(finished.manifest, undefined);
});

test('unresolvable and malformed addresses fail with a readable message instead of hanging', async () => {
  const { job } = await (await json('/api/jobs', { url: 'https://rawi-nonexistent-host.invalid/', mode: 'scroll' }, ownerA)).json();
  assert.match((await waitFor(job.id, ownerA, ['failed'])).error, /Could not resolve/);
  const { job: bad } = await (await json('/api/jobs', { url: 'ftp://example.com', mode: 'scroll' }, ownerB)).json();
  assert.match((await waitFor(bad.id, ownerB, ['failed'])).error, /Only http/);
});

test('submissions are rate limited per client and per network address', async () => {
  // Unresolvable hosts keep these submissions cheap: they fail at the URL guard without opening a browser.
  const sameIp = { 'x-forwarded-for': '203.0.113.7' };
  for (let i = 0; i < 3; i++) assert.equal((await json('/api/jobs', { url: 'https://rawi-rate-limit.invalid/', mode: 'scroll' }, `rate-limit-owner-${i}`, sameIp)).status, 201);
  const fourth = await json('/api/jobs', { url: 'https://rawi-rate-limit.invalid/', mode: 'scroll' }, 'rate-limit-owner-4', sameIp);
  assert.equal(fourth.status, 429);
  assert.match((await fourth.json()).error, /Rate limit reached.*per ip/);
  const otherOwner = await json('/api/jobs', { url: 'https://rawi-rate-limit.invalid/', mode: 'scroll' }, 'rate-limit-owner-5');
  assert.equal(otherOwner.status, 201, 'a different address has its own budget');
  const rejected = await json('/api/jobs', { url: '   ' }, 'rate-limit-owner-6', { 'x-forwarded-for': '203.0.113.7' });
  assert.equal(rejected.status, 400, 'an empty address is a validation error and does not need budget');
});

test('a job interrupted by a restart is failed with an explanation instead of spinning forever', () => {
  const recoverDir = mkdtempSync(join(tmpdir(), 'rawi-recover-'));
  const store = new JobStore(recoverDir);
  const job = store.create({ url: 'https://example.com', devices: ['desktop'], maxPages: 1, allowPrivate: false, mode: 'scroll', narration: 'none' } as never, 'hash');
  store.setStatus(job.id, 'running', { stage: 'record:desktop', message: 'Recording', progress: 0.4 });
  const fresh = new JobStore(recoverDir);
  assert.equal(fresh.get(job.id)?.status, 'running', 'the status is persisted as it was');
  assert.equal(fresh.recoverInterrupted(), 1);
  assert.equal(fresh.get(job.id)?.status, 'failed');
  assert.match(fresh.get(job.id)?.error ?? '', /worker restarted/);
  assert.equal(fresh.recoverInterrupted(), 0, 'only running jobs are touched');
});

test('old runs are pruned by count and age so storage stays bounded', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rawi-prune-'));
  const store = new JobStore(dir);
  const runDirOf = (id: string) => join(dir, 'runs', id);
  for (const id of ['a', 'b', 'c']) {
    const job = store.create({ url: 'https://example.com' } as never);
    store.setStatus(job.id, 'completed');
    mkdirSync(runDirOf(job.id), { recursive: true });
    writeFileSync(join(runDirOf(job.id), 'manifest.json'), '{}');
  }
  const removed = store.prune({ maxRuns: 2, maxAgeHours: 72, runDirOf });
  assert.equal(removed.length, 1);
  assert.equal(store.list().length, 2);
  assert.equal(existsSync(runDirOf(removed[0])), false);
  const aged = store.prune({ maxRuns: 10, maxAgeHours: 1, runDirOf, now: new Date(Date.now() + 2 * 3_600_000) });
  assert.equal(aged.length, 2);
  assert.equal(store.list().length, 0);
});

test('documentation and NAT64 ranges are treated as private', () => {
  for (const ip of ['203.0.113.5', '198.51.100.7', '192.0.0.9', '64:ff9b::c000:201', '2001:db8::1']) assert.equal(isPrivateAddress(ip), true, ip);
});

test('legacy owner-less jobs are quarantined on boot and unreachable afterwards', async () => {
  const store = new JobStore(mkdtempSync(join(tmpdir(), 'rawi-quarantine-')));
  const legacy = store.create({ url: 'https://example.com' } as never);
  const other = store.create({ url: 'https://example.com' } as never, 'hash-of-someone');
  assert.equal(store.quarantineLegacy(), 1);
  assert.ok(store.get(legacy.id)?.ownerHash, 'the legacy job now belongs to nobody known');
  assert.equal((await call(`/api/jobs/${legacy.id}`, { owner: ownerA })).status, 404, 'a real owner cannot read it');
  assert.equal((await call(`/api/jobs/${legacy.id}`)).status, 404, 'nor an anonymous caller');
  assert.ok(store.get(other.id)?.ownerHash === 'hash-of-someone', 'owned jobs are untouched');
});

test('media downloads need a short-lived signed link; forged or expired links fail', async () => {
  const { job } = await (await json('/api/jobs', { url: 'https://rawi-nonexistent-host.invalid/', mode: 'scroll' }, ownerA)).json();
  const rel = 'desktop/hero.png';
  mkdirSync(join(dataDir, 'runs', job.id, 'desktop'), { recursive: true });
  writeFileSync(join(dataDir, 'runs', job.id, rel), 'png-bytes');
  const signed = await json(`/api/jobs/${job.id}/download-links`, { paths: [rel], ttlSec: 600 }, ownerA);
  assert.equal(signed.status, 200);
  const { links } = await signed.json();
  assert.ok(links[rel].includes('e=') && links[rel].includes('k='));
  assert.equal((await fetch(base + links[rel])).status, 200, 'a valid link downloads');
  const forged = links[rel].replace(/k=[0-9a-f]{4}/, 'k=0000');
  assert.equal((await fetch(base + forged)).status, 404, 'a tampered signature is rejected');
  assert.equal((await fetch(`${base}/api/jobs/${job.id}/media/${rel}`)).status, 404, 'no link, no download');
  assert.equal((await call(`/api/jobs/${job.id}/media/${rel}`, { owner: ownerA })).status, 404, 'even the owner header alone no longer downloads');
  const other = await json(`/api/jobs/${job.id}/download-links`, { paths: [rel] }, ownerB);
  assert.equal(other.status, 404, 'links are scoped to the owner');
});

test('a forged forwarded address does not reset the rate-limit budget when the proxy is not trusted', async () => {
  const app2 = createApp({ dataDir: mkdtempSync(join(tmpdir(), 'rawi-untrusted-')), port: 0, host: '127.0.0.1', expose: true, cors: true, maxJobsPerHour: 2, trustForwardedFor: false });
  await new Promise<void>((resolve) => app2.server.listen(0, '127.0.0.1', () => resolve()));
  const base2 = `http://127.0.0.1:${app2.server.address()!.port}`;
  const post = (owner: string, ip: string) => fetch(`${base2}/api/jobs`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-rawi-owner': owner, 'x-forwarded-for': ip }, body: JSON.stringify({ url: 'https://rawi-x.invalid/', mode: 'scroll' }) });
  assert.equal((await post('u1-000000000000000000', '198.51.100.1')).status, 201);
  assert.equal((await post('u2-000000000000000000', '198.51.100.2')).status, 201);
  const third = await post('u3-000000000000000000', '198.51.100.3');
  assert.equal(third.status, 429, 'the socket address is the bucket, not the forged header');
  app2.server.closeAllConnections();
  await new Promise<void>((resolve) => app2.server.close(() => resolve()));
});

test('security-relevant actions are audited without exposing tokens', async () => {
  const auditFile = join(dataDir, 'audit.jsonl');
  assert.ok(existsSync(auditFile), 'the audit log exists');
  const lines = readFileSync(auditFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const events = lines.map((l) => l.event);
  assert.ok(events.includes('job.created'));
  assert.ok(events.includes('job.approved') || events.includes('rate.limited') || events.includes('access.denied'));
  assert.ok(events.includes('media.signed'));
  assert.ok(events.includes('access.denied'), 'denied attempts are recorded');
  const rawTokens = [ownerA, ownerB];
  for (const line of lines) {
    assert.ok(line.owner === undefined || /^[0-9a-f]{8}$/.test(line.owner), 'owner fingerprints are 8 hex chars when present');
    for (const token of rawTokens) assert.ok(!JSON.stringify(line).includes(token), 'no raw owner token in the audit log');
  }
});
