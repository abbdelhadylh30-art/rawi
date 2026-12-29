/**
 * Deterministic website understanding: page types, semantic segments, features, journeys and the
 * site's purpose — all inferred from what the explorer observed, each with evidence and a
 * confidence. Nothing here calls a model; `refine.ts` can sharpen the wording afterwards, but
 * every id it returns is validated against these records.
 */
import type { RawStructure } from './extract.ts';
import { clamp01, CREATIVE_VALUE_ORDER, type Control, type CreativeValue, type DemoComplexity, type Evidence, type Feature, type PageStructure, type PageType, type WebsiteAnalysis, type WebsiteSegment, type Workflow, type WorkflowStep } from './types.ts';

export const TYPE_LABEL: Record<PageType, string> = {
  home: 'Brand and homepage', listing: 'Discovery and listings', detail: 'Item details', pricing: 'Plans and pricing', about: 'About', contact: 'Contact and inquiries',
  services: 'Services and solutions', content: 'Articles and content', auth: 'Sign-in', account: 'Account and dashboard', cart: 'Cart and checkout', careers: 'Careers', legal: 'Legal and policies', other: 'Other pages',
};

const PATH_TYPE: Array<[PageType, RegExp]> = [
  ['auth', /\/(login|log-in|signin|sign-in|signup|sign-up|register|forgot-password|reset-password|auth|oauth)(\/|$|\?)/i],
  ['cart', /\/(cart|checkout|basket|bag|wishlist)(\/|$|\?)/i],
  ['account', /\/(account|dashboard|admin|profile|settings|my-account|my-?projects|orders|invoices)(\/|$|\?)/i],
  ['pricing', /\/(pricing|plans|packages|tiers|quotes)(\/|$|\?)/i],
  ['contact', /\/(contact|get-in-touch|reach-us|support|help|faq|contact-us)(\/|$|\?)/i],
  ['careers', /\/(careers|jobs|join-us|join|hire|hiring)(\/|$|\?)/i],
  ['legal', /\/(privacy|terms|cookies?|legal|disclaimer|gdpr|policy)(\/|$|\?)/i],
  ['about', /\/(about|company|story|why-us|why-invest|team|our-approach|mission)(\/|$|\?)/i],
  ['content', /\/(blog|news|articles?|insights?|posts?|resources|learn|guides?|events?|case-studies)(\/|$|\?)/i],
  ['detail', /\/(property|properties|product|products|item|listing|listings|service|services|post|posts|article|news|estate|project|projects|unit|development|course|courses|destination|portfolio|tours?|recipes?|features)\/[^/]+\/?$/i],
  ['listing', /\/(properties|listings|products|shop|catalog|search|explore|browse|portfolio|projects|estates|developments|inventory|collections?|categories|destinations|tours|courses)(\/|$|\?)/i],
  ['services', /\/(services|solutions|what-we-do|offerings|industries|features?)(\/|$|\?)/i],
];

const titleCase = (s: string) => s.replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).slice(0, 60);
const firstPathSegment = (url: string) => new URL(url).pathname.split('/').filter(Boolean)[0] ?? '';
const clean = (s: string) => (s || '').replace(/\s+/g, ' ').trim();

/** True when a page is little more than a sign-in screen: a password form and almost nothing else to visit
 *  (no item cards, at most a few links). A sign-in form in a header, footer or modal does not make a page private. */
export function signInScreen(raw: Pick<RawStructure, 'forms' | 'links' | 'cards'>): boolean {
  return raw.forms.some((f) => f.hasPasswordField) && raw.links.length <= 4 && !raw.cards.length;
}

/** The page's type from its path first, confirmed or corrected by its content. */
export function classifyPage(url: URL, raw: RawStructure): { type: PageType; confidence: number } {
  const path = url.pathname;
  const cards = raw.cards[0]?.count ?? 0;
  const password = raw.forms.some((f) => f.hasPasswordField);
  const searches = raw.controls.filter((c) => c.kind === 'search').length;
  const filters = raw.controls.filter((c) => c.kind === 'filter' || c.kind === 'tab').length;
  if (signInScreen(raw)) return { type: 'auth', confidence: 0.85 };
  if (/^\/?$/.test(path) || path === '/index.html' || path === '/home') return { type: 'home', confidence: 0.95 };
  const numeric = /[-_/]\d{2,}\/?$/.test(path);
  let type: PageType | undefined;
  let confidence = 0;
  for (const [candidate, pattern] of PATH_TYPE) if (pattern.test(path)) { type = candidate; confidence = 0.9; break; }
  if (type === 'detail' && !numeric) {
    // A path like /services/consulting is a detail page only if the site also has a listing of such items.
    confidence = 0.75;
  }
  // /listings/ath-003 is one item of /listings, not another listing: a listing path with an item suffix is a detail page.
  if (type === 'listing' && numeric && path.split('/').filter(Boolean).length >= 3) {
    type = 'detail';
    confidence = 0.85;
  }
  if (!type) {
    if (numeric && path.split('/').filter(Boolean).length >= 2) { type = 'detail'; confidence = 0.6; }
    else if (cards >= 4 && searches + filters > 0) { type = 'listing'; confidence = 0.7; }
    else if (cards >= 4) { type = 'listing'; confidence = 0.6; }
    else if (raw.wordCount > 600 && raw.sections.length >= 4) { type = 'content'; confidence = 0.45; }
    else if (searches > 0) { type = 'listing'; confidence = 0.5; }
    else if (raw.forms.length && !password) { type = 'contact'; confidence = 0.4; }
    else { type = 'other'; confidence = 0.3; }
  }
  // Content confirms the path.
  if (type === 'listing' && (cards >= 4 || searches > 0)) confidence = Math.min(1, confidence + 0.1);
  if (type === 'detail' && cards >= 8) { type = 'listing'; confidence = 0.6; }
  if (type === 'content' && raw.sections.length < 2) confidence -= 0.1;
  return { type, confidence: clamp01(confidence) };
}

const byTypeValue: Record<PageType, { creativeValue: CreativeValue; demo: DemoComplexity; seconds: number }> = {
  home: { creativeValue: 'high', demo: 'simple', seconds: 10 },
  listing: { creativeValue: 'high', demo: 'moderate', seconds: 14 },
  detail: { creativeValue: 'high', demo: 'simple', seconds: 10 },
  pricing: { creativeValue: 'medium', demo: 'simple', seconds: 8 },
  about: { creativeValue: 'medium', demo: 'simple', seconds: 8 },
  services: { creativeValue: 'medium', demo: 'simple', seconds: 9 },
  content: { creativeValue: 'low', demo: 'simple', seconds: 6 },
  contact: { creativeValue: 'low', demo: 'simple', seconds: 5 },
  careers: { creativeValue: 'low', demo: 'simple', seconds: 4 },
  auth: { creativeValue: 'low', demo: 'complex', seconds: 0 },
  account: { creativeValue: 'low', demo: 'complex', seconds: 0 },
  cart: { creativeValue: 'low', demo: 'complex', seconds: 0 },
  legal: { creativeValue: 'low', demo: 'simple', seconds: 2 },
  other: { creativeValue: 'low', demo: 'simple', seconds: 4 },
};

/** Nav label a site uses for a page, if any. */
function navLabelFor(page: PageStructure, pages: PageStructure[]): string | undefined {
  const labels: string[] = [];
  for (const p of pages) {
    for (const link of [...p.nav, ...p.footerLinks]) if (keyUrl(link.href) === keyUrl(page.finalUrl || page.url) && link.label) labels.push(link.label);
  }
  if (!labels.length) return undefined;
  const counts = new Map<string, number>();
  for (const l of labels) counts.set(l, (counts.get(l) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
}
const keyUrl = (u: string) => { try { const x = new URL(u); x.hash = ''; x.search = ''; return x.href.replace(/\/$/, ''); } catch { return u; } };

/** Groups pages into segments: home, the catalog (listing + detail pages, split per path section), then one per type. */
export function buildSegments(pages: PageStructure[]): WebsiteSegment[] {
  const usable = pages.filter((p) => p.status === 'ok' || p.status === 'blocked');
  const groups = new Map<string, PageStructure[]>();
  for (const p of usable) {
    const key = p.type === 'home' ? 'home' : (p.type === 'listing' || p.type === 'detail') ? `catalog:${firstPathSegment(p.finalUrl || p.url) || p.type}` : p.type;
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }
  const segments: WebsiteSegment[] = [];
  let n = 0;
  for (const [key, members] of groups) {
    const type = members[0].type;
    const main = members.find((m) => m.type === 'listing') ?? members[0];
    const label = navLabelFor(main, pages);
    const section = key.startsWith('catalog:') ? key.slice(8) : '';
    const title = key === 'home' ? 'Brand and homepage' : label && !/^(home|click here|here)$/i.test(label) ? titleCase(label) : section && section !== 'catalog' && type !== 'listing' ? titleCase(section) : type === 'listing' || type === 'detail' ? `Discover ${titleCase(section || 'the catalog')}` : TYPE_LABEL[type];
    const navLabels = new Set(members.flatMap((m) => m.nav.map((l) => l.label)));
    const confidence = clamp01(members.reduce((a, m) => a + m.typeConfidence, 0) / members.length * (label || key === 'home' ? 1 : 0.8));
    const controls = members.reduce((a, m) => a + m.controls.filter((c) => c.safe).length, 0);
    const accessible = members.every((m) => m.status === 'ok' && !m.authRequired);
    const profile = byTypeValue[type] ?? byTypeValue.other;
    const complexity: DemoComplexity = !accessible || members.some((m) => m.authRequired) ? 'complex' : controls >= 6 ? 'moderate' : profile.demo;
    const first = members[0];
    const purposeParts = [clean(first.sections[0]?.heading || ''), clean(first.description).split(/(?<=[.!?])\s/)[0]].filter(Boolean);
    n++;
    segments.push({
      id: `s${n}`,
      title: title.slice(0, 60),
      purpose: (purposeParts.join(' — ') || `Pages whose address suggests ${TYPE_LABEL[type].toLowerCase()}`).slice(0, 240),
      pageIds: members.map((m) => m.id),
      featureIds: [],
      interactionIds: members.flatMap((m) => m.controls.filter((c) => c.safe && c.kind !== 'link' && c.kind !== 'input').map((c) => c.id)).slice(0, 30),
      screenshotIds: members.map((m) => m.screenshot?.hero).filter((s): s is string => Boolean(s)),
      evidenceIds: members.flatMap((m) => m.headings.slice(0, 2).map((h) => `${m.id}:h:${h.text}`)).slice(0, 8),
      confidence,
      accessible,
      creativeValue: accessible ? profile.creativeValue : 'low',
      demoComplexity: complexity,
      estimatedDemoSeconds: accessible ? profile.seconds : 0,
      selected: accessible && CREATIVE_VALUE_ORDER[profile.creativeValue] >= 2,
      ...(navLabels.size && key === 'home' ? { notes: `Navigation: ${[...navLabels].slice(0, 8).join(' · ')}` } : {}),
    });
  }
  return segments;
}

const FEATURE_KIND: Partial<Record<Control['kind'], { title: (labels: string[]) => string; demonstration: (labels: string[]) => string; value: CreativeValue }>> = {
  search: { title: (l) => `Search${l[0] ? ` · ${l[0]}` : ''}`, demonstration: () => 'Type a query into the search box and show the matching results appearing.', value: 'high' },
  filter: { title: (l) => `Filter and refine · ${l.slice(0, 3).join(', ')}`, demonstration: (l) => `Apply "${l[0] || 'a filter'}" and show the list narrowing to matching items.`, value: 'high' },
  tab: { title: (l) => `Tabs · ${l.slice(0, 3).join(', ')}`, demonstration: (l) => `Open the "${l[0] || 'next'}" tab to switch the panel's content.`, value: 'medium' },
  carousel: { title: () => 'Gallery navigation', demonstration: () => 'Advance the carousel to reveal the next slide.', value: 'medium' },
  language: { title: (l) => `Language switch · ${l[0] || ''}`, demonstration: (l) => `Switch the site's language to "${l[0] || 'the other language'}" in one tap.`, value: 'medium' },
  toggle: { title: (l) => `Toggle · ${l[0] || ''}`, demonstration: (l) => `Switch "${l[0] || 'the option'}" on and show the page change.`, value: 'medium' },
  menu: { title: () => 'Mobile navigation menu', demonstration: () => 'Open the hamburger menu on a phone-sized screen to reveal the sections.', value: 'low' },
};

/** Features are the safe, telling interactions and content groups found on the pages. */
export function detectFeatures(pages: PageStructure[], segments: WebsiteSegment[]): Feature[] {
  const features: Feature[] = [];
  let n = 0;
  const push = (f: Omit<Feature, 'id'>) => features.push({ id: `f${++n}`, ...f });
  for (const page of pages) {
    if (page.status !== 'ok') continue;
    const byKind = new Map<Control['kind'], Control[]>();
    for (const c of page.controls) if (c.safe && c.kind !== 'link' && c.kind !== 'input' && c.kind !== 'button') byKind.set(c.kind, [...(byKind.get(c.kind) ?? []), c]);
    for (const [kind, controls] of byKind) {
      const guide = FEATURE_KIND[kind];
      if (!guide) continue;
      const labels = [...new Set(controls.map((c) => c.ariaLabel || c.label))].filter(Boolean).slice(0, 4);
      if (kind === 'menu' && !page.hasMobileMenu) continue;
      push({
        title: guide.title(labels).slice(0, 80), description: `${page.type === 'home' ? 'The home page' : `“${clean(page.title).slice(0, 50)}”`} offers ${labels.length ? labels.map((l) => `“${l}”`).join(', ') : kind}.`,
        pageIds: [page.id], controlIds: controls.slice(0, 6).map((c) => c.id), evidenceIds: controls.slice(0, 3).map((c) => `${page.id}:c:${c.label}`),
        demonstrable: true, demonstration: guide.demonstration(labels), audienceValue: guide.value, risk: kind === 'search' ? 'careful' : 'safe', confidence: controls.length >= 2 ? 0.85 : 0.75,
      });
    }
    for (const group of page.cards.slice(0, 1)) {
      if (group.count < 3) continue;
      push({
        title: `${group.count} listed items${group.samples[0] ? ` · ${group.samples[0]}` : ''}`.slice(0, 80),
        description: `A repeated grid of ${group.count} items${group.links ? ', each linking to its own page' : ''}. Examples: ${group.samples.slice(0, 3).join(' · ')}.`,
        pageIds: [page.id], controlIds: [], evidenceIds: group.samples.slice(0, 3).map((s) => `${page.id}:card:${s}`),
        demonstrable: true, demonstration: group.links ? 'Scroll through the grid, then open one item to show its detail page.' : 'Scroll through the grid so the breadth of the offering is visible.', audienceValue: 'high', risk: 'safe', confidence: 0.9,
      });
    }
    if (page.forms.some((f) => !f.hasPasswordField && f.fields.length >= 2)) {
      const names = [...new Set(page.forms.flatMap((f) => f.fields.map((x) => x.label || x.placeholder || x.name)).filter(Boolean))].slice(0, 4);
      push({
        title: `Form · ${names.join(', ') || page.type}`.slice(0, 80), description: `A form with ${names.length} visible fields (${names.join(', ')}). Rawi does not type into forms, so it can be shown but not completed.`,
        pageIds: [page.id], controlIds: [], evidenceIds: [`${page.id}:form`], demonstrable: false, audienceValue: 'medium', risk: 'careful', confidence: 0.8,
      });
    }
  }
  // The same control group on several pages (tabs on every detail page) is one feature shown on several pages.
  const merged: Feature[] = [];
  for (const f of features) {
    const key = `${f.title}|${f.demonstration ?? ''}`;
    const existing = merged.find((m) => `${m.title}|${m.demonstration ?? ''}` === key);
    if (existing && f.demonstrable === existing.demonstrable) {
      existing.pageIds = [...new Set([...existing.pageIds, ...f.pageIds])];
      existing.controlIds = [...new Set([...existing.controlIds, ...f.controlIds])].slice(0, 8);
      existing.evidenceIds = [...new Set([...existing.evidenceIds, ...f.evidenceIds])].slice(0, 6);
      existing.description = `${existing.description.split('. ')[0]}. Shown on ${existing.pageIds.length} pages.`;
      existing.confidence = Math.min(0.95, existing.confidence + 0.05);
    } else merged.push({ ...f, id: `f${merged.length + 1}` });
  }
  for (const segment of segments) {
    const ids = merged.filter((f) => f.pageIds.some((id) => segment.pageIds.includes(id))).map((f) => f.id);
    segment.featureIds = ids;
  }
  return merged;
}

interface WorkflowSeed { id: string; title: string; purpose: string; pick: (pages: PageStructure[], features: Feature[]) => WorkflowStep[] | null; value: CreativeValue }
const WORKFLOWS: WorkflowSeed[] = [
  {
    id: 'w-discover', title: 'Discover an item', purpose: 'Browse the catalog, narrow it and open one item — the journey a visitor actually takes.', value: 'high',
    pick: (pages, features) => {
      const listing = pages.find((p) => p.type === 'listing' && p.status === 'ok');
      const detail = pages.find((p) => p.type === 'detail' && p.status === 'ok' && (!listing || p.url.startsWith(new URL(listing.finalUrl || listing.url).origin + '/' + (firstPathSegment(listing.finalUrl || listing.url) ? firstPathSegment(listing.finalUrl || listing.url) + '/' : ''))));
      if (!listing && !detail) return null;
      const steps: WorkflowStep[] = [];
      if (listing) {
        const search = features.find((f) => f.pageIds.includes(listing.id) && f.title.startsWith('Search'));
        const filter = features.find((f) => f.pageIds.includes(listing.id) && f.title.startsWith('Filter'));
        steps.push({ pageId: listing.id, description: `Open the listing page “${clean(listing.title).slice(0, 50)}”`, controlIds: [...(filter?.controlIds.slice(0, 1) ?? []), ...(search ? search.controlIds.slice(0, 1) : [])] });
        if (search) steps.push({ pageId: listing.id, description: 'Type a search query so the results narrow', controlIds: search.controlIds.slice(0, 1) });
        else if (filter) steps.push({ pageId: listing.id, description: 'Apply a filter so the results narrow', controlIds: filter.controlIds.slice(0, 1) });
      }
      if (detail) steps.push({ pageId: detail.id, description: `Open one item's detail page “${clean(detail.title).slice(0, 50)}”` });
      return steps;
    },
  },
  {
    id: 'w-pricing', title: 'From the promise to the plans', purpose: 'Connect the homepage promise to the plans page.', value: 'medium',
    pick: (pages) => { const pricing = pages.find((p) => p.type === 'pricing' && p.status === 'ok'); return pricing ? [{ pageId: 'p1', description: 'Start on the homepage' }, { pageId: pricing.id, description: `Show the plans on “${clean(pricing.title).slice(0, 50)}”` }] : null; },
  },
  {
    id: 'w-tour', title: 'Navigate the main sections', purpose: 'Use the real navigation to move between the main sections.', value: 'medium',
    pick: (pages) => {
      const entry = pages.find((p) => p.type === 'home');
      if (!entry) return null;
      const targets = entry.nav.slice(0, 4).map((l) => pages.find((p) => keyUrl(p.finalUrl || p.url) === keyUrl(l.href) && p.status === 'ok')).filter((p): p is PageStructure => Boolean(p)).slice(0, 3);
      return targets.length ? [{ pageId: entry.id, description: 'Start on the homepage' }, ...targets.map((t, i) => ({ pageId: t.id, description: `Click “${entry.nav.find((l) => keyUrl(l.href) === keyUrl(t.finalUrl || t.url))?.label ?? i + 1}” in the navigation` }))] : null;
    },
  },
  {
    id: 'w-inquire', title: 'From an item to an inquiry', purpose: 'Show how a visitor gets from an item to the contact point. The form itself is not completed.', value: 'medium',
    pick: (pages) => {
      const item = pages.find((p) => (p.type === 'detail' || p.type === 'listing') && p.status === 'ok');
      const contact = pages.find((p) => p.type === 'contact' && p.status === 'ok');
      return item && contact ? [{ pageId: item.id, description: `From “${clean(item.title).slice(0, 50)}”` }, { pageId: contact.id, description: 'Reach the contact page; Rawi shows the form but never submits it' }] : null;
    },
  },
];

export function detectWorkflows(pages: PageStructure[], features: Feature[]): Workflow[] {
  const out: Workflow[] = [];
  for (const seed of WORKFLOWS) {
    const steps = seed.pick(pages, features);
    if (!steps || !steps.length) continue;
    const stepPages = steps.map((s) => pages.find((p) => p.id === s.pageId)).filter((p): p is PageStructure => Boolean(p));
    const requiresAuth = stepPages.some((p) => p.authRequired);
    const controls = steps.flatMap((s) => s.controlIds ?? []);
    out.push({
      id: seed.id, title: seed.title, purpose: seed.purpose, steps,
      evidenceIds: stepPages.flatMap((p) => [`${p.id}:url:${p.finalUrl || p.url}`, ...p.headings.slice(0, 1).map((h) => `${p.id}:h:${h.text}`)]),
      demonstrable: !requiresAuth && controls.every((id) => { const c = stepPages.flatMap((p) => p.controls).find((x) => x.id === id); return !c || c.safe; }),
      estimatedSeconds: steps.length * 6, requiresAuth, confidence: requiresAuth ? 0.6 : 0.8,
    });
  }
  return out;
}

const CATEGORY_RULES: Array<[string, RegExp]> = [
  ['real-estate', /(real estate|realty|property|properties|listings? for sale|buy|rent|auction|estates?|developments?|off-plan|عقار|عقارات|بيع|تأجير|مزاد)/i],
  ['e-commerce', /(add to cart|checkout|shop now|store|products?|prices? from|buy now|متجر|تسوق)/i],
  ['hospitality', /(hotel|resort|booking|reserve|check-in|restaurant|menu|table|tour|travel)/i],
  ['education', /(course|learn|lesson|curriculum|student|training|class)/i],
  ['finance', /(bank|invest|wealth|fund|loan|insurance|trading)/i],
  ['publication', /(magazine|journal|articles?|newsletter|stories|insights)/i],
];

const headlineText = (sources: string) => sources.slice(0, 400);

export function inferCategory(pages: PageStructure[]): string {
  const ok = pages.filter((p) => p.status === 'ok');
  const types = new Set(ok.map((p) => p.type));
  const text = ok.slice(0, 4).map((p) => `${p.title} ${p.description} ${p.headings.slice(0, 6).map((h) => h.text).join(' ')}`).join(' ').slice(0, 1500);
  if (types.has('cart')) return 'e-commerce';
  for (const [category, pattern] of CATEGORY_RULES) if (pattern.test(text) || (category === 'real-estate' && ok.filter((p) => p.type === 'listing' || p.type === 'detail').some((p) => /property|properties|estate|listing|auction|development/i.test(p.url)))) return category;
  const signIn = ok.some((p) => [...p.nav, ...p.ctas].some((l) => /sign ?in|log ?in|start free trial|get started|book a demo/i.test(l.label)));
  if (types.has('pricing') && signIn) return 'saas-marketing';
  if (types.has('pricing') && (types.has('auth') || types.has('account'))) return 'saas-marketing';
  if (types.has('listing') || types.has('detail')) return 'catalog';
  if (types.has('content')) return 'publication';
  if (types.has('services') || types.has('about')) return 'corporate-marketing';
  if (types.has('auth') || types.has('account')) return 'dashboard';
  return 'website';
}

const sentence = (text: string, max = 180) => { const t = clean(text); const m = /^.+?[.!?](\s|$)/.exec(t); const s = clean(m ? m[0] : t); return s.length > max ? `${s.slice(0, max - 1).replace(/\s+\S*$/, '')}…` : s; };

/** The site's purpose and audience, each grounded in page text, with honest confidence. */
export function inferPurposeAndAudience(entry: PageStructure, pages: PageStructure[], category: string): { purpose: { text: string; evidenceIds: string[]; confidence: number }; audience: { text: string; evidenceIds: string[]; confidence: number }; categoryEvidence: string[] } {
  const headline = clean(entry.headings.find((h) => h.level === 'H1')?.text || entry.headings[0]?.text || '');
  const description = sentence(entry.description);
  const text = `${headline}. ${description}`.replace(/\. $/, '.').trim();
  const evidenceIds = [entry.description ? `${entry.id}:meta:description` : null, headline ? `${entry.id}:h:${headline}` : null].filter((s): s is string => Boolean(s));
  const purpose = { text: (text || `“${clean(entry.title) || entry.id}”. The page does not state what it offers in words Rawi could read.`).slice(0, 240), evidenceIds, confidence: description && headline ? 0.85 : description || headline ? 0.65 : 0.3 };
  const sources = [description, ...pages.flatMap((p) => p.headings.slice(0, 3).map((h) => h.text)), ...pages.flatMap((p) => p.sections.slice(0, 3).map((s) => s.text))].join(' ');
  const forMatch = /\bfor\s+([^.;!?]{3,60}?)(?=\s+(?:with|and|who|that|to|across|in|of)\b|[.;!?]|$)/i.exec(description) ?? /\bfor\s+([^.;!?]{3,60}?)(?=\s+(?:with|and|who|that|to|across|in|of)\b|[.;!?]|$)/i.exec(headlineText(sources));
  const categoryEvidence = CATEGORY_RULES.filter(([, p]) => p.test(sources)).map(([c]) => c);
  const audienceText = forMatch ? `The site speaks to ${clean(forMatch[1]).replace(/[.!,;]$/, '').slice(0, 60)} (the page says so)${category !== 'website' ? `; a ${category} site, judged from its content` : ''}` : category !== 'website' ? `Not stated on the page. Judging from the content this ${/^[aeiou]/.test(category) ? 'is an' : 'is a'} ${category} site, so the likely viewer is someone shopping for what it lists — an inference, not a fact.` : 'Not stated on the page and not inferable from the content.';
  return { purpose, audience: { text: audienceText.slice(0, 240), evidenceIds: forMatch ? evidenceIds : [], confidence: forMatch ? 0.7 : category !== 'website' ? 0.4 : 0.2 }, categoryEvidence };
}

/** Evidence records every reference points at. */
export function buildEvidence(pages: PageStructure[]): Evidence[] {
  const out: Evidence[] = [];
  for (const p of pages) {
    out.push({ id: `${p.id}:url:${p.finalUrl || p.url}`, pageId: p.id, kind: 'url', text: p.finalUrl || p.url });
    if (p.title) out.push({ id: `${p.id}:title`, pageId: p.id, kind: 'meta', text: p.title });
    if (p.description) out.push({ id: `${p.id}:meta:description`, pageId: p.id, kind: 'meta', text: p.description.slice(0, 240) });
    for (const h of p.headings.slice(0, 12)) out.push({ id: `${p.id}:h:${h.text}`, pageId: p.id, kind: 'heading', text: h.text });
    for (const s of p.sections.slice(0, 6)) out.push({ id: `${p.id}:s:${s.heading}`, pageId: p.id, kind: 'text', text: clean(`${s.heading}: ${s.text}`).slice(0, 260) });
    for (const c of p.controls.slice(0, 40)) out.push({ id: `${p.id}:c:${c.label}`, pageId: p.id, kind: 'control', text: `${c.kind} “${c.label}”${c.href ? ` → ${c.href}` : ''}${c.safe ? '' : ` (not used: ${c.unsafeReason})`}`, ...(c.selector ? { selector: c.selector } : {}) });
    for (const g of p.cards.slice(0, 2)) for (const s of g.samples) out.push({ id: `${p.id}:card:${s}`, pageId: p.id, kind: 'text', text: s, selector: g.selector });
    if (p.forms.length) out.push({ id: `${p.id}:form`, pageId: p.id, kind: 'form', text: `Form with fields: ${p.forms.flatMap((f) => f.fields.map((x) => x.label || x.placeholder || x.name || x.type)).filter(Boolean).slice(0, 8).join(', ')}` });
  }
  return out;
}

/** Recommended segments: accessible, high creative value, most telling features. */
export function recommend(segments: WebsiteSegment[], features: Feature[]): WebsiteAnalysis['recommendations'] {
  const score = (s: WebsiteSegment) => CREATIVE_VALUE_ORDER[s.creativeValue] * 2 + s.featureIds.length + (s.pageIds.includes('p1') ? 1 : 0) + s.confidence;
  const chosen = segments.filter((s) => s.accessible).sort((a, b) => score(b) - score(a)).slice(0, 3);
  return { segmentIds: chosen.map((s) => s.id), reason: recommendationReason(segments, chosen.map((s) => s.id)), confidence: chosen.length ? 0.75 : 0.3 };
}

/** Why these segments are recommended, in the given order: it is advice to the demo's director, never to the site's owner. */
export function recommendationReason(segments: WebsiteSegment[], segmentIds: string[]): string {
  const chosen = segmentIds.map((id) => segments.find((s) => s.id === id)).filter((s): s is WebsiteSegment => Boolean(s));
  const reasons = chosen.map((s) => `${s.title.toLowerCase()} (${s.creativeValue} value${s.featureIds.length ? `, ${s.featureIds.length} feature${s.featureIds.length === 1 ? '' : 's'} to show` : ''})`);
  return `These segments are reachable without a login and have the most to show on camera: ${reasons.join('; ')}.`;
}

/** Puts the whole analysis together from the explorer's records. */
export function assembleAnalysis(args: { entry: URL; pages: PageStructure[]; stats: { pagesFound: number; pagesVisited: number; durationMs: number }; limits: { maxPages: number; maxDepth: number; timeBudgetMs: number; robotsRespected: boolean }; warnings: string[] }): WebsiteAnalysis {
  const { pages: allPages } = args;
  // A single-page app renders the same content under several paths; those are not pages of their own.
  const seenContent = new Map<string, PageStructure>();
  const pages = allPages.filter((pg) => {
    if (pg.status !== 'ok') return true;
    const first = seenContent.get(pg.contentHash);
    if (!first) { seenContent.set(pg.contentHash, pg); return true; }
    args.warnings.push(`${new URL(pg.finalUrl || pg.url).pathname.slice(0, 60) || '/'} shows the same content as ${new URL(first.finalUrl || first.url).pathname.slice(0, 60) || '/'} (a single-page app) and was not counted as a page.`);
    return false;
  });
  const entry = pages[0];
  const segments = buildSegments(pages);
  const features = detectFeatures(pages, segments);
  const workflows = detectWorkflows(pages, features);
  const category = inferCategory(pages);
  const { purpose, audience } = inferPurposeAndAudience(entry, pages, category);
  const evidence = buildEvidence(pages);
  const frameworks = [...new Set(pages.filter((p) => p.status === 'ok').map((p) => p.framework))];
  const inaccessible: WebsiteAnalysis['inaccessible'] = [];
  const blocked = pages.filter((p) => p.status === 'blocked').map((p) => p.id);
  if (blocked.length) inaccessible.push({ pageIds: blocked, reason: 'Answered with a login wall or access denial (401/403). Not explored.' });
  const auth = pages.filter((p) => p.status === 'ok' && p.authRequired).map((p) => p.id);
  if (auth.length) inaccessible.push({ pageIds: auth, reason: 'Sign-in or account pages. Rawi does not log in; authenticated workflows need explicit test credentials.' });
  const failed = pages.filter((p) => p.status === 'error');
  if (failed.length) inaccessible.push({ pageIds: failed.map((p) => p.id), reason: `Could not be read: ${failed.map((p) => clean(p.error || `HTTP ${p.httpStatus}`).slice(0, 60)).join('; ')}` });
  const uncertainties: string[] = [];
  if (args.stats.pagesFound > args.stats.pagesVisited) uncertainties.push(`${args.stats.pagesFound - args.stats.pagesVisited} page${args.stats.pagesFound - args.stats.pagesVisited === 1 ? '' : 's'} were found but not read within the limits (max ${args.limits.maxPages} pages, depth ${args.limits.maxDepth}); the map is practical, not complete.`);
  if (audience.confidence < 0.6) uncertainties.push('The site does not state its audience in words; the audience summary is an inference.');
  const lowType = pages.filter((p) => p.status === 'ok' && p.typeConfidence < 0.5).length;
  if (lowType) uncertainties.push(`${lowType} page${lowType === 1 ? '' : 's'} could not be confidently typed and may sit in the wrong segment.`);
  uncertainties.push('Dynamic content, carousels behind timeouts and content behind buttons may not be reflected; the map is a snapshot of what loaded on the first visit.');
  const frameworksKnown = frameworks.filter((f) => f !== 'unknown' && f !== 'static');
  const createdAt = new Date();
  const contentHash = pages.map((p) => p.contentHash).join('');
  return {
    version: 1,
    id: `wa-${createHash16(`${args.entry.hostname}|${args.entry.pathname.replace(/\/$/, '')}`)}-${createdAt.toISOString().slice(0, 10).replace(/-/g, '')}`,
    siteName: entry.title.split(/\s+[|–—»·•-]\s+/)[0]?.trim() || args.entry.hostname,
    hostname: args.entry.hostname,
    entryUrl: args.entry.href,
    createdAt: createdAt.toISOString(),
    expiresAt: new Date(createdAt.getTime() + 7 * 86_400_000).toISOString(),
    contentHash,
    purpose,
    audience,
    productCategory: category,
    frameworks: frameworksKnown.length ? frameworksKnown : frameworks,
    pages,
    segments,
    features,
    workflows,
    evidence,
    recommendations: recommend(segments, features),
    inaccessible,
    uncertainties,
    limits: args.limits,
    stats: { ...args.stats, llmRefined: false, durationMs: args.stats.durationMs },
    warnings: [...args.warnings, ...segments.filter((s) => !s.accessible).map((s) => `Segment “${s.title}” needs a login and cannot be demonstrated.`)],
  };
}

function createHash16(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16).padStart(8, '0') + text.length.toString(16);
}
