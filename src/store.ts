import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CaptureInput, Job, JobStatus } from './types.ts';

/** Keeps jobs in memory and mirrors them to jobs.json so history survives restarts. */
export class JobStore {
  private jobs = new Map<string, Job>();
  private file: string;
  private dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.file = join(dataDir, 'jobs.json');
    if (existsSync(this.file)) {
      try {
        const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
        for (const job of parsed.jobs ?? []) this.jobs.set(job.id, job);
      } catch {
        /* a corrupt history file should not stop the app */
      }
    }
  }

  private persist(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ jobs: this.list() }, null, 1));
    renameSync(tmp, this.file);
  }

  list(): Job[] {
    return Array.from(this.jobs.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  create(input: CaptureInput, ownerHash?: string): Job {
    const now = new Date().toISOString();
    const id = `${now.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-${Math.random().toString(36).slice(2, 10)}`;
    const job: Job = { id, input, status: 'queued', stage: 'queued', message: 'Queued', progress: 0, createdAt: now, updatedAt: now, ...(ownerHash ? { ownerHash } : {}) };
    this.jobs.set(id, job);
    this.persist();
    return job;
  }

  update(id: string, patch: Partial<Omit<Job, 'id' | 'createdAt'>>): Job {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`Unknown job ${id}`);
    Object.assign(job, patch, { updatedAt: new Date().toISOString() });
    this.persist();
    return job;
  }

  setStatus(id: string, status: JobStatus, patch: Partial<Job> = {}): Job {
    return this.update(id, { ...patch, status });
  }

  remove(id: string): boolean {
    const deleted = this.jobs.delete(id);
    if (deleted) this.persist();
    return deleted;
  }

  /** Owner-less jobs from before ownership existed are orphaned: nobody may list, read or delete them. */
  quarantineLegacy(): number {
    let count = 0;
    for (const job of this.list()) {
      if (job.ownerHash) continue;
      this.update(job.id, { ownerHash: createHash('sha256').update(randomBytes(32)).digest('hex') });
      count++;
    }
    return count;
  }

  /** Jobs that were mid-flight when the process stopped can never finish: fail them with an explanation instead of spinning forever. */
  recoverInterrupted(): number {
    let count = 0;
    for (const job of this.list()) {
      if (job.status !== 'running') continue;
      this.setStatus(job.id, 'failed', { stage: 'failed', message: 'The worker restarted before this capture finished. Run it again to get a fresh video.', error: 'The worker restarted before this capture finished. Run it again to get a fresh video.' });
      count++;
    }
    return count;
  }

  /** Deletes the oldest finished runs beyond `maxRuns` and older than `maxAgeHours`, so the data volume cannot fill up. */
  prune(options: { maxRuns: number; maxAgeHours: number; runDirOf: (id: string) => string; now?: Date }): string[] {
    const now = (options.now ?? new Date()).getTime();
    const finished = this.list().filter((j) => ['completed', 'failed', 'cancelled'].includes(j.status));
    const remove = new Set<string>();
    for (const job of finished) {
      const ageHours = (now - new Date(job.createdAt).getTime()) / 3_600_000;
      if (ageHours > options.maxAgeHours) remove.add(job.id);
    }
    const remaining = finished.filter((j) => !remove.has(j.id));
    for (const job of remaining.slice(Math.max(0, options.maxRuns))) remove.add(job.id);
    for (const id of remove) {
      rmSync(options.runDirOf(id), { recursive: true, force: true });
      this.jobs.delete(id);
    }
    if (remove.size) this.persist();
    return Array.from(remove);
  }
}
