/**
 * Manual sessions on one worker: who owns them, how many run at once, how long they live and what
 * is kept on disk. While a session is live the automatic queue waits: a browser is a browser on a
 * small worker, and two at once is how a container gets killed mid-edit.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { assertSafeUrl, normalizeUrl, UrlGuardError } from '../guard.ts';
import { assertStorageAvailable } from '../capture.ts';
import { ManualSession, type ManualSessionOptions } from './session.ts';
import { MANUAL_LIMITS, ManualError, type ManualLimits, type ManualLayout, type ManualRecord } from './types.ts';

export const hashManualOwner = (token: string) => createHash('sha256').update(token).digest('hex');

export interface ManualManagerOptions {
  dataDir: string;
  allowPrivate: boolean;
  retentionHours: number;
  limits?: Partial<ManualLimits>;
  /** Free space a new session needs on the volume. */
  minFreeBytes?: number;
  /** Makes room on the volume by pruning finished automatic runs. */
  makeRoom?: () => string[];
  /** Called whenever the number of live sessions changes (the job queue waits while one is live). */
  onLiveChange?: (live: number) => void;
  /** Called when a live session's state changed (the studio's sockets push it). */
  onState?: (record: ManualRecord) => void;
}

export class ManualManager {
  readonly limits: ManualLimits;
  private options: ManualManagerOptions;
  private sessions = new Map<string, ManualSession>();
  private records: ManualRecord[] = [];
  private file: string;
  private fileTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(options: ManualManagerOptions) {
    this.options = options;
    this.limits = { ...MANUAL_LIMITS, ...options.limits };
    this.file = join(options.dataDir, 'manual.json');
    if (existsSync(this.file)) {
      try {
        this.records = (JSON.parse(readFileSync(this.file, 'utf8')).sessions ?? []).map((r: ManualRecord) => ({ ...r, status: r.status === 'live' || r.status === 'opening' ? 'closed' : r.status, ...(r.status === 'live' || r.status === 'opening' ? { closedAt: new Date().toISOString(), closeReason: 'The worker restarted before the session ended.' } : {}), recording: null }));
      } catch {
        /* a corrupt index must not stop the worker */
      }
    }
    // A partial clip from a session that was cut off (the worker restarting, the container dying) is no clip.
    for (const record of this.records) {
      const dir = this.dirOf(record.id);
      if (!existsSync(dir)) continue;
      for (const name of readdirSync(dir)) if (name.startsWith('.clip-')) rmSync(join(dir, name), { force: true });
    }
    this.prune();
    this.persistNow();
    // Background timers never keep the worker (or a test) alive on their own.
    this.sweepTimer = setInterval(() => this.sweep(), 5_000);
    this.sweepTimer.unref?.();
  }

  private dirOf(id: string): string {
    return join(this.options.dataDir, 'manual', id);
  }

  /** Clips and screenshots of a session, by relative file name. */
  filePath(id: string, name: string): string | null {
    const record = this.records.find((r) => r.id === id);
    if (!record || !/^[A-Za-z0-9.-]+$/.test(name)) return null;
    const allowed = [...record.clips.map((c) => c.file), ...record.shots.map((s) => s.file)];
    return allowed.includes(name) ? join(this.dirOf(id), name) : null;
  }

  /** The session a token owns, or undefined (same answer for "unknown" and "not yours"). */
  authenticate(id: string, token: string | undefined): ManualSession | undefined {
    const record = this.records.find((r) => r.id === id);
    const hash = token ? hashManualOwner(token) : '';
    if (!record || !record.ownerHash || hash !== record.ownerHash) return undefined;
    return this.sessions.get(id);
  }

  list(ownerHash?: string): ManualRecord[] {
    return this.records.filter((r) => ownerHash && r.ownerHash === ownerHash).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(id: string, ownerHash: string): ManualRecord | undefined {
    return this.list(ownerHash).find((r) => r.id === id);
  }

  liveCount(): number {
    return [...this.sessions.values()].filter((s) => !s.record.closedAt).length;
  }

  /** Opens a live session for `ownerHash` (the SHA-256 of the owner token). */
  async create(ownerHash: string, rawUrl: string, layout: ManualLayout): Promise<ManualRecord> {
    if (layout !== 'desktop' && layout !== 'mobile') throw new ManualError(400, 'Unknown layout.');
    let target: URL;
    try {
      target = normalizeUrl(String(rawUrl ?? '').trim());
      await assertSafeUrl(target, { allowPrivate: this.options.allowPrivate });
    } catch (err) {
      if (err instanceof UrlGuardError && err.code === 'private') throw new ManualError(400, 'That address is not allowed on this worker.');
      throw new ManualError(400, err instanceof Error ? err.message : String(err));
    }
    if (this.liveCount() >= this.limits.maxSessions) throw new ManualError(503, `All ${this.limits.maxSessions} live manual session${this.limits.maxSessions === 1 ? ' is' : 's are'} in use. Try again in a few minutes.`);
    // Make room: finished automatic runs first, then old manual sessions; refuse if the volume is still short.
    this.options.makeRoom?.();
    this.prune();
    const id = `m-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
    const dir = this.dirOf(id);
    try {
      mkdirSync(dir, { recursive: true });
      assertStorageAvailable(dir, this.options.minFreeBytes ?? 150 * 1024 * 1024);
    } catch (err) {
      rmSync(dir, { force: true });
      throw new ManualError(507, err instanceof Error ? err.message : String(err));
    }
    const record: ManualRecord = {
      id, ownerHash, createdAt: new Date().toISOString(), status: 'opening', layout, entryUrl: target.href, url: target.href, title: '',
      clips: [], shots: [], notes: [], recording: null, lastInputAt: new Date().toISOString(),
    };
    let session: ManualSession | null = null;
    try {
      const options: ManualSessionOptions = { record, dir, allowPrivate: this.options.allowPrivate, limits: this.limits, onChange: () => this.changed(record) };
      session = await ManualSession.open(options);
    } catch (err) {
      rmSync(dir, { recursive: true, force: true });
      throw new ManualError(502, `The site could not be opened: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.sessions.set(id, session);
    this.records.unshift(record);
    this.persistSoon();
    this.options.onLiveChange?.(this.liveCount());
    this.prune();
    return record;
  }

  session(id: string): ManualSession | undefined {
    return this.sessions.get(id);
  }

  /** Closes a live session now; its clips and screenshots stay downloadable. */
  async close(id: string, reason: string): Promise<void> {
    const session = this.sessions.get(id);
    if (!session) return;
    this.sessions.delete(id);
    await session.close(reason);
    this.options.onLiveChange?.(this.liveCount());
    this.persistNow();
  }

  /** Ends every live session (the worker is stopping). */
  async shutdown(): Promise<void> {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    if (this.fileTimer) clearTimeout(this.fileTimer);
    await Promise.all([...this.sessions.keys()].map((id) => this.close(id, 'The worker stopped.')));
  }

  remove(id: string, ownerHash: string): boolean {
    const record = this.get(id, ownerHash);
    if (!record) return false;
    void this.close(id, 'It was deleted.');
    rmSync(this.dirOf(id), { recursive: true, force: true });
    this.records = this.records.filter((r) => r.id !== id);
    this.persistNow();
    return true;
  }

  /** The clock nobody can argue with: idle, too long, or a recording that must stop by itself. */
  private sweep(): void {
    const now = Date.now();
    for (const [id, session] of this.sessions) {
      const record = session.record;
      if (session.recordingOverdue()) void session.stopRecording('limit').catch((err) => record.notes.push({ at: new Date().toISOString(), text: err.message }));
      const idle = session.idleSec();
      const age = (now - Date.parse(record.createdAt)) / 1000;
      if (age > this.limits.maxSessionSec) void this.close(id, `The session reached its ${Math.round(this.limits.maxSessionSec / 60)}-minute limit.`);
      else if (idle > this.limits.idleSec) void this.close(id, `It was left for ${Math.round(this.limits.idleSec / 60)} minutes without input.`);
    }
  }

  private changed(record: ManualRecord): void {
    this.options.onState?.(record);
    this.persistSoon();
  }

  private persistSoon(): void {
    if (this.fileTimer) return;
    this.fileTimer = setTimeout(() => {
      this.fileTimer = null;
      this.persistNow();
    }, 500);
    this.fileTimer.unref?.();
  }

  private persistNow(): void {
    if (this.fileTimer) clearTimeout(this.fileTimer);
    this.fileTimer = null;
    try {
      mkdirSync(join(this.options.dataDir), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify({ sessions: this.records }, null, 1));
      renameSync(tmp, this.file);
    } catch (err) {
      console.error(JSON.stringify({ ts: new Date().toISOString(), event: 'manual.persist.failed', error: err instanceof Error ? err.message : String(err) }));
    }
  }

  /** Deletes finished sessions beyond `maxKept` and older than the retention, so the volume cannot fill up. */
  private prune(): void {
    const now = Date.now();
    const finished = this.records.filter((r) => r.status === 'closed' && !this.sessions.has(r.id)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const remove = new Set<string>();
    for (const record of finished) if ((now - Date.parse(record.createdAt)) / 3_600_000 > this.options.retentionHours) remove.add(record.id);
    for (const record of finished.slice(this.limits.maxKept)) remove.add(record.id);
    for (const id of remove) {
      rmSync(this.dirOf(id), { recursive: true, force: true });
    }
    if (remove.size) this.records = this.records.filter((r) => !remove.has(r.id));
  }
}
