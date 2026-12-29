/**
 * The browser action validator. Every scene and step a model proposes is checked here before
 * it can be approved or recorded: pages must be ones the explorer discovered on the same site,
 * controls must be ones it saw and judged safe, typing is only allowed into search boxes, and
 * every narration line is grounded against the evidence the same way the scriptwriter's lines are.
 * Anything that fails is removed and recorded; a plan that fails as a whole is rejected so the
 * caller can fall back to the rule-based director.
 */
import { groundLine } from '../creative/ground.ts';
import { unsafeReason } from '../director.ts';
import type { CreativeBrief, Plan, Scene, Step, Target } from '../types.ts';
import type { Control, PageStructure, WebsiteAnalysis } from '../intelligence/types.ts';
import { canonicalUrl, keyOfSafe } from '../intelligence/url.ts';

const MAX_STEPS = 8;
const MAX_TEXT = 60;
const PRESS_KEYS = new Set(['Enter', 'Escape', 'ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft', 'Tab', ' ']);
const norm = (s: string | undefined) => (s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
const clean = (s: unknown, max: number) => (typeof s === 'string' ? s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max) : '');

export interface ValidationContext {
  entry: URL;
  analysis: WebsiteAnalysis;
  brief: CreativeBrief;
  /** Spoken length allowed for procedural counts such as "three scenes". */
  allowNumbers?: string[];
}

interface PageIndex { page: PageStructure; key: string }

/** Index of the pages and safe controls a plan may refer to. */
function indexPages(ctx: ValidationContext): Map<string, PageIndex> {
  const index = new Map<string, PageIndex>();
  for (const page of ctx.analysis.pages) {
    if (page.status !== 'ok') continue;
    const key = keyOfSafe(canonicalUrl(page.finalUrl || page.url));
    index.set(key, { page, key });
  }
  return index;
}

const samePage = (a: string, b: string) => canonicalUrl(a).split('#')[0] === canonicalUrl(b).split('#')[0];

/** The control on `page` a target points at, if it was seen and judged safe. A link to another discovered page
 *  (an item in a listing) counts as a control too: clicking it is how a visitor opens things. */
export function resolveControl(page: PageStructure, target: Target, pages?: Map<string, PageIndex>): Control | undefined {
  const matches = (c: Control) => {
    if (target.selector) return c.selector === target.selector;
    if (target.href && !(target.text || target.ariaLabel)) return (c.href ?? '') === target.href || samePage(c.href ?? '', target.href);
    const label = norm(c.ariaLabel || c.label);
    const want = norm(target.text || target.ariaLabel);
    if (!want) return false;
    if (target.ariaLabel && norm(c.ariaLabel) !== norm(target.ariaLabel) && !norm(c.ariaLabel).includes(norm(target.ariaLabel))) return false;
    // Labels are compared loosely as a fallback: a placeholder's ellipsis may come back as three dots.
    const byLabel = label === want || (want.length >= 3 && label.includes(want)) || (want.replace(/[^\p{L}\p{N}]/gu, '').length >= 6 && label.replace(/[^\p{L}\p{N}]/gu, '').includes(want.replace(/[^\p{L}\p{N}]/gu, '')));
    if (!byLabel) return false;
    return !target.href || samePage(c.href ?? '', target.href);
  };
  const found = page.controls.find((c) => c.safe && matches(c)) ?? page.controls.find(matches);
  if (found) return found;
  const wantHref = target.href;
  const wantText = target.text;
  // An item of a listing (a product, a property) resolves by its recorded text: a card sample quoted by the
  // model names a real item whose link the explorer saw.
  const cardItems = page.cards.flatMap((c) => c.items ?? []);
  // Card text is concatenated text nodes ("التحية" + "حي" → "التحيةحي"), so names are compared by their letters and
  // digits only, in either direction.
  const letters = (t: string) => norm(t).replace(/[^\p{L}\p{N}]/gu, '');
  const cardItem = wantText
    ? cardItems.find((l) => letters(l.text) === letters(wantText)) ?? cardItems.find((l) => { const a = letters(l.text); const b = letters(wantText); return (b.length >= 8 && a.includes(b)) || (a.length >= 12 && b.includes(a)); })
    : undefined;
  const link = wantHref
    ? page.links.find((l) => samePage(l.href, wantHref)) ?? cardItems.find((l) => samePage(l.href, wantHref))
    : cardItem ?? (wantText ? page.links.find((l) => norm(l.text) === norm(wantText)) ?? page.links.find((l) => norm(l.text).includes(norm(wantText))) : undefined);
  // Only links to pages the explorer actually read may be clicked; nothing leads the browser somewhere unseen.
  if (!link || (pages && !pages.has(keyOfSafe(canonicalUrl(link.href))))) return undefined;
  return { id: `link:${link.href}`, kind: 'link', label: link.text || 'link', tag: 'a', role: 'link', href: link.href, groupSize: 1, pressed: null, inNav: 'inNav' in link ? Boolean(link.inNav) : false, y: 0, safe: true };
}

/** The target a model wrote, however it encoded it: an object, a bare label string, or a step whose only pointer is its label. */
function targetOf(step: Record<string, unknown>): Target {
  const raw = step.target;
  if (typeof raw === 'string') return { text: clean(raw, 80) };
  const t = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const text = clean(t.text, 80) || clean(t.label, 80) || clean(t.name, 80) || clean(step.label, 80);
  const href = clean(t.href ?? step.href, 500);
  const ariaLabel = clean(t.ariaLabel, 80);
  const selector = clean(t.selector, 200);
  return { ...(ariaLabel ? { ariaLabel } : {}), ...(text ? { text } : {}), ...(selector ? { selector } : {}), ...(href ? { href } : {}) };
}

/** Where "scroll to the end" stops: a long page scrolled all the way lands on its footer or a sign-up form,
 *  so on long pages the footage stops in the content instead (about 55 % down). */
export const scrollEnd = (page: Pick<PageStructure, 'scrollHeight'>): number | 'bottom' => (page.scrollHeight >= 2400 ? Math.round(page.scrollHeight * 0.55) : 'bottom');

const sameOrigin = (url: string, origin: string) => {
  try { return new URL(url).origin === origin; } catch { return false; }
};

const queryOk = (text: string) => text.length >= 1 && text.length <= MAX_TEXT && !/[@<>{}\\$`]/.test(text) && !/\b(password|secret|token|api[-_ ]?key)\b/i.test(text);

/** Prunes one scene; returns null when nothing safe is left. */
export function validateScene(scene: Scene, ctx: ValidationContext, pages: Map<string, PageIndex>): { scene: Scene | null; removed: Array<{ sceneId: string; reason: string }>; note?: string } {
  const removed: Array<{ sceneId: string; reason: string }> = [];
  const origin = ctx.entry.origin;
  let url = scene.url ?? ctx.entry.href;
  if (!sameOrigin(url, origin)) return { scene: null, removed: [{ sceneId: scene.id, reason: 'the page is on another site' }] };
  let pageKey = keyOfSafe(canonicalUrl(url));
  if (!pages.has(pageKey)) return { scene: null, removed: [{ sceneId: scene.id, reason: 'the page was not discovered during exploration' }] };
  url = canonicalUrl(url);
  const steps: Step[] = [];
  for (const raw of Array.isArray(scene.steps) ? scene.steps.slice(0, MAX_STEPS) : []) {
    const step = raw as Record<string, unknown>;
    const action = String(step.action ?? '');
    const page = pages.get(pageKey)?.page as PageStructure | undefined;
    if (!page) break;
    if (action === 'wait') {
      const ms = Math.max(200, Math.min(5_000, Number(step.ms) || 800));
      steps.push({ action: 'wait', ms });
    } else if (action === 'scroll') {
      const to = step.to === 'top' ? 'top' : step.to === 'bottom' ? scrollEnd(page) : Math.max(0, Math.min(20_000, Number(step.to) || 0));
      steps.push({ action: 'scroll', to, ...(Number(step.ms) ? { ms: Math.max(500, Math.min(8_000, Number(step.ms))) } : {}) });
    } else if (action === 'press') {
      if (PRESS_KEYS.has(String(step.key))) steps.push({ action: 'press', key: String(step.key), label: clean(step.label, 40) || String(step.key) });
      else removed.push({ sceneId: scene.id, reason: `key "${clean(step.key, 20)}" is not allowed` });
    } else if (action === 'navigate') {
      const target = clean(step.url, 500);
      if (target && sameOrigin(target, origin) && pages.has(keyOfSafe(canonicalUrl(target)))) {
        steps.push({ action: 'navigate', url: canonicalUrl(target), ...(Number(step.ms) ? { ms: Math.max(500, Math.min(8_000, Number(step.ms))) } : {}) });
        pageKey = keyOfSafe(canonicalUrl(target));
      } else removed.push({ sceneId: scene.id, reason: `navigation to "${target.slice(0, 60)}" is not a discovered page of this site` });
    } else if (action === 'click' || action === 'hover' || action === 'type' || action === 'search') {
      const target = targetOf(step);
      const control = resolveControl(page, target, pages);
      const label = clean(step.label, 60) || clean(target.text || target.ariaLabel, 60) || clean(control?.label, 60);
      if (!control) { removed.push({ sceneId: scene.id, reason: `${action} "${clean(target.text || target.ariaLabel || target.selector || target.href || label, 40)}" is not a control or item link on this page` }); continue; }
      if (!control.safe) { removed.push({ sceneId: scene.id, reason: `"${label}" is not used (${control.unsafeReason})` }); continue; }
      const unsafe = unsafeReason(label, control.href ?? '', origin);
      if (unsafe) { removed.push({ sceneId: scene.id, reason: `"${label}" ${unsafe}` }); continue; }
      // A link to another discovered page takes the scene there: later steps act on the new page.
      if (action === 'click' && control.href) pageKey = keyOfSafe(canonicalUrl(control.href));
      if (action === 'click' || action === 'hover') steps.push({ action, target: control.selector ? { selector: control.selector } : { ...(control.ariaLabel ? { ariaLabel: control.ariaLabel } : {}), text: control.label, ...(control.href ? { href: control.href } : {}) }, label });
      else {
        // Typing is only ever allowed into a search box; nothing is submitted to a form.
        if (control.kind !== 'search') { removed.push({ sceneId: scene.id, reason: `"${label}" is not a search box, so nothing is typed into it` }); continue; }
        const text = clean(step.text, MAX_TEXT);
        if (!queryOk(text)) { removed.push({ sceneId: scene.id, reason: 'the search query is empty, too long or contains disallowed characters' }); continue; }
        steps.push({ action: 'search', target: control.selector ? { selector: control.selector } : { ...(control.ariaLabel ? { ariaLabel: control.ariaLabel } : {}), text: control.label }, text, label });
      }
    } else removed.push({ sceneId: scene.id, reason: `unknown action "${clean(action, 20)}"` });
  }
  if (!steps.length) return { scene: null, removed: [...removed, { sceneId: scene.id, reason: 'no safe steps were left' }] };
  // Narration must be grounded like any other line; a failing line falls back to the page's own words.
  const page = (pages.get(pageKey) as PageIndex).page;
  const fallback = { en: page.description ? page.description.split(/(?<=[.!?])\s/)[0].slice(0, 160) : `${ctx.analysis.siteName}. ${page.headings[0]?.text ?? ''}`.trim(), ar: `هذه صفحة «${(page.title || ctx.analysis.siteName).slice(0, 60)}» في موقع ${ctx.analysis.siteName}.` };
  const narration = { en: clean(scene.narration?.en, 240) || fallback.en, ar: clean(scene.narration?.ar, 240) || fallback.ar };
  const checked = {
    en: groundLine(narration.en, ctx.brief, 'en', { allowNumbers: ctx.allowNumbers }).ok ? narration.en : fallback.en,
    ar: groundLine(narration.ar, ctx.brief, 'ar', { allowNumbers: ctx.allowNumbers }).ok ? narration.ar : fallback.ar,
  };
  const holdMs = Math.max(600, Math.min(8_000, Number(scene.holdMs) || 2_000));
  const title = clean(scene.title, 80) || page.title.slice(0, 80) || ctx.analysis.siteName;
  // A scene left with nothing but holds would film a still frame; when the page is long enough, scroll through it instead.
  let finalSteps = steps;
  let note: string | undefined;
  if (steps.every((s) => s.action === 'wait') && page.scrollHeight >= 1100 && steps.reduce((a, s) => a + (s.action === 'wait' ? s.ms : 0), 0) >= 1500) {
    finalSteps = [{ action: 'wait', ms: 600 }, { action: 'scroll', to: scrollEnd(page), ms: Math.round(Math.min(5_000, Math.max(2_000, (page.scrollHeight - 900) / 300))) }, { action: 'wait', ms: 600 }];
    note = `“${title}” was left with only holds after validation; a scroll through the page was added so it shows its content.`;
  }
  return {
    scene: {
      id: clean(scene.id, 40) || `scene-${steps.length}`,
      kind: scene.kind, title, narration: checked, url, steps: finalSteps, holdMs,
      ...(scene.rationale ? { rationale: { why: clean(scene.rationale.why, 240), viewerLearns: clean(scene.rationale.viewerLearns, 240), visual: clean(scene.rationale.visual, 240), placement: clean(scene.rationale.placement, 240), priority: Math.max(1, Math.min(5, Number(scene.rationale.priority) || 3)) } } : {}),
    },
    removed,
    ...(note ? { note } : {}),
  };
}

/** The opening scene is never the first to go when time is short, whatever number the model gave it. */
export function protectOpening(scene: Scene, index: number): Scene {
  if (index !== 0) return scene;
  const priority = Math.max(4, scene.rationale?.priority ?? 4);
  return { ...scene, rationale: { why: '', viewerLearns: '', visual: '', placement: '', ...(scene.rationale ?? {}), priority } };
}

/** Seconds a scene occupies before narration: its steps and its hold. */
export function sceneActionSeconds(scene: Scene): number {
  return scene.steps.reduce((a, s) => a + (s.action === 'wait' ? s.ms / 1000 : s.action === 'scroll' ? (s.ms ?? 3000) / 1000 : s.action === 'navigate' ? (s.ms ?? 1500) / 1000 + 1.2 : s.action === 'search' ? 2.8 : 1.2), 0) + scene.holdMs / 1000;
}

/** Validates every scene, then drops the lowest-priority scenes until the plan fits its time budget. */
export function validatePlan(plan: Plan, ctx: ValidationContext, budgetSec: number): { plan: Plan | null; removed: Array<{ sceneId: string; reason: string }> } {
  const pages = indexPages(ctx);
  const removed: Array<{ sceneId: string; reason: string }> = [];
  const scenes: Scene[] = [];
  for (const scene of Array.isArray(plan.scenes) ? plan.scenes.slice(0, 10) : []) {
    const result = validateScene(scene, ctx, pages);
    removed.push(...result.removed);
    if (result.scene) scenes.push(protectOpening(result.scene, scenes.length));
  }
  if (scenes.length < 2) return { plan: null, removed };
  const validatorNotes: string[] = [];
  for (const scene of Array.isArray(plan.scenes) ? plan.scenes.slice(0, 10) : []) { const n = validateScene(scene, ctx, pages).note; if (n) validatorNotes.push(n); }
  const notes = [...validatorNotes, ...(Array.isArray(plan.notes) ? plan.notes : []).map((n) => clean(n, 240)).filter(Boolean)].slice(0, 12);
  let kept = scenes;
  const seconds = () => kept.reduce((a, s) => a + sceneActionSeconds(s), 0);
  while (kept.length > 2 && seconds() > budgetSec) {
    let drop = 1;
    // Among equally expendable scenes the last one goes first, so the front of the journey stays intact.
    for (let i = 2; i < kept.length; i++) if ((kept[i].rationale?.priority ?? 3) <= (kept[drop].rationale?.priority ?? 3)) drop = i;
    removed.push({ sceneId: kept[drop].id, reason: `dropped to respect the time budget (lowest director priority)` });
    kept = kept.filter((_, i) => i !== drop);
  }
  const skipped = (Array.isArray(plan.skipped) ? plan.skipped : []).map((s) => ({ label: clean(s.label, 60), reason: clean(s.reason, 120) })).slice(0, 20);
  return { plan: { version: 1, scenes: kept, notes, skipped, generator: 'ai', sources: plan.sources ?? { segmentIds: [], featureIds: [], workflowIds: [] }, removed }, removed };
}
