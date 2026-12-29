/**
 * Duration compliance. The target length is fixed by the editor's arithmetic: title and outro
 * cards plus, for every narrated scene, the spoken clip plus a short lead and tail. Once the
 * narration is synthesized the clip lengths are exact, so the storyboard is sized to the target
 * here — scenes dropped, lines shortened, holds lengthened — before anything has to be played
 * faster than it was recorded.
 */
import type { CreativeMode, NarrationLang, Scene, Script } from './types.ts';
import { CARD_SECONDS, SCENE_GAP_SECONDS, WORDS_PER_SECOND } from './creative/rules.ts';

/** Silence before and after each spoken line inside a scene (must match the editor's AUDIO_LEAD / AUDIO_TAIL). */
export const SCENE_PADDING_SEC = 0.7;
/** Longest a scene may be stretched past its line to fill a target (as slower movement and a longer hold, see
 *  `stretchScene`). A storyboard of only two scenes needs this much room to reach a 45-second target. */
export const MAX_FILL_PER_SCENE_SEC = 5.5;
/** Target is met when the export is within max(1.5 s, 5 %) of it. */
export const durationTolerance = (targetSec: number) => Math.max(1.5, targetSec * 0.05);
export const withinTolerance = (actualSec: number, targetSec: number) => Math.abs(actualSec - targetSec) <= durationTolerance(targetSec);

export interface TimedScene {
  id: string;
  /** Priority keeps the opening and the director's strongest scenes; lowest go first when time is short. */
  priority: number;
  narrationSec: number;
  /** How long the scene's own steps take before narration (the director's waits and holds). */
  actionSec: number;
}

export interface Timeline {
  keptIds: string[];
  droppedIds: string[];
  /** Extra seconds to hold each kept scene on its last frame, by id. */
  fillSec: Record<string, number>;
  /** What the export will last if nothing else changes. */
  projectedSec: number;
  targetSec: number;
  withinTolerance: boolean;
}

const round = (n: number) => Math.round(n * 100) / 100;

/** A scene's length in the export: its line plus padding, optionally held longer to fill time. */
export function sceneSec(t: TimedScene, fill = 0) {
  return round(t.narrationSec + SCENE_PADDING_SEC + Math.min(MAX_FILL_PER_SCENE_SEC, fill));
}

/**
 * Fits the narrated scenes to the target: drop the lowest-priority scenes from the end until the
 * projection fits, then spread any remaining slack as extra holds. Returns the opening first.
 */
export function fitTimeline(scenes: TimedScene[], options: { mode: CreativeMode; targetSec: number }): Timeline {
  const cards = CARD_SECONDS[options.mode];
  const target = options.targetSec;
  let kept = [...scenes];
  const dropped: string[] = [];
  const total = (list: TimedScene[], fills: Record<string, number> = {}) => round(cards + list.reduce((a, s) => a + sceneSec(s, fills[s.id] ?? 0), 0));
  // Scenes without a spoken line contribute nothing to narration length; keep them only if there is room.
  while (kept.length > 2 && total(kept) > target + durationTolerance(target)) {
    let drop = 1;
    // Among equally expendable scenes the last one goes first, so the front of the journey stays intact.
    for (let i = 2; i < kept.length; i++) if (kept[i].priority <= kept[drop].priority) drop = i;
    dropped.push(kept[drop].id);
    kept = kept.filter((_, i) => i !== drop);
  }
  const fillSec: Record<string, number> = {};
  const slack = round(target - total(kept));
  if (slack > 0 && kept.length) {
    // Spread the slack evenly, capped per scene, preferring the scenes with the longest actions.
    const each = Math.min(MAX_FILL_PER_SCENE_SEC, slack / kept.length);
    kept.forEach((s, i) => { fillSec[s.id] = round(each); });
  }
  const projectedSec = total(kept, fillSec);
  return { keptIds: kept.map((s) => s.id), droppedIds: dropped, fillSec, projectedSec, targetSec: target, withinTolerance: withinTolerance(projectedSec, target) };
}

/** Words a line may keep so that its spoken length is about `sec` seconds. */
export const wordsFor = (sec: number, lang: Exclude<NarrationLang, 'none'>) => Math.max(4, Math.floor(sec * WORDS_PER_SECOND[lang]));

/** Shortens a spoken line to about `sec` seconds at a sentence or clause boundary, keeping its meaning intact as far as possible. */
export function shortenLine(text: string, sec: number, lang: Exclude<NarrationLang, 'none'>): string {
  const max = wordsFor(sec, lang);
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length <= max) return text;
  const cut = words.slice(0, max).join(' ');
  // Prefer ending on a sentence; otherwise on a clause.
  const sentences: string[] = cut.match(/[^.!?]+[.!?]/g) ?? [];
  if (sentences.length > 1 && sentences[0].trim().split(/\s+/).length >= Math.max(4, max * 0.5)) return sentences.map((s) => s.trim()).join(' ');
  const clause = cut.lastIndexOf(', ');
  const base = clause > cut.length * 0.5 ? cut.slice(0, clause) : cut.replace(/[,;:]\s*\S*$/, '');
  return /[.!?]$/.test(base) ? base : `${base}.`;
}

/** Whether a scene's own actions are long enough that the editor would have to speed the footage up. */
export function needsTightening(scene: Scene, narrationSec: number): boolean {
  return actionSeconds(scene) > narrationSec + 0.9;
}

/** Steps and hold of a scene, in seconds, as recorded. */
export function actionSeconds(scene: Scene): number {
  return scene.steps.reduce((a, s) => a + (s.action === 'wait' ? s.ms / 1000 : s.action === 'scroll' ? (s.ms ?? 3000) / 1000 : s.action === 'navigate' ? (s.ms ?? 1500) / 1000 + 1.5 : s.action === 'search' ? 2.8 : s.action === 'hover' ? (s.ms ?? 1200) / 1000 : 1.3), 0) + scene.holdMs / 1000;
}

/** Scales a scene's waits and holds so its actions take about as long as its line; clicks are never rushed. */
export function tightenScene(scene: Scene, narrationSec: number): Scene {
  const budget = Math.max(1.2, narrationSec + 0.2);
  const waits = scene.steps.reduce((a, s) => a + (s.action === 'wait' ? s.ms / 1000 : s.action === 'scroll' ? (s.ms ?? 3000) / 1000 : s.action === 'navigate' ? (s.ms ?? 1500) / 1000 : s.action === 'hover' ? (s.ms ?? 1200) / 1000 : 0), 0) + scene.holdMs / 1000;
  const fixed = actionSeconds(scene) - waits;
  if (waits <= 0 || fixed >= budget) return { ...scene, steps: scene.steps.map((s) => (s.action === 'wait' ? { ...s, ms: 300 } : s)), holdMs: 600 };
  const factor = Math.min(1, (budget - fixed) / waits);
  const scale = (ms: number, min: number) => Math.round(Math.max(min, Math.min(ms, ms * factor)));
  return {
    ...scene,
    steps: scene.steps.map((s) => (s.action === 'wait' ? { ...s, ms: scale(s.ms, 300) } : s.action === 'scroll' ? { ...s, ms: scale(s.ms ?? 3000, 800) } : s.action === 'navigate' ? { ...s, ms: scale(s.ms ?? 1500, 500) } : s.action === 'hover' ? { ...s, ms: scale(s.ms ?? 1200, 500) } : s)),
    holdMs: scale(scene.holdMs, 600),
  };
}

/** No spoken line may take much more than its fair share of the target: a line that would crowd scenes out of the
 *  storyboard is shortened at a sentence or clause boundary — before anything is spoken — so the journey keeps its scenes. */
export function fitLines<T extends Script>(script: T, sceneIds: string[], options: { mode: CreativeMode; duration: number }, lang: Exclude<NarrationLang, 'none'>): { script: T; shortened: string[] } {
  const ids = sceneIds.filter((id) => script.scenes.some((s) => s.id === id));
  if (ids.length < 2) return { script, shortened: [] };
  const share = Math.max(3, (options.duration - CARD_SECONDS[options.mode] - SCENE_GAP_SECONDS * ids.length) / ids.length);
  const budget = { en: wordsFor(share, 'en'), ar: wordsFor(share, 'ar') };
  const count = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;
  const shortened: string[] = [];
  const scenes = script.scenes.map((s) => {
    if (!ids.includes(s.id)) return s;
    const en = count(s.narration.en) > Math.round(budget.en * 1.3) ? shortenLine(s.narration.en, share, 'en') : s.narration.en;
    const ar = count(s.narration.ar) > Math.round(budget.ar * 1.3) ? shortenLine(s.narration.ar, share, 'ar') : s.narration.ar;
    if (en === s.narration.en && ar === s.narration.ar) return s;
    shortened.push(`Scene “${s.onScreenText || s.id}”: its line was shortened to about ${Math.round(share)} seconds so every scene fits the ${options.duration}s target.`);
    return { ...s, narration: { en, ar } };
  });
  return shortened.length ? { script: { ...script, scenes, warnings: [...script.warnings, ...shortened] }, shortened } : { script, shortened: [] };
}

/** Gives a scene that must fill time real movement instead of a frozen frame: scrolls slow down (at most doubled,
 *  never past 8 s) and the rest becomes a longer live hold, so the footage itself lasts `targetSec`. Clicks are never slowed. */
export function stretchScene<T extends Scene>(scene: T, targetSec: number): T {
  const extra = targetSec - actionSeconds(scene);
  if (extra <= 0.2) return scene;
  let budget = extra;
  let scrolled = 0;
  const steps = scene.steps.map((st) => {
    if (st.action !== 'scroll') return st;
    const now = st.ms ?? 3000;
    const addMs = Math.min(Math.round(budget * 1000), now, Math.max(0, 8000 - now));
    budget -= addMs / 1000;
    scrolled += addMs / 1000;
    return addMs > 0 ? { ...st, ms: now + addMs } : st;
  });
  const holdMs = scene.holdMs + Math.round(Math.max(0, extra - scrolled) * 1000);
  return { ...scene, steps, holdMs: Math.min(12_000, holdMs) };
}

/** Expected export length for a script whose scenes are not yet spoken, using the editor's arithmetic. */
export function projectFromScript(script: Script, lang: Exclude<NarrationLang, 'none'>): number {
  const round1 = (n: number) => Math.round(n * 10) / 10;
  return round1(CARD_SECONDS[script.mode] + script.scenes.reduce((a, s) => a + (s.narration[lang].trim().split(/\s+/).length / WORDS_PER_SECOND[lang] + 0.4 + SCENE_PADDING_SEC), 0));
}
