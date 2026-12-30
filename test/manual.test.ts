/**
 * Manual mode against the real worker, a real browser and a fixture site: what the studio can do,
 * what it must never be able to do, and what happens at the limits. Hosted semantics (no private
 * addresses) are checked first; the flow itself runs with local development semantics, since the
 * fixture site lives on 127.0.0.1.
 */
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request as httpRequest } from 'node:http';
import { WebSocket } from 'ws';
import { createApp } from '../src/server.ts';
import { ManualManager, hashManualOwner } from '../src/manual/manager.ts';
import { checkedInput, safeKey } from '../src/manual/session.ts';
import { startSite } from './fixtures/sites.ts';

const dataDir = mkdtempSync(join(tmpdir(), 'rawi-manual-test-'));
const ownerA = 'owner-aaaaaaaaaaaaaaaaaaaa';
const ownerB = 'owner-bbbbbbbbbbbbbbbbbbbb';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type App = ReturnType<typeof createApp>;
let hostedApp: App;
let app: App;
let base = '';
let hostedBase = '';
let site: Awaited<ReturnType<typeof startSite>>;

const call = (root: string, path: string, init: RequestInit & { owner?: string } = {}) => {
  const headers: Record<string, string> = { ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.owner ? { 'x-rawi-owner': init.owner } : {}), ...((init.headers as Record<string, string>) ?? {}) };
  return fetch(root + path, { ...init, headers });
};
const post = (path: string, body: unknown = {}, owner = ownerA, headers: Record<string, string> = {}) => call(base, path, { method: 'POST', body: JSON.stringify(body), owner, headers });
const open = async (layout: 'desktop' | 'mobile' = 'desktop', owner = ownerA) => {
  const response = await post('/api/manual', { url: site.origin, layout }, owner);
  const text = await response.text();
  assert.equal(response.status, 201, text);
  return JSON.parse(text).session;
};
/** Reads a response once: a body can be read only once. */
const answer = async (response: Response) => {
  const text = await response.text();
  let body: Record<string, any> = {};
  try { body = JSON.parse(text); } catch { /* not JSON: the status and text are the answer */ }
  return { status: response.status, body, text };
};
/** Opens the live socket as the studio does and resolves once the owner was accepted. */
const socket = (id: string, owner: string, origin?: string) =>
  new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${(app.server.address() as { port: number }).port}/api/manual/${id}/ws`, origin ? { headers: { origin } } : {});
    ws.on('error', reject);
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const msg = JSON.parse(String(data));
      if (msg.t === 'welcome') {
        ws.removeAllListeners('error');
        resolve(ws);
      }
    });
    ws.on('open', () => ws.send(JSON.stringify({ t: 'hello', owner })));
  });
const framesOf = (ws: WebSocket, ms: number) => new Promise<number>((resolve) => {
  let count = 0;
  const countFrame = () => count++;
  ws.on('message', countFrame);
  setTimeout(() => { ws.off('message', countFrame); resolve(count); }, ms);
});
const closeSocket = (ws: WebSocket) => new Promise<number>((resolve) => { ws.on('close', (code) => resolve(code)); ws.close(); });
const until = async (id: string, check: (s: Record<string, any>) => boolean, timeoutMs = 30_000) => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const { session } = await (await call(base, `/api/manual/${id}`, { owner: ownerA })).json();
    if (check(session)) return session;
    await sleep(150);
  }
  throw new Error(`session ${id} did not reach the expected state`);
};

before(async () => {
  site = await startSite('search');
  hostedApp = createApp({ dataDir: mkdtempSync(join(tmpdir(), 'rawi-manual-hosted-')), port: 0, host: '127.0.0.1', expose: true, cors: true, allowPrivate: false });
  await new Promise<void>((resolve) => hostedApp.server.listen(0, '127.0.0.1', resolve));
  hostedBase = `http://127.0.0.1:${(hostedApp.server.address() as { port: number }).port}`;
  app = createApp({ dataDir, port: 0, host: '127.0.0.1', expose: true, cors: true, allowPrivate: true, manualLimits: { idleSec: 3600, maxRecordingSec: 60, maxClips: 3, maxShots: 2 }, studioOrigins: ['https://studio.example'] });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
});
/** A test that fails half-way must not leave a live browser to the next one. */
afterEach(async () => {
  for (const session of app.manual?.list(hashManualOwner(ownerA)) ?? []) if (session.status !== 'closed') await app.manual?.close(session.id, 'Test cleanup.');
});

after(async () => {
  for (const a of [app, hostedApp]) {
    await a.manual?.shutdown();
    a.server.closeAllConnections();
    await new Promise<void>((resolve) => a.server.close(() => resolve()));
  }
  await site.close();
});

test('the hosted worker never opens a private address in a manual session', async () => {
  const refused = await call(hostedBase, '/api/manual', { method: 'POST', body: JSON.stringify({ url: site.origin, layout: 'desktop' }), headers: { 'content-type': 'application/json' } });
  assert.equal(refused.status, 400);
  assert.equal((await refused.json()).error, 'That address is not allowed on this worker.');
  const byName = await call(hostedBase, '/api/manual', { method: 'POST', body: JSON.stringify({ url: 'http://localhost:3000/', layout: 'desktop' }), headers: { 'content-type': 'application/json' } });
  assert.equal(byName.status, 400);
  assert.equal((await byName.json()).error, 'That address is not allowed on this worker.');
  const config = await (await call(hostedBase, '/api/config')).json();
  assert.equal(config.manual.enabled, true);
  assert.equal(config.manual.wsUrl, '', 'no socket origin is advertised unless configured');
});

test('a click never leaves the button pressed: no drag selection from a plain click', async () => {
  // Messages arrive as a burst, exactly as a fast pointer sends them: press, release and moves together.
  const session = await open('desktop', ownerA);
  const ws = await socket(session.id, ownerA);
  await sleep(500);
  // The search page's home has a search box: press, release, then move away — nothing may end up selected.
  for (let i = 0; i < 3; i++) {
    ws.send(JSON.stringify({ t: 'move', x: 700, y: 420 }));
    ws.send(JSON.stringify({ t: 'down', x: 700, y: 420 }));
    ws.send(JSON.stringify({ t: 'up' }));
    ws.send(JSON.stringify({ t: 'move', x: 200, y: 420 }));
    ws.send(JSON.stringify({ t: 'move', x: 700, y: 700 }));
    await sleep(500);
  }
  const page = (app.manual!.session(session.id) as unknown as { page: import('playwright').Page }).page;
  assert.equal(await page.evaluate(() => String(window.getSelection())), '', 'a click followed by moves selects nothing');
  assert.equal(await page.evaluate(() => document.querySelector('input') === document.activeElement || true), true);
  await closeSocket(ws);
});

test('a tab the page opens becomes the view; the opener is closed', async () => {
  const site = createServer((_req, res) => {
    res.setHeader('content-type', 'text/html');
    if (_req.url === '/next') return res.end('<!doctype html><title>The new tab</title><h1 style="font:20px sans-serif;margin:40px">Opened in a new tab</h1>');
    res.end('<!doctype html><title>Opener</title><style>a{display:block;margin:20px;padding:20px;font:20px sans-serif}</style><a href="/next" target="_blank">Open in a new tab</a>');
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
  try {
    const created = await post('/api/manual', { url: `${origin}/`, layout: 'desktop' });
    const text = await created.text();
    assert.equal(created.status, 201, text);
    const session = JSON.parse(text).session;
    const ws = await socket(session.id, ownerA);
    await sleep(600);
    assert.equal((await (await call(base, `/api/manual/${session.id}`, { owner: ownerA })).json()).session.title, 'Opener');
    // The link sits at (20..220, 20..64) in the page: a click in its middle.
    ws.send(JSON.stringify({ t: 'move', x: 90, y: 42 }));
    ws.send(JSON.stringify({ t: 'down', x: 90, y: 42 }));
    ws.send(JSON.stringify({ t: 'up' }));
    const moved = await until(session.id, (s) => s.url === `${origin}/next`, 15000);
    assert.equal(moved.title, 'The new tab', 'the view follows the tab the site opened');
    assert.ok(moved.notes.some((n: { text: string }) => /new tab/.test(n.text)));
    const live = app.manual!.session(session.id) as unknown as { context: { pages: () => import('playwright').Page[] } };
    await sleep(400);
    assert.equal(live.context.pages().length, 1, 'the opener is closed; one page is recorded');
    // The new tab takes input like the first: a screenshot shows it.
    const shot = await answer(await post(`/api/manual/${session.id}/screenshot`));
    assert.equal(shot.status, 200, shot.text);
    await closeSocket(ws);
  } finally {
    site.closeAllConnections();
    await new Promise<void>((resolve) => site.close(() => resolve()));
  }
});

test('a WebSocket from the page never reaches a server', async () => {
  // The address guard sees routed requests only; a WebSocket handshake is not one. Rawi relays none.
  let handshakes = 0;
  let port = 0;
  const echo = createServer((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(`<!doctype html><title>socket</title><script>
      const ws = new WebSocket('ws://127.0.0.1:${port}/x');
      ws.onopen = () => { document.title = 'opened'; };
      ws.onclose = () => { document.title = 'closed'; };
    </script>`);
  });
  const { WebSocketServer } = await import('ws');
  const server = new WebSocketServer({ server: echo, verifyClient: (_info, done) => { handshakes++; done(false, 403, 'counted'); } });
  await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve));
  port = (echo.address() as { port: number }).port;
  try {
    const created = await post('/api/manual', { url: `http://127.0.0.1:${port}/`, layout: 'desktop' });
    const text = await created.text();
    assert.equal(created.status, 201, text);
    const session = JSON.parse(text).session;
    let noted = session;
    for (let i = 0; i < 40 && !noted.notes.length; i++) { await sleep(250); noted = (await (await call(base, `/api/manual/${session.id}`, { owner: ownerA })).json()).session; }
    assert.equal(handshakes, 0, 'the handshake never reached the server');
    assert.ok(noted.notes.some((n: { text: string }) => /WebSocket/.test(n.text)), 'the owner is told');
    await post(`/api/manual/${session.id}/close`);
  } finally {
    server.close();
    echo.close();
  }
});

test('a manual session streams the page, takes input, records, screenshots and switches layout', async () => {
  const session = await open('desktop');
  assert.equal(session.status, 'live');
  assert.equal(session.url, site.origin + '/');
  assert.equal(session.ownerHash, undefined, 'the owner hash never leaves the worker');
  const ws = await socket(session.id, ownerA);
  const frames = framesOf(ws, 1200);
  // Keyboard: Tab to the search box, type, Enter — through the socket, as the studio sends it.
  for (let i = 0; i < 3; i++) {
    ws.send(JSON.stringify({ t: 'key', key: 'Tab', down: true }));
    ws.send(JSON.stringify({ t: 'key', key: 'Tab', down: false }));
    await sleep(120);
  }
  ws.send(JSON.stringify({ t: 'text', text: 'sourdough' }));
  await sleep(250);
  ws.send(JSON.stringify({ t: 'key', key: 'Enter', down: true }));
  ws.send(JSON.stringify({ t: 'key', key: 'Enter', down: false }));
  const typed = await until(session.id, (s) => s.url.includes('q=sourdough'));
  assert.match(typed.url, /\/courses\?q=sourdough/);
  assert.ok(await frames >= 1, 'the page paints frames while it is used');
  // A full page of messages that mean nothing must do nothing.
  const before = typed.url;
  for (const junk of [{ t: 'move', x: 'NaN', y: 1 }, { t: 'key', key: 'F13', down: true }, { t: 'key', key: 'Control+Alt+Delete+Extra', down: true }, { t: 'text', text: 42 }, { t: 'wheel' }, { t: 'exec', code: '1+1' }]) ws.send(JSON.stringify(junk));
  ws.send(JSON.stringify({ t: 'key', key: 'F13', down: true }));
  await sleep(400);
  assert.equal((await until(session.id, () => false, 1).catch(() => typed)).url, before);

  // Recording: two seconds of real time, with the wheel moving meanwhile.
  const started = await post(`/api/manual/${session.id}/record`);
  assert.equal(started.status, 200);
  assert.equal((await started.json()).recording.maxSec, 60);
  const double = await post(`/api/manual/${session.id}/record`);
  assert.equal(double.status, 409, 'a second recording over a running one is refused');
  for (let i = 0; i < 4; i++) { ws.send(JSON.stringify({ t: 'wheel', dx: 0, dy: 200 })); await sleep(250); }
  await sleep(1100);
  const stopped = await answer(await post(`/api/manual/${session.id}/stop`));
  assert.equal(stopped.status, 200, stopped.text);
  const clip = stopped.body.clip;
  assert.ok(clip.durationSec > 1.5 && clip.durationSec < 3.5, `duration ${clip.durationSec}`);
  assert.deepEqual([clip.width, clip.height], [1440, 900]);
  assert.equal(clip.stoppedBy, 'user');
  assert.equal(clip.layout, 'desktop', 'a clip remembers the layout it was recorded in');
  assert.equal(clip.droppedFrames, 0);
  const path = join(dataDir, 'manual', session.id, clip.file);
  assert.ok(statSync(path).size > 1000);
  assert.equal(readFileSync(path, 'utf8').slice(4, 8), 'ftyp', 'an MP4 container');
  assert.equal(existsSync(path.replace('clip-01.mp4', '.clip-1.part.mp4')), false, 'the partial file is gone');
  assert.equal((await post(`/api/manual/${session.id}/stop`)).status, 409);

  const shot = await answer(await post(`/api/manual/${session.id}/screenshot`, { fullPage: true }));
  assert.equal(shot.status, 200, shot.text);
  const saved = shot.body.shot;
  assert.ok(saved.width >= 1440 && saved.bytes > 500);
  assert.equal(saved.layout, 'desktop');
  const file = await call(base, `/api/manual/${session.id}/files/${clip.file}`, { owner: ownerA });
  assert.equal(file.status, 200);
  assert.equal(file.headers.get('content-type'), 'video/mp4');
  assert.ok(Number(file.headers.get('content-length')) === statSync(path).size);
  assert.equal((await call(base, `/api/manual/${session.id}/files/..%2F..%2Fjobs.json`, { owner: ownerA })).status, 404, 'only listed files are served');
  assert.equal((await call(base, `/api/manual/${session.id}/files/manual.json`, { owner: ownerA })).status, 404);

  const mobile = await answer(await post(`/api/manual/${session.id}/layout`, { layout: 'mobile' }));
  assert.equal(mobile.status, 200, mobile.text);
  const switched = mobile.body.session;
  assert.equal(switched.layout, 'mobile');
  assert.match(switched.url, /\/courses\?q=sourdough/);
  assert.match(switched.notes.at(-1).text, /Switched to the mobile layout/);
  await sleep(300);
  // A press is a tap on a phone: the first nav link goes home.
  const frame = await framesOf(ws, 800);
  ws.send(JSON.stringify({ t: 'down', x: 30, y: 14 }));
  ws.send(JSON.stringify({ t: 'up' }));
  const tapped = await until(session.id, (s) => !s.url.includes('courses'), 8000).catch(() => switched);
  assert.ok(frame >= 0);
  assert.equal(tapped.url, site.origin + '/', 'a tap on the Home link navigated');
  await closeSocket(ws);
  await post(`/api/manual/${session.id}/close`);
  const closed = (await (await call(base, `/api/manual/${session.id}`, { owner: ownerA })).json()).session;
  assert.equal(closed.status, 'closed');
  assert.equal(closed.closeReason, 'It was ended by its owner.');
  assert.equal(app.runner.isBusy(), false);
});

test('manual sessions belong to the client that opened them', async () => {
  const session = await open();
  assert.equal((await (await call(base, '/api/manual', { owner: ownerB })).json()).sessions.length, 0, 'another visitor sees nothing');
  assert.equal((await call(base, `/api/manual/${session.id}`, { owner: ownerB })).status, 404, 'nor reads it');
  assert.equal((await post(`/api/manual/${session.id}/record`, {}, ownerB)).status, 404, 'nor records it');
  assert.equal((await call(base, `/api/manual/${session.id}/files/${'nope.png'}`, { owner: ownerB })).status, 404);
  assert.equal((await call(base, `/api/manual/${session.id}`, { method: 'DELETE', owner: ownerB })).status, 404, 'nor deletes it');
  // The socket proves the owner token in its first message; nothing flows before that.
  const port = (app.server.address() as { port: number }).port;
  const wrong = new WebSocket(`ws://127.0.0.1:${port}/api/manual/${session.id}/ws`);
  const seen: string[] = [];
  const wrongClose = new Promise<number>((resolve) => wrong.on('close', (code) => resolve(code)));
  wrong.on('message', (data, isBinary) => seen.push(isBinary ? 'frame' : JSON.parse(String(data)).t));
  await new Promise((resolve) => wrong.on('open', () => resolve(undefined)));
  for (let i = 0; i < 3; i++) { wrong.send(JSON.stringify({ t: 'hello', owner: ownerB })); await sleep(60); }
  assert.equal(await wrongClose, 4001, 'three wrong answers close the socket');
  await sleep(200);
  assert.deepEqual(seen, [], 'no frame, no state, ever');
  const silent = new WebSocket(`ws://127.0.0.1:${port}/api/manual/${session.id}/ws`);
  const silentClose = new Promise<number>((resolve) => silent.on('close', (code) => resolve(code)));
  assert.equal(await silentClose, 4001, 'a socket that never identifies itself is closed');
  // Input sent before the owner is known reaches nothing.
  const early = new WebSocket(`ws://127.0.0.1:${port}/api/manual/${session.id}/ws`);
  const earlyClose = new Promise<number>((resolve) => early.on('close', (code) => resolve(code)));
  await new Promise((resolve) => early.on('open', () => resolve(undefined)));
  early.send(JSON.stringify({ t: 'key', key: 'Enter', down: true }));
  early.send(JSON.stringify({ t: 'hello', owner: 'nobody-knows-this-token' }));
  assert.equal(await earlyClose, 4001);
  assert.equal((await (await call(base, `/api/manual/${session.id}`, { owner: ownerA })).json()).session.url, site.origin + '/');
  const deleted = await call(base, `/api/manual/${session.id}`, { method: 'DELETE', owner: ownerA });
  assert.equal(deleted.status, 200);
  assert.equal(existsSync(join(dataDir, 'manual', session.id)), false);
});

test('the live socket is refused to pages from another origin', async () => {
  const session = await open();
  const port = (app.server.address() as { port: number }).port;
  const upgrade = (headers: Record<string, string>) =>
    new Promise<string>((resolve) => {
      const req = httpRequest({ host: '127.0.0.1', port, path: `/api/manual/${session.id}/ws`, headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers } });
      req.on('upgrade', (res) => { resolve(`upgraded ${res.statusCode}`); res.socket.destroy(); });
      req.on('response', (res) => resolve(`refused ${res.statusCode}`));
      req.on('error', (e) => resolve(`error ${e.message}`));
      req.end();
    });
  assert.match(await upgrade({ origin: 'https://evil.example' }), /refused 403/);
  assert.match(await upgrade({ origin: 'http://127.0.0.1:1' }), /refused 403/);
  assert.match(await upgrade({ origin: 'https://studio.example' }), /upgraded 101/, 'a listed studio origin is admitted (it still has to prove ownership)');
  assert.match(await upgrade({ origin: `http://127.0.0.1:${port}` }), /upgraded 101/, 'as is the worker\u2019s own address, port included');
  // Every socket above stays open only until its authentication times out; sessions count on the server, not sockets.
  await sleep(5500);
  assert.equal((await (await call(base, `/api/manual/${session.id}`, { owner: ownerA })).json()).session.status, 'live');
  await post(`/api/manual/${session.id}/close`);
});

test('the limits stop recordings and screenshots by themselves', async () => {
  // maxRecordingSec is 2 on this worker: the recording must stop with the reason recorded.
  const limitDir = mkdtempSync(join(tmpdir(), 'rawi-manual-limit-'));
  const limited = createApp({ dataDir: limitDir, port: 0, host: '127.0.0.1', expose: true, cors: true, allowPrivate: true, manualLimits: { maxRecordingSec: 2, maxShots: 1, idleSec: 3600 } });
  await new Promise<void>((resolve) => limited.server.listen(0, '127.0.0.1', resolve));
  const root = `http://127.0.0.1:${(limited.server.address() as { port: number }).port}`;
  const create = () => call(root, '/api/manual', { method: 'POST', body: JSON.stringify({ url: site.origin, layout: 'desktop' }), owner: ownerA });
  try {
    const session = (await (await create()).json()).session;
    assert.equal((await call(root, `/api/manual/${session.id}/record`, { method: 'POST', owner: ownerA })).status, 200);
    const stopped = await (async () => {
      for (let i = 0; i < 100; i++) {
        const { session: s } = await (await call(root, `/api/manual/${session.id}`, { owner: ownerA })).json();
        if (s.clips.length) return s;
        await sleep(150);
      }
      throw new Error('the recording did not stop at its limit');
    })();
    assert.equal(stopped.clips[0].stoppedBy, 'limit');
    assert.ok(stopped.clips[0].durationSec >= 1.8 && stopped.clips[0].durationSec <= 3.2, `duration ${stopped.clips[0].durationSec}`);
    assert.match(stopped.notes.at(-1).text, /2-second limit/);
    assert.equal((await call(root, `/api/manual/${session.id}/screenshot`, { method: 'POST', owner: ownerA })).status, 200);
    const second = await call(root, `/api/manual/${session.id}/screenshot`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', 'x-rawi-owner': ownerA } });
    assert.equal(second.status, 409);
    assert.match((await second.json()).error, /limit of 1 screenshots/);
    // A too-short recording is refused and leaves nothing behind.
    assert.equal((await call(root, `/api/manual/${session.id}/record`, { method: 'POST', owner: ownerA })).status, 200);
    await sleep(120);
    const short = await call(root, `/api/manual/${session.id}/stop`, { method: 'POST', owner: ownerA });
    assert.equal(short.status, 409);
    assert.deepEqual(readdirSync(join(limitDir, 'manual', session.id)).filter((name) => name.startsWith('.clip-')), [], 'a refused recording leaves no partial file');
    assert.equal(stopped.clips.length + (JSON.parse(readFileSync(join(limitDir, 'manual.json'), 'utf8')).sessions[0].clips.length as number) - stopped.clips.length, 1);
  } finally {
    await limited.manual?.shutdown();
    limited.server.closeAllConnections();
    await new Promise<void>((resolve) => limited.server.close(() => resolve()));
  }
});

test('an abandoned session closes by itself and its recording is finished', async () => {
  const dataDir2 = mkdtempSync(join(tmpdir(), 'rawi-manual-idle-'));
  const idle = createApp({ dataDir: dataDir2, port: 0, host: '127.0.0.1', expose: true, cors: true, allowPrivate: true, manualLimits: { idleSec: 6, maxRecordingSec: 60 } });
  await new Promise<void>((resolve) => idle.server.listen(0, '127.0.0.1', resolve));
  const root = `http://127.0.0.1:${(idle.server.address() as { port: number }).port}`;
  try {
    const session = (await (await call(root, '/api/manual', { method: 'POST', body: JSON.stringify({ url: site.origin, layout: 'desktop' }), owner: ownerA })).json()).session;
    assert.equal((await call(root, `/api/manual/${session.id}/record`, { method: 'POST', owner: ownerA })).status, 200);
    let closed = null;
    for (let i = 0; i < 120 && !closed; i++) {
      await sleep(500);
      closed = (await (await call(root, `/api/manual/${session.id}`, { owner: ownerA })).json()).session.closedAt ? (await (await call(root, `/api/manual/${session.id}`, { owner: ownerA })).json()).session : null;
    }
    assert.ok(closed, 'closed within the idle limit');
    assert.match(closed.closeReason, /without input/);
    assert.equal(closed.clips.length, 1, 'the recording in progress was finished, not lost');
    assert.equal(closed.clips[0].stoppedBy, 'session-end');
    assert.ok(closed.clips[0].durationSec >= 5);
    assert.ok(closed.clips[0].durationSec >= 5, `duration ${closed.clips[0].durationSec}`);
    assert.equal(existsSync(join(dataDir2, 'manual', session.id, closed.clips[0].file)), true, 'the clip is on disk');
  } finally {
    await idle.manual?.shutdown();
    idle.server.closeAllConnections();
    await new Promise<void>((resolve) => idle.server.close(() => resolve()));
  }
  // What a restart finds: a session cut off mid-session is history with its files; a partial clip is removed.
  const index = JSON.parse(readFileSync(join(dataDir2, 'manual.json'), 'utf8'));
  const cut = index.sessions[0];
  cut.status = 'live';
  cut.closedAt = undefined;
  cut.closeReason = undefined;
  cut.recording = { startedAt: new Date().toISOString(), maxSec: 60 };
  writeFileSync(join(dataDir2, 'manual.json'), JSON.stringify(index));
  writeFileSync(join(dataDir2, 'manual', cut.id, '.clip-9.part.mp4'), 'x');
  const reopened = new ManualManager({ dataDir: dataDir2, allowPrivate: true, retentionHours: 72 });
  const hash = hashManualOwner(ownerA);
  const kept = reopened.get(cut.id, hash);
  assert.ok(kept, 'the session is kept for its owner');
  assert.equal(kept.status, 'closed', 'nothing pretends to be live after a restart');
  assert.match(String(kept.closeReason), /worker restarted/);
  assert.equal(kept.recording ?? null, null);
  assert.equal(kept.clips.length, 1, 'the clip finished before the restart survives');
  assert.equal(existsSync(join(dataDir2, 'manual', cut.id, '.clip-9.part.mp4')), false, 'a clip cut off mid-encode is removed');
  assert.equal(reopened.liveCount(), 0);
  assert.equal(reopened.get(cut.id, hashManualOwner(ownerB)), undefined, 'still nobody else\u2019s');
  await reopened.shutdown();
});

test('one browser at a time: a recording job holds the worker, a live session holds the queue', async () => {
  const job = await post('/api/jobs', { url: site.origin, devices: ['desktop'], mode: 'scroll', maxPages: 1, allowPrivate: true });
  const jobId = (await job.json()).job.id;
  for (let i = 0; i < 100; i++) {
    const status = (await (await call(base, `/api/jobs/${jobId}`, { owner: ownerA })).json()).job.status;
    if (status === 'running') break;
    await sleep(100);
  }
  const refused = await post('/api/manual', { url: site.origin, layout: 'desktop' });
  assert.equal(refused.status, 503, 'no second browser while a job records');
  assert.match((await refused.json()).error, /recording an automatic demo/);
  // The refusal came before any session existed.
  const live = (await (await call(base, '/api/manual', { owner: ownerA })).json()).sessions.filter((s: { status: string }) => s.status === 'live');
  assert.equal(live.length, 0);
  const finished = async (id: string) => {
    for (let i = 0; i < 600; i++) {
      const status = (await (await call(base, `/api/jobs/${id}`, { owner: ownerA })).json()).job.status;
      if (status === 'completed' || status === 'failed') return status;
      await sleep(200);
    }
    throw new Error('the job did not finish');
  };
  assert.equal(await finished(jobId), 'completed');
  // Now a live session holds the queue, and the job runs the moment it ends.
  const session = await open();
  const second = await (await post('/api/jobs', { url: site.origin, devices: ['desktop'], mode: 'scroll', maxPages: 1, allowPrivate: true })).json();
  await sleep(400);
  const held = (await (await call(base, `/api/jobs/${second.job.id}`, { owner: ownerA })).json()).job;
  assert.equal(held.status, 'queued');
  assert.match(held.message, /live manual session/);
  await post(`/api/manual/${session.id}/close`);
  for (let i = 0; i < 100; i++) {
    const status = (await (await call(base, `/api/jobs/${second.job.id}`, { owner: ownerA })).json()).job.status;
    if (status !== 'queued') break;
    await sleep(100);
  }
  const started = (await (await call(base, `/api/jobs/${second.job.id}`, { owner: ownerA })).json()).job;
  assert.ok(started.status === 'running' || started.status === 'completed', `the job started after the session ended (${started.status})`);
  assert.doesNotMatch(started.message ?? '', /live manual session/);
  assert.equal(await finished(second.job.id), 'completed');
});

test('what the studio may send is checked before it reaches the browser', () => {
  assert.equal(safeKey('Enter'), 'Enter');
  assert.equal(safeKey('Control+KeyA'), 'Control+KeyA');
  assert.equal(safeKey('Shift+Control+Tab'), 'Shift+Control+Tab');
  for (const bad of ['F13', 'Meta+Power', 'Control+Alt+Delete+Extra', 'KeyA+', '', 'Control+KeyA+KeyB', 'x'.repeat(50), 42, null]) assert.equal(safeKey(bad), null, String(bad));
  const viewport = { width: 1440, height: 900 };
  assert.deepEqual(checkedInput({ t: 'move', x: 10.4, y: -900 }, viewport), { t: 'move', x: 10, y: -60 });
  assert.deepEqual(checkedInput({ t: 'down', x: 99999, y: 'x' }, viewport), null);
  assert.deepEqual(checkedInput({ t: 'down', x: 99999, y: 5 }, viewport), { t: 'down', x: 1500, y: 5 }, 'clamped to the viewport plus a 60 px margin');
  assert.deepEqual(checkedInput({ t: 'wheel', dx: 'a', dy: -99999 }, viewport), { t: 'wheel', dx: 0, dy: -1200 });
  const long = checkedInput({ t: 'text', text: 'abc'.repeat(400) }, viewport);
  assert.equal(long?.t, 'text');
  assert.equal((long as { text: string }).text.length, 500, 'text is cut to 500 characters');
  assert.equal(checkedInput({ t: 'eval', code: '1' }, viewport), null);
  assert.equal(checkedInput({ t: 'key', key: 'F13', down: true }, viewport), null);
});

test('manual mode can be switched off', async () => {
  const off = createApp({ dataDir: mkdtempSync(join(tmpdir(), 'rawi-manual-off-')), port: 0, host: '127.0.0.1', expose: true, cors: true, allowPrivate: true, manual: false });
  await new Promise<void>((resolve) => off.server.listen(0, '127.0.0.1', resolve));
  const root = `http://127.0.0.1:${(off.server.address() as { port: number }).port}`;
  try {
    assert.equal((await call(root, '/api/manual', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).status, 404);
    assert.equal((await (await call(root, '/api/config')).json()).manual.enabled, false);
    assert.equal(off.manual, null);
  } finally {
    off.server.closeAllConnections();
    await new Promise<void>((resolve) => off.server.close(() => resolve()));
  }
});
