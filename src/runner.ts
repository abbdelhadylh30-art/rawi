import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { captureSite, DEFAULT_CREATIVE, loadManifest, normalizeInput, readSite, rerender, writeScriptFor, UrlGuardError } from './capture.ts';
import { applyJudgement, type JudgeScores } from './creative/evaluate.ts';
import { refreshDuration, writeScriptFromBrief, regenerateHooks } from './creative/scriptwriter.ts';
import type { JobStore } from './store.ts';
import type { CaptureInput, CreativeOptions, Job, NarrationLang, Plan, Script } from './types.ts';

const num2 = (n: number) => Math.round(n * 100) / 100;
/** Deterministic, configured prices; unknown prices stay 0 so an estimate is never invented. */
function estimateCostUsd(metrics: NonNullable<import('./types.ts').RunManifest['metrics']>, env: NodeJS.ProcessEnv = process.env): number {
  let usd = 0;
  const per1k = Number(env.RAWI_LLM_USD_PER_1K_TOKENS ?? 0);
  usd += ((metrics.llmTokens ?? 0) / 1000) * per1k;
  if (metrics.narrationProvider === 'azure') usd += ((metrics.narrationChars ?? 0) / 1_000_000) * 15;
  if (metrics.narrationProvider === 'elevenlabs') usd += ((metrics.narrationChars ?? 0) / 1000) * 0.08;
  usd += ((metrics.captureMs ?? 0) / 3_600_000) * Number(env.RAWI_COMPUTE_USD_PER_HOUR ?? 0);
  return num2(usd);
}

type Listener = (job: Job) => void;

export interface RunnerOptions {
  /** Finished runs kept on disk; older ones are deleted. */
  maxRuns?: number;
  /** Runs older than this are deleted regardless of count. */
  retentionHours?: number;
  /** A job that runs longer than this is stopped and marked failed. */
  jobTimeoutMs?: number;
}

/**
 * A tiny in-process queue: one capture at a time, so videos stay smooth.
 * Directed runs have two steps: the job stops at `planned` until the user approves scenes.
 */
export class JobRunner {
  private active: Promise<void> | null = null;
  private listeners = new Map<string, Set<Listener>>();
  private store: JobStore;
  private dataDir: string;
  private options: Required<RunnerOptions>;
  private current: AbortController | null = null;

  constructor(store: JobStore, dataDir: string, options: RunnerOptions = {}) {
    this.store = store;
    this.dataDir = dataDir;
    this.options = { maxRuns: options.maxRuns ?? 40, retentionHours: options.retentionHours ?? 72, jobTimeoutMs: options.jobTimeoutMs ?? 20 * 60_000 };
  }

  /** Called once at boot: fail jobs interrupted by a restart and trim old runs. */
  recover(): { interrupted: number; pruned: string[] } {
    const interrupted = this.store.recoverInterrupted();
    const pruned = this.store.prune({ maxRuns: this.options.maxRuns, maxAgeHours: this.options.retentionHours, runDirOf: (id) => this.runDir(id) });
    return { interrupted, pruned };
  }

  runDir(jobId: string): string {
    return join(this.dataDir, 'runs', jobId);
  }

  submit(rawInput: Partial<CaptureInput>, ownerHash?: string): Job {
    const job = this.store.create(normalizeInput(rawInput), ownerHash);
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

  /** Approves a plan (optionally a subset of scenes and an edited script) and starts recording. */
  approve(id: string, sceneIds?: string[], script?: Script): Job {
    const job = this.store.get(id);
    if (!job) throw new Error('Unknown capture.');
    if (job.status !== 'planned') throw new Error('Only planned captures can be approved.');
    const all = job.plan?.scenes.map((s) => s.id) ?? [];
    const chosen = (sceneIds?.length ? sceneIds : all).filter((s) => all.includes(s));
    if (!chosen.length) throw new Error('Choose at least one scene to record.');
    const lang = job.input.narration === 'ar' ? 'ar' : 'en';
    let edited = job.script;
    if (script) edited = sanitiseScript(script, job.script, job.plan as Plan, chosen);
    else if (edited) edited = refreshDuration({ ...edited, scenes: edited.scenes.filter((s) => chosen.includes(s.id)) }, job.plan as Plan, lang);
    const updated = this.store.setStatus(id, 'queued', { stage: 'queued', message: 'Queued for recording', progress: 0, input: { ...job.input, sceneIds: chosen }, script: edited, manifest: undefined });
    this.emit(updated);
    queueMicrotask(() => this.pump());
    return updated;
  }

  /** Rewrites the script of a planned job with new creative direction. No re-reading of the site. */
  async rewriteScript(id: string, patch: Partial<CreativeOptions> & { language?: NarrationLang; hooksOnly?: boolean }): Promise<Job> {
    const job = this.store.get(id);
    if (!job?.plan || !job.script) throw new Error('Only planned captures with a script can be rewritten.');
    const language = patch.language === 'ar' ? 'ar' : patch.language === 'en' ? 'en' : (job.input.narration === 'ar' ? 'ar' : 'en');
    if (language === 'en' && job.input.narration === 'none') throw new Error('Turn narration on before writing a script.');
    const options: CreativeOptions = normalizeInput({ creative: { ...DEFAULT_CREATIVE, ...job.input.creative, ...Object.fromEntries(Object.entries(patch).filter(([k]) => ['mode', 'duration', 'platform', 'audience', 'tone', 'captionStyle'].includes(k))) } }).creative ?? DEFAULT_CREATIVE;
    const previous = job.script;
    const next = patch.hooksOnly
      ? { ...previous, hooks: await regenerateHooks(previous, language), selectedHook: 0 }
      : await writeScriptFromBrief({ brief: previous.brief, plan: job.plan, options, language });
    const updated = this.store.update(id, { script: { ...next, hooks: next.hooks.slice(0, 3) }, input: { ...job.input, creative: options, narration: language } });
    this.emit(updated);
    return updated;
  }

  /** Re-edits a finished capture, e.g. with narration in the other language or an edited script. */
  render(id: string, options: { narration?: 'none' | 'en' | 'ar'; voice?: string; script?: Script }): Job {
    const job = this.store.get(id);
    if (!job?.manifest) throw new Error('Only finished captures can be re-edited.');
    const script = options.script && job.manifest.script ? sanitiseScript(options.script, job.manifest.script, job.manifest.plan as Plan) : options.script ?? undefined;
    const updated = this.store.setStatus(id, 'queued', { stage: 'queued', message: 'Queued for editing', progress: 0, rerender: { narration: options.narration ?? job.manifest.narration, voice: options.voice, script } });
    this.emit(updated);
    queueMicrotask(() => this.pump());
    return updated;
  }

  cancel(id: string): Job | undefined {
    const job = this.store.get(id);
    if (!job) return job;
    if (job.status === 'queued') {
      const cancelled = this.store.setStatus(id, 'cancelled', { stage: 'cancelled', message: 'Cancelled' });
      this.emit(cancelled);
      return cancelled;
    }
    if (job.status === 'running' && this.current) {
      this.current.abort(new Error('Cancelled by the user.'));
      const cancelled = this.store.setStatus(id, 'cancelled', { stage: 'cancelled', message: 'Cancelling…' });
      this.emit(cancelled);
      return cancelled;
    }
    return job;
  }

  remove(id: string): boolean {
    const job = this.store.get(id);
    if (job && (job.status === 'running' || job.status === 'queued')) throw new Error('Cannot delete a capture while it is running or queued.');
    rmSync(this.runDir(id), { recursive: true, force: true });
    return this.store.remove(id);
  }

  /** Queues a failed job again, remembering the attempt count. */
  retry(id: string): Job {
    const job = this.store.get(id);
    if (!job) throw new Error('Unknown capture.');
    if (job.status !== 'failed' && job.status !== 'cancelled') throw new Error('Only failed or cancelled captures can be retried.');
    if ((job.retries ?? 0) >= 3) throw new Error('This capture has already been retried three times. Start a new one instead.');
    const updated = this.store.setStatus(id, 'queued', { stage: 'queued', message: 'Queued for another attempt', progress: 0, error: undefined, manifest: undefined, retries: (job.retries ?? 0) + 1, rerender: undefined });
    this.emit(updated);
    queueMicrotask(() => this.pump());
    return updated;
  }

  /** Records a human or model judgement of the creative quality of a finished capture. */
  judge(id: string, scores: JudgeScores, source: 'human' | 'model'): Job | undefined {
    const job = this.store.get(id);
    if (!job?.manifest) return undefined;
    const devices = Object.values(job.manifest.devices);
    for (const device of devices) if (device.evaluation) device.evaluation = applyJudgement(device.evaluation, scores, source);
    const updated = this.store.update(id, { manifest: job.manifest });
    this.emit(updated);
    return updated;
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
      this.current = null;
      this.store.prune({ maxRuns: this.options.maxRuns, maxAgeHours: this.options.retentionHours, runDirOf: (id) => this.runDir(id) });
      this.pump();
    });
  }

  private async run(id: string): Promise<void> {
    let job = this.store.setStatus(id, 'running', { stage: 'start', message: 'Starting the browser…', progress: 0 });
    this.emit(job);
    const controller = new AbortController();
    this.current = controller;
    const timer = setTimeout(() => controller.abort(new Error('timeout')), this.options.jobTimeoutMs);
    const report = (event: { stage: string; message: string; progress: number }) => {
      job = this.store.update(id, { stage: event.stage, message: event.message, progress: event.progress });
      this.emit(job);
    };
    try {
      const rerenderOptions = job.rerender;
      const started = Date.now();
      if (rerenderOptions) {
        const manifest = await rerender(loadManifest(this.runDir(id)), rerenderOptions, { outDir: this.runDir(id), onProgress: report, signal: controller.signal, rerender: rerenderOptions });
        manifest.metrics = { ...manifest.metrics, estimatedCostUsd: estimateCostUsd(manifest.metrics ?? {}, process.env) };
        job = this.store.setStatus(id, 'completed', { stage: 'done', message: 'Done', progress: 1, manifest, rerender: undefined });
      } else {
        const planOnly = job.input.mode === 'directed' && !job.input.autoApprove && !job.input.sceneIds;
        if (planOnly) {
          const { chromium } = await import('playwright');
          const { normalizeUrl } = await import('./guard.ts');
          const entry = normalizeUrl(job.input.url);
          const browser = await chromium.launch();
          try {
            const site = await readSite(browser, entry, job.input, report);
            if (!site.plan) throw new Error('The director could not read this site.');
            report({ stage: 'script', message: 'Writing the script…', progress: 0.05 });
            const script = await writeScriptFor(site, job.input, entry.href);
            job = this.store.setStatus(id, 'planned', { stage: 'planned', message: 'Plan ready for review', progress: 0.05, plan: site.plan, script });
          } finally {
            await browser.close();
          }
        } else {
          const manifest = await captureSite(job.input, { outDir: this.runDir(id), onProgress: report, plan: job.plan, script: job.script, signal: controller.signal });
          manifest.metrics = { ...manifest.metrics, estimatedCostUsd: estimateCostUsd(manifest.metrics ?? {}, process.env) };
          console.log(JSON.stringify({ ts: new Date().toISOString(), event: 'job.completed', jobId: id, seconds: Math.round((Date.now() - started) / 1000), costUsd: manifest.metrics?.estimatedCostUsd, narration: manifest.metrics?.narrationProvider }));
          job = this.store.setStatus(id, 'completed', { stage: 'done', message: 'Done', progress: 1, manifest });
        }
      }
    } catch (err) {
      const timedOut = controller.signal.aborted && (controller.signal.reason as Error)?.message === 'timeout';
      const cancelled = (controller.signal.reason as Error)?.message === 'Cancelled by the user.';
      const message = timedOut
        ? `This capture took longer than ${Math.round(this.options.jobTimeoutMs / 60_000)} minutes and was stopped. Try fewer scenes or a smaller site.`
        : cancelled ? 'Cancelled.' : err instanceof UrlGuardError ? err.message : err instanceof Error ? err.message : String(err);
      job = this.store.setStatus(id, cancelled ? 'cancelled' : 'failed', { stage: 'failed', message, error: message });
    } finally {
      clearTimeout(timer);
    }
    this.emit(job);
  }
}

/** Accepts a user-edited script but keeps ids, the brief and sizes sane; flags edited lines that leave the evidence. */
export function sanitiseScript(incoming: Script, reference: Script | undefined, plan: Plan, allowedIds?: string[]): Script {
  const brief = reference?.brief ?? incoming.brief;
  const valid = new Set(plan.scenes.map((s) => s.id));
  const clip = (s: unknown, n: number) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, n) : '');
  const scenes = (Array.isArray(incoming.scenes) ? incoming.scenes : [])
    .filter((s) => s && valid.has(s.id) && (!allowedIds || allowedIds.includes(s.id)))
    .map((s) => ({ id: s.id, visual: clip(s.visual, 200), narration: { en: clip(s.narration?.en, 400), ar: clip(s.narration?.ar, 400) }, onScreenText: clip(s.onScreenText, 42), opening: Boolean(s.opening) }));
  const hooks = (Array.isArray(incoming.hooks) ? incoming.hooks : []).slice(0, 5).map((h, i) => ({ id: `h${i + 1}`, angle: clip(h.angle, 40) || 'hook', narration: { en: clip(h.narration?.en, 300), ar: clip(h.narration?.ar, 300) } }));
  const warnings = (Array.isArray(incoming.warnings) ? incoming.warnings : []).map((w) => clip(w, 300)).slice(0, 20);
  return {
    version: 1,
    mode: incoming.mode === 'viral' || incoming.mode === 'story' ? incoming.mode : 'professional',
    duration: [15, 30, 45, 60, 90].includes(Number(incoming.duration)) ? incoming.duration : reference?.duration ?? 45,
    platform: incoming.platform ?? reference?.platform ?? 'web',
    brief,
    hooks: hooks.length ? hooks : reference?.hooks ?? [],
    selectedHook: Number.isInteger(incoming.selectedHook) && incoming.selectedHook >= 0 && incoming.selectedHook < (hooks.length || 1) ? incoming.selectedHook : 0,
    scenes: scenes.length ? scenes : reference?.scenes ?? [],
    cta: { en: clip(incoming.cta?.en, 200), ar: clip(incoming.cta?.ar, 200) },
    title: clip(incoming.title, 95) || reference?.title || '',
    description: clip(incoming.description, 300) || reference?.description || '',
    captionCopy: clip(incoming.captionCopy, 300) || reference?.captionCopy || '',
    hashtags: (Array.isArray(incoming.hashtags) ? incoming.hashtags : []).map((h) => clip(h, 30)).filter((h) => /^#[\p{L}\p{N}_]+$/u.test(h)).slice(0, 8),
    estimatedDurationSec: reference?.estimatedDurationSec ?? 0,
    generator: reference?.generator ?? 'rules',
    warnings,
  };
}
