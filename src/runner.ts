import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { captureSite, loadManifest, normalizeInput, rerender, UrlGuardError } from './capture.ts';
import type { JobStore } from './store.ts';
import type { CaptureInput, Job } from './types.ts';

type Listener = (job: Job) => void;

/**
 * A tiny in-process queue: one capture at a time, so videos stay smooth.
 * Directed runs have two steps: the job stops at `planned` until the user approves scenes.
 */
export class JobRunner {
  private active: Promise<void> | null = null;
  private listeners = new Map<string, Set<Listener>>();
  private store: JobStore;
  private dataDir: string;

  constructor(store: JobStore, dataDir: string) {
    this.store = store;
    this.dataDir = dataDir;
  }

  runDir(jobId: string): string {
    return join(this.dataDir, 'runs', jobId);
  }

  submit(rawInput: Partial<CaptureInput>): Job {
    const job = this.store.create(normalizeInput(rawInput));
    this.emit(job);
    queueMicrotask(() => this.pump());
    return job;
  }

  subscribe(id: string, listener: Listener): () => void {
    const set = this.listeners.get(id) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(id, set);
    return () => {
      set.delete(listener);
    };
  }

  /** Approves a plan (optionally a subset of scenes) and starts recording. */
  approve(id: string, sceneIds?: string[]): Job {
    const job = this.store.get(id);
    if (!job) throw new Error('Unknown capture.');
    if (job.status !== 'planned') throw new Error('Only planned captures can be approved.');
    const all = job.plan?.scenes.map((s) => s.id) ?? [];
    const chosen = (sceneIds?.length ? sceneIds : all).filter((s) => all.includes(s));
    if (!chosen.length) throw new Error('Choose at least one scene to record.');
    const updated = this.store.setStatus(id, 'queued', { stage: 'queued', message: 'Queued for recording', progress: 0, input: { ...job.input, sceneIds: chosen } });
    this.emit(updated);
    queueMicrotask(() => this.pump());
    return updated;
  }

  /** Re-edits a finished capture, e.g. with narration in the other language. */
  render(id: string, options: { narration?: 'none' | 'en' | 'ar'; voice?: string }): Job {
    const job = this.store.get(id);
    if (!job?.manifest) throw new Error('Only finished captures can be re-edited.');
    const updated = this.store.setStatus(id, 'queued', { stage: 'queued', message: 'Queued for editing', progress: 0, rerender: { narration: options.narration ?? job.manifest.narration, voice: options.voice } });
    this.emit(updated);
    queueMicrotask(() => this.pump());
    return updated;
  }

  cancel(id: string): Job | undefined {
    const job = this.store.get(id);
    if (!job || job.status !== 'queued') return job;
    const cancelled = this.store.setStatus(id, 'cancelled', { stage: 'cancelled', message: 'Cancelled' });
    this.emit(cancelled);
    return cancelled;
  }

  remove(id: string): boolean {
    const job = this.store.get(id);
    if (job && job.status === 'running') throw new Error('Cannot delete a capture while it is running.');
    rmSync(this.runDir(id), { recursive: true, force: true });
    return this.store.remove(id);
  }

  private emit(job: Job): void {
    for (const listener of this.listeners.get(job.id) ?? []) listener(job);
  }

  private pump(): void {
    if (this.active) return;
    const next = this.store.list().find((j) => j.status === 'queued');
    if (!next) return;
    this.active = this.run(next.id).finally(() => {
      this.active = null;
      this.pump();
    });
  }

  private async run(id: string): Promise<void> {
    let job = this.store.setStatus(id, 'running', { stage: 'start', message: 'Starting the browser…', progress: 0 });
    this.emit(job);
    const report = (event: { stage: string; message: string; progress: number }) => {
      job = this.store.update(id, { stage: event.stage, message: event.message, progress: event.progress });
      this.emit(job);
    };
    try {
      const rerenderOptions = job.rerender;
      if (rerenderOptions) {
        const manifest = await rerender(loadManifest(this.runDir(id)), rerenderOptions, { outDir: this.runDir(id), onProgress: report });
        job = this.store.setStatus(id, 'completed', { stage: 'done', message: 'Done', progress: 1, manifest, rerender: undefined });
      } else {
        const planOnly = job.input.mode === 'directed' && !job.input.autoApprove && !job.input.sceneIds;
        if (planOnly) {
          const { chromium } = await import('playwright');
          const { normalizeUrl } = await import('./guard.ts');
          const { readSite } = await import('./capture.ts');
          const entry = normalizeUrl(job.input.url);
          const browser = await chromium.launch();
          try {
            const site = await readSite(browser, entry, job.input, report);
            if (!site.plan) throw new Error('The director could not read this site.');
            job = this.store.setStatus(id, 'planned', { stage: 'planned', message: 'Plan ready for review', progress: 0.05, plan: site.plan });
          } finally {
            await browser.close();
          }
        } else {
          const manifest = await captureSite(job.input, { outDir: this.runDir(id), onProgress: report, plan: job.plan });
          job = this.store.setStatus(id, 'completed', { stage: 'done', message: 'Done', progress: 1, manifest });
        }
      }
    } catch (err) {
      const message = err instanceof UrlGuardError ? err.message : err instanceof Error ? err.message : String(err);
      job = this.store.setStatus(id, 'failed', { stage: 'failed', message, error: message });
    }
    this.emit(job);
  }
}
