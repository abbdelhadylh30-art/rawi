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
  // Let the (unresolvable) job finish before planting files: a run wipes its folder when it starts.
  await waitFor(job.id, ownerA, ['failed']);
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

/* ---------- regression: forwarded-address spoofing through the public edge ---------- */

async function startApp(options: Partial<Parameters<typeof createApp>[0]>) {
  const a = createApp({ dataDir: mkdtempSync(join(tmpdir(), 'rawi-addr-')), port: 0, host: '127.0.0.1', expose: true, cors: true, allowPrivate: false, maxRuns: 50, retentionHours: 72, ...options });
  await new Promise<void>((resolve) => a.server.listen(0, '127.0.0.1', () => resolve()));
  const at = `http://127.0.0.1:${(a.server.address() as { port: number }).port}`;
  const stop = async () => { a.server.closeAllConnections(); await new Promise<void>((resolve) => a.server.close(() => resolve())); };
  return { app: a, at, stop };
}
let ownerSeq = 0;
const ownerFor = () => `addr-test-${++ownerSeq}-0000000000000000`;
/** Posts a job with the headers a caller controls; the socket peer is 127.0.0.1 (a "private edge"), as behind Railway. */
const postWith = (at: string, headers: Record<string, string>) => fetch(`${at}/api/jobs`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-rawi-owner': ownerFor(), ...headers }, body: JSON.stringify({ url: 'https://rawi-addr.invalid/', mode: 'scroll' }) });
const whoami = (at: string, headers: Record<string, string>) => fetch(`${at}/api/whoami`, { headers }).then((r) => r.json() as Promise<{ client: string; hop: string; claimed?: string; proxy: string }>);

test('a forged x-vercel-forwarded-for does not reset the budget: the edge-observed address pays', async () => {
  const { at, stop } = await startApp({ maxJobsPerHour: 2 });
  try {
    // Railway overwrites x-forwarded-for with the caller's real address; x-vercel-forwarded-for is whatever the caller sent.
    const results = [];
    for (const claimed of ['192.0.2.1', '192.0.2.2', '192.0.2.3']) results.push(await postWith(at, { 'x-forwarded-for': '203.0.113.7', 'x-real-ip': '203.0.113.7', 'x-vercel-forwarded-for': claimed }));
    assert.deepEqual(results.map((r) => r.status), [201, 201, 429], 'the third request from the same real address is refused, whatever it claims');
    assert.match((await results[2].json()).error, /per ip/);
    const me = await whoami(at, { 'x-forwarded-for': '203.0.113.7', 'x-real-ip': '203.0.113.7', 'x-vercel-forwarded-for': '192.0.2.9' });
    assert.equal(me.proxy, 'untrusted');
    assert.equal(me.client, '203.0.113.7', 'the forged claim is ignored');
    assert.equal(me.hop, '203.0.113.7');
    assert.equal(me.claimed, '192.0.2.9', 'but recorded, so logs show the attempt');
    // A multi-hop header: the last entry is the one the edge appended, so it is the one that counts.
    const multi = await whoami(at, { 'x-forwarded-for': '198.51.100.1, 203.0.113.8' });
    assert.equal(multi.client, '203.0.113.8');
    // Garbage headers fall back to the socket peer rather than to an attacker-chosen string.
    const junk = await whoami(at, { 'x-forwarded-for': 'not-an-ip', 'x-real-ip': '', 'x-vercel-forwarded-for': 'also junk' });
    assert.equal(junk.client, '127.0.0.1');
    assert.equal(junk.proxy, 'none');
  } finally { await stop(); }
});

test('the proxy claim is honoured only behind the shared secret or an allowlisted proxy hop', async () => {
  const secret = await startApp({ maxJobsPerHour: 2, proxyKey: 'shared-secret-k' });
  try {
    const statuses = [];
    for (const claimed of ['192.0.2.11', '192.0.2.12', '192.0.2.13']) statuses.push((await postWith(secret.at, { 'x-forwarded-for': '203.0.113.7', 'x-vercel-forwarded-for': claimed, 'x-rawi-proxy': 'shared-secret-k' })).status);
    assert.deepEqual(statuses, [201, 201, 201], 'with the secret each proxied visitor has their own budget');
    const trusted = await whoami(secret.at, { 'x-forwarded-for': '203.0.113.7', 'x-vercel-forwarded-for': '192.0.2.11', 'x-rawi-proxy': 'shared-secret-k' });
    assert.deepEqual([trusted.proxy, trusted.client, trusted.hop], ['trusted', '192.0.2.11', '203.0.113.7']);
    // Wrong or missing secret: the claim is ignored and the hop's (already spent) budget applies.
    assert.equal((await postWith(secret.at, { 'x-forwarded-for': '203.0.113.7', 'x-vercel-forwarded-for': '192.0.2.99', 'x-rawi-proxy': 'wrong' })).status, 429);
    assert.equal((await whoami(secret.at, { 'x-forwarded-for': '203.0.113.7', 'x-vercel-forwarded-for': '192.0.2.11', 'x-rawi-proxy': 'shared-secret-kx' })).proxy, 'untrusted', 'a prefix of the secret is not the secret');
    assert.equal((await whoami(secret.at, { 'x-forwarded-for': '203.0.113.7', 'x-vercel-forwarded-for': '192.0.2.11' })).proxy, 'untrusted', 'no secret header, no trust');
  } finally { await secret.stop(); }
  const allow = await startApp({ maxJobsPerHour: 2, trustedProxyIps: [' 203.0.113.5 '] });
  try {
    const statuses = [];
    for (const claimed of ['192.0.2.21', '192.0.2.22', '192.0.2.23']) statuses.push((await postWith(allow.at, { 'x-forwarded-for': '203.0.113.5', 'x-vercel-forwarded-for': claimed })).status);
    assert.deepEqual(statuses, [201, 201, 201], 'a hop in the allowlist may speak for its visitors');
    assert.equal((await postWith(allow.at, { 'x-forwarded-for': '203.0.113.6', 'x-vercel-forwarded-for': '192.0.2.31' })).status, 201);
    assert.equal((await postWith(allow.at, { 'x-forwarded-for': '203.0.113.6', 'x-vercel-forwarded-for': '192.0.2.32' })).status, 201);
    assert.equal((await postWith(allow.at, { 'x-forwarded-for': '203.0.113.6', 'x-vercel-forwarded-for': '192.0.2.33' })).status, 429, 'a hop outside the list is just a client');
  } finally { await allow.stop(); }
});

test('the proxy hop behind a trusted proxy gets a larger shared budget, not an unlimited one', async () => {
  const { at, stop } = await startApp({ maxJobsPerHour: 1, proxyKey: 'k' });
  try {
    const statuses = [];
    // 21 different visitors through one proxy, limit 1 each: the hop's own budget (1 × PROXY_HOP_FACTOR = 20) refuses the 21st.
    for (let i = 1; i <= 21; i++) statuses.push((await postWith(at, { 'x-forwarded-for': '203.0.113.7', 'x-vercel-forwarded-for': `192.0.2.${i}`, 'x-rawi-proxy': 'k' })).status);
    assert.equal(statuses[19], 201);
    assert.equal(statuses[20], 429);
  } finally { await stop(); }
});

/* ---------- regression: owner-less jobs must never be reachable ---------- */

test('an owner-less job is invisible to everyone, even before the boot quarantine runs', async () => {
  const orphan = app.store.create({ url: 'https://example.com', devices: ['desktop'], maxPages: 1, allowPrivate: false, mode: 'scroll', narration: 'none' } as never);
  assert.equal(orphan.ownerHash, undefined, 'the job really has no owner yet');
  const anonymous = await (await call('/api/jobs')).json();
  assert.equal(anonymous.jobs.length, 0, 'an anonymous caller lists nothing');
  const listed = await (await call('/api/jobs', { owner: ownerA })).json();
  assert.equal(listed.jobs.some((j: { id: string }) => j.id === orphan.id), false, 'nor is it listed under any token');
  assert.equal((await call(`/api/jobs/${orphan.id}`)).status, 404, 'anonymous read is refused');
  assert.equal((await call(`/api/jobs/${orphan.id}`, { owner: ownerA })).status, 404, 'and so is a read with some other token');
  assert.equal((await call(`/api/jobs/${orphan.id}/events`)).status, 404, 'and the live event stream');
  assert.equal((await json(`/api/jobs/${orphan.id}/approve`, { sceneIds: [] })).status, 404, 'and approving it');
  assert.equal((await json(`/api/jobs/${orphan.id}/download-links`, { paths: ['desktop/walkthrough.mp4'] }, ownerB)).status, 404, 'and signing its media');
  assert.equal((await call(`/api/jobs/${orphan.id}`, { method: 'DELETE', owner: ownerA })).status, 404, 'and deleting it');
  assert.ok(app.store.get(orphan.id), 'it still exists in the store: it is quarantined, not lost');
  assert.equal(app.store.quarantineLegacy() >= 1, true, 'the boot quarantine still assigns it a random owner');
  assert.equal((await call(`/api/jobs/${orphan.id}`)).status, 404, 'and it stays unreachable afterwards');
});

test('proxy allowlist entries accept exact addresses and IPv4 CIDR ranges', async () => {
  const { ipInRange } = await import('../src/server.ts');
  assert.equal(ipInRange('203.0.113.9', '203.0.113.0/24'), true);
  assert.equal(ipInRange('203.0.113.9', '203.0.113.9'), true);
  assert.equal(ipInRange('203.0.114.9', '203.0.113.0/24'), false);
  assert.equal(ipInRange('10.1.2.3', '10.0.0.0/8'), true);
  assert.equal(ipInRange('2001:db8::1', '203.0.113.0/24'), false, 'non-IPv4 never matches an IPv4 range');
  assert.equal(ipInRange('203.0.113.9', 'garbage'), false);
  assert.equal(ipInRange('203.0.113.9', '203.0.113.0/40'), false, 'an impossible prefix length is not a range');
  const { at, stop } = await startApp({ maxJobsPerHour: 2, trustedProxyIps: ['203.0.113.0/24'] });
  try {
    assert.equal((await whoami(at, { 'x-forwarded-for': '203.0.113.200', 'x-vercel-forwarded-for': '192.0.2.50' })).proxy, 'trusted');
    assert.equal((await whoami(at, { 'x-forwarded-for': '203.0.114.200', 'x-vercel-forwarded-for': '192.0.2.50' })).proxy, 'untrusted');
  } finally { await stop(); }
});
