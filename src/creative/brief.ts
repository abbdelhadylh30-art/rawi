/**
 * The content brief: every verbatim fact a script is allowed to build on.
 * Scripts may rephrase these facts but never add to them, so the brief is also
 * the reference the grounding check validates against.
 */
import type { CreativeBrief, CreativeOptions, NarrationLang, Plan, Scene } from '../types.ts';

/** Verbatim text collected from the entry page by `collectEvidenceInPage`. */
export interface PageEvidence {
  title: string;
  description: string;
  siteName: string;
  ogTitle: string;
  lang: string;
  wordCount: number;
  headline: string;
  headings: string[];
  nav: string[];
  ctas: string[];
  paragraphs: string[];
  listItems: string[];
  scrollHeight: number;
}

export const INTERACTION_LABELS: Record<Scene['kind'], string | null> = {
  intro: null,
  language: 'a language switch',
  theme: 'a theme switcher',
  toggle: 'an audience switch',
  tour: 'section navigation',
  tabs: 'tabs',
  gallery: 'a gallery',
  search: 'a search box',
  listing: 'a listing to browse',
  detail: 'an item page',
  journey: 'a multi-page journey',
  feature: 'a product feature',
  navigate: 'section navigation',
  custom: null,
};

const clean = (s: string) => s.replace(/\s+/g, ' ').trim();
const firstSentence = (text: string, max = 110): string => {
  const t = clean(text);
  if (!t) return '';
  const m = /^.+?[.!?](\s|$)/.exec(t);
  let sentence = clean(m ? m[0] : t);
  if (sentence.length > max) sentence = `${sentence.slice(0, max - 1).replace(/\s+\S*$/, '')}…`;
  return sentence;
};

/** First sentence of a text, cut at a word boundary (no ellipsis) so a page's own words can be spoken as a scene line. */
export function sentenceForSpeech(text: string, max = 110): string {
  const t = clean(text);
  if (!t) return '';
  const m = /^.+?[.!?](?=\s|$)/.exec(t);
  let sentence = m ? clean(m[0]) : t;
  if (sentence.length > max) sentence = sentence.slice(0, max).replace(/\s+\S*$/, '').replace(/[,;:–—-\s]+$/, '');
  return sentence;
}

/** The best short phrase on the page for what the site offers. */
export function offerOf(ev: Pick<PageEvidence, 'description' | 'ogTitle' | 'headline' | 'siteName' | 'headings' | 'title'>): string {
  const fromDescription = firstSentence(ev.description, 120);
  if (fromDescription && !/^(home|welcome|website|official)/i.test(fromDescription)) return fromDescription.replace(/[.!?]+$/, '');
  const heading = ev.headings.find((h) => h !== ev.headline && h.length >= 12 && h.length <= 90);
  if (heading) return heading;
  if (ev.ogTitle && ev.ogTitle !== ev.title) return clean(ev.ogTitle);
  return ev.headline ? clean(ev.headline) : ev.siteName;
}

export function buildBrief(ev: PageEvidence, plan: Plan | undefined, options: CreativeOptions, url: string, language: Exclude<NarrationLang, 'none'>): CreativeBrief {
  const dedupe = (items: string[], max: number, maxLength = 80) => Array.from(new Set(items.map(clean).filter((s) => s.length >= 2 && s.length <= maxLength))).slice(0, max);
  const interactions = Array.from(new Set((plan?.scenes ?? []).map((s) => INTERACTION_LABELS[s.kind]).filter((x): x is string => Boolean(x))));
  const unknown: string[] = [];
  if (!ev.description && !ev.headline) unknown.push('what the site offers');
  if (!options.audience && !/\bfor\b/i.test(ev.description)) unknown.push('who it is for');
  if (!interactions.length) unknown.push('interactive features');
  const hostname = new URL(url).hostname;
  return {
    siteName: ev.siteName || hostname,
    hostname,
    url,
    headline: clean(ev.headline),
    description: clean(ev.description).slice(0, 400),
    title: clean(ev.title),
    offer: offerOf(ev),
    language,
    pageLang: ev.lang || '',
    audience: clean(options.audience ?? ''),
    tone: clean(options.tone ?? ''),
    nav: dedupe(ev.nav, 10),
    ctas: dedupe(ev.ctas, 6),
    sectionHeadings: dedupe(ev.headings, 12),
    // Paragraphs may run longer than labels: a page's own sentence is the most useful fact a script has.
    paragraphs: dedupe(ev.paragraphs, 8, 170).map((p) => p.slice(0, 240)),
    listItems: dedupe(ev.listItems, 10),
    interactions,
    wordCount: ev.wordCount,
    scrollHeight: ev.scrollHeight,
    unknown,
  };
}

/** One lowercase blob of every fact in the brief, for membership checks. */
export function evidenceText(brief: CreativeBrief): string {
  return [
    brief.siteName, brief.hostname, brief.headline, brief.description, brief.title, brief.offer, brief.audience,
    ...brief.nav, ...brief.ctas, ...brief.sectionHeadings, ...brief.paragraphs, ...brief.listItems,
  ].join(' \n ').toLowerCase();
}
