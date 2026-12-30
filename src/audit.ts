/**
 * Audit events: one JSON line per security-relevant action, appended to
 * `audit.jsonl` and echoed to stdout as structured logs. Secrets never appear:
 * owner tokens and addresses are reduced to short prefixes.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';

export type AuditEvent =
  | { event: 'job.created'; jobId: string }
  | { event: 'job.approved'; jobId: string; scenes?: number }
  | { event: 'job.rewritten'; jobId: string }
  | { event: 'job.renderQueued'; jobId: string }
  | { event: 'job.retried'; jobId: string; attempt: number }
  | { event: 'job.cancelled'; jobId: string }
  | { event: 'job.deleted'; jobId: string }
  | { event: 'media.signed'; jobId: string; paths: number; ttlSec: number }
  | { event: 'manual.created'; sessionId: string; layout: string }
  | { event: 'manual.busy' }
  | { event: 'manual.joined'; sessionId: string }
  | { event: 'manual.recording'; sessionId: string }
  | { event: 'manual.clip'; sessionId: string; durationSec: number; droppedFrames: number }
  | { event: 'manual.screenshot'; sessionId: string; fullPage: boolean }
  | { event: 'manual.deleted'; sessionId: string }
  | { event: 'access.denied'; path: string; reason: 'no-token' | 'wrong-owner' | 'bad-signature' | 'expired' | 'origin' }
  | { event: 'rate.limited'; scope: 'ip' | 'owner' | 'socket' }
  | { event: 'jobs.quarantined'; count: number }
  | { event: 'job.analyzed'; jobId: string; segments: number; reused?: boolean }
  | { event: 'job.directed'; jobId: string; director: 'ai' | 'rules'; scenes: number; note: string }
  | { event: 'approval.overridden'; jobId: string; blockers: number }
  | { event: 'release.overridden'; jobId: string; blockers: number };

/** Short, non-reversible prefixes so logs stay useful without holding secrets. */
export const ownerFingerprint = (token: string) => createHash('sha256').update(token).digest('hex').slice(0, 8);
export const ipFingerprint = (ip: string) => createHash('sha256').update(ip).digest('hex').slice(0, 8);

export class AuditLog {
  private file: string;

  constructor(dataDir: string) {
    this.file = join(dataDir, 'audit.jsonl');
    mkdirSync(dirname(this.file), { recursive: true });
  }

  write(event: AuditEvent, ctx: { ownerToken?: string; ip?: string; hop?: string; proxy?: string; claimed?: string; via?: string } = {}): void {
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      ...event,
      ...(ctx.ownerToken ? { owner: ownerFingerprint(ctx.ownerToken) } : {}),
      ...(ctx.ip ? { ip: ipFingerprint(ctx.ip) } : {}),
      ...(ctx.hop ? { hop: ipFingerprint(ctx.hop) } : {}),
      ...(ctx.proxy ? { proxy: ctx.proxy } : {}),
      ...(ctx.claimed ? { claimed: ipFingerprint(ctx.claimed) } : {}),
      ...(ctx.via ? { via: ctx.via } : {}),
    });
    try {
      appendFileSync(this.file, line + '\n');
    } catch {
      /* auditing must never break the request */
    }
    console.log(`[audit] ${line}`);
  }
}
