/**
 * Quality evaluation. Technical dimensions are measured from the rendered file
 * with ffprobe/ffmpeg. Writing dimensions can be judged by a language model from
 * the script text, or by a person; until at least one of them has judged, the
 * card is marked "technical only" and no overall score is produced, so a clean
 * render can never pass as a creatively successful video.
 */
import { spawn } from 'node:child_process';
import { openSync, readSync, closeSync, statSync } from 'node:fs';
import type { Evaluation, QualityDimension, RunManifest, Script } from '../types.ts';
import { chatJson, type LlmConfig } from './llm.ts';
import { durationTolerance } from '../timeline.ts';

export const DIMENSIONS: Array<{ key: QualityDimension['key']; label: string; weight: number }> = [
  { key: 'technical', label: 'Technical correctness', weight: 0.2 },
  { key: 'script', label: 'Scriptwriting and clarity', weight: 0.15 },
  { key: 'hook', label: 'Hook effectiveness', weight: 0.15 },
  { key: 'delivery', label: 'Narration and delivery', weight: 0.15 },
  { key: 'visual', label: 'Visual storytelling and editing', weight: 0.15 },
  { key: 'pacing', label: 'Pacing and engagement', weight: 0.1 },
  { key: 'accuracy', label: 'Accuracy and credibility', weight: 0.1 },
];

function run(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (out += d.toString()));
    child.on('error', (err) => reject(new Error(`${command} could not start: ${err.message}`)));
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`${command} exited with ${code}`))));
  });
}

async function ffprobeJson(file: string): Promise<{ streams: Array<Record<string, unknown>>; format: Record<string, unknown> }> {
  const out = await run('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]);
  return JSON.parse(out) as { streams: Array<Record<string, unknown>>; format: Record<string, unknown> };
}

function hasFastStart(file: string): boolean {
  try {
    const size = statSync(file).size;
    const fd = openSync(file, 'r');
    const buf = Buffer.alloc(Math.min(size, 1 << 20));
    readSync(fd, buf, 0, buf.length, 0);
    closeSync(fd);
    const moov = buf.indexOf('moov');
    const mdat = buf.indexOf('mdat');
    return moov >= 0 && (mdat < 0 || moov < mdat);
  } catch {
    return false;
  }
}

async function measureLoudness(file: string): Promise<{ integrated: number | null; truePeak: number | null }> {
  try {
    const out = await run('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json', '-f', 'null', '-']);
    const start = out.indexOf('{', Math.max(0, out.indexOf('input_i') - 40));
    const end = out.indexOf('}', start);
    if (start < 0 || end < 0) return { integrated: null, truePeak: null };
    const parsed = JSON.parse(out.slice(start, end + 1)) as Record<string, string>;
    return { integrated: Number(parsed.input_i), truePeak: Number(parsed.input_tp) };
  } catch {
    return { integrated: null, truePeak: null };
  }
}

async function countEvents(file: string, vf: string, marker: RegExp): Promise<{ count: number; totalSec: number }> {
  try {
    const out = await run('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-an', '-vf', vf, '-f', 'null', '-']);
    const starts = out.match(new RegExp(marker.source, 'g')) ?? [];
    const durations = Array.from(out.matchAll(/black_duration:([\d.]+)|freeze_duration:([\d.]+)/g)).map((m) => Number(m[1] ?? m[2]));
    return { count: starts.length, totalSec: durations.reduce((a, b) => a + b, 0) };
  } catch {
    return { count: 0, totalSec: 0 };
  }
}

export interface EvaluateOptions {
  /** Expected frame size, from the device profile. */
  width: number;
  height: number;
  /** Whether the video is supposed to carry narration. */
  narrationExpected: boolean;
  script?: Script;
  llm?: LlmConfig | null;
  /** The requested export length; when given, a blocking check measures the cut against it. */
  targetSec?: number;
}

/** Blocking checks gate approval of the export; the rest only warn. */
export const BLOCKING_CHECKS = new Set(['resolution', 'audio', 'black', 'faststart', 'duration', 'target']);

/** Measures the rendered file and scores the technical dimension. */
export async function evaluateTechnical(file: string, opts: Pick<EvaluateOptions, 'width' | 'height' | 'narrationExpected' | 'script' | 'targetSec'>): Promise<Evaluation> {
  const checks: Evaluation['checks'] = [];
  const probe = await ffprobeJson(file);
  const video = probe.streams.find((s) => s.codec_type === 'video') ?? {};
  const audio = probe.streams.find((s) => s.codec_type === 'audio');
  const fpsRaw = String(video.r_frame_rate ?? '0/1').split('/');
  const fps = Number(fpsRaw[0]) / (Number(fpsRaw[1]) || 1);
  const videoDurationSec = Number(video.duration ?? probe.format.duration ?? 0);
  const audioDurationSec = audio ? Number(audio.duration ?? videoDurationSec) : 0;
  const hasAudio = Boolean(audio);
  const loudness = hasAudio ? await measureLoudness(file) : { integrated: null, truePeak: null };
  const black = await countEvents(file, 'blackdetect=d=0.5:pix_th=0.03', /black_start:/g);
  const freeze = await countEvents(file, 'freezedetect=n=0.001:d=2.0', /freeze_start:/g);
  const fastStart = hasFastStart(file);
  const sceneCount = opts.script?.scenes.length ?? 0;
  const narrationScenes = opts.script?.scenes.length ?? 0;
  const check = (id: string, label: string, passed: boolean, detail: string) => checks.push({ id, label, passed, detail, blocking: BLOCKING_CHECKS.has(id) });

  let score = 10;
  check('resolution', 'Frame size', Number(video.width) === opts.width && Number(video.height) === opts.height, `${video.width}×${video.height}, expected ${opts.width}×${opts.height}`);
  if (Number(video.width) !== opts.width || Number(video.height) !== opts.height) score -= 3;
  check('fps', 'Frame rate', fps >= 24 && fps <= 31, `${fps.toFixed(2)} fps`);
  if (fps < 24 || fps > 31) score -= 1;
  check('audio', 'Narration track', !opts.narrationExpected || hasAudio, hasAudio ? `audio present, ${audioDurationSec.toFixed(1)}s` : 'no audio stream');
  if (opts.narrationExpected && !hasAudio) score -= 3;
  if (hasAudio && loudness.integrated !== null && !Number.isNaN(loudness.integrated)) {
    const ok = loudness.integrated >= -20 && loudness.integrated <= -12;
    check('loudness', 'Loudness', ok, `${loudness.integrated.toFixed(1)} LUFS integrated, true peak ${loudness.truePeak?.toFixed(1)} dBTP`);
    if (!ok) score -= 1.5;
    if (loudness.truePeak !== null && loudness.truePeak > -1) score -= 0.5;
  }
  check('black', 'No black gaps', black.count === 0, black.count ? `${black.count} black segment(s), ${black.totalSec.toFixed(1)}s` : 'none detected');
  if (black.count) score -= 2;
  const freezeRatio = videoDurationSec ? freeze.totalSec / videoDurationSec : 0;
  check('freeze', 'Motion', freezeRatio <= 0.2, `${(freezeRatio * 100).toFixed(0)}% frozen frames`);
  if (freezeRatio > 0.2) score -= 1;
  if (freezeRatio > 0.4) score -= 1;
  check('faststart', 'Web playback ready', fastStart, fastStart ? 'moov atom before media data' : 'media data before moov atom');
  if (!fastStart) score -= 1;
  check('duration', 'Duration', videoDurationSec >= 5, `${videoDurationSec.toFixed(1)}s`);
  if (videoDurationSec < 5) score -= 3;
  if (opts.targetSec) {
    const tolerance = durationTolerance(opts.targetSec);
    const within = Math.abs(videoDurationSec - opts.targetSec) <= tolerance;
    check('target', 'Target length', within, `${videoDurationSec.toFixed(1)}s for a ${opts.targetSec}s target (±${tolerance.toFixed(1)}s)`);
    if (!within) score -= 2;
  }

  const technical: QualityDimension = { key: 'technical', label: 'Technical correctness', weight: 0.2, score: Math.max(0, Math.round(score * 10) / 10), source: 'measured', notes: checks.filter((c) => !c.passed).map((c) => c.label) };
  const pending = DIMENSIONS.filter((d) => d.key !== 'technical').map<QualityDimension>((d) => ({ key: d.key, label: d.label, weight: d.weight, score: null, source: 'pending', notes: [] }));
  return {
    version: 1,
    dimensions: [technical, ...pending],
    score: null,
    technicalOnly: true,
    measurements: {
      width: Number(video.width), height: Number(video.height), fps: Math.round(fps * 100) / 100,
      durationSec: Math.round(videoDurationSec * 100) / 100, videoDurationSec: Math.round(videoDurationSec * 100) / 100,
      audioDurationSec: Math.round(audioDurationSec * 100) / 100, hasAudio,
      integratedLoudnessLufs: loudness.integrated === null || Number.isNaN(loudness.integrated) ? null : Math.round(loudness.integrated * 10) / 10,
      truePeakDb: loudness.truePeak === null || Number.isNaN(loudness.truePeak) ? null : Math.round(loudness.truePeak * 10) / 10,
      blackSegments: black.count, freezeSegments: freeze.count, fastStart, sceneCount, narrationScenes,
    },
    checks,
    evaluatedAt: new Date().toISOString(),
  };
}

/** Failed blocking checks of one evaluation, as readable reasons. */
export const releaseBlockersOf = (evaluation: Evaluation | undefined) => (evaluation?.checks ?? []).filter((c) => c.blocking && !c.passed).map((c) => `${c.label}: ${c.detail}`);

/** Recomputes the overall weighted score from whatever dimensions are scored. */
export function summarise(evaluation: Evaluation): Evaluation {
  const scored = evaluation.dimensions.filter((d) => d.score !== null);
  const technicalOnly = scored.every((d) => d.key === 'technical');
  const weightSum = scored.reduce((a, d) => a + d.weight, 0);
  const score = technicalOnly || !weightSum ? null : Math.round((scored.reduce((a, d) => a + (d.score ?? 0) * d.weight, 0) / weightSum) * 10 * 10) / 10;
  return { ...evaluation, score, technicalOnly };
}

export interface JudgeScores {
  script?: number;
  hook?: number;
  delivery?: number;
  visual?: number;
  pacing?: number;
  accuracy?: number;
  notes?: Partial<Record<QualityDimension['key'], string>>;
}

/** Fills creative dimensions from a person's or a model's scores (0..10 each). */
export function applyJudgement(evaluation: Evaluation, judged: JudgeScores, source: 'human' | 'model'): Evaluation {
  const scores = judged as Partial<Record<QualityDimension['key'], number | undefined>>;
  const dimensions = evaluation.dimensions.map<QualityDimension>((d) => {
    const value = scores[d.key];
    if (value === undefined || value === null || Number.isNaN(Number(value))) return d;
    const clamped = Math.max(0, Math.min(10, Math.round(Number(value) * 10) / 10));
    const note = judged.notes?.[d.key];
    return { ...d, score: clamped, source: 'measured', notes: note ? [`${source}: ${note}`] : [`judged by ${source}`] };
  });
  return summarise({ ...evaluation, dimensions });
}

const RUBRIC = `Score each dimension from 0 to 10 for a short narrated website demo, using these anchors:
- script (clarity): 10 = every line is clear, concrete and in a consistent voice; 5 = understandable but generic or reads like a list of interface elements; 0 = incoherent.
- hook (effectiveness): 10 = the opening line gives a reason to keep watching in under two seconds; 5 = pleasant but interchangeable; 0 = no hook.
- pacing (engagement): 10 = length fits the target and lines vary in rhythm; 5 = even but flat; 0 = far too long or too short for the content.
- accuracy (credibility): 10 = every statement is supported by the brief; 5 = mostly supported with vague wording; 0 = contains claims the brief does not support.
Be strict and consistent. Reply with JSON {"script":number,"hook":number,"pacing":number,"accuracy":number,"notes":{"script":string,"hook":string,"pacing":string,"accuracy":string}}.`;

/** Asks a language model to judge the writing from the script text alone. */
export async function judgeScript(script: Script, llm: LlmConfig): Promise<JudgeScores> {
  const payload = { mode: script.mode, targetSeconds: script.duration, brief: script.brief, opening: script.hooks[script.selectedHook]?.narration, scenes: script.scenes.map((s) => s.narration), cta: script.cta };
  const lang = script.brief.language;
  const result = await chatJson<JudgeScores & { notes?: Record<string, string> }>(llm, { system: RUBRIC, user: `Script to judge (${lang} is the main language; the other is the translation):\n${JSON.stringify(payload, null, 1)}`, temperature: 0.2, retries: 1, timeoutSec: 40 });
  const notes: Partial<Record<QualityDimension['key'], string>> = {};
  for (const key of ['script', 'hook', 'pacing', 'accuracy'] as const) if (result.data.notes?.[key]) notes[key] = String(result.data.notes[key]).slice(0, 200);
  return { script: result.data.script, hook: result.data.hook, pacing: result.data.pacing, accuracy: result.data.accuracy, notes };
}

export type { RunManifest };
