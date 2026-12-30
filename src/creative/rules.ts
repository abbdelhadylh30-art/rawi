/**
 * The built-in scriptwriter. It writes evidence-based scripts in three creative
 * modes with native English and Arabic, and never states a fact that is not in
 * the brief. It is the default writer and the fallback for any scene a language
 * model fails to ground.
 */
import type { CreativeBrief, CreativeMode, CreativeOptions, Hook, NarrationLang, Plan, Scene, Script, ScriptScene } from '../types.ts';
import { failingLines } from './ground.ts';

/** Spoken words per second for the neural voices at their default rate. Measured over 45 English and 21 Arabic
 *  clips synthesized by edge-tts during real recordings (pooled): 2.27 and 1.41. Every pre-synthesis projection —
 *  how many words a scene gets, how many scenes fit, how long a line is cut to — rests on these numbers, so they
 *  are measured rather than guessed; after synthesis the real clip lengths take over. */
export const WORDS_PER_SECOND: Record<Exclude<NarrationLang, 'none'>, number> = { en: 2.3, ar: 1.4 };
/** Title and outro cards, in seconds, by mode. */
export const CARD_SECONDS: Record<CreativeMode, number> = { professional: 5.2, story: 4.6, viral: 1.4 };
/** Lead-in and tail kept around every scene so cuts can breathe. */
export const SCENE_GAP_SECONDS = 1.4;

const PRIORITY: Record<Scene['kind'], number> = { intro: 10, journey: 9, listing: 8, feature: 7, detail: 6, toggle: 6, theme: 5, tabs: 5, language: 4, tour: 3, navigate: 3, gallery: 2, search: 2, custom: 1 };

export const countWords = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;
export const lineSeconds = (text: string, lang: Exclude<NarrationLang, 'none'>) => countWords(text) / WORDS_PER_SECOND[lang] + 0.4;

/** Seconds a scene occupies in the video: the line, the gap, and the recorded actions. */
export function sceneSeconds(scene: ScriptScene, plan: Plan, lang: Exclude<NarrationLang, 'none'>): number {
  const planned = plan.scenes.find((s) => s.id === scene.id);
  const actionSeconds = planned ? planned.steps.reduce((a, s) => a + (s.action === 'wait' ? s.ms / 1000 : s.action === 'scroll' ? (s.ms ?? 3000) / 1000 : 1.2), 0) + planned.holdMs / 1000 : 2;
  const spoken = lineSeconds(scene.narration[lang], lang);
  // The editor fits footage to the line (lead + tail around it); only a scene recorded far
  // longer than its line, where playback speed is capped, runs up to a second past it.
  const fitted = spoken + SCENE_GAP_SECONDS - 0.7;
  return actionSeconds > (spoken + SCENE_GAP_SECONDS) * 2.5 ? fitted + 1 : fitted;
}

export function estimateDuration(scenes: ScriptScene[], plan: Plan, mode: CreativeMode, lang: Exclude<NarrationLang, 'none'>): number {
  return Math.round((CARD_SECONDS[mode] + scenes.reduce((a, s) => a + sceneSeconds(s, plan, lang), 0)) * 10) / 10;
}

/** Picks the scenes that fit the target length: the opening always, then the most telling interactions. */
export function selectScenes(plan: Plan, options: CreativeOptions, lang: Exclude<NarrationLang, 'none'>): Scene[] {
  const scenes = plan.scenes;
  const opening = scenes.filter((s) => s.kind === 'intro');
  const rest = scenes.filter((s) => s.kind !== 'intro').sort((a, b) => PRIORITY[b.kind] - PRIORITY[a.kind] || scenes.indexOf(a) - scenes.indexOf(b));
  const budget = options.duration - CARD_SECONDS[options.mode];
  const picked: Scene[] = [...opening];
  let used = opening.reduce((a, s) => a + s.holdMs / 1000 + 4, 0);
  for (const scene of rest) {
    const cost = scene.holdMs / 1000 + scene.steps.reduce((a, st) => a + (st.action === 'wait' ? st.ms / 1000 : st.action === 'scroll' ? (st.ms ?? 3000) / 1000 : 1.2), 0) + 2.5;
    if (picked.length > 1 && used + cost > budget + 3) continue;
    picked.push(scene);
    used += cost;
  }
  if (picked.length === 1 && rest.length) picked.push(rest[0]);
  return picked.sort((a, b) => scenes.indexOf(a) - scenes.indexOf(b));
}

/* ---------- shared context ---------- */

interface Ctx {
  brief: CreativeBrief;
  labels: string[];
  name: string;
  duration: number;
}

const clickLabels = (scene: Scene) => scene.steps.filter((s): s is Extract<typeof s, { action: 'click' }> => s.action === 'click').map((s) => s.label);
const list = (items: string[]) => (items.length <= 1 ? items[0] ?? '' : items.length === 2 ? `${items[0]} and ${items[1]}` : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);
const listAr = (items: string[]) => (items.length <= 1 ? items[0] ?? '' : items.length === 2 ? `${items[0]} و${items[1]}` : `${items.slice(0, -1).join('، ')} و${items[items.length - 1]}`);
const noDot = (s: string) => s.replace(/[.!?]+$/, '');
const LANG_AR = { English: 'الإنجليزية', العربية: 'العربية', Arabic: 'العربية' };
const LANG_EN = { English: 'English', العربية: 'Arabic', Arabic: 'Arabic' };
/** Scenes planned from the website map: they carry the page's own sentence as a narration placeholder. */
const JOURNEY_KINDS = new Set<Scene['kind']>(['journey', 'listing', 'detail', 'feature', 'navigate', 'search']);

const ARABIC = /[\u0600-\u06FF]/;
/** Text a voice of the script's language can read: an English voice cannot speak an Arabic page's own words. */
const readable = (text: string, brief: CreativeBrief): string => (brief.language === 'en' && ARABIC.test(text) ? '' : text);

/** The plan's placeholder line for a journey scene, when it is short enough, in its own script and grounded in both languages.
 *  An Arabic page's own sentence is not an English line: an English voice cannot speak it. */
function plannedLine(scene: Scene, brief: CreativeBrief): ScriptScene['narration'] | undefined {
  const { en, ar } = scene.narration ?? { en: '', ar: '' };
  if (!en || !ar) return undefined;
  if (ARABIC.test(en) || !ARABIC.test(ar)) return undefined;
  if (countWords(en) > 28 || countWords(ar) > 22) return undefined;
  if (failingLines([en], brief, 'en').length || failingLines([ar], brief, 'ar').length) return undefined;
  return { en, ar };
}

/** Built-in line for a journey scene whose placeholder cannot be spoken as it stands: screen action only, no claims. */
function journeyLine(scene: Scene, mode: CreativeMode): ScriptScene['narration'] {
  // Each language keeps only a title it can speak.
  const title = noDot(scene.title);
  const byKind: Partial<Record<Scene['kind'], [string, string]>> = {
    listing: ['Scroll through the listing and open any item.', 'مرّر عبر القائمة وافتح أي عنصر.'],
    detail: ['The item\u2019s own page opens.', 'تُفتح صفحة العنصر نفسها.'],
    journey: ['The site moves on to the next step of the journey.', 'ينتقل الموقع إلى الخطوة التالية من الرحلة.'],
    navigate: ['The site moves on to the next step.', 'ينتقل الموقع إلى الخطوة التالية.'],
  };
  const pair = byKind[scene.kind] ?? ['Watch the page respond.', 'شاهد الصفحة تستجيب.'];
  const opener = mode === 'viral' ? 'This is the part worth seeing.' : mode === 'story' ? 'The story moves a step further.' : '';
  const enTitle = ARABIC.test(title) ? '' : title;
  const arTitle = ARABIC.test(title) ? title : '';
  return { en: `${enTitle ? `${enTitle}. ` : ''}${opener ? `${opener} ` : ''}${pair[0]}`, ar: `${arTitle ? `${arTitle}. ` : ''}${pair[1]}` };
}
const langOf = (scene: Scene) => (scene.kind === 'language' ? (scene.title.includes('العربية') ? 'العربية' : 'English') : '');
const audience = (b: CreativeBrief) => b.audience.trim();

function writeScene(scene: Scene, mode: CreativeMode, ctx: Ctx): ScriptScene['narration'] {
  const { brief: b, labels, name } = ctx;
  const site = b.siteName;
  // An English voice cannot speak an Arabic page's own words; the line stays true without quoting them.
  const offer = noDot(readable(b.offer, b)) || `what ${site} offers`;
  const lang = langOf(scene);
  const targetAr = lang ? LANG_AR[lang] ?? lang : '';
  const targetEn = lang ? LANG_EN[lang] ?? lang : '';
  const a = labels[0] ?? '';
  const c = labels[1] ?? labels[0] ?? '';
  const withAudience = audience(b) ? `, built for ${audience(b)}` : '';
  if (JOURNEY_KINDS.has(scene.kind)) return plannedLine(scene, b) ?? journeyLine(scene, mode);

  if (mode === 'viral') {
    switch (scene.kind) {
      case 'intro': return { en: `${noDot(b.headline)}. That is the promise. Let's see the site keep it.`, ar: `«${noDot(b.headline)}». هذا ما يعد به الموقع. فلنرَ إن كان يفي بوعده.` };
      case 'toggle': return { en: `See this switch? One tap and the page speaks to ${c}. Tap again, and now it's for ${a}.`, ar: `هل ترى هذا المفتاح؟ لمسة واحدة والصفحة تخاطب ${c}. ولمسة أخرى تصبح لـ ${a}.` };
      case 'theme': return { en: `This is the part I like most. One tap, and the whole site changes its look. Watch.`, ar: `هذا الجزء الذي يعجبني أكثر. لمسة واحدة، ويتغيّر شكل الموقع بالكامل. شاهد.` };
      case 'tour': return { en: `No endless scrolling here. Tap a section and you're there: ${list(labels)}.`, ar: `لا تمرير بلا نهاية هنا. اختر القسم وستكون فيه مباشرةً: ${listAr(labels)}.` };
      case 'tabs': return { en: `Everything sits in these tabs: ${list(labels)}. Flip through them in seconds.`, ar: `كل شيء في هذه التبويبات: ${listAr(labels)}. تنقّل بينها في ثوانٍ.` };
      case 'gallery': return { en: `Swipe, and the next item shows up. Simple.`, ar: `مرّر، وسيظهر العنصر التالي. بهذه البساطة.` };
      case 'language': return { en: `And here's the trick: one tap, and the whole site is in ${targetEn}.`, ar: `وهنا المفاجأة: لمسة واحدة، والموقع بالكامل بال${targetAr}.` };
      default: return { en: `${noDot(scene.title)}. It responds the moment you touch it.`, ar: `${noDot(scene.title)}. تستجيب الصفحة لحظة تلمسها.` };
    }
  }
  if (mode === 'story') {
    switch (scene.kind) {
      case 'intro': return { en: `Every visit to a website begins with a question: will this be worth the time? ${site} answers the moment the page opens: ${offer}.`, ar: `كل زيارة لموقع تبدأ بسؤال: هل يستحق هذا وقتي؟ يجيب موقع ${site} لحظة تُفتح الصفحة: ${offer}.` };
      case 'toggle': return { en: `Not every visitor arrives with the same question. ${site} makes room for both: ${a}, or ${c}.`, ar: `ليس كل زائر يصل بالسؤال نفسه. يفسح موقع ${site} المجال للاثنين: ${a} أو ${c}.` };
      case 'theme': return { en: `A site should feel like the people behind it. One tap changes the mood of the entire page to ${name}.`, ar: `ينبغي أن يعكس الموقع أصحابه. لمسة واحدة تغيّر مزاج الصفحة كلها إلى ${name}.` };
      case 'tour': return { en: `The story unfolds at your own pace: ${list(labels)}, each one step away.`, ar: `تتّسع القصة بوتيرتك أنت: ${listAr(labels)}، وكل منها على بُعد خطوة.` };
      case 'tabs': return { en: `Related ideas sit side by side: ${list(labels)}. Nothing is hidden more than a click deep.`, ar: `تجلس الأفكار المتقاربة جنباً إلى جنب: ${listAr(labels)}. لا شيء أبعد من نقرة.` };
      case 'gallery': return { en: `The work shows itself one piece at a time, so each piece gets its moment.`, ar: `يُعرض العمل قطعةً واحدة في كل مرة، لتنال كل قطعة لحظتها.` };
      case 'language': return { en: `And when the day needs another language, one tap brings the whole site into ${targetEn}.`, ar: `وحين يحتاج اليوم إلى لغة أخرى، لمسة واحدة تنقل الموقع كله إلى ${targetAr}.` };
      default: return { en: `${noDot(scene.title)}. A small detail, and part of the whole.`, ar: `${noDot(scene.title)}. تفصيل صغير، وجزء من الصورة الكاملة.` };
    }
  }
  switch (scene.kind) {
    case 'intro': return { en: `This is ${site}${withAudience}. ${offer}.`, ar: audience(b) ? `هذا هو موقع ${site}، صُمّم من أجل ${audience(b)}. ${offer}.` : `هذا هو موقع ${site}. ${offer}.` };
    case 'toggle': return { en: `A single switch adapts the page for ${a} and ${c}, so each visitor sees what matters to them.`, ar: `مفتاح واحد يكيّف الصفحة لكل من ${a} و${c}، ليرى كل زائر ما يهمّه.` };
    case 'theme': return { en: `A theme switcher restyles the whole site in one tap. Here it moves to the ${name} theme.`, ar: `مبدّل مظهر يغيّر تصميم الموقع بالكامل بلمسة واحدة، وهنا ينتقل إلى مظهر ${name}.` };
    case 'tour': return { en: `The navigation jumps straight to ${list(labels)}. Every section stays one click away.`, ar: `تنقلك القائمة مباشرةً إلى ${listAr(labels)}. وكل قسم على بُعد نقرة واحدة.` };
    case 'tabs': return { en: `Tabs keep ${list(labels)} side by side, so comparing them takes seconds.`, ar: `التبويبات تضع ${listAr(labels)} جنباً إلى جنب، فالمقارنة بينها لا تستغرق سوى ثوانٍ.` };
    case 'gallery': return { en: `A gallery steps through its items one at a time, so nothing scrolls past unseen.`, ar: `معرض يتنقّل بين عناصره واحداً تلو الآخر، فلا يفوت شيء.` };
    case 'language': return { en: `One tap switches the whole site to ${targetEn}, copy and layout together.`, ar: `لمسة واحدة تنقل الموقع كاملاً إلى ${targetAr}، النص والتصميم معاً.` };
    default: return { en: `${noDot(scene.title)}. The page responds as soon as it is used.`, ar: `${noDot(scene.title)}. تستجيب الصفحة بمجرد استخدامها.` };
  }
}

function kicker(scene: Scene, mode: CreativeMode, ctx: Ctx): string {
  const { labels, name, brief: b } = ctx;
  const lang = langOf(scene);
  if (mode === 'viral') {
    const map: Partial<Record<Scene['kind'], string>> = { intro: b.siteName, toggle: `${labels[1] ?? ''} / ${labels[0] ?? ''}`, theme: `Theme · ${name}`, tour: 'Jump to a section', tabs: 'Tabs', gallery: 'Gallery', language: lang };
    return map[scene.kind] ?? scene.title.slice(0, 42);
  }
  if (mode === 'story') {
    const map: Partial<Record<Scene['kind'], string>> = { intro: 'The beginning', toggle: 'Two paths', theme: 'A change of mood', tour: 'Your pace', tabs: 'Side by side', gallery: 'One at a time', language: 'Another language' };
    return map[scene.kind] ?? scene.title.slice(0, 42);
  }
  return scene.title.length > 44 ? `${scene.title.slice(0, 41)}…` : scene.title;
}

export function writeHooks(mode: CreativeMode, ctx: Ctx): Hook[] {
  const { brief: b, duration: T } = ctx;
  const site = b.siteName;
  const host = b.hostname;
  const headline = noDot(readable(b.headline, b)) || site;
  const offer = noDot(readable(b.offer, b));
  const first = b.interactions[0];
  if (mode === 'viral') {
    return [
      { id: 'h1', angle: 'curiosity', narration: { en: `${headline}. Does the site live up to that? Let's look.`, ar: `«${headline}». هل يفي الموقع بهذا الوعد؟ فلننظر.` } },
      { id: 'h2', angle: 'direct', narration: { en: `This is ${site}, and in about ${T} seconds you'll see all of it.`, ar: `هذا موقع ${site}، وخلال نحو ${T} ثانية ستراه كاملاً.` } },
      { id: 'h3', angle: 'feature', narration: first ? { en: `${site} has ${first} built right in. Watch what happens when I use it.`, ar: `يضمّ موقع ${site} ${first === 'a language switch' ? 'مبدّل لغة' : first === 'a theme switcher' ? 'مبدّل مظهر' : first === 'an audience switch' ? 'مفتاحاً للجمهور' : first === 'tabs' ? 'تبويبات' : 'قائمة تنقّل'} بشكل مدمج. شاهد ما يحدث عند استخدامه.` } : { en: `${site}, from the first pixel to the last interaction.`, ar: `${site}، من أول بكسل إلى آخر تفاعل.` } },
    ];
  }
  if (mode === 'story') {
    return [
      { id: 'h1', angle: 'question', narration: { en: `What makes a website feel like it was made for you? ${site} offers one answer.`, ar: `ما الذي يجعل الموقع يبدو وكأنه صُنع من أجلك؟ يقدّم موقع ${site} إجابة واحدة.` } },
      { id: 'h2', angle: 'reveal', narration: { en: `Meet ${site}. ${offer}.`, ar: `تعرّف على ${site}. ${offer}.` } },
      { id: 'h3', angle: 'idea', narration: { en: `Some sites simply work harder. ${site} is built around one idea: ${headline}.`, ar: `بعض المواقع تعمل بجدّ أكبر. بُني موقع ${site} حول فكرة واحدة: «${headline}».` } },
    ];
  }
  return [
    { id: 'h1', angle: 'promise', narration: { en: `${headline}. ${offer === headline ? '' : `${offer}.`}`.trim(), ar: offer === headline || !offer ? `«${headline}»، هذا ما يعد به الموقع.` : `«${headline}». هذا ما يعد به الموقع: ${offer}.` } },
    { id: 'h2', angle: 'orientation', narration: { en: `A short look at ${site}: what it offers, and how it moves.`, ar: `نظرة قصيرة على ${site}: ما يقدّمه، وكيف يتحرّك.` } },
    { id: 'h3', angle: 'audience', narration: audience(b) ? { en: `${site}, made for ${audience(b)}. Here is what that looks like.`, ar: `${site}، صُنع من أجل ${audience(b)}. هكذا يبدو ذلك.` } : { en: `${host} states its offer up front. Here is how the site works.`, ar: `يعرض ${host} ما يقدّمه من البداية. هكذا يعمل الموقع.` } },
  ];
}

function writeCta(mode: CreativeMode, b: CreativeBrief): Script['cta'] {
  const host = b.hostname;
  if (mode === 'viral') return { en: `Go try ${host}, and see which part you would click first.`, ar: `جرّب ${host} بنفسك، وانظر أي جزء ستضغط عليه أولاً.` };
  if (mode === 'story') return { en: `Visit ${host}, and see how it feels to use.`, ar: `زر ${host}، واقرأ بنفسك كيف يبدو استخدامه.` };
  return { en: `See it for yourself at ${host}.`, ar: `شاهد الموقع بنفسك على ${host}.` };
}

function writePack(mode: CreativeMode, b: CreativeBrief, ctx: Ctx): Pick<Script, 'title' | 'description' | 'captionCopy' | 'hashtags'> {
  const site = b.siteName;
  const headline = noDot(b.headline);
  const offer = noDot(b.offer);
  const tag = `#${site.replace(/[^A-Za-z0-9]/g, '')}`;
  if (mode === 'viral') return { title: `${site} in ${ctx.duration} seconds`, description: `${headline}. A quick look at ${b.hostname}.`, captionCopy: `${headline}. ${writeCta(mode, b).en}`, hashtags: [tag, '#WebDesign', '#WebsiteTour', '#Shorts'].filter((h) => h.length > 1) };
  if (mode === 'story') return { title: `The idea behind ${site}`, description: `${headline}. ${offer}.`, captionCopy: `${headline}. ${offer}.`, hashtags: [tag, '#BrandStory', '#WebDesign'].filter((h) => h.length > 1) };
  return { title: `${site} — ${offer}`.slice(0, 95), description: `${offer}. A short guided tour of ${b.hostname}.`, captionCopy: `${offer}. ${writeCta(mode, b).en}`, hashtags: [tag, '#ProductDemo', '#WebsiteTour'].filter((h) => h.length > 1) };
}

/** Writes a complete script for the chosen scenes. */
export function writeRulesScript(brief: CreativeBrief, plan: Plan, options: CreativeOptions, scenes: Scene[] = selectScenes(plan, options, brief.language)): Script {
  const ctxFor = (scene: Scene): Ctx => {
    const labels = clickLabels(scene);
    const rawName = labels[0] ?? (scene.kind === 'theme' ? scene.title.replace(/^Try the | theme$/gi, '') : '');
    return { brief, labels, name: rawName.split(/[(:]/)[0].trim(), duration: options.duration };
  };
  const hooks = writeHooks(options.mode, { brief, labels: [], name: '', duration: options.duration });
  // Arabic narration of a non-Arabic page opens on the hook written in Arabic rather than one that quotes the English headline.
  const arabicPage = /^ar/i.test(brief.pageLang || '') || ARABIC.test(brief.headline);
  // Whichever language cannot quote the page's own words opens on the orientation hook instead of the one that quotes it.
  const selectedHook = options.mode === 'professional' && (brief.language === 'ar' ? !arabicPage : arabicPage) ? 1 : 0;
  const scriptScenes: ScriptScene[] = scenes.map((scene, i) => {
    const ctx = ctxFor(scene);
    const narration = i === 0 ? hooks[selectedHook].narration : writeScene(scene, options.mode, ctx);
    return { id: scene.id, visual: scene.steps.map((s) => (s.action === 'click' ? `Click "${s.label}"` : s.action === 'scroll' ? `Scroll ${s.to === 'bottom' ? 'down' : s.to === 'top' ? 'up' : 'to the section'}` : s.action === 'wait' ? `Hold ${(s.ms / 1000).toFixed(1)}s` : s.action === 'press' ? `Press ${s.key}` : s.action === 'type' || s.action === 'search' ? `Type "${s.text}"` : s.action === 'navigate' ? `Open ${s.url.replace(/^https?:\/\/[^/]+/, '').slice(0, 40) || '/'}` : s.action === 'hover' ? `Hover "${s.label}"` : '')).join(' → '), narration, onScreenText: kicker(scene, options.mode, ctx), opening: i === 0 };
  });
  const lang = brief.language;
  const script: Script = {
    version: 1,
    mode: options.mode,
    duration: options.duration,
    platform: options.platform,
    brief,
    hooks,
    selectedHook,
    scenes: scriptScenes,
    cta: writeCta(options.mode, brief),
    ...writePack(options.mode, brief, { brief, labels: [], name: '', duration: options.duration }),
    estimatedDurationSec: estimateDuration(scriptScenes, plan, options.mode, lang),
    generator: 'rules',
    warnings: brief.unknown.map((u) => `The page does not say ${u}; the script stays generic about it.`),
  };
  return fitToDuration(script, plan, lang);
}

/** Re-estimates a script's length. Scenes are no longer dropped before anything is spoken: every line is brought to
 *  its fair share of the target when the script is written (`fitLines`), and once the narration exists the timeline
 *  alone decides which scenes the target keeps, by measured clip length and director priority. */
export function fitToDuration<T extends { scenes: ScriptScene[]; estimatedDurationSec: number; warnings: string[] }>(script: T, plan: Plan, lang: Exclude<NarrationLang, 'none'>): T {
  const estimate = estimateDuration(script.scenes, plan, (script as { mode?: CreativeMode }).mode ?? 'professional', lang);
  return { ...script, estimatedDurationSec: Math.round(estimate * 10) / 10 };
}

/** Replaces the opening line with the chosen hook. */
export function applyHook(script: Script, index: number): Script {
  const hook = script.hooks[index];
  if (!hook || !script.scenes.length) return script;
  const scenes = script.scenes.map((s, i) => (i === 0 ? { ...s, narration: { ...hook.narration }, opening: true } : s));
  return { ...script, selectedHook: index, scenes };
}

/** Hook text for the opening scene, used by the cold-open card. */
export function openingLine(script: Script, lang: Exclude<NarrationLang, 'none'>): string {
  return script.hooks[script.selectedHook]?.narration[lang] ?? script.scenes[0]?.narration[lang] ?? '';
}
