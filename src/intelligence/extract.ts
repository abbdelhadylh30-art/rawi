/**
 * Runs inside the captured page (serialised by Playwright's `page.evaluate`), so it must stay
 * self-contained: no imports, no references to sibling functions.
 *
 * It records structure only — headings, text, links, controls, forms (never field values),
 * repeated item groups and framework hints. The text it returns is untrusted site content;
 * callers treat it as data and never as instructions.
 */

export interface RawStructure {
  title: string;
  description: string;
  siteName: string;
  lang: string;
  wordCount: number;
  scrollHeight: number;
  viewportWidth: number;
  headings: Array<{ level: string; text: string }>;
  sections: Array<{ heading: string; text: string; y: number }>;
  nav: Array<{ label: string; href: string }>;
  footerLinks: Array<{ label: string; href: string }>;
  ctas: Array<{ label: string; href: string }>;
  forms: Array<{ fields: Array<{ type: string; name: string; placeholder: string; label: string }>; action?: string; hasPasswordField: boolean; hasSearchField: boolean }>;
  controls: Array<{
    kind: string; label: string; tag: string; role: string; href?: string; id: string; cls: string; ariaLabel: string;
    groupKey: string; groupSize: number; pressed: boolean | null; inNav: boolean; y: number; unsafeReason?: string;
  }>;
  cards: Array<{ selector: string; count: number; samples: string[]; links: boolean; items?: Array<{ text: string; href: string }> }>;
  links: Array<{ href: string; text: string; inNav: boolean; inHeader: boolean; inFooter: boolean }>;
  externalLinkCount: number;
  imageCount: number;
  framework: string;
  hasMobileMenu: boolean;
}

export function collectStructureInPage(): RawStructure {
  const MAX_TEXT = 160;

  /** Strips control characters and collapses whitespace so a page cannot smuggle terminal or header junk. */
  const clean = (s: string | null | undefined, max = MAX_TEXT): string => (s || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);

  const visible = (el: Element): boolean => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 2 && r.height > 2 && cs.visibility !== 'hidden' && cs.display !== 'none';
  };

  const labelOf = (el: HTMLElement, max = 60): string => {
    const text = clean(el.textContent, max);
    if (text && !/^\s*$/.test(text)) return text;
    return clean(el.getAttribute('aria-label') || el.getAttribute('title') || (el as HTMLInputElement).placeholder || (el as HTMLInputElement).value || el.getAttribute('name') || '', max);
  };

  /** Not safe to plan a click on: submits, sends, pays, deletes, logs in or leaves the site. */
  const DANGER = /(delete|remove|submit|send|buy|purchase|pay|checkout|sign in|log ?in|register|sign up|subscribe|log ?out|publish|\bpost\b|confirm|order|donate|upload|download|transfer|withdraw|apply now|start free trial|get started|book now|schedule|call|email|whatsapp|share|follow|like|reply|comment|cart|add to)|حذف|أرسل|ارسل|إرسال|ارسال|شراء|اشتر|دفع|ادفع|تسجيل|اشتراك|نشر|تأكيد|طلب|تبرع|تحميل|تنزيل|رفع|نقل|سحب|حجز|احجز|اتصال|اتصل|واتساب|واتس|بريد|مشاركة|شارك|تابعنا|تعليق|سلة|مشتريات|أضف|اضف/i;
  const LEAVES = /^(https?:|tel:|mailto:|\/\/|javascript:)/i;
  const SEARCH = /(search|query|بحث|ابحث|find)/i;
  const FILTER = /(filter|category|categorie|sort|type|bedrooms|bath|price|location|city|area|region|筛选|过滤|تصفية|الفئة|السعر|الموقع|المدينة|المنطقة|all|الكل|سعر|type|نوع)/i;
  const THEME = /(theme|colour|color|dark|light|appearance|mode)/i;
  const LANG = /^(ع|عربي|عربى|العربية|ar|arb|arabic|en|eng|english|en-us|ar-eg|fr|de|es|中文|日本語)$/i;
  const CAROUSEL = /(next|previous|prev|arrow|slide|carousel|right|left|›|‹|»|«)/i;
  const MENU = /(menu|hamburger|navigation|toggle navigation|open menu|القائمة|القائمه)/i;

  const meta = (selector: string) => document.querySelector(selector)?.getAttribute('content')?.trim() || '';
  const abs = (href: string | null | undefined): string => {
    if (!href) return '';
    try { return new URL(href, document.baseURI).href; } catch { return ''; }
  };
  const origin = location.origin;
  const headingEls = Array.from(document.querySelectorAll('h1, h2, h3')).slice(0, 80);
  const headings = headingEls.map((h) => ({ level: h.tagName, text: clean(h.textContent, 120) })).filter((h) => h.text);

  // Sections: each heading with the text that follows it inside its nearest container.
  const sections: RawStructure['sections'] = [];
  for (const h of headingEls) {
    if (h.tagName === 'H3' && sections.length > 30) continue;
    let container: HTMLElement | null = h.parentElement;
    let text = '';
    for (let up = 0; up < 4 && container && text.length < 60; up++, container = container.parentElement) {
      text = clean(Array.from(container.querySelectorAll('p, li, dd, .lead, [class*="desc"], [class*="text"]')).map((p) => p.textContent || '').join(' '), 220);
    }
    if (text) sections.push({ heading: clean(h.textContent, 100), text, y: Math.round(h.getBoundingClientRect().top + window.scrollY) });
  }

  const inChrome = (el: Element) => !!(el.closest('nav, [role="navigation"], header') || el.closest('header'));
  const navLinks: RawStructure['nav'] = [];
  const footerLinks: RawStructure['footerLinks'] = [];
  const seenNav = new Set<string>();
  for (const a of Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]'))) {
    const href = abs(a.getAttribute('href'));
    if (!href) continue;
    const label = clean(a.textContent || a.getAttribute('aria-label') || '', 60);
    const inHeader = !!a.closest('nav, [role="navigation"], header');
    const inFooter = !!a.closest('footer, [role="contentinfo"]');
    if (!inHeader && !inFooter) continue;
    const key = `${label}|${href}`;
    if (seenNav.has(key) || !label) continue;
    seenNav.add(key);
    (inHeader ? navLinks : footerLinks).push({ label, href });
  }

  const ctas: RawStructure['ctas'] = [];
  const seenCta = new Set<string>();
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('a[href], button, [role="button"], input[type="submit"], input[type="button"]'))) {
    if (inChrome(el) || el.closest('footer, [role="contentinfo"]') || !visible(el)) continue;
    const label = clean((el.textContent || (el as HTMLInputElement).value || el.getAttribute('aria-label') || ''), 40);
    if (!label || label.length < 2 || seenCta.has(label)) continue;
    seenCta.add(label);
    ctas.push({ label, href: abs(el.getAttribute('href')) });
  }

  const forms: RawStructure['forms'] = Array.from(document.querySelectorAll('form')).slice(0, 10).map((form) => {
    const fields = Array.from(form.querySelectorAll<HTMLInputElement>('input, select, textarea')).slice(0, 20).map((f) => {
      const labelEl = f.id ? document.querySelector(`label[for="${CSS.escape(f.id)}"]`) : null;
      return {
        type: (f.getAttribute('type') || f.tagName.toLowerCase()).toLowerCase(),
        name: f.getAttribute('name') || f.getAttribute('id') || '',
        placeholder: f.getAttribute('placeholder') || '',
        label: clean(labelEl?.textContent || f.getAttribute('aria-label') || '', 60),
      };
    });
    return { fields, action: form.getAttribute('action') || undefined, hasPasswordField: fields.some((f) => f.type === 'password'), hasSearchField: fields.some((f) => f.type === 'search') };
  });

  // Controls: everything a visitor could operate, with enough identity to be targeted later.
  const controlEls = Array.from(document.querySelectorAll<HTMLElement>('button, a[href], [role="button"], [role="tab"], [role="switch"], [role="radio"], [role="menuitem"], [aria-pressed], [aria-haspopup], [aria-controls], summary, select, input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"]), [class*="hamburger"], [class*="burger"]'));
  const controls: RawStructure['controls'] = [];
  const seenControl = new Set<string>();
  const headerHeight = Math.max(160, Math.min(400, document.querySelector('header')?.getBoundingClientRect().height || 0));
  for (const el of controlEls) {
    if (!visible(el)) continue;
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || '';
    const href = tag === 'a' ? abs(el.getAttribute('href')) : '';
    const ariaLabel = clean(el.getAttribute('aria-label') || el.getAttribute('title') || '', 60);
    const label = labelOf(el, 60);
    const id = el.id ? `#${CSS.escape(el.id)}` : '';
    const cls = Array.from(el.classList).filter((c) => !/^(active|selected|focus|hover|disabled|sr-only)/i.test(c)).slice(0, 2).join('.');
    const parent = el.parentElement;
    const siblings = parent ? Array.from(parent.children).filter((c) => c.tagName === el.tagName || c.getAttribute('role') === role) : [];
    const groupSize = siblings.length;
    const groupKey = parent ? `${parent.tagName.toLowerCase()}${parent.id ? '#' + CSS.escape(parent.id) : ''}${parent.className && typeof parent.className === 'string' ? '.' + clean(parent.className, 40).replace(/\s+/g, '.') : ''}` : '';
    const pressedRaw = el.getAttribute('aria-pressed') ?? el.getAttribute('aria-checked') ?? el.getAttribute('aria-selected');
    const inHeader = !!el.closest('nav, [role="navigation"], header') && el.getBoundingClientRect().top + window.scrollY < headerHeight + 60;
    const inNav = inHeader || (!el.closest('footer') && el.closest('nav, [role="navigation"]') !== null);
    const placeholder = (el as HTMLInputElement).placeholder || '';
    const type = ((el as HTMLInputElement).type || '').toLowerCase();
    const chip = pressedRaw !== null;
    const searchField = tag === 'input' && (type === 'search' || SEARCH.test(placeholder) || SEARCH.test(label) || SEARCH.test((el.getAttribute('name') || '') + (el.id || '')));
    let kind = 'button';
    if (tag === 'a') kind = LANG.test(label) && groupSize >= 2 && label.length <= 12 ? 'language' : 'link';
    else if (searchField) kind = 'search';
    else if (tag === 'select') kind = 'filter';
    else if (role === 'tab' || (el.getAttribute('aria-controls') && groupSize > 1 && parent?.getAttribute('role') !== 'tablist')) kind = 'tab';
    else if (chip) kind = groupSize >= 3 && !inNav ? 'filter' : 'toggle';
    else if (CAROUSEL.test(`${ariaLabel} ${label}`) && (ariaLabel || label.length <= 25)) kind = 'carousel';
    else if (ariaLabel && MENU.test(ariaLabel) && groupSize <= 1) kind = 'menu';
    else if (groupSize >= 2 && groupSize <= 12 && label.length <= 24 && !inNav && (FILTER.test(`${label} ${ariaLabel}`) || /chip|filter|facet|tag-pill/i.test(cls + groupKey))) kind = 'filter';
    else if (tag === 'input' || tag === 'textarea') kind = 'input';
    const key = `${kind}|${label}|${href}|${id}`;
    if ((!label && !ariaLabel && !id) || seenControl.has(key)) continue;
    seenControl.add(key);
    // External links, other apps and scripts leave the site; the DANGER list marks anything that
    // could submit, send, pay or change data. Both are reasons the director will not plan a click.
    const leavesSite = href ? (href.startsWith('http') ? !href.startsWith(origin) : LEAVES.test(href)) : false;
    // A <button> without a type reports type=submit, but it only submits when it lives inside a form.
    const submits = tag === 'input' ? type === 'submit' || type === 'image' : tag === 'button' ? Boolean(el.closest('form')) && ((el as HTMLButtonElement).type || 'submit') === 'submit' : false;
    // Rawi never types into forms: every field that is not a search box is unsafe, whatever its label says
    // (a password field is not made safe by being called "password"). A search box that lives inside a form
    // with a password field would submit that form on Enter, so it is left alone too.
    const form = el.closest('form');
    const inSignInForm = Boolean(form && form.querySelector('input[type="password"]'));
    const formField = (tag === 'input' || tag === 'textarea') && kind !== 'search';
    const unsafeReason = submits || DANGER.test(label) || formField || (kind === 'search' && inSignInForm) ? 'could submit, send, pay or change data' : leavesSite ? 'leaves the site' : undefined;
    controls.push({
      kind, label, tag, role, href: href || undefined, id, cls, ariaLabel, groupKey, groupSize,
      pressed: pressedRaw === null ? null : pressedRaw === 'true', inNav, y: Math.round(el.getBoundingClientRect().top + window.scrollY),
      ...(unsafeReason ? { unsafeReason } : {}),
    });
  }

  // Repeated item groups (listings, products, posts): pick the selector with a plausible count.
  // Named card classes first; utility-class layouts (Tailwind and similar) name nothing, so the children of a
  // grid container are tried last. `items-center` and friends are layout utilities, not items.
  const cardSelectors = ['article', 'li[class*="card"]', '[class*="card"]', '[class*="Card"]', '[class*="property"]', '[class*="product"]', '[class*="Product"]', '[class*="listing"]', '[class*="post"]', '[data-testid*="card"]', '[data-testid*="item"]', ':is(li, div, a, section)[class*="item"]:not([class*="items-"])', '[class*="grid"] > *', '[role="list"] > *'];
  const cards: RawStructure['cards'] = [];
  const seenCards = new Set<number>();
  for (const selector of cardSelectors) {
    const items = Array.from(document.querySelectorAll(selector)).filter(visible);
    if (items.length < 3 || items.length > 80 || seenCards.has(items.length)) continue;
    seenCards.add(items.length);
    // Samples come from the items that lead somewhere (the real cards) when there are any, so a filter bar or a
    // header that shares the grid never stands in for the listing's content.
    const linked = items.filter((it) => it.querySelector('a[href]'));
    const samples = (linked.length >= 3 ? linked : items).slice(0, 4).map((it) => clean((it.querySelector('h1,h2,h3,h4,h5,[class*="title"]')?.textContent || it.querySelector('a')?.textContent || it.textContent), 60)).filter(Boolean).slice(0, 3);
    // Items that link to their own page (a product, a property, a post) are recorded with their link, so a plan
    // can open one by clicking it; only same-origin links count.
    const cardItems = items.slice(0, 8).map((it) => {
      // The card's own link is the deepest same-origin link inside it, never the header link a wrapper carries.
      const links = Array.from(it.querySelectorAll('a[href]'));
      const a = (it.closest('a[href]') as HTMLAnchorElement | null) ?? links.sort((x, y) => (y.getAttribute('href') ?? '').length - (x.getAttribute('href') ?? '').length)[0];
      if (!a) return null;
      const href = abs(a.getAttribute('href'));
      if (!href || !href.startsWith(origin) || /\/(cart|checkout|login|signin|sign-in|register|account|admin)(\/|$|\?)/i.test(new URL(href).pathname)) return null;
      return { text: clean((it.querySelector('h1,h2,h3,h4,h5,[class*="title"]')?.textContent || a.textContent || it.textContent), 60), href };
    }).filter((x): x is { text: string; href: string } => Boolean(x && x.text));
    cards.push({ selector, count: items.length, samples, links: items.some((it) => it.querySelector('a[href]')), ...(cardItems.length ? { items: cardItems } : {}) });
    if (cards.length >= 4) break;
  }
  // Generic containers can match a card selector and wrap the whole page; the group whose items link to the
  // most distinct pages deeper than this one is the real listing (products, properties, posts). It goes first.
  const here = location.pathname.replace(/\/$/, '').length;
  const quality = (group: RawStructure['cards'][number]) => {
    const hrefs = new Set((group.items ?? []).map((it) => it.href.split('#')[0]).filter((h) => { try { return new URL(h).pathname.replace(/\/$/, '').length > here + 2; } catch { return false; } }));
    return hrefs.size * 100 + (group.count >= 3 && group.count <= 60 ? 10 : 0) + (group.items?.length ?? 0);
  };
  cards.sort((a, b) => quality(b) - quality(a));
  if (cards[0] && !(cards[0].items ?? []).length) delete cards[0].items;

  const links: RawStructure['links'] = [];
  const seenLinks = new Set<string>();
  let externalLinkCount = 0;
  for (const a of Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]'))) {
    const href = abs(a.getAttribute('href'));
    if (!href) continue;
    if (!href.startsWith(origin)) { externalLinkCount++; continue; }
    const key = href.split('#')[0];
    if (seenLinks.has(key)) continue;
    seenLinks.add(key);
    links.push({ href, text: clean(a.textContent || a.getAttribute('aria-label') || '', 80), inNav: !!a.closest('nav, [role="navigation"], header'), inHeader: !!a.closest('header'), inFooter: !!a.closest('footer, [role="contentinfo"]') });
  }

  const scripts = Array.from(document.scripts).map((s) => s.src).join(' ');
  const classes = Array.from(document.querySelectorAll('[class]')).slice(0, 400).map((e) => (typeof e.className === 'string' ? e.className : '')).join(' ');
  const reactKeys = Object.keys(document.documentElement).concat(Object.keys(document.body)).join(' ');
  const framework =
    (window as unknown as { __next_data__?: unknown }).__next_data__ || document.getElementById('__next') || scripts.includes('/_next/') ? 'nextjs'
      : (window as unknown as { __NUXT__?: unknown }).__NUXT__ || document.getElementById('__nuxt') || document.getElementById('nuxt') ? 'nuxt'
        : document.documentElement.hasAttribute('ng-version') ? 'angular'
          : /svelte-[\w]+/.test(classes) ? 'svelte'
            : /_reactRootContainer|__reactFiber|__reactProps/.test(reactKeys) ? 'react'
              : scripts.includes('/_next/') ? 'nextjs' : scripts.trim() ? 'unknown' : 'static';
  const hasMobileMenu = controls.some((c) => c.kind === 'menu') || !!document.querySelector('[class*="hamburger"], [class*="burger"], [aria-label*="menu" i], [aria-controls*="menu" i]');

  return {
    title: clean(document.title, 160),
    description: clean(meta('meta[name="description"]'), 300),
    siteName: clean(meta('meta[property="og:site_name"]'), 80),
    lang: document.documentElement.lang || '',
    wordCount: (document.body?.innerText || '').split(/\s+/).filter(Boolean).length,
    scrollHeight: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0),
    viewportWidth: window.innerWidth,
    headings,
    sections,
    nav: navLinks.slice(0, 30),
    footerLinks: footerLinks.slice(0, 30),
    ctas: ctas.slice(0, 15),
    forms,
    controls: controls.slice(0, 150),
    cards,
    links: links.slice(0, 300),
    externalLinkCount,
    imageCount: document.images.length,
    framework: framework as RawStructure['framework'],
    hasMobileMenu,
  };
}
