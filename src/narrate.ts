/**
 * Narration: turns each scene's sentence into an audio clip.
 *
 * Providers
 *   edge        Microsoft's neural voices through the free `edge-tts` command. Great for
 *               prototypes and local use; it is an unofficial client, so use Azure in production.
 *   azure       The same voices through the official Azure Speech REST API (needs
 *               AZURE_SPEECH_KEY and AZURE_SPEECH_REGION). $15 per 1M characters, 0.5M free monthly.
 *   elevenlabs  ElevenLabs multilingual voices (needs ELEVENLABS_API_KEY). $0.08 per 1K characters.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { probe } from './post.ts';
import type { NarrationLang, TtsProviderName } from './types.ts';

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

async function synthesize(text: string, voice: Voice, out: string): Promise<void> {
  if (voice.provider === 'edge') {
    if (!(await edgeTtsAvailable())) throw new Error('Narration needs the free `edge-tts` tool: pip install edge-tts (or configure Azure / ElevenLabs).');
    await execFileAsync('edge-tts', ['--voice', voice.name, '--text', text, '--write-media', out]);
    return;
  }
  if (voice.provider === 'azure') {
    const key = process.env.AZURE_SPEECH_KEY;
    const region = process.env.AZURE_SPEECH_REGION;
    if (!key || !region) throw new Error('Azure narration needs AZURE_SPEECH_KEY and AZURE_SPEECH_REGION.');
    const ssml = `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${voice.locale}'><voice name='${voice.name}'>${text.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c] as string)}</voice></speak>`;
    const res = await fetch(`https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
      method: 'POST',
      headers: { 'Ocp-Apim-Subscription-Key': key, 'Content-Type': 'application/ssml+xml', 'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3' },
      body: ssml,
    });
    if (!res.ok) throw new Error(`Azure speech failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
    await writeAll(out, Buffer.from(await res.arrayBuffer()));
    return;
  }
  const key = process.env.ELEVENLABS_API_KEY;
  if (!key) throw new Error('ElevenLabs narration needs ELEVENLABS_API_KEY.');
  const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voice.name}?output_format=mp3_44100_128`, {
    method: 'POST',
    headers: { 'xi-api-key': key, 'content-type': 'application/json' },
    body: JSON.stringify({ text, model_id: 'eleven_multilingual_v2', language_code: voice.locale }),
  });
  if (!res.ok) throw new Error(`ElevenLabs failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  await writeAll(out, Buffer.from(await res.arrayBuffer()));
}

async function writeAll(file: string, data: Buffer): Promise<void> {
  const { writeFile } = await import('node:fs/promises');
  await writeFile(file, data);
}

/** Synthesizes one sentence; identical text + voice is cached so re-renders are instant. */
export async function narrate(text: string, lang: Exclude<NarrationLang, 'none'>, options: { voice?: string; provider?: TtsProviderName; cacheDir: string }): Promise<{ file: string; duration: number }> {
  const voice = resolveVoice(lang, options.voice);
  if (options.provider && voice.provider !== options.provider) {
    const alternative = VOICES[lang].find((v) => v.provider === options.provider);
    if (alternative) Object.assign(voice, alternative);
  }
  const clean = text.replace(/\s+/g, ' ').trim();
  const hash = createHash('sha1').update(`${voice.provider}|${voice.name}|${clean}`).digest('hex').slice(0, 16);
  const file = join(options.cacheDir, `${hash}.mp3`);
  if (!existsSync(file)) await synthesize(clean, voice, file);
  const duration = (await probe(file)).duration;
  return { file, duration };
}
