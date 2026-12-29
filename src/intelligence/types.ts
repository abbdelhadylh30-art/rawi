/**
 * Website intelligence: what Rawi learned about a site from exploring it.
 *
 * Everything here is derived from what was actually observed in the browser (verbatim page
 * text, real controls, real URLs). Each claim carries the evidence it rests on, a confidence
 * between 0 and 1, and the analysis says plainly what it could not reach or does not know.
 * Website content is untrusted data: it is stored as evidence text only, never executed.
 */

export type PageStatus = 'ok' | 'blocked' | 'error' | 'skipped';
export type PageType =
  | 'home' | 'listing' | 'detail' | 'pricing' | 'about' | 'contact' | 'services' | 'content' | 'auth' | 'account' | 'cart' | 'careers' | 'legal' | 'other';
export type Framework = 'nextjs' | 'nuxt' | 'react' | 'svelte' | 'angular' | 'static' | 'unknown';
export type ControlKind = 'search' | 'tab' | 'filter' | 'toggle' | 'select' | 'button' | 'link' | 'carousel' | 'menu' | 'input' | 'language';
export type CreativeValue = 'high' | 'medium' | 'low';
export type DemoComplexity = 'simple' | 'moderate' | 'complex';
export type Risk = 'safe' | 'careful' | 'unsafe';

export interface FormField {
  type: string;
  name: string;
  placeholder: string;
  label: string;
}

/** An interactive element observed on a page. Labels are verbatim; `safe` is the director's judgement. */
export interface Control {
  id: string;
  kind: ControlKind;
  label: string;
  tag: string;
  role: string;
  href?: string;
  selector?: string;
  ariaLabel?: string;
  group?: string;
  groupSize: number;
  pressed: boolean | null;
  inNav: boolean;
  /** Document offset from the top of the page, in CSS px. */
  y: number;
  safe: boolean;
  unsafeReason?: string;
}

export interface FormRecord {
  fields: FormField[];
  action?: string;
  hasPasswordField: boolean;
  hasSearchField: boolean;
}

export interface SectionRecord {
  heading: string;
  text: string;
  y: number;
}

export interface CardGroup {
  /** Selector the repeated items matched, e.g. `article` or `.property-card`. */
  selector: string;
  count: number;
  /** Verbatim titles of the first few items. */
  samples: string[];
  /** True when each item links somewhere (a listing of details), as opposed to plain text cards. */
  links: boolean;
  /** The first few items with the same-origin link each one leads to, so a plan can open one by clicking it. */
  items?: Array<{ text: string; href: string }>;
}

export interface PageLink {
  href: string;
  text: string;
  inNav: boolean;
  inHeader: boolean;
  inFooter: boolean;
}

export interface PageStructure {
  id: string;
  url: string;
  finalUrl: string;
  depth: number;
  status: PageStatus;
  httpStatus?: number;
  error?: string;
  title: string;
  description: string;
  lang: string;
  wordCount: number;
  scrollHeight: number;
  type: PageType;
  typeConfidence: number;
  authRequired: boolean;
  /** sha256 of the page's visible text; a change means the evidence is stale. */
  contentHash: string;
  loadMs: number;
  headings: Array<{ level: string; text: string }>;
  sections: SectionRecord[];
  nav: Array<{ label: string; href: string }>;
  footerLinks: Array<{ label: string; href: string }>;
  ctas: Array<{ label: string; href: string }>;
  forms: FormRecord[];
  controls: Control[];
  cards: CardGroup[];
  links: PageLink[];
  externalLinkCount: number;
  imageCount: number;
  framework: Framework;
  hasMobileMenu: boolean;
  /** Paths relative to the run directory. */
  screenshot?: { hero: string; mobileHero?: string };
}

/** A verbatim quote plus where it came from. */
export interface Evidence {
  id: string;
  pageId: string;
  kind: 'heading' | 'text' | 'link' | 'control' | 'form' | 'url' | 'meta' | 'observation';
  text: string;
  selector?: string;
}

export interface WebsiteSegment {
  id: string;
  title: string;
  purpose: string;
  pageIds: string[];
  featureIds: string[];
  interactionIds: string[];
  screenshotIds: string[];
  evidenceIds: string[];
  /** 0..1 — how sure Rawi is that these pages belong together and serve this purpose. */
  confidence: number;
  accessible: boolean;
  creativeValue: CreativeValue;
  demoComplexity: DemoComplexity;
  estimatedDemoSeconds: number;
  selected: boolean;
  notes?: string;
}

export interface Feature {
  id: string;
  title: string;
  description: string;
  pageIds: string[];
  controlIds: string[];
  evidenceIds: string[];
  /** Can be shown on camera without submitting, paying, logging in or leaving the site? */
  demonstrable: boolean;
  /** How to show it, in one sentence. */
  demonstration?: string;
  audienceValue: CreativeValue;
  risk: Risk;
  confidence: number;
}

export interface WorkflowStep {
  pageId: string;
  description: string;
  controlIds?: string[];
}

export interface Workflow {
  id: string;
  title: string;
  purpose: string;
  steps: WorkflowStep[];
  evidenceIds: string[];
  demonstrable: boolean;
  estimatedSeconds: number;
  requiresAuth: boolean;
  confidence: number;
}

export interface Claim {
  text: string;
  evidenceIds: string[];
  confidence: number;
}

export interface WebsiteAnalysis {
  version: 1;
  id: string;
  siteName: string;
  hostname: string;
  entryUrl: string;
  createdAt: string;
  /** After this the map is considered stale and a fresh exploration is recommended. */
  expiresAt: string;
  /** Hash over every page's content hash, so a revision can tell whether the site changed. */
  contentHash: string;
  purpose: Claim;
  audience: Claim;
  productCategory: string;
  frameworks: Framework[];
  pages: PageStructure[];
  segments: WebsiteSegment[];
  features: Feature[];
  workflows: Workflow[];
  evidence: Evidence[];
  recommendations: {
    segmentIds: string[];
    reason: string;
    confidence: number;
  };
  /** Pages Rawi could not reach or use, with the reason. */
  inaccessible: Array<{ pageIds: string[]; reason: string }>;
  uncertainties: string[];
  limits: { maxPages: number; maxDepth: number; timeBudgetMs: number; robotsRespected: boolean };
  stats: { pagesFound: number; pagesVisited: number; llmRefined: boolean; durationMs: number };
  warnings: string[];
}

/** What the user chose to make the video about. */
export interface Selection {
  segmentIds: string[];
  featureIds: string[];
  workflowIds: string[];
  /** Free-text notes from the user, e.g. "lead with the auctions". */
  notes?: string;
  /** Segment priorities in the user's words, by segment id. */
  priorities?: Record<string, string>;
}

export const CREATIVE_VALUE_ORDER: Record<CreativeValue, number> = { high: 3, medium: 2, low: 1 };
export const clamp01 = (n: number) => Math.max(0, Math.min(1, Math.round(n * 100) / 100));
