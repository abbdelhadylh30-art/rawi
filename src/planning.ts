/**
 * Planning helpers shared by the runner and the server: the selection, the director call with
 * its rule-based fallback, the model review of the script, and the blockers that stop approval.
 */
import { CARD_SECONDS, estimateDuration } from './creative/rules.ts';
import { sentenceForSpeech } from './creative/brief.ts';
import { judgeScript } from './creative/evaluate.ts';
import { failingLines, scriptBlockers } from './creative/ground.ts';
import type { LlmConfig } from './creative/llm.ts';
import { writeScript } from './creative/scriptwriter.ts';
import { buildPlan, type Candidate } from './director.ts';
import { canonicalUrl } from './intelligence/url.ts';
import { annotateRulePlan, directWithAI as direct, evidenceFromAnalysis, knownUrlsOf } from './ai/director.ts';
import { scrollEnd } from './ai/validate.ts';
import { DEFAULT_CREATIVE, normalizeInput } from './capture.ts';
import type { Control, Selection, WebsiteAnalysis } from './intelligence/types.ts';
import type { CreativeOptions, NarrationLang, Plan, Review, Scene, Script } from './types.ts';

/** Approval was refused because of blockers; the user may override explicitly. */
export class ApprovalBlocked extends Error {
  blockers: string[];
  constructor(blockers: string[]) {
    super(`Approval is blocked until these are addressed or explicitly overridden: ${blockers.slice(0, 3).join(' · ')}`);
    this.name = 'ApprovalBlocked';
    this.blockers = blockers;
  }
}

export const emptyReview = (): Review => ({ source: 'none', label: 'Not reviewed', score: null, scores: {}, notes: {}, blockers: [], reviewedAt: new Date().toISOString() });

/** What to show when the user has not chosen: the accessible segments Rawi recommends. */
export function defaultSelection(analysis: WebsiteAnalysis): Selection {
  const recommended = analysis.recommendations.segmentIds;
  const accessible = analysis.segments.filter((s) => s.accessible);
  const segmentIds = recommended.filter((id) => accessible.some((s) => s.id === id));
  const fallback = accessible.filter((s) => s.creativeValue === 'high' || s.creativeValue === 'medium').map((s) => s.id);
  return { segmentIds: segmentIds.length ? segmentIds : fallback, featureIds: analysis.features.filter((f) => f.demonstrable && f.audienceValue === 'high').map((f) => f.id).slice(0, 6), workflowIds: analysis.workflows.filter((w) => w.demonstrable).map((w) => w.id).slice(0, 3) };
}

/** The explorer's controls in the shape the rule-based director reads. */
export function controlsToCandidates(page: WebsiteAnalysis['pages'][number]): Candidate[] {
  return page.controls.slice(0, 150).map((c: Control) => ({ tag: c.tag, role: c.role, text: c.label, ariaLabel: c.ariaLabel ?? '', title: '', href: c.href ?? '', inputType: '', placeholder: '', id: c.selector ? c.selector.replace(/^#/, '') : '', cls: '', groupSize: c.groupSize, pressed: c.pressed, inNav: c.inNav, y: c.y }));
}

/** The built-in director over the entry page as the explorer read it, plus deterministic journey scenes
 *  through the selected segments (browse the listing, open an item) when the map offers them. */
export function rulePlanFromMap(analysis: WebsiteAnalysis, selection: Selection = defaultSelection(analysis)): Plan {
  const entry = analysis.pages[0];
  const base = annotateRulePlan(buildPlan({ url: analysis.entryUrl, siteName: analysis.siteName, headline: entry.headings.find((h) => h.level === 'H1')?.text ?? '', description: entry.description, candidates: controlsToCandidates(entry), pageLang: entry.lang, scrollable: entry.scrollHeight > 1100 }), analysis);
  const chosen = new Set(selectedPages(analysis, selection));
  const listing = analysis.pages.find((p) => p.type === 'listing' && p.status === 'ok' && !p.authRequired && p.id !== entry.id && chosen.has(p.id)) ?? analysis.pages.find((p) => p.type === 'listing' && p.status === 'ok' && p.id !== entry.id);
  if (!listing) return base;
  const detail = analysis.pages.find((p) => p.type === 'detail' && p.status === 'ok' && !p.authRequired && (p.finalUrl || p.url).startsWith((listing.finalUrl || listing.url).replace(/\/$/, '') + '/'));
  // The placeholder is the page's own first sentence, kept short enough to be spoken as a scene line.
  const line = (p: typeof entry, fallback: string) => ({ en: sentenceForSpeech(p.description) || `${analysis.siteName}: ${p.title}`.slice(0, 110), ar: fallback });
  const scenes: Scene[] = [
    ...base.scenes.slice(0, 2),
    {
      id: 'map-browse', kind: 'listing' as const, title: `Browse ${listing.title.split(/\s+[|–—»-]\s+/)[0]?.trim().slice(0, 50) || 'the listing'}`.slice(0, 70), url: canonicalUrl(listing.finalUrl || listing.url),
      steps: [{ action: 'wait', ms: 700 }, { action: 'scroll', to: scrollEnd(listing), ms: Math.min(6000, listing.scrollHeight / 300) }, { action: 'scroll', to: 'top', ms: 1200 }] as Scene['steps'],
      holdMs: 1500, narration: line(listing, 'تصفح القائمة على الموقع.'),
      rationale: { why: 'the listing is the product', viewerLearns: 'what is on offer and how to narrow it', visual: 'the grid scrolling', placement: 'after the opening', priority: 4 },
    },
    ...(detail ? [{
      id: 'map-detail', kind: 'detail' as const, title: `Open ${detail.title.split(/\s+[|–—»-]\s+/)[0]?.trim().slice(0, 50) || 'an item'}`.slice(0, 70), url: canonicalUrl(detail.finalUrl || detail.url),
      steps: [{ action: 'wait', ms: 500 }, { action: 'scroll', to: scrollEnd(detail), ms: Math.min(6000, detail.scrollHeight / 300) }, { action: 'wait', ms: 1200 }] as Scene['steps'],
      holdMs: 1500, narration: line(detail, 'افتح عنصراً واحداً لترى تفاصيله.'),
      rationale: { why: 'shows what one item looks like', viewerLearns: 'the depth of detail per item', visual: 'an item page', placement: 'closes the browse journey', priority: 3 },
    }] : []),
    ...base.scenes.slice(2),
  ];
  return { ...base, scenes, notes: [...base.notes, `The map added a journey through “${listing.title.slice(0, 40)}”${detail ? ' and one item page' : ''}.`] };
}

export { scriptBlockers };

/** The model's opinion of the writing, labelled as such, plus the measured blockers. */
export async function modelReviewOf(script: Script | undefined, plan: Plan | undefined, llm: LlmConfig | null): Promise<Review | undefined> {
  if (!script) return undefined;
  const blockers = scriptBlockers(script, plan);
  if (!llm) return { ...emptyReview(), label: 'No AI review (no language model configured); approval gates still apply', blockers };
  try {
    const judged = await judgeScript(script, llm);
    type Key = 'script' | 'hook' | 'pacing' | 'accuracy';
    const weights: Record<Key, number> = { script: 0.15, hook: 0.15, pacing: 0.1, accuracy: 0.1 };
    const keys: Key[] = ['script', 'hook', 'pacing', 'accuracy'];
    const entries = keys.filter((k) => typeof judged[k] === 'number');
    const weightSum = entries.reduce((a, k) => a + weights[k], 0);
    const score = weightSum ? Math.round((entries.reduce((a, k) => a + (judged[k] as number) * weights[k], 0) / weightSum) * 100) / 10 : null;
    const scores = Object.fromEntries(entries.map((k) => [k, judged[k]])) as Review['scores'];
    return {
      source: 'model', label: 'AI review score — the model\u2019s opinion of the writing', score, scores, notes: judged.notes ?? {}, blockers,
      disclaimer: 'An AI review is not evidence of audience engagement. Only human reviewers and real viewing data can show whether a video works.',
      model: llm.model, reviewedAt: new Date().toISOString(),
    };
  } catch (err) {
    // An unreachable review model is not a claim failure: the deterministic gates (grounding) still apply,
    // the absence of a score is stated plainly, and approval stays possible without an override.
    const reason = err instanceof Error ? err.message : String(err);
    return { ...emptyReview(), label: `AI review unavailable — the review model could not be reached (${reason}). Approve only after reading the script yourself.`, blockers };
  }
}

export interface DirectOutcome {
  plan: Plan;
  script?: Script;
  review?: Review;
  creative: CreativeOptions;
  /** Which director produced the plan and why. */
  director: 'ai' | 'rules';
  note: string;
}

/** Plans scenes from the map: the AI director when configured and its plan validates, otherwise the rule-based director. */
export interface DirectOptionsWithHook {
  creative?: Partial<CreativeOptions>;
  narration: NarrationLang;
  director: 'ai' | 'rules';
  llm: LlmConfig | null;
  /** Test hook replacing the director model call. */
  complete?: (req: { system: string; user: string }) => Promise<unknown>;
  /** Test hook replacing the scriptwriter model call. */
  scriptComplete?: (req: { system: string; user: string }) => Promise<Partial<import('./creative/scriptwriter.ts').ModelScript>>;
}

export async function directFromMap(analysis: WebsiteAnalysis, selection: Selection, options: DirectOptionsWithHook): Promise<DirectOutcome> {
  const language: Exclude<NarrationLang, 'none'> = options.narration === 'ar' ? 'ar' : 'en';
  const creative = normalizeInput({ creative: { ...DEFAULT_CREATIVE, ...options.creative } }).creative ?? DEFAULT_CREATIVE;
  const budgetSec = Math.max(10, creative.duration - CARD_SECONDS[creative.mode] - 1);
  let plan: Plan;
  let director: 'ai' | 'rules' = 'rules';
  let note: string;
  if (options.director === 'ai' && (options.llm || options.complete)) {
    const outcome = await direct(analysis, selection, { creative, budgetSec, llm: options.llm, language, ...(options.complete ? { complete: options.complete } : {}) });
    if (outcome.fromModel && outcome.plan) {
      plan = { ...outcome.plan, notes: [`Planned by the AI director from the website map, centred on: ${describeSelection(analysis, selection)}.`, ...outcome.plan.notes, ...(outcome.removed.length ? [`${outcome.removed.length} proposed scene or step${outcome.removed.length === 1 ? '' : 's'} did not pass the safety validator and ${outcome.removed.length === 1 ? 'was' : 'were'} removed.`] : [])] };
      director = 'ai';
      note = 'ai';
    } else {
      plan = { ...rulePlanFromMap(analysis), notes: [`The AI director could not be used (${(outcome.error ?? 'its plan did not pass validation').replace(/[.\s]+$/, '')}). The rule-based director planned these scenes instead.`, ...rulePlanFromMap(analysis).notes.slice(1)] };
      note = `fallback: ${outcome.error ?? 'validation'}`;
    }
  } else {
    plan = { ...rulePlanFromMap(analysis), ...(options.director === 'ai' ? { notes: ['No language model is configured, so the rule-based director planned these scenes. Set RAWI_LLM_* to enable the AI director.', ...rulePlanFromMap(analysis).notes.slice(1)] } : {}) };
    note = 'rules';
  }
  const script = options.narration === 'none' ? undefined : await writeScript({ evidence: evidenceFromAnalysis(analysis, selectedPages(analysis, selection)), plan, options: creative, url: analysis.entryUrl, language }, options.scriptComplete ? { llm: null, complete: options.scriptComplete } : {});
  const review = await modelReviewOf(script, plan, options.llm);
  if (script) script.estimatedDurationSec = estimateDuration(script.scenes, plan, script.mode, language);
  return { plan, script, review, creative, director, note };
}

function selectedPages(analysis: WebsiteAnalysis, selection: Selection): string[] {
  const ids = new Set<string>(['p1']);
  for (const s of analysis.segments) if (selection.segmentIds.includes(s.id)) s.pageIds.forEach((id) => ids.add(id));
  for (const f of analysis.features) if (selection.featureIds.includes(f.id)) f.pageIds.forEach((id) => ids.add(id));
  for (const w of analysis.workflows) if (selection.workflowIds.includes(w.id)) w.steps.forEach((s) => ids.add(s.pageId));
  return analysis.pages.filter((p) => ids.has(p.id)).map((p) => p.id);
}

function describeSelection(analysis: WebsiteAnalysis, selection: Selection): string {
  const names = [...analysis.segments.filter((s) => selection.segmentIds.includes(s.id)).map((s) => s.title), ...analysis.features.filter((f) => selection.featureIds.includes(f.id)).map((f) => f.title), ...analysis.workflows.filter((w) => selection.workflowIds.includes(w.id)).map((w) => w.title)];
  return names.length ? names.slice(0, 4).join(', ') : 'the recommended segments';
}

export { knownUrlsOf };
