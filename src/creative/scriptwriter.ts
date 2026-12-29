/**
 * The scriptwriter: turns a content brief and a scene plan into a script.
 *
 *   brief  →  built-in writer (always succeeds, grounds by construction)
 *          →  language model (when configured) → shape check → grounding check
 *
 * Any line the model writes that cannot be grounded in the brief is replaced by
 * the built-in line for that scene, and the replacement is recorded, so a script
 * never carries a claim the page does not make.
 */
import type { CreativeBrief, CreativeMode, CreativeOptions, Hook, NarrationLang, Plan, Script, ScriptScene } from '../types.ts';
import { buildBrief, type PageEvidence } from './brief.ts';
import { failingLines } from './ground.ts';
import { chatJson, llmConfig, type LlmConfig } from './llm.ts';
import { applyHook, CARD_SECONDS, countWords, estimateDuration, fitToDuration, SCENE_GAP_SECONDS, selectScenes, WORDS_PER_SECOND, writeRulesScript } from './rules.ts';
import { durationTolerance, fitLines, wordsFor } from '../timeline.ts';

export interface ScriptInput {
  evidence: PageEvidence;
  plan: Plan;
  options: CreativeOptions;
  url: string;
  language: Exclude<NarrationLang, 'none'>;
}

export interface ScriptDeps {
  llm?: LlmConfig | null;
  /** Test hook: supply the model reply instead of calling a provider. */
  complete?: (req: { system: string; user: string }) => Promise<Partial<ModelScript>>;
}

/** The JSON shape the language model is asked for. */
export interface ModelScript {
  hooks: Array<{ angle: string; en: string; ar: string }>;
  scenes: Array<{ id: string; visual: string; en: string; ar: string; onScreenText: string }>;
  cta: { en: string; ar: string };
  title: string;
  description: string;
  captionCopy: string;
  hashtags: string[];
}

const MAX_WORDS = { en: 30, ar: 24 };
const HOOK_WORDS = { en: 20, ar: 16 };
const clean = (v: unknown, max = 400) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');

const MODE_GUIDE: Record<CreativeOptions['mode'], string> = {
  professional: 'Professional Director: polished, concise, credible and informative. Short declarative sentences. No hype. Suitable for client demos and product presentations.',
  viral: "Viral-Style Creator: conversational, energetic and curious. The first line must hook within two seconds. Short natural sentences, benefit-led, a payoff and a light call to action. No fake urgency, no exaggerated claims, no clickbait.",
  story: 'Brand Storyteller: elegant, expressive, persuasive and human. Move through problem → opportunity → product → experience → resolution. No dramatic language and no unsupported claims.',
};

export function systemPrompt(options: CreativeOptions, language: Exclude<NarrationLang, 'none'>): string {
  return [
    'You are the creative director and scriptwriter for Rawi, a tool that records short narrated walkthroughs of websites.',
    `Style: ${MODE_GUIDE[options.mode]}`,
    `Target length: about ${options.duration} seconds of video. Platform: ${options.platform}.`,
    options.audience ? `The viewer is: ${options.audience}.` : 'The viewer is unknown; write for a general visitor.',
    options.tone ? `Tone of voice: ${options.tone}.` : '',
    'GROUNDING RULES (strict): use only facts present in the brief (headline, description, offer, navigation, calls to action, section headings, paragraphs, list items, interactions). Never invent numbers, prices, customers, reviews, awards, guarantees, results, features or comparisons. Do not use superlatives or persuasive claims unless they appear verbatim in the brief. Describing what happens on screen (clicking, switching, scrolling) is always allowed.',
    `Write every spoken line in BOTH English (en) and Arabic (ar). The Arabic must be natural Modern Standard Arabic written for a narrator, not a literal translation. The main narration language is ${language}, so make that version the stronger one.`,
    'Speak to the viewer; never read interface labels aloud one after another. Each scene line is at most 30 English words or 24 Arabic words. Hooks are at most 20 English words or 16 Arabic words.',
    'Return JSON with exactly this shape: {"hooks":[{"angle":string,"en":string,"ar":string},{"angle":string,"en":string,"ar":string},{"angle":string,"en":string,"ar":string}],"scenes":[{"id":string,"visual":string,"en":string,"ar":string,"onScreenText":string}],"cta":{"en":string,"ar":string},"title":string,"description":string,"captionCopy":string,"hashtags":[string]}.',
    'Exactly three hooks with different angles. The first hook must work as the opening line of the first scene. "id" of every scene must be copied from the plan scene ids provided. onScreenText is a short on-screen kicker (max 42 characters).',
  ].filter(Boolean).join('\n');
}

/** How long the spoken lines must run so the video reaches its target: the cards and the scene gaps are fixed costs. */
export function spokenLengthGuidance(options: CreativeOptions, sceneCount: number, language: Exclude<NarrationLang, 'none'>): string {
  const speechSec = Math.max(3, options.duration - CARD_SECONDS[options.mode] - SCENE_GAP_SECONDS * sceneCount);
  const perSceneSec = speechSec / Math.max(1, sceneCount);
  const words = Math.min(28, wordsFor(perSceneSec, language));
  const name = language === 'ar' ? 'Arabic' : 'English';
  return `Spoken length: the video must run about ${options.duration} seconds and ${sceneCount} scene line${sceneCount === 1 ? '' : 's'} share about ${Math.round(speechSec)} seconds of speech, so write each scene line at about ${words} words in ${name} (at least ${Math.max(5, Math.round(words * 0.7))}) unless the brief has too little to say. The hooks are the opening line of the first scene and run about ${wordsFor(Math.min(perSceneSec, 8), language)} words or fewer.`;
}

export function userPrompt(brief: CreativeBrief, scenes: Array<{ id: string; kind: string; title: string; steps: string[] }>, lengthGuidance = ''): string {
  return [`Brief (the only facts you may use):\n${JSON.stringify(brief, null, 1)}`, `Scene plan (id, kind, title, what happens):\n${JSON.stringify(scenes, null, 1)}`, lengthGuidance].filter(Boolean).join('\n\n');
}

const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Normalises a model reply to the expected shape, dropping anything malformed. */
export function normaliseModelScript(raw: unknown): ModelScript {
  const r = asRecord(raw);
  const hooks = asArray(r.hooks).map((h) => asRecord(h)).map((h) => ({ angle: clean(h.angle, 40) || 'hook', en: clean(h.en, 300), ar: clean(h.ar, 300) })).filter((h) => h.en && h.ar);
  const scenes = asArray(r.scenes).map((s) => asRecord(s)).map((s) => ({ id: clean(s.id, 60), visual: clean(s.visual, 200), en: clean(s.en, 400), ar: clean(s.ar, 400), onScreenText: clean(s.onScreenText, 42) })).filter((s) => s.id && s.en && s.ar);
  const cta = asRecord(r.cta);
  return {
    hooks,
    scenes,
    cta: { en: clean(cta.en, 200), ar: clean(cta.ar, 200) },
    title: clean(r.title, 95),
    description: clean(r.description, 300),
    captionCopy: clean(r.captionCopy, 300),
    hashtags: asArray(r.hashtags).map((h) => clean(h, 30)).filter((h) => /^#[\p{L}\p{N}_]+$/u.test(h)).slice(0, 8),
  };
}

const withinWords = (text: string, lang: Exclude<NarrationLang, 'none'>, cap: number) => text.trim().split(/\s+/).filter(Boolean).length <= cap;

/** True when a bilingual line is short enough and grounded in both languages. */
export function lineIsUsable(line: { en: string; ar: string }, brief: CreativeBrief, caps: { en: number; ar: number }, allowNumbers: string[]): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!line.en || !line.ar) reasons.push('missing language');
  if (!withinWords(line.en, 'en', caps.en)) reasons.push('English line too long');
  if (!withinWords(line.ar, 'ar', caps.ar)) reasons.push('Arabic line too long');
  const en = failingLines([line.en], brief, 'en', { allowNumbers });
  const ar = failingLines([line.ar], brief, 'ar', { allowNumbers });
  if (en.length) reasons.push(`English ${en[0].reason}`);
  if (ar.length) reasons.push(`Arabic ${ar[0].reason}`);
  return { ok: reasons.length === 0, reasons };
}

export async function writeScript(input: ScriptInput, deps: ScriptDeps = {}): Promise<Script> {
  const brief = buildBrief(input.evidence, input.plan, input.options, input.url, input.language);
  return writeScriptFromBrief({ brief, plan: input.plan, options: input.options, language: input.language }, deps);
}

/** Writes a script from a brief that already exists, e.g. when the user changes the creative direction. */
export async function writeScriptFromBrief(input: { brief: CreativeBrief; plan: Plan; options: CreativeOptions; language: Exclude<NarrationLang, 'none'> }, deps: ScriptDeps = {}): Promise<Script> {
  const { brief, plan, options, language } = input;
  let usageOfModel: Script['usage'] | undefined;
  const scenes = selectScenes(plan, options, language);
  const rules = writeRulesScript(brief, plan, options, scenes);
  const llm = deps.llm === undefined ? llmConfig() : deps.llm;
  // Lines are brought to their fair share of the target first, so scenes are never dropped for one long line.
  if (!llm && !deps.complete) return withFittedLines(rules, plan, options, language);

  const planScenes = scenes.map((s) => ({ id: s.id, kind: s.kind, title: s.title, steps: s.steps.map((st) => (st.action === 'click' ? `Click "${st.label}"` : st.action === 'scroll' ? 'Scroll' : st.action === 'wait' ? 'Hold' : st.action)) }));
  const guidance = spokenLengthGuidance(options, scenes.length, language);
  const allowNumbers = [String(options.duration)];
  let model: ModelScript;
  try {
    model = deps.complete
      ? normaliseModelScript(await deps.complete({ system: systemPrompt(options, language), user: userPrompt(brief, planScenes, guidance) }))
      : await (async () => {
          const result = await chatJson<unknown>(llm as LlmConfig, { system: systemPrompt(options, language), user: userPrompt(brief, planScenes, guidance), temperature: 0.75 });
          usageOfModel = { model: result.model, promptTokens: result.usage?.promptTokens, completionTokens: result.usage?.completionTokens };
          return normaliseModelScript(result.data);
        })();
  } catch (err) {
    return { ...rules, warnings: [...rules.warnings, `The language model could not be reached (${err instanceof Error ? err.message : String(err)}); the built-in writer was used.`] };
  }

  const warnings: string[] = [...rules.warnings];
  const allowed = new Set(scenes.map((s) => s.id));
  const byId = new Map(model.scenes.filter((s) => allowed.has(s.id)).map((s) => [s.id, s]));
  const mergedScenes: ScriptScene[] = rules.scenes.map((rule) => {
    const candidate = byId.get(rule.id);
    if (!candidate) {
      if (model.scenes.length) warnings.push(`Scene "${rule.id}" had no usable model line; the built-in line was kept.`);
      return rule;
    }
    const verdict = lineIsUsable(candidate, brief, MAX_WORDS, allowNumbers);
    if (verdict.ok) return { ...rule, visual: candidate.visual || rule.visual, narration: { en: candidate.en, ar: candidate.ar }, onScreenText: candidate.onScreenText || rule.onScreenText };
    warnings.push(`Scene "${rule.id}": ${verdict.reasons.join('; ')}; the built-in line was used instead.`);
    return rule;
  });

  const hooks: Hook[] = [];
  for (const h of model.hooks) {
    if (hooks.length >= 3) break;
    const verdict = lineIsUsable(h, brief, HOOK_WORDS, allowNumbers);
    if (verdict.ok) hooks.push({ id: `h${hooks.length + 1}`, angle: h.angle, narration: { en: h.en, ar: h.ar } });
    else warnings.push(`Hook "${h.angle}": ${verdict.reasons.join('; ')}; discarded.`);
  }
  while (hooks.length < 3) hooks.push(rules.hooks[hooks.length]);
  const firstHookReplaced = hooks[0] !== rules.hooks[0];
  const scenesWithHook = firstHookReplaced && mergedScenes.length ? [{ ...mergedScenes[0], narration: { ...hooks[0].narration } }, ...mergedScenes.slice(1)] : mergedScenes;

  const ctaOk = lineIsUsable(model.cta, brief, { en: 24, ar: 20 }, allowNumbers).ok;
  if (!ctaOk && model.cta.en) warnings.push('Call to action was not grounded; the built-in one was kept.');
  const textOk = (s: string) => failingLines([s], brief, language, { allowNumbers }).length === 0;
  const kept = (candidate: string, fallback: string, label: string) => {
    if (!candidate) return fallback;
    if (textOk(candidate)) return candidate;
    warnings.push(`${label} was not grounded; the built-in text was kept.`);
    return fallback;
  };

  const merged: Script = {
    ...rules,
    brief,
    hooks,
    selectedHook: 0,
    scenes: scenesWithHook,
    cta: ctaOk ? model.cta : rules.cta,
    title: kept(model.title, rules.title, 'Title'),
    description: kept(model.description, rules.description, 'Description'),
    captionCopy: kept(model.captionCopy, rules.captionCopy, 'Caption copy'),
    hashtags: model.hashtags.length ? model.hashtags : rules.hashtags,
    generator: 'llm',
    usage: usageOfModel,
    warnings,
  };
  const usedModelLines = mergedScenes.filter((s, i) => byId.has(s.id) && s.narration !== rules.scenes[i]?.narration).length;
  if (!usedModelLines && !firstHookReplaced) merged.generator = 'rules';
  const fitted = fitToDuration(withFittedLines(merged, plan, options, language), plan, language);
  // A script that would leave the video short of its target gets one measured rewrite: the writer is told how long
  // each line actually runs and what it needs, and only longer, grounded lines are taken.
  if (fitted.estimatedDurationSec >= options.duration - durationTolerance(options.duration)) return fitted;
  const lengthened = await lengthenScenes(fitted, plan, planScenes, brief, guidance, options, language, llm, deps);
  return lengthened ?? fitted;
}

/** One rewrite pass for a script that is too short for its target; undefined when nothing usable came back. */
async function lengthenScenes(script: Script, plan: Plan, planScenes: Array<{ id: string; kind: string; title: string; steps: string[] }>, brief: CreativeBrief, guidance: string, options: CreativeOptions, language: Exclude<NarrationLang, 'none'>, llm: LlmConfig | null, deps: ScriptDeps): Promise<Script | undefined> {
  if (!llm && !deps.complete) return undefined;
  const spoken = (text: string) => Math.round((countWords(text) / WORDS_PER_SECOND[language]) * 10) / 10;
  const current = script.scenes.map((s) => ({ id: s.id, onScreen: s.onScreenText, words: countWords(s.narration[language]), spokenSeconds: spoken(s.narration[language]), neededSeconds: Math.round(((options.duration - CARD_SECONDS[options.mode] - SCENE_GAP_SECONDS * script.scenes.length) / script.scenes.length) * 10) / 10 }));
  const req = {
    system: `${systemPrompt(options, language)}\nThis script is too short: it runs about ${script.estimatedDurationSec}s for a ${options.duration}s target. Rewrite ONLY the scene lines so that each runs about its needed seconds (use facts from the brief: what the viewer sees on that page and what they can do there). Keep every scene id. Reply with {"scenes":[{"id":string,"visual":string,"en":string,"ar":string,"onScreenText":string}]} only.`,
    user: `${userPrompt(brief, planScenes, guidance)}\n\nCurrent lines and how long they run: ${JSON.stringify(current)}`,
  };
  let raw: unknown;
  try {
    raw = deps.complete ? await deps.complete(req) : (await chatJson<unknown>(llm as LlmConfig, { ...req, temperature: 0.6 })).data;
  } catch (err) {
    return { ...script, warnings: [...script.warnings, `The script runs short of the ${options.duration}s target; the lengthening pass could not reach the model (${err instanceof Error ? err.message : String(err)}).`] };
  }
  const model = normaliseModelScript(raw);
  const byId = new Map(model.scenes.map((s) => [s.id, s]));
  const allowNumbers = [String(options.duration)];
  let changed = false;
  const notes: string[] = [];
  const scenes = script.scenes.map((rule) => {
    const candidate = byId.get(rule.id);
    if (!candidate) return rule;
    const verdict = lineIsUsable(candidate, brief, MAX_WORDS, allowNumbers);
    const longer = countWords(candidate.en) > countWords(rule.narration.en) && countWords(candidate.ar) > countWords(rule.narration.ar);
    if (!longer || !verdict.ok) { notes.push(`Scene "${rule.id}": the lengthened line ${longer ? verdict.reasons.join('; ') : 'was not longer'}; the shorter line was kept.`); return rule; }
    changed = true;
    return { ...rule, visual: candidate.visual || rule.visual, narration: { en: candidate.en, ar: candidate.ar }, onScreenText: candidate.onScreenText || rule.onScreenText };
  });
  if (notes.length) Object.assign(script, { warnings: [...script.warnings, ...notes] });
  if (!changed) return { ...script, warnings: [...script.warnings, `The script runs about ${script.estimatedDurationSec}s for a ${options.duration}s target; the writer could not make it longer from what the page says. Holds are lengthened instead.`] };
  return fitToDuration({ ...script, scenes, estimatedDurationSec: estimateDuration(scenes, plan, options.mode, language) }, plan, language);
}

/** The script with every spoken line brought to its fair share of the target, and its length re-estimated. */
function withFittedLines<T extends Script>(script: T, plan: Plan, options: CreativeOptions, language: Exclude<NarrationLang, 'none'>): T {
  const fitted = fitLines(script, script.scenes.map((s) => s.id), options, language).script;
  return { ...fitted, estimatedDurationSec: estimateDuration(fitted.scenes, plan, options.mode, language) };
}

/** Produces a fresh set of three hooks for an existing script, grounded the same way. */
export async function regenerateHooks(script: Script, language: Exclude<NarrationLang, 'none'>, deps: ScriptDeps = {}): Promise<Hook[]> {
  const llm = deps.llm === undefined ? llmConfig() : deps.llm;
  const options: CreativeOptions = { mode: script.mode, duration: script.duration, platform: script.platform, audience: script.brief.audience || undefined, tone: script.brief.tone || undefined, captionStyle: 'subtitle' };
  const otherMode: CreativeMode = script.mode === 'viral' ? 'story' : script.mode === 'story' ? 'professional' : 'viral';
  const alternatives = writeRulesScript(script.brief, { version: 1, scenes: [], notes: [], skipped: [] }, { ...options, mode: otherMode }, []).hooks;
  if (!llm && !deps.complete) return alternatives.map((h, i) => ({ ...h, id: `h${i + 1}` }));
  try {
    const req = { system: `${systemPrompt(options, language)}\nWrite ONLY three new opening hooks, different from these existing ones: ${script.hooks.map((h) => h.narration[language]).join(' | ')}`, user: userPrompt(script.brief, script.scenes.map((s) => ({ id: s.id, kind: 'intro', title: s.onScreenText, steps: [] }))) };
    const raw = asRecord(deps.complete ? await deps.complete(req) : (await chatJson<unknown>(llm as LlmConfig, { ...req, temperature: 0.9 })).data);
    const model = normaliseModelScript(Array.isArray(raw.hooks) ? { hooks: raw.hooks } : raw);
    const hooks: Hook[] = [];
    for (const h of model.hooks) {
      if (hooks.length >= 3) break;
      if (lineIsUsable(h, script.brief, HOOK_WORDS, [String(script.duration)]).ok) hooks.push({ id: `h${hooks.length + 1}`, angle: h.angle, narration: { en: h.en, ar: h.ar } });
    }
    while (hooks.length < 3) hooks.push({ ...alternatives[hooks.length], id: `h${hooks.length + 1}` });
    return hooks;
  } catch {
    return alternatives.map((h, i) => ({ ...h, id: `h${i + 1}` }));
  }
}

/** Re-evaluates the length after the user edits lines or picks another hook. */
export function refreshDuration(script: Script, plan: Plan, lang: Exclude<NarrationLang, 'none'>): Script {
  return { ...script, estimatedDurationSec: estimateDuration(script.scenes, plan, script.mode, lang) };
}

export { applyHook };
