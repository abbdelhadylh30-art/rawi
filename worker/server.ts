/**
 * Rawi worker: the capture engine exposed as a small HTTP API for the hosted studio.
 * Runs in a Docker container (Playwright + Chromium + FFmpeg) on Railway or any host.
 *
 *   POST /api/jobs              submit a capture  { url, devices, mode, narration, ... }
 *   GET  /api/jobs              job list
 *   GET  /api/jobs/:id          job status + manifest
 *   GET  /api/jobs/:id/events   live progress (SSE)
 *   GET  /api/jobs/:id/media/*  screenshots, videos, manifest
 *   DELETE /api/jobs/:id        delete a run
 *   GET  /healthz               health check
 *
 * Configure with env vars:
 *   RAWI_DATA_DIR          where runs and jobs.json live (mount a volume here)
 *   RAWI_MAX_JOBS_PER_HOUR  per-IP submission cap (default 12)
 *   PORT                   listen port (Railway sets this)
 */
import { mkdirSync } from 'node:fs';
import { createApp } from '../src/server.ts';

const dataDir = process.env.RAWI_DATA_DIR ?? 'data';
mkdirSync(dataDir, { recursive: true });

const app = createApp({
  dataDir,
  host: process.env.HOST ?? '0.0.0.0',
  port: process.env.PORT ? Number(process.env.PORT) : 3000,
  expose: true,
  cors: true,
  maxJobsPerHour: Number(process.env.RAWI_MAX_JOBS_PER_HOUR ?? 12),
});

const url = await app.listen();
console.log(`Rawi worker → ${url}  (data in ${dataDir})`);
