/**
 * Narration: turns each scene's line into an audio clip with timed captions.
 *
 * Providers
 *   edge        Microsoft's neural voices through the free `edge-tts` command. Great for
 *               prototypes and local use; it is an unofficial client, so use Azure in production.
 *   azure       The same voices through the official Azure Speech REST API (needs
 *               AZURE_SPEECH_KEY and AZURE_SPEECH_REGION). $15 per 1M characters, 0.5M free monthly.
 *   elevenlabs  ElevenLabs multilingual voices (needs ELEVENLABS_API_KEY). $0.08 per 1K characters.
 *
 * Voice performance (speed, pitch, trailing pause) is applied per provider; captions
 * come from edge-tts word boundaries when available and from proportional timing otherwise.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { probe } from './post.ts';
import type { CaptionCue, CreativeMode, NarrationLang, TtsProviderName, VoicePerformance } from './types.ts';

const execFileAsync = promisify(execFile);

export interface Voice {
  provider: TtsProviderName;
  name: string;
  label: string;
  gender: 'female' | 'male';
  locale: string;
}

export const VOICES: Record<Exclude<NarrationLang, 'none'>, Voice[]> = {
  en: [
    { provider: 'edge', name: 'en-US-AvaNeural', label: 'Ava · US English, warm and confident', gender: 'female', locale: 'en-US' },
    { provider: 'edge', name: 'en-GB-RyanNeural', label: 'Ryan · British English, calm narrator', gender: 'male', locale: 'en-GB' },
    { provider: 'azure', name: 'en-US-AvaMultilingualNeural', label: 'Ava (Azure) · US English, studio quality', gender: 'female', locale: 'en-US' },
    { provider: 'azure', name: 'en-GB-RyanNeural', label: 'Ryan (Azure) · British English', gender: 'male', locale: 'en-GB' },
    { provider: 'elevenlabs', name: 'pMsXgVXvGBLmygep7voJ', label: 'Sarah (ElevenLabs) · multilingual, natural', gender: 'female', locale: 'en' },
    { provider: 'elevenlabs', name: 'pNInz6obpgDQGcFmaJgB', label: 'Adam (ElevenLabs) · multilingual, deep narrator', gender: 'male', locale: 'en' },
  ],
  ar: [
    { provider: 'edge', name: 'ar-EG-SalmaNeural', label: 'Salma · Egyptian Arabic, friendly', gender: 'female', locale: 'ar-EG' },
    { provider: 'edge', name: 'ar-EG-ShakirNeural', label: 'Shakir · Egyptian Arabic, confident', gender: 'male', locale: 'ar-EG' },
    { provider: 'edge', name: 'ar-SA-HamedNeural', label: 'Hamed · Gulf Arabic (Saudi), formal', gender: 'male', locale: 'ar-SA' },
    { provider: 'edge', name: 'ar-SA-ZariyahNeural', label: 'Zariyah · Gulf Arabic (Saudi), warm', gender: 'female', locale: 'ar-SA' },
    { provider: 'azure', name: 'ar-EG-SalmaNeural', label: 'Salma (Azure) · Egyptian Arabic', gender: 'female', locale: 'ar-EG' },
    { provider: 'azure', name: 'ar-SA-HamedNeural', label: 'Hamed (Azure) · Gulf Arabic', gender: 'male', locale: 'ar-SA' },
    { provider: 'elevenlabs', name: 'pMsXgVXvGBLmygep7voJ', label: 'Sarah (ElevenLabs) · same voice as English', gender: 'female', locale: 'ar' },
    { provider: 'elevenlabs', name: 'pNInz6obpgDQGcFmaJgB', label: 'Adam (ElevenLabs) · same voice as English', gender: 'male', locale: 'ar' },
  ],
};

export const DEFAULT_VOICE: Record<Exclude<NarrationLang, 'none'>, string> = { en: 'en-US-AvaNeural', ar: 'ar-EG-SalmaNeural' };

/** Delivery presets per creative mode: the viral creator speaks a little faster and brighter, the storyteller slower. */
export const PERFORMANCE_BY_MODE: Record<CreativeMode, VoicePerformance> = {
  professional: { ratePercent: 0, pitchHz: 0, pauseAfterMs: 0, maxPauseSec: 0.45 },
  viral: { ratePercent: 8, pitchHz: 6, pauseAfterMs: 0, maxPauseSec: 0.3 },
  story: { ratePercent: -5, pitchHz: -3, pauseAfterMs: 400, maxPauseSec: 0.6 },
};

export interface Silence {
  start: number;
  end: number;
}

/** Finds silent stretches in an audio file with ffmpeg's silencedetect. */
export async function detectSilences(file: string, options: { noiseDb?: number; minSec?: number } = {}): Promise<Silence[]> {
  const noiseDb = options.noiseDb ?? -40;
  const minSec = options.minSec ?? 0.5;
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  let stderr = '';
  try {
    await promisify(execFile)('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-af', `silencedetect=noise=${noiseDb}dB:d=${minSec}`, '-f', 'null', '-']);
  } catch (err) {
    stderr = (err as { stderr?: string }).stderr ?? '';
  }
  const duration = (await probe(file)).duration;
  const silences: Silence[] = [];
  let open: number | null = null;
  for (const m of stderr.matchAll(/silence_(start|end): (\d+(?:\.\d+)?)/g)) {
    if (m[1] === 'start') open = Number(m[2]);
    else if (open !== null) { silences.push({ start: open, end: Number(m[2]) }); open = null; }
  }
  if (open !== null) silences.push({ start: open, end: duration });
  return silences;
}

/** Seconds removed from each silence when only `keepSec` is kept at its start. */
export const trimmedPerSilence = (silences: Silence[], keepSec: number) => silences.map((s) => Math.max(0, s.end - s.start - keepSec));

/** Shifts caption times forward by the silence that was removed before them. */
export function remapCues(cues: CaptionCue[], silences: Silence[], keepSec: number): CaptionCue[] {
  const shiftAt = (t: number) => silences.reduce((acc, s, i) => acc + (s.end <= t + 0.001 ? trimmedPerSilence(silences, keepSec)[i] : 0), 0);
  return cues.map((c) => ({ text: c.text, start: Math.max(0, Math.round((c.start - shiftAt(c.start)) * 100) / 100), end: Math.max(0, Math.round((c.end - shiftAt(c.end)) * 100) / 100) }));
}

/**
 * Shortens every pause longer than `maxPauseSec` to `keepSec` by cutting the
 * silence after the kept part, so the natural pause that follows a sentence stays.
 */
export async function tightenPauses(src: string, dst: string, silences: Silence[], keepSec: number): Promise<void> {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const cuts: Array<[number, number]> = [];
  const duration = (await probe(src)).duration;
  let cursor = 0;
  for (const s of silences) {
    const len = s.end - s.start;
    if (len <= keepSec) continue;
    if (s.start > cursor) cuts.push([cursor, s.start + keepSec]);
    else if (cuts.length) cuts[cuts.length - 1][1] = s.start + keepSec;
    cursor = s.end;
  }
  if (cursor < duration) cuts.push([cursor, duration]);
  if (cuts.length < 2) {
    if (cuts.length === 1) await promisify(execFile)('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-af', `atrim=start=${cuts[0][0].toFixed(3)}:end=${cuts[0][1].toFixed(3)},asetpts=PTS-STARTPTS`, '-c:a', 'libmp3lame', '-q:a', '2', dst]);
    return;
  }
  const filters = cuts.map(([a, b], i) => `[0:a]atrim=start=${a.toFixed(3)}:end=${b.toFixed(3)},asetpts=PTS-STARTPTS[s${i}]`).join(';');
  const labels = cuts.map((_, i) => `[s${i}]`).join('');
  await promisify(execFile)('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-filter_complex', `${filters};${labels}concat=n=${cuts.length}:v=0:a=1[out]`, '-map', '[out]', '-c:a', 'libmp3lame', '-q:a', '2', dst]);
}

export function resolveVoice(lang: Exclude<NarrationLang, 'none'>, name?: string): Voice {
  const list = VOICES[lang];
  return list.find((v) => v.name === name) ?? list.find((v) => v.name === DEFAULT_VOICE[lang]) ?? list[0];
}

export async function edgeTtsAvailable(): Promise<boolean> {
  try {
    await execFileAsync('edge-tts', ['--version']);
    return true;
  } catch {
    return false;
  }
}

const clampPercent = (n: number) => Math.max(-50, Math.min(100, Math.round(n)));
const clampPitch = (n: number) => Math.max(-50, Math.min(50, Math.round(n)));

/** Command line for edge-tts. Rates and pitches use the "=" form: a leading minus such as "-5%" would otherwise be read as an option flag. */
export function edgeTtsArgs(text: string, voiceName: string, out: string, performance: VoicePerformance): string[] {
  return [
    '--voice', voiceName, '--text', text, '--write-media', out, '--write-subtitles', `${out}.srt`,
    `--rate=${performance.ratePercent >= 0 ? '+' : ''}${clampPercent(performance.ratePercent)}%`,
    `--pitch=${performance.pitchHz >= 0 ? '+' : ''}${clampPitch(performance.pitchHz)}Hz`,
  ];
}

async function synthesize(text: string, voice: Voice, out: string, performance: VoicePerformance): Promise<{ subtitles?: string }> {
  if (voice.provider === 'edge') {
    if (!(await edgeTtsAvailable())) throw new Error('Narration needs the free `edge-tts` tool: pip install edge-tts (or configure Azure / ElevenLabs).');
    const srt = `${out}.srt`;
    await execFileAsync('edge-tts', edgeTtsArgs(text, voice.name, out, performance));
    return { subtitles: existsSync(srt) ? readFileSync(srt, 'utf8') : undefined };
  }
  if (voice.provider === 'azure') {
    const key = process.env.AZURE_SPEECH_KEY;
    const region = process.env.AZURE_SPEECH_REGION;
    if (!key || !region) throw new Error('Azure narration needs AZURE_SPEECH_KEY and AZURE_SPEECH_REGION.');
    const escape = (s: string) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c] as string);
    const prosody = `rate="${performance.ratePercent >= 0 ? '+' : ''}${clampPercent(performance.ratePercent)}%" pitch="${performance.pitchHz >= 0 ? '+' : ''}${clampPitch(performance.pitchHz)}Hz"`;
    const ssml = `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${voice.locale}'><voice name='${voice.name}'><prosody ${prosody}>${escape(text)}</prosody></voice></speak>`;
    const res = await fetch(`https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
      method: 'POST',
      headers: { 'Ocp-Apim-Subscription-Key': key, 'Content-Type': 'application/ssml+xml', 'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3' },
      body: ssml,
    });
    if (!res.ok) throw new Error(`Azure speech failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
    await writeAll(out, Buffer.from(await res.arrayBuffer()));
    return {};
  }
  const key = process.env.ELEVENLABS_API_KEY;
  if (!key) throw new Error('ElevenLabs narration needs ELEVENLABS_API_KEY.');
  const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voice.name}?output_format=mp3_44100_128`, {
    method: 'POST',
    headers: { 'xi-api-key': key, 'content-type': 'application/json' },
    body: JSON.stringify({ text, model_id: 'eleven_multilingual_v2', language_code: voice.locale, voice_settings: { speed: 1 + performance.ratePercent / 100 } }),
  });
  if (!res.ok) throw new Error(`ElevenLabs failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  await writeAll(out, Buffer.from(await res.arrayBuffer()));
  return {};
}

async function writeAll(file: string, data: Buffer): Promise<void> {
  const { writeFile } = await import('node:fs/promises');
  await writeFile(file, data);
}

const seconds = (ts: string) => {
  const [h, m, s] = ts.split(':');
  return Number(h) * 3600 + Number(m) * 60 + Number(s.replace(',', '.'));
};

/** Groups word-level cues into readable lines: at most two lines of about 40 characters, each shown at least 0.8s. */
export function groupCaptions(cues: CaptionCue[], lang: NarrationLang, maxChars = lang === 'ar' ? 36 : 42): CaptionCue[] {
  const out: CaptionCue[] = [];
  let current: CaptionCue | null = null;
  for (const cue of cues) {
    const text = cue.text.trim();
    if (!text) continue;
    if (current && (current.text.length + text.length + 1 > maxChars || /\.$|[!?]$/.test(current.text))) {
      current.end = Math.max(current.end, current.start + 0.8);
      out.push(current);
      current = null;
    }
    current = current ? { text: `${current.text} ${text}`, start: current.start, end: cue.end } : { text, start: cue.start, end: cue.end };
  }
  if (current) out.push({ ...current, end: Math.max(current.end, current.start + 0.8) });
  return out;
}

export function parseSrt(srt: string, lang: NarrationLang): CaptionCue[] {
  const cues: CaptionCue[] = [];
  for (const block of srt.replace(/\r/g, '').split(/\n{2,}/)) {
    const lines = block.split('\n').filter(Boolean);
    const timing = lines.find((l) => l.includes('-->'));
    if (!timing) continue;
    const [a, b] = timing.split('-->');
    const text = lines.slice(lines.indexOf(timing) + 1).join(' ').trim();
    if (text) cues.push({ text, start: seconds(a.trim()), end: seconds(b.trim()) });
  }
  return groupCaptions(cues, lang);
}

/** Fallback timing when the provider gives no word boundaries: share the duration by character count. */
export function proportionalCaptions(text: string, durationSec: number, lang: NarrationLang): CaptionCue[] {
  const maxChars = lang === 'ar' ? 36 : 42;
  const words = text.trim().split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    if (current && current.length + word.length + 1 > maxChars) {
      lines.push(current);
      current = word;
    } else current = current ? `${current} ${word}` : word;
  }
  if (current) lines.push(current);
  const total = lines.reduce((a, l) => a + l.length + 1, 0) || 1;
  const cues: CaptionCue[] = [];
  let t = 0.15;
  for (const line of lines) {
    const len = ((line.length + 1) / total) * Math.max(0.8, durationSec - 0.3);
    cues.push({ text: line, start: Math.round(t * 100) / 100, end: Math.round((t + len) * 100) / 100 });
    t += len;
  }
  return cues;
}

export interface NarrateOptions {
  voice?: string;
  provider?: TtsProviderName;
  cacheDir: string;
  performance?: VoicePerformance;
}

/** Synthesizes one line; identical text, voice and performance is cached so re-renders are instant. */
export async function narrate(text: string, lang: Exclude<NarrationLang, 'none'>, options: NarrateOptions): Promise<{ file: string; duration: number; captions: CaptionCue[] }> {
  const voice = resolveVoice(lang, options.voice);
  if (options.provider && voice.provider !== options.provider) {
    const alternative = VOICES[lang].find((v) => v.provider === options.provider);
    if (alternative) Object.assign(voice, alternative);
  }
  const performance = options.performance ?? PERFORMANCE_BY_MODE.professional;
  const clean = text.replace(/\s+/g, ' ').trim();
  const key = `${voice.provider}|${voice.name}|${performance.ratePercent}|${performance.pitchHz}|${clean}`;
  const hash = createHash('sha1').update(key).digest('hex').slice(0, 16);
  const file = join(options.cacheDir, `${hash}.mp3`);
  let subtitles: string | undefined;
  if (!existsSync(file)) subtitles = (await synthesize(clean, voice, file, performance)).subtitles;
  else if (existsSync(`${file}.srt`)) subtitles = readFileSync(`${file}.srt`, 'utf8');
  let spoken = file;
  let duration = (await probe(file)).duration;
  let captions = subtitles ? parseSrt(subtitles, lang) : proportionalCaptions(clean, duration, lang);
  // The voice's own sentence breaks can be long; keep each pause to the mode's maximum.
  const maxPause = performance.maxPauseSec;
  if (maxPause) {
    try {
      const silences = await detectSilences(file, { noiseDb: -40, minSec: maxPause + 0.05 });
      if (silences.some((s) => s.end - s.start > maxPause + 0.05)) {
        const tight = join(options.cacheDir, `${hash}.p${Math.round(maxPause * 100)}.mp3`);
        if (!existsSync(tight)) await tightenPauses(file, tight, silences, maxPause);
        spoken = tight;
        duration = (await probe(tight)).duration;
        captions = remapCues(captions, silences, maxPause);
      }
    } catch {
      /* if the pause trim fails, the untrimmed clip is still usable */
    }
  }
  return { file: spoken, duration, captions };
}
