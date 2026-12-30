/**
 * Manual mode: one remote browser page the studio shows live and lets its owner drive.
 *
 * The page is rendered by Chromium on the worker. Its frames come from Chrome's screencast and are
 * sent to the studio over a socket; a recording is the same frames written on a fixed clock into
 * FFmpeg, so pressing "record" reloads nothing. Every request the browser makes passes the
 * private-address guard (the same one automatic captures use), nothing is downloaded from the page,
 * and every key and coordinate arriving from the studio is checked before it reaches the browser.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { CURSOR_INIT_SCRIPT, cursorClick, cursorMoveTo } from '../director.ts';
import { contextOptions } from '../browser.ts';
import { DEVICES } from '../config.ts';
import { assertStorageAvailable } from '../capture.ts';
import { assertSafeUrl, normalizeUrl, UrlGuardError } from '../guard.ts';
import { probe } from '../post.ts';
import type { DeviceProfile } from '../types.ts';
import type { ManualClip, ManualInput, ManualLayout, ManualLimits, ManualNote, ManualRecord, ManualShot } from './types.ts';

const FPS = 25;
/** Longest a full-page screenshot may be (CSS pixels), as for automatic captures. */
const MAX_FULL_PAGE_PX = 16_000;
const NAV_TIMEOUT_MS = 45_000;
/** x264's lookahead and reference frames are its memory: bounded in every encode on the small worker. */
const X264_SMALL = ['-x264-params', 'bframes=0:rc-lookahead=10:ref=1'];
const MAX_NOTES = 30;

const now = () => new Date().toISOString();

/** Keys the studio may send: named keys and letters, with Ctrl/Alt/Shift/Meta — never browser shortcuts. */
const KEYS = new Set(['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'Insert', 'Home', 'End', 'PageUp', 'PageDown', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Space', 'Shift', 'Control', 'Alt', 'Meta', 'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12', ...'0123456789'.split('').map((d) => `Digit${d}`), ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((c) => `Key${c}`)]);
const MODIFIERS = new Set(['Control', 'Alt', 'Shift', 'Meta']);

export function safeKey(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 40) return null;
  const parts = raw.split('+');
  const last = parts.pop();
  if (!last || !KEYS.has(last) || parts.some((p) => !MODIFIERS.has(p))) return null;
  return [...new Set(parts), last].join('+');
}

/** A message from the studio in the shape the browser accepts; coordinates are clamped to the viewport. */
export function checkedInput(raw: Record<string, unknown>, viewport: { width: number; height: number }): ManualInput | null {
  const t = raw.t;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const clamp = (v: number, max: number) => Math.max(-60, Math.min(max + 60, Math.round(v)));
  const x = num(raw.x);
  const y = num(raw.y);
  const point = () => (x === null || y === null ? null : { x: clamp(x, viewport.width), y: clamp(y, viewport.height) });
  switch (t) {
    case 'move':
    case 'down': {
      const p = point();
      return p ? ({ t, ...p } as ManualInput) : null;
    }
    case 'up':
      return { t: 'up' };
    case 'wheel': {
      const dx = num(raw.dx);
      const dy = num(raw.dy);
      if (dx === null && dy === null) return null;
      const cap = (v: number | null) => (v === null ? 0 : Math.max(-1200, Math.min(1200, Math.round(v))));
      return { t: 'wheel', dx: cap(dx), dy: cap(dy) };
    }
    case 'key': {
      const key = safeKey(raw.key);
      return key ? { t: 'key', key, down: raw.down === true } : null;
    }
    case 'text':
      return typeof raw.text === 'string' && raw.text ? { t: 'text', text: raw.text.slice(0, 500) } : null;
    default:
      return null;
  }
}

/**
 * Writes screencast frames into FFmpeg on a fixed clock: one frame every 1/25 s, the newest one,
 * repeated while the page is still. `veryfast` encodes about 170 frames per second for a 1440×900 page
 * on two threads (measured), far more than the 25 needed, and a fifth of `ultrafast`'s size.
 */
class FrameRecorder {
  latest: Buffer | null = null;
  written = 0;
  dropped = 0;
  private child: ChildProcess | null = null;
  private timer: NodeJS.Timeout | null = null;
  private startedAt = 0;
  private stderr = '';
  readonly file: string;
  constructor(file: string) {
    this.file = file;
  }

  get active(): boolean {
    return Boolean(this.child) && this.child?.exitCode === null;
  }

  start(first: Buffer): void {
    this.latest = first;
    this.startedAt = Date.now();
    this.child = spawn('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-f', 'mjpeg', '-framerate', String(FPS), '-i', 'pipe:0',
      // Screencast JPEGs are full-range BT.601 (what libjpeg writes); players expect limited-range BT.709.
      '-vf', 'scale=in_range=full:out_range=limited:in_color_matrix=bt601:out_color_matrix=bt709',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', ...X264_SMALL, '-pix_fmt', 'yuv420p',
      '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-movflags', '+faststart', '-threads', '2', '-y', this.file,
    ], { stdio: ['pipe', 'ignore', 'pipe'] });
    this.child.stdin?.on('error', () => {});
    this.child.stderr?.on('data', (d) => { this.stderr = (this.stderr + d.toString()).slice(-2000); });
    this.write();
    this.timer = setInterval(() => this.tick(), Math.round(1000 / FPS));
  }

  private tick(): void {
    if (!this.child || this.child.exitCode !== null) return;
    const expected = Math.floor(((Date.now() - this.startedAt) / 1000) * FPS) + 1;
    let behind = expected - this.written;
    // After a long stall (a full-page screenshot, a slow page) at most one second is caught up; the rest is counted.
    if (behind > FPS) {
      this.dropped += behind - FPS;
      behind = FPS;
    }
    for (let i = 0; i < behind; i++) if (!this.write()) break;
  }

  private write(): boolean {
    const child = this.child;
    if (!child || child.exitCode !== null || !child.stdin || !this.latest) return false;
    // Backpressure: when FFmpeg falls behind, frames are dropped and counted, never queued in memory.
    if (child.stdin.writableLength > 8 * 1024 * 1024) {
      this.dropped++;
      return false;
    }
    child.stdin.write(this.latest);
    this.written++;
    return true;
  }

  async finish(): Promise<{ durationSec: number; width: number; height: number; bytes: number }> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const child = this.child;
    this.child = null;
    if (!child) throw new Error('The recording did not start.');
    child.stdin?.end();
    const code = await new Promise<number | null>((resolve) => {
      const killer = setTimeout(() => child.kill('SIGKILL'), 30_000);
      child.once('close', (c) => { clearTimeout(killer); resolve(c); });
    });
    if (code !== 0) throw new Error(`The encoder stopped before the clip was finished (exit ${code}).`.trim());
    const { duration, width, height } = await probe(this.file);
    return { durationSec: duration, width, height, bytes: statSync(this.file).size };
  }
}

/** The subset of Playwright's CDP session the screencast needs. */
interface Cast {
  send(method: string, params?: object): Promise<unknown>;
  on(event: string, listener: (payload: unknown) => void): void;
  detach(): Promise<void>;
}

export interface ManualSessionOptions {
  record: ManualRecord;
  dir: string;
  allowPrivate: boolean;
  limits: ManualLimits;
  /** Persisted and pushed to the studio, debounced by the manager. */
  onChange: () => void;
}

export class ManualSession {
  readonly record: ManualRecord;
  readonly dir: string;
  private options: ManualSessionOptions;
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private cdp: Cast | null = null;
  private recorder: FrameRecorder | null = null;
  private stopping: Promise<ManualClip> | null = null;
  private recordTimer: NodeJS.Timeout | null = null;
  private frame: Buffer | null = null;
  private frameListeners = new Set<(frame: Buffer) => void>();
  private lastInput = Date.now();
  private closed = false;
  private closing: Promise<void> | null = null;
  private adopting = false;
  private socketsNoted = false;
  private queue: Promise<unknown> = Promise.resolve();
  private inputChain: Promise<unknown> = Promise.resolve();

  constructor(options: ManualSessionOptions) {
    this.options = options;
    this.record = options.record;
    this.dir = options.dir;
  }

  /** Opens the browser and loads the entry page; on failure everything started is closed again. */
  static async open(options: ManualSessionOptions): Promise<ManualSession> {
    const session = new ManualSession(options);
    try {
      await session.load(options.record.entryUrl);
      return session;
    } catch (err) {
      await session.close('It could not be opened.');
      throw err;
    }
  }

  currentFrame(): Buffer | null {
    return this.frame;
  }

  onFrame(listener: (frame: Buffer) => void): () => void {
    this.frameListeners.add(listener);
    return () => this.frameListeners.delete(listener);
  }

  idleSec(): number {
    return Math.round((Date.now() - this.lastInput) / 1000);
  }

  recordingOverdue(): boolean {
    return Boolean(this.recorder?.active) && Boolean(this.record.recording) && Date.now() - Date.parse(this.record.recording!.startedAt) > this.options.limits.maxRecordingSec * 1000 + 500;
  }

  /** Checks the address, then loads it in the page. */
  async navigate(rawUrl: string): Promise<void> {
    await this.serial(async () => {
      const target = await this.resolved(rawUrl);
      await this.ensurePage();
      await this.goto(target.href);
      this.touch();
    });
  }

  async back(): Promise<void> {
    await this.serial(async () => {
      const page = this.page;
      if (!page || page.isClosed() || this.closed) return;
      this.touch();
      await page.goBack({ waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS }).catch(() => null);
      await this.moved();
    });
  }

  async forward(): Promise<void> {
    await this.serial(async () => {
      const page = this.page;
      if (!page || page.isClosed() || this.closed) return;
      this.touch();
      await page.goForward({ waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS }).catch(() => null);
      await this.moved();
    });
  }

  async reload(): Promise<void> {
    await this.serial(async () => {
      const page = this.page;
      if (!page || page.isClosed() || this.closed) return;
      this.touch();
      await page.reload({ waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS }).catch(() => null);
      await this.moved();
    });
  }

  /** Loads the same page in the other layout; a recording in progress is finished first. */
  async setLayout(layout: ManualLayout): Promise<void> {
    if (layout !== 'desktop' && layout !== 'mobile') throw new Error('Unknown layout.');
    await this.serial(async () => {
      if (layout === this.record.layout) return;
      this.touch();
      if (this.recorder?.active) await this.stopRecording('layout-switch');
      const url = this.record.url;
      const previous = this.context;
      const previousCdp = this.cdp;
      await this.detach(previousCdp);
      this.page = null;
      this.cdp = null;
      this.record.layout = layout;
      this.options.onChange();
      try {
        await this.loadInContext(url);
      } finally {
        await previous?.close().catch(() => {});
      }
      this.note(`Switched to the ${layout} layout; the page was loaded again.`);
    });
  }

  startRecording(): NonNullable<ManualRecord['recording']> {
    if (this.closed) throw new Error('The session is closed.');
    if (this.recorder?.active) throw new Error('Already recording.');
    if (this.stopping) throw new Error('The previous clip is still being finished; try again in a second.');
    if (this.page?.isClosed()) throw new Error('The page is not open.');
    if (this.record.clips.length >= this.options.limits.maxClips) throw new Error(`This session has reached its limit of ${this.options.limits.maxClips} clips.`);
    if (!this.frame) throw new Error('No picture has arrived from the page yet; wait a moment and try again.');
    assertStorageAvailable(this.dir, 60 * 1024 * 1024);
    const recorder = new FrameRecorder(join(this.dir, `.clip-${this.record.clips.length + 1}.part.mp4`));
    this.recorder = recorder;
    recorder.start(this.frame);
    const recording = { startedAt: now(), maxSec: this.options.limits.maxRecordingSec, layout: this.record.layout };
    this.record.recording = recording;
    this.touch();
    this.options.onChange();
    // The limit stops this recording itself, whether or not the studio is still open — and only this one.
    this.recordTimer = setTimeout(() => { if (this.recorder === recorder) void this.stopRecording('limit').catch((err) => this.note(err.message)); }, recording.maxSec * 1000);
    return recording;
  }

  stopRecording(stoppedBy: ManualClip['stoppedBy']): Promise<ManualClip> {
    if (this.stopping) return this.stopping;
    if (!this.recorder?.active) return Promise.reject(new Error('Not recording.'));
    if (this.recordTimer) clearTimeout(this.recordTimer);
    this.recordTimer = null;
    const recorder = this.recorder;
    const startedAt = this.record.recording?.startedAt ?? now();
    const layout = this.record.recording?.layout ?? this.record.layout;
    this.recorder = null;
    this.record.recording = null;
    this.options.onChange();
    this.stopping = (async () => {
      let info: Awaited<ReturnType<FrameRecorder['finish']>>;
      try {
        info = await recorder.finish();
      } catch (err) {
        rmSync(recorder.file, { force: true });
        this.note(err instanceof Error ? err.message : String(err));
        throw err;
      }
      if (info.durationSec < 0.5) {
        rmSync(recorder.file, { force: true });
        throw new Error('Nothing was recorded; keep it running for at least a second.');
      }
      const file = `clip-${String(this.record.clips.length + 1).padStart(2, '0')}.mp4`;
      renameSync(recorder.file, join(this.dir, file));
      const clip: ManualClip = { file, at: startedAt, layout, ...info, droppedFrames: recorder.dropped, stoppedBy };
      this.record.clips.push(clip);
      if (stoppedBy !== 'user') this.note(stoppedBy === 'limit' ? `The recording stopped at the ${Math.round(info.durationSec)}-second limit.` : stoppedBy === 'layout-switch' ? 'The recording was finished to switch layout.' : 'The recording was finished when the session ended.');
      this.options.onChange();
      return clip;
    })().finally(() => { this.stopping = null; });
    return this.stopping;
  }

  async screenshot(fullPage: boolean): Promise<ManualShot> {
    return this.serial(async (): Promise<ManualShot> => {
      this.touch();
      const page = this.page;
      if (!page || page.isClosed()) throw new Error('The page is not open.');
      if (this.record.shots.length >= this.options.limits.maxShots) throw new Error(`This session has reached its limit of ${this.options.limits.maxShots} screenshots.`);
      const file = `shot-${String(this.record.shots.length + 1).padStart(2, '0')}.png`;
      const path = join(this.dir, file);
      if (fullPage) {
        const height = await page.evaluate(() => Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0));
        if (height > MAX_FULL_PAGE_PX) throw new Error('The page is too long for a full-page screenshot; take a viewport screenshot instead.');
      }
      assertStorageAvailable(this.dir, 60 * 1024 * 1024);
      await page.screenshot({ path, type: 'png', fullPage, ...(fullPage ? { scale: 'css' as const } : {}), timeout: 15_000 });
      const bytes = readFileSync(path);
      const shot: ManualShot = { file, at: now(), fullPage, layout: this.record.layout, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), bytes: bytes.length };
      this.record.shots.push(shot);
      this.options.onChange();
      return shot;
    });
  }

  /** Applies one checked message from the studio, strictly in arrival order: a press, its moves and its
   *  release are several browser commands each, and applied concurrently a release can overtake its
   *  press — the button then stays down and the next moves drag a selection across the page. */
  input(message: ManualInput): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.touch();
    const run = this.inputChain.then(() => this.applyInput(message), () => this.applyInput(message));
    this.inputChain = run.catch(() => {});
    return run;
  }

  private async applyInput(message: ManualInput): Promise<void> {
    const page = this.page;
    if (this.closed || !page || page.isClosed()) return;
    const mobile = this.record.layout === 'mobile';
    try {
      switch (message.t) {
        case 'move':
          await this.pointer(page, message.x, message.y);
          break;
        case 'down':
          if (mobile) await page.touchscreen.tap(message.x, message.y);
          else {
            await this.pointer(page, message.x, message.y);
            void page.evaluate(cursorClick).catch(() => {});
            await page.mouse.down({ button: 'left' });
          }
          break;
        case 'up':
          if (!mobile) await page.mouse.up({ button: 'left' }).catch(() => {});
          break;
        case 'wheel':
          // Sent in steps of at most 120 px so a long scroll is one motion, not a jump.
          for (const [dx, dy] of steps(message.dx, message.dy)) await page.mouse.wheel(dx, dy).catch(() => {});
          break;
        case 'key':
          await (message.down ? page.keyboard.down(message.key) : page.keyboard.up(message.key));
          break;
        case 'text':
          await page.keyboard.insertText(message.text);
          break;
      }
    } catch {
      /* a page that navigated mid-gesture needs no report: the next frame shows where it went */
    }
  }

  close(reason: string): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = (async () => {
      if (this.recordTimer) clearTimeout(this.recordTimer);
      this.recordTimer = null;
      if (this.recorder?.active) await this.stopRecording('session-end').catch(() => {});
      await this.detach(this.cdp);
      this.page = null;
      this.cdp = null;
      this.frameListeners.clear();
      await this.context?.close().catch(() => {});
      this.context = null;
      await this.browser?.close().catch(() => {});
      this.browser = null;
      this.record.closedAt = now();
      this.record.closeReason = reason;
      this.record.status = 'closed';
      this.record.recording = null;
      this.options.onChange();
    })();
    return this.closing;
  }

  /* ---------- internals ---------- */

  private touch(): void {
    this.lastInput = Date.now();
    this.record.lastInputAt = now();
  }

  private note(text: string): void {
    this.record.notes.push({ at: now(), text });
    if (this.record.notes.length > MAX_NOTES) this.record.notes.splice(0, this.record.notes.length - MAX_NOTES);
    this.options.onChange();
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => {});
    return run;
  }

  private async resolved(rawUrl: string): Promise<URL> {
    const target = normalizeUrl(String(rawUrl ?? '').trim());
    await assertSafeUrl(target, { allowPrivate: this.options.allowPrivate });
    return target;
  }

  private async load(url: string): Promise<void> {
    this.record.status = 'opening';
    this.options.onChange();
    this.browser = await chromium.launch();
    await this.loadInContext(url);
    this.record.status = 'live';
    this.options.onChange();
  }

  private async loadInContext(url: string): Promise<void> {
    const target = await this.resolved(url);
    const profile = DEVICES[this.record.layout];
    this.record.url = target.href;
    const context = await this.browser!.newContext({ ...contextOptions(profile), acceptDownloads: false, serviceWorkers: 'block' as const });
    // The pointer drawn into the page is what the recording shows: Chromium itself renders no cursor.
    await context.addInitScript(CURSOR_INIT_SCRIPT);
    // A WebSocket handshake is not a routed request, so the address guard below never sees it: none is
    // relayed (the page's socket closes at once, and no connection to any server is made).
    await context.routeWebSocket(/.*/, (socket) => {
      if (!this.socketsNoted) { this.socketsNoted = true; this.note('The page opened a WebSocket; Rawi does not relay WebSocket connections.'); }
      socket.close();
    });
    if (!this.options.allowPrivate) {
      // Every request of the page — navigation, frame, image — passes the address guard, whatever the
      // studio or the page itself asks for; a refused main-frame navigation is reported to the owner.
      await context.route('**/*', async (route) => {
        const raw = route.request().url();
        try {
          const url = new URL(raw);
          if (url.protocol === 'http:' || url.protocol === 'https:') await assertSafeUrl(url);
          await route.continue();
        } catch (err) {
          if (route.request().isNavigationRequest()) this.note(`The page tried to open ${urlOf(raw)} — refused (${err instanceof UrlGuardError && err.code === 'private' ? 'a private address' : 'not an allowed address'}).`);
          await route.abort('blockedbyclient').catch(() => {});
        }
      });
    }
    // The context announces every new page, this one included: the handler is attached only once the
    // first page exists, so it is never mistaken for a pop-up.
    const page = await context.newPage();
    this.context = context;
    this.page = page;
    context.on('page', (popup) => { void this.adopt(popup); });
    await this.attach(page, context, profile);
    await this.goto(target.href);
  }

  private async goto(url: string): Promise<void> {
    const page = this.page;
    if (!page) throw new Error('The page is not open.');
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      if (/Timeout/i.test(text)) throw new Error('The site took too long to answer.');
      if (/ERR_NAME_NOT_RESOLVED|ERR_CONNECTION|ERR_ADDRESS|ERR_NETWORK|ERR_INTERNET_DISCONNECTED|ERR_TIMED_OUT/i.test(text)) throw new Error('That address could not be reached.');
      if (/ERR_ABORTED/.test(text)) {
        await this.moved();
        return;
      }
      throw new Error(text.split('\n')[0].slice(0, 200));
    }
    await this.moved();
  }

  private async ensurePage(): Promise<void> {
    if (this.page && !this.page.isClosed()) return;
    const profile = DEVICES[this.record.layout];
    const page = await this.context!.newPage();
    this.page = page; // before the context announces it, so it is not mistaken for a pop-up
    await this.attach(page, this.context!, profile);
  }

  private async attach(page: Page, context: BrowserContext, profile: DeviceProfile): Promise<void> {
    this.page = page;
    page.on('dialog', (dialog) => {
      // Never accepted: a site's "Delete?" is the owner's to confirm in person, not a remote browser's.
      this.note(`The page showed a ${dialog.type()} ("${dialog.message().slice(0, 80)}"); it was dismissed.`);
      void dialog.dismiss().catch(() => {});
    });
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) void this.moved();
    });
    page.on('close', () => void this.pageClosed(page));
    const cdp = (await context.newCDPSession(page)) as unknown as Cast;
    this.cdp = cdp;
    cdp.on('Page.screencastFrame', (payload) => {
      const event = payload as { data?: string; sessionId?: number };
      // Frames come one at a time: the next arrives only after this one is acknowledged (by frame
      // number). Without the acknowledgement the page shows its first frame and then freezes.
      if (typeof event.sessionId === 'number') void cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => {});
      if (typeof event.data !== 'string' || this.closed) return;
      const frame = Buffer.from(event.data, 'base64');
      this.frame = frame;
      if (this.recorder) this.recorder.latest = frame;
      for (const listener of this.frameListeners) listener(frame);
    });
    await cdp.send('Page.startScreencast', {
      format: 'jpeg', quality: 80, maxWidth: profile.video.width * profile.deviceScaleFactor, maxHeight: profile.video.height * profile.deviceScaleFactor, everyNthFrame: 1,
    });
  }

  /** A page the site closed itself leaves the view empty: the entry page is opened again. */
  private async pageClosed(page: Page): Promise<void> {
    if (this.page !== page || this.closed || this.adopting) return;
    this.note('The page closed itself; the entry page was opened again.');
    await this.navigate(this.record.entryUrl).catch(() => {});
  }

  private async detach(cdp: Cast | null): Promise<void> {
    if (!cdp) return;
    await cdp.send('Page.stopScreencast').catch(() => {});
    await cdp.detach().catch(() => {});
  }

  /** A tab the page opened becomes the view; the opener is closed. */
  private async adopt(popup: Page): Promise<void> {
    if (popup === this.page) return;
    if (this.closed || this.adopting || !this.context) {
      await popup.close().catch(() => {});
      return;
    }
    this.adopting = true;
    const opener = this.page;
    try {
      const profile = DEVICES[this.record.layout];
      const previous = this.cdp;
      await this.detach(previous);
      await this.attach(popup, this.context, profile);
      await this.moved();
      if (opener && opener !== popup) await opener.close().catch(() => {});
      this.touch();
      this.note('The page opened a new tab; the view follows it.');
    } catch {
      await popup.close().catch(() => {});
      await this.recover();
    } finally {
      this.adopting = false;
    }
  }

  /** After a failed adoption the session has no usable page: load the last address in a fresh one. */
  private async recover(): Promise<void> {
    try {
      this.page = null;
      await this.context?.close().catch(() => {});
      await this.loadInContext(this.record.url);
    } catch {
      await this.close('The page could not be reopened.');
    }
  }

  private async pointer(page: Page, x: number, y: number): Promise<void> {
    await page.mouse.move(x, y);
    void page.evaluate(cursorMoveTo, { x, y, ms: 40 }).catch(() => {});
  }

  private async moved(): Promise<void> {
    const page = this.page;
    if (!page || this.closed) return;
    const url = page.url();
    let title = '';
    try { title = await page.title(); } catch { /* a page mid-navigation */ }
    if (page.url() !== url) return; // navigated again meanwhile; that event reports itself
    this.record.url = url;
    this.record.title = title.slice(0, 200);
    this.options.onChange();
  }
}

const urlOf = (raw: string) => {
  try {
    const u = new URL(raw);
    return `${u.hostname}${u.pathname === '/' && !u.search ? '' : (u.pathname + u.search).slice(0, 60)}`;
  } catch {
    return 'an address';
  }
};

function steps(dx: number, dy: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const n = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / 120));
  for (let i = 0; i < n; i++) out.push([Math.round(dx / n), Math.round(dy / n)]);
  return out;
}
