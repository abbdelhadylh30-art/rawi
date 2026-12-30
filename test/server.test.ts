import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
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

const waitFor = async (id: string, owner: string, statuses: string[], timeoutMs = 60_000) => {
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

test('a claim from inside a configured proxy range is charged to the claimed address while the hop stays capped', async () => {
  const { at, stop } = await startApp({ maxJobsPerHour: 2, proxyCidrs: ['79.127.178.0/24'] });
  try {
    const statuses = [];
    // Three different visitors through the proxy range: each gets its own budget (limit 2), the hop's ceiling is 2 × 20.
    for (const claimed of ['192.0.2.61', '192.0.2.62', '192.0.2.63', '192.0.2.64', '192.0.2.61']) statuses.push((await postWith(at, { 'x-forwarded-for': '79.127.178.81', 'x-vercel-forwarded-for': claimed })).status);
    assert.deepEqual(statuses, [201, 201, 201, 201, 201], 'each claimed address pays its own budget');
    assert.equal((await postWith(at, { 'x-forwarded-for': '79.127.178.81', 'x-vercel-forwarded-for': '192.0.2.61' })).status, 429, 'the first claimed address is out of budget');
    const via = await whoami(at, { 'x-forwarded-for': '79.127.178.82', 'x-vercel-forwarded-for': '192.0.2.70' });
    assert.deepEqual([via.proxy, via.via, via.client], ['trusted', 'range', '192.0.2.70']);
    const outside = await whoami(at, { 'x-forwarded-for': '203.0.113.90', 'x-vercel-forwarded-for': '192.0.2.70' });
    assert.equal(outside.proxy, 'untrusted', 'a hop outside the range is just a client');
    // The hop's own ceiling (2 × 20 = 40) applies even with rotating claims: 5 charges so far, 35 more fit, then refusal.
    const hopOnly: number[] = [];
    for (let i = 100; i < 136; i++) hopOnly.push((await postWith(at, { 'x-forwarded-for': '79.127.178.81', 'x-vercel-forwarded-for': `192.0.2.${i}` })).status);
    assert.equal(hopOnly.filter((s) => s === 201).length, 35, 'the hop pays its capped ceiling');
    assert.equal(hopOnly[35], 429, 'and is refused once the ceiling is spent, whatever is claimed');
  } finally { await stop(); }
});

/* ---------- collaborative flow: direct from the map, approval gates ---------- */

/** A minimal, valid map of a two-page site, built without a browser. */
function fakeAnalysis(entryUrl: string): import('../src/intelligence/types.ts').WebsiteAnalysis {
  const now = new Date().toISOString();
  const page = (id: string, path: string, type: string, controls: import('../src/intelligence/types.ts').Control[] = []): import('../src/intelligence/types.ts').PageStructure => ({
    id, url: entryUrl + path, finalUrl: entryUrl + path, depth: path === '/' ? 0 : 1, status: 'ok', title: `Page ${id}`, description: `Description of page ${id}.`, lang: 'en', wordCount: 120, scrollHeight: 1800,
    type: type as never, typeConfidence: 0.9, authRequired: false, contentHash: 'abcdef0123456789', loadMs: 10, headings: [{ level: 'H1', text: `Heading ${id}` }], sections: [{ heading: `Section ${id}`, text: `Text of section ${id}.`, y: 0 }],
    nav: [{ label: 'Properties', href: entryUrl + '/properties' }], footerLinks: [], ctas: [], forms: [], controls, cards: [], links: [], externalLinkCount: 0, imageCount: 1, framework: 'static', hasMobileMenu: false,
  });
  const search: import('../src/intelligence/types.ts').Control = { id: 'p2-c1', kind: 'search', label: 'Search', tag: 'input', role: '', selector: '#q', ariaLabel: 'Search', groupSize: 1, groupSize2: 0, pressed: null, inNav: false, y: 0, safe: true } as never;
  const p1 = page('p1', '/', 'home');
  const p2 = page('p2', '/properties', 'listing', [search]);
  return {
    version: 1, id: 'wa-test', siteName: 'Fixture', hostname: new URL(entryUrl).hostname, entryUrl, createdAt: now, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), contentHash: 'x',
    purpose: { text: 'A fixture site for properties.', evidenceIds: ['p1:h:Heading p1'], confidence: 0.85 }, audience: { text: 'Buyers.', evidenceIds: [], confidence: 0.5 }, productCategory: 'real-estate', frameworks: ['static'],
    pages: [p1, p2], segments: [{ id: 's1', title: 'Brand and homepage', purpose: 'Home', pageIds: ['p1'], featureIds: [], interactionIds: [], screenshotIds: [], evidenceIds: ['p1:h:Heading p1'], confidence: 0.9, accessible: true, creativeValue: 'high', demoComplexity: 'simple', estimatedDemoSeconds: 10, selected: true }, { id: 's2', title: 'Properties', purpose: 'Listing', pageIds: ['p2'], featureIds: ['f1'], interactionIds: ['p2-c1'], screenshotIds: [], evidenceIds: ['p2:h:Heading p2'], confidence: 0.9, accessible: true, creativeValue: 'high', demoComplexity: 'moderate', estimatedDemoSeconds: 12, selected: true }],
    features: [{ id: 'f1', title: 'Search', description: 'Search', pageIds: ['p2'], controlIds: ['p2-c1'], evidenceIds: ['p2:c:Search'], demonstrable: true, demonstration: 'Type a query.', audienceValue: 'high', risk: 'careful', confidence: 0.8 }],
    workflows: [], evidence: [{ id: 'p1:h:Heading p1', pageId: 'p1', kind: 'heading', text: 'Heading p1' }, { id: 'p2:h:Heading p2', pageId: 'p2', kind: 'heading', text: 'Heading p2' }, { id: 'p2:c:Search', pageId: 'p2', kind: 'control', text: 'search “Search”' }],
    recommendations: { segmentIds: ['s2', 's1'], reason: 'x', confidence: 0.7 }, inaccessible: [], uncertainties: [], limits: { maxPages: 12, maxDepth: 2, timeBudgetMs: 150_000, robotsRespected: true }, stats: { pagesFound: 2, pagesVisited: 2, llmRefined: false, durationMs: 5 }, warnings: [],
  };
}

test('an analysed job can be directed from a selection, approval is blocked by unsupported claims, and a failed check blocks export', async () => {
  const owner = 'flow-owner-00000000000000000';
  const base = 'https://rawi-flow-test.invalid';
  const { createHash } = await import('node:crypto');
  const job = app.store.create({ url: base, devices: ['desktop'], maxPages: 1, allowPrivate: false, mode: 'directed', narration: 'en', director: 'rules', creative: { mode: 'professional', duration: 45, platform: 'web', captionStyle: 'subtitle' } } as never, createHash('sha256').update(owner).digest('hex'));
  app.store.update(job.id, { status: 'analyzed', stage: 'analyzed', message: 'Map ready', analysis: fakeAnalysis(base) });
  // The history list does not carry the whole map around; a summary does.
  const listed = await (await call('/api/jobs', { owner })).json();
  const mine = listed.jobs.find((j: { id: string }) => j.id === job.id);
  assert.equal(mine.analysis, undefined);
  assert.equal(mine.analysisSummary.segments, 2);
  assert.equal(mine.status, 'analyzed');
  // Directing with an empty selection is refused before anything runs.
  const directed = await call(`/api/jobs/${job.id}/direct`, { method: 'POST', owner, body: JSON.stringify({ segmentIds: ['s2'], featureIds: ['f1'], notes: 'lead with the search' }) });
  assert.equal(directed.status, 200);
  assert.equal((await directed.json()).job.status, 'queued');
  let planned;
  try { planned = await waitFor(job.id, owner, ['planned'], 12_000); }
  catch (err) { const j = app.store.get(job.id)!; console.error('job state:', j.status, j.stage, j.message, j.error); throw err; }
  assert.ok(planned.plan && planned.plan.scenes.length >= 2, 'the fallback (rules + map) plan is used without a model');
  assert.equal(planned.plan.generator, 'rules');
  assert.deepEqual(planned.selection.segmentIds, ['s2']);
  assert.equal(planned.review.source, 'none', 'no model configured → no AI review score');
  assert.deepEqual(planned.review.blockers, [], 'a grounded script has no blockers');
  assert.ok(planned.script?.scenes.length >= 2);
  // Inject an unsupported claim into the script and approve: refused with 409 until overridden.
  const edited = JSON.parse(JSON.stringify(planned.script));
  edited.scenes[0].narration.en = 'Trusted by 50,000 clients worldwide.';
  const blocked = await call(`/api/jobs/${job.id}/approve`, { method: 'POST', owner, body: JSON.stringify({ sceneIds: planned.plan.scenes.map((s: { id: string }) => s.id), script: edited }) });
  assert.equal(blocked.status, 409);
  assert.match((await blocked.json()).blockers.join(' '), /50,000" is not on the page/);
  const overridden = await call(`/api/jobs/${job.id}/approve`, { method: 'POST', owner, body: JSON.stringify({ sceneIds: planned.plan.scenes.map((s: { id: string }) => s.id), script: edited, override: true }) });
  assert.equal(overridden.status, 200, 'an explicit override records the decision and proceeds');
  assert.equal((await overridden.json()).job.review.overridden, true);
  const auditLines = readFileSync(join(dataDir, 'audit.jsonl'), 'utf8').split('\n').filter((l) => l.includes(job.id));
  assert.ok(auditLines.some((l) => l.includes('approval.overridden')), 'the override is audited');
});

test('export links are refused while a blocking technical check fails, until the user overrides', async () => {
  const owner = 'export-owner-00000000000000';
  const base = 'https://rawi-export-test.invalid';
  const { job } = await (await json('/api/jobs', { url: base, mode: 'scroll' }, owner)).json();
  await waitFor(job.id, owner, ['failed']);
  const rel = 'desktop/walkthrough.mp4';
  mkdirSync(join(dataDir, 'runs', job.id, 'desktop'), { recursive: true });
  writeFileSync(join(dataDir, 'runs', job.id, rel), 'mp4-bytes');
  const evaluation = { version: 1, dimensions: [], score: null, technicalOnly: true, measurements: {} as never, checks: [{ id: 'target', label: 'Target length', passed: false, detail: '34.1s for a 30s target', blocking: true }, { id: 'loudness', label: 'Loudness', passed: false, detail: 'quiet', blocking: false }], evaluatedAt: new Date().toISOString() };
  const manifest = { version: 1, id: job.id, url: base, finalUrl: base, title: 't', description: '', siteName: 's', accent: '#000000', startedAt: '', finishedAt: '', durationMs: 1, maxPages: 1, pages: [], devices: { desktop: { name: 'desktop', label: 'Desktop', status: 'done', width: 1, height: 1, files: {}, chapters: [], pages: [], evaluation } }, warnings: [], quality: [], mode: 'scroll', narration: 'none' } as never;
  app.store.update(job.id, { status: 'completed', stage: 'done', message: 'Done', progress: 1, manifest: manifest as never, error: undefined });
  const { releaseOf } = await import('../src/capture.ts');
  const m = app.store.get(job.id)!.manifest!;
  m.release = releaseOf(m);
  assert.equal(m.release.approved, false, 'a failed blocking check means the export is not approved');
  assert.deepEqual(m.release.blockers, ['Desktop: Target length: 34.1s for a 30s target'], 'warnings (loudness) do not block');
  const refused = await json(`/api/jobs/${job.id}/download-links`, { paths: [rel] }, owner);
  assert.equal(refused.status, 409);
  assert.match((await refused.json()).error, /Export blocked: Desktop: Target length/);
  const allowed = await json(`/api/jobs/${job.id}/download-links`, { paths: [rel], override: true }, owner);
  assert.equal(allowed.status, 200, 'an explicit override signs the link');
  assert.equal(app.store.get(job.id)!.manifest!.release!.overridden, true);
  const auditLines = readFileSync(join(dataDir, 'audit.jsonl'), 'utf8').split('\n').filter((l) => l.includes(job.id));
  assert.ok(auditLines.some((l) => l.includes('release.overridden')));
});

test('when the data volume runs short, the oldest finished runs are removed first so a capture has room', async () => {
  const created: string[] = [];
  for (const [i, status] of ['completed', 'completed', 'completed', 'running'].entries()) {
    const job = app.store.create({ url: `https://space-${i}.invalid`, devices: ['desktop'], maxPages: 1 } as never);
    created.push(job.id);
    await new Promise((r) => setTimeout(r, 5));
    app.store.update(job.id, { status: status as never, stage: 'done', message: 'Done' });
    mkdirSync(join(dataDir, 'runs', job.id), { recursive: true });
  }
  const [old, mid, newest, running] = created;
  // A margin no volume can satisfy: every finished run but the newest goes; the run in hand is never touched.
  // (Other tests may leave finished jobs behind; they are pruned too — only this test's jobs are asserted.)
  const pruned = app.runner.ensureSpace(running, Number.MAX_SAFE_INTEGER).filter((id) => created.includes(id));
  assert.deepEqual(pruned.sort(), [mid, old].sort());
  const left = app.store.list().map((j) => j.id);
  assert.ok(left.includes(newest) && left.includes(running) && !left.includes(old) && !left.includes(mid));
  assert.ok(existsSync(join(dataDir, 'runs', running)), 'the run in hand stays');
  assert.ok(!existsSync(join(dataDir, 'runs', old)), 'the oldest run folder is gone');
  // With room to spare nothing is removed.
  assert.deepEqual(app.runner.ensureSpace(running, 0), []);
  for (const id of created) rmSync(join(dataDir, 'runs', id), { recursive: true, force: true });
});
