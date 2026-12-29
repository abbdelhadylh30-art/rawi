import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CaptureInput, Job, JobStatus } from './types.ts';

/** Keeps jobs in memory and mirrors them to jobs.json so history survives restarts. */
export class JobStore {
  private jobs = new Map<string, Job>();
  private file: string;

  constructor(dataDir: string) {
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

  create(input: CaptureInput): Job {
    const now = new Date().toISOString();
    const id = `${now.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-${Math.random().toString(36).slice(2, 6)}`;
    const job: Job = { id, input, status: 'queued', stage: 'queued', message: 'Queued', progress: 0, createdAt: now, updatedAt: now };
    this.jobs.set(id, job);
    this.persist();
    return job;
  }

  update(id: string, patch: Partial<Omit<Job, 'id' | 'input' | 'createdAt'>>): Job {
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
}
