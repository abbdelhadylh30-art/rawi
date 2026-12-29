/**
 * The director. It reads a page, decides which interactions are worth showing and
 * safe to perform, and writes a plan of scenes. Today the judgement is rule-based;
 * an LLM planner can replace `buildPlan` later and return the same Plan shape.
 */
import type { Plan, Scene, Step, Target } from './types.ts';

export interface Candidate {
  tag: string;
  role: string;
  text: string;
  ariaLabel: string;
  title: string;
  href: string;
  inputType: string;
  placeholder: string;
  id: string;
  cls: string;
  groupSize: number;
  pressed: boolean | null;
  inNav: boolean;
  y: number;
}

/** Runs inside the page: lists everything a visitor could interact with. */
export function collectCandidatesInPage(): Candidate[] {
  const selector = 'button, a[href], [role="button"], [role="tab"], [role="switch"], [role="radio"], [role="menuitem"], input, select, textarea';
  const out: Candidate[] = [];
  const seen = new Set<string>();
  for (const el of Array.from(document.querySelectorAll<HTMLElement>(selector))) {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    if (r.width < 6 || r.height < 6 || cs.visibility === 'hidden' || cs.display === 'none' || cs.pointerEvents === 'none') continue;
    const text = (el.textContent || (el as HTMLInputElement).value || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    const ariaLabel = el.getAttribute('aria-label') || '';
    const title = el.getAttribute('title') || '';
    const href = el.getAttribute('href') || '';
    const placeholder = el.getAttribute('placeholder') || '';
    const role = el.getAttribute('role') || (el.tagName === 'A' ? 'link' : el.tagName === 'BUTTON' ? 'button' : el.tagName.toLowerCase());
    const pressedRaw = el.getAttribute('aria-pressed') ?? el.getAttribute('aria-checked') ?? el.getAttribute('aria-selected');
    const parent = el.parentElement;
    const groupSize = parent ? Array.from(parent.children).filter((c) => c.tagName === el.tagName).length : 1;
    const key = `${role}|${text}|${ariaLabel}|${href}|${placeholder}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      tag: el.tagName.toLowerCase(),
      role,
      text,
      ariaLabel,
      title,
      href,
      inputType: (el.getAttribute('type') || '').toLowerCase(),
      placeholder,
      id: el.id,
      cls: Array.from(el.classList).slice(0, 3).join(' '),
      groupSize,
      pressed: pressedRaw === null ? null : pressedRaw === 'true',
      inNav: !!el.closest('nav, header, [role="navigation"]'),
      y: Math.round(r.top + window.scrollY),
    });
  }
  return out;
}

const DANGER = /(delete|remove|submit|send|buy|purchase|pay|checkout|sign in|log ?in|register|sign up|subscribe|log ?out|publish|\bpost\b|confirm|order|donate|upload|download|transfer|withdraw|apply now|start free trial|get started|book now|schedule|call|email|whatsapp|share|follow|like|reply|comment)|حذف|أرسل|ارسل|إرسال|ارسال|شراء|اشتر|دفع|ادفع|تسجيل|اشتراك|نشر|تأكيد|طلب|تبرع|تحميل|تنزيل|رفع|نقل|سحب|حجز|احجز|اتصال|اتصل|واتساب|واتس|بريد|مشاركة|شارك|تابعنا|تعليق|سلة|مشتريات|أضف|اضف/i;
/** Re-checked right before every click, in case the page changed since planning. */
export function unsafeReason(label: string, href: string, origin: string): string | null {
  if (DANGER.test(label.replace(/[\u064B-\u0652\u0670]/g, ''))) return 'could submit, send, pay or change data';
  if (href && LEAVES.test(href)) {
    if (/^https?:/i.test(href)) {
      try {
        if (new URL(href, origin).origin !== origin) return 'leaves the site';
      } catch {
        return 'leaves the site';
      }
    } else return 'opens another app';
  }
  return null;
}
const LEAVES = /^(https?:|tel:|mailto:|\/\/)/i;
const LANG = /^(ع|عربي|عربى|العربية|ar|arb|arabic|en|eng|english|en-us|ar-eg)$/i;
const THEME = /(theme|colour|color|dark|light|midnight|sunset|royal|appearance|palette|mode)/i;

const labelOf = (c: Candidate) => (c.text || c.ariaLabel || c.title || c.placeholder || c.role).trim();
const isUnsafe = (c: Candidate, origin: string): string | null => {
  const label = labelOf(c);
  if (c.inputType === 'submit' || c.inputType === 'image') return 'submit button';
  if (DANGER.test(label)) return 'could submit, send, pay or change data';
  if (c.href && LEAVES.test(c.href)) {
    if (c.href.startsWith('//') || /^https?:/i.test(c.href)) {
      try {
        if (new URL(c.href, origin).origin !== origin) return 'leaves the site';
      } catch {
        return 'leaves the site';
      }
    } else return 'opens another app';
  }
  return null;
};

const stepsOf = (s: Step[]): Step[] => s;
const clickStep = (c: Candidate, label?: string): Step => ({ action: 'click', label: label ?? labelOf(c), target: targetOf(c) });
const targetOf = (c: Candidate): Target => ({
  ...(c.ariaLabel ? { ariaLabel: c.ariaLabel } : {}),
  ...(c.text ? { text: c.text } : {}),
  ...(c.href ? { href: c.href } : {}),
  ...(c.id ? { selector: `#${c.id}` } : {}),
  role: c.role === 'button' || c.role === 'link' || c.role === 'tab' || c.role === 'switch' || c.role === 'radio' ? c.role : undefined,
});

export interface PlanInput {
  url: string;
  siteName: string;
  headline: string;
  description: string;
  candidates: Candidate[];
  pageLang: string;
  scrollable: boolean;
}

export function buildPlan(input: PlanInput): Plan {
  const { candidates, siteName, headline, description, url } = input;
  const origin = new URL(url).origin;
  const scenes: Scene[] = [];
  const skipped: Array<{ label: string; reason: string }> = [];
  const used = new Set<Candidate>();
  const skip = (c: Candidate, reason: string) => skipped.push({ label: labelOf(c), reason });

  for (const c of candidates) {
    const reason = isUnsafe(c, origin);
    if (reason) skip(c, reason);
  }
  const safe = candidates.filter((c) => !skipped.some((s) => s.label === labelOf(c)));
  const buttons = safe.filter((c) => ['button', 'link', 'tab', 'switch', 'radio', 'menuitem'].includes(c.role));

  // 1. Intro: the home page itself.
  if (input.scrollable) {
    scenes.push({
      id: 'intro',
      kind: 'intro',
      title: headline ? (headline.length > 60 ? `${headline.slice(0, 57)}…` : headline) : `${siteName}`,
      url,
      steps: stepsOf([{ action: 'wait', ms: 900 }, { action: 'scroll', to: 'bottom', ms: 6000 }, { action: 'wait', ms: 900 }, { action: 'scroll', to: 'top', ms: 1200 }]),
      holdMs: 1200,
      narration: {
        en: description ? trimSentence(description, 160) : `This is ${siteName}.`,
        ar: `هذا هو موقع ${siteName}. سآخذكم في جولة قصيرة على أبرز ما يقدمه.`,
      },
    });
  } else {
    scenes.push({
      id: 'intro',
      kind: 'intro',
      title: headline ? (headline.length > 60 ? `${headline.slice(0, 57)}…` : headline) : `${siteName}`,
      url,
      steps: stepsOf([{ action: 'wait', ms: 1200 }]),
      holdMs: 1200,
      narration: {
        en: description ? trimSentence(description, 160) : `This is ${siteName}.`,
        ar: `هذا هو موقع ${siteName}. سآخذكم في جولة قصيرة على أبرز ما يقدمه.`,
      },
    });
  }

  // 2. Segmented switches: two to four sibling buttons with short labels (audience, mode…).
  const labelUsed = (c: Candidate) => used.has(c) || Array.from(used).some((u) => labelOf(u) === labelOf(c));
  for (const c of buttons) {
    if (labelUsed(c) || c.inNav && c.groupSize > 4 || c.groupSize < 2 || c.groupSize > 4) continue;
    if (LANG.test(labelOf(c)) || THEME.test(`${c.ariaLabel} ${c.title} ${labelOf(c)}`)) continue;
    if (labelOf(c).length > 24) continue;
    const siblings = buttons.filter((o) => o !== c && o.groupSize === c.groupSize && o.cls === c.cls && !labelUsed(o));
    if (siblings.length < 1) continue;
    const other = c.pressed === true ? siblings.find((o) => o.pressed !== true) ?? siblings[0] : siblings.find((o) => o.pressed === true) ?? siblings[0];
    used.add(c);
    used.add(other);
    scenes.push({
      id: `toggle-${scenes.length}`,
      kind: 'toggle',
      title: `${labelOf(other)} or ${labelOf(c)}: two ways in`,
      url,
      steps: stepsOf([{ action: 'wait', ms: 700 }, clickStep(other), { action: 'wait', ms: 900 }, clickStep(c), { action: 'wait', ms: 700 }]),
      holdMs: 1800,
      narration: {
        en: `A switch tailors the page for ${labelOf(other).toLowerCase()} or ${labelOf(c).toLowerCase()} visitors.`,
        ar: 'مفتاح واحد يكيّف الصفحة لزوّار مختلفين بحسب اهتمامهم.',
      },
    });
  }

  // 3. Theme / appearance pickers.
  const themed = buttons.filter((c) => !labelUsed(c) && THEME.test(`${c.ariaLabel} ${c.title}`));
  if (themed.length) {
    const current = themed.find((c) => c.pressed === true) ?? themed[0];
    const next = themed.find((c) => c !== current) ?? themed[1];
    if (next) {
      themed.forEach((c) => used.add(c));
      const name = (next.ariaLabel || next.title).split(/[(:]/)[0].trim();
      scenes.push({
        id: 'theme',
        kind: 'theme',
        title: `Try the ${name || 'other'} theme`,
        url,
        steps: stepsOf([{ action: 'wait', ms: 600 }, clickStep(next), { action: 'wait', ms: 1200 }]),
        holdMs: 2200,
        narration: {
          en: `A built-in theme switcher restyles the whole site in one tap, here to ${name || 'another palette'}.`,
          ar: 'مبدّل مظهر مدمج يغيّر ألوان الموقع بالكامل بلمسة واحدة.',
        },
      });
    }
  }

  // 4. Section navigation: in-page links and labelled nav buttons.
  const sectionLinks = buttons.filter((c) => {
    if (labelUsed(c) || !c.inNav) return false;
    if (c.href && c.href.startsWith('#')) return true;
    return c.ariaLabel.length > 0 && (c.role === 'button' || c.role === 'tab');
  });
  const seenLabels = new Set<string>();
  const tour = sectionLinks.filter((c) => {
    const key = (c.href || c.ariaLabel).toLowerCase();
    if (seenLabels.has(key)) return false;
    seenLabels.add(key);
    return true;
  });
  const currentLabel = tour.find((c) => c.pressed === true) ?? tour.find((c) => /^(home|top|start|inicio)$/i.test(c.ariaLabel) || /^#(top|home)?$/i.test(c.href));
  const tourStops = tour.filter((c) => c !== currentLabel).slice(0, 3);
  if (tourStops.length) {
    tourStops.forEach((c) => used.add(c));
    const names = tourStops.map((c) => c.ariaLabel || c.text.replace(/^\d+/, '') || c.href).filter(Boolean);
    scenes.push({
      id: 'tour',
      kind: 'tour',
      title: `Take the tour: ${names.join(' · ')}`.slice(0, 70),
      url,
      steps: stepsOf([{ action: 'wait', ms: 500 }, ...tourStops.flatMap((c): Step[] => [clickStep(c), { action: 'wait', ms: 1700 }])]),
      holdMs: 1000,
      narration: {
        en: `The navigation jumps straight to ${listEn(names)}.`,
        ar: 'قائمة التنقل تنقلك مباشرة بين أقسام الموقع المختلفة، بلا أي بحث أو تمرير.',
      },
    });
  }

  // 5. Tabs.
  const tabs = buttons.filter((c) => !labelUsed(c) && !c.inNav && c.role === 'tab');
  const tabStops = tabs.slice(0, 3);
  if (tabStops.length >= 2) {
    tabStops.forEach((c) => used.add(c));
    scenes.push({
      id: 'tabs',
      kind: 'tabs',
      title: `Open each tab: ${tabStops.map(labelOf).join(' · ')}`.slice(0, 70),
      url,
      steps: stepsOf([{ action: 'wait', ms: 500 }, ...tabStops.flatMap((c): Step[] => [clickStep(c), { action: 'wait', ms: 1600 }])]),
      holdMs: 800,
      narration: {
        en: `Tabs keep related content one click away: ${listEn(tabStops.map(labelOf))}.`,
        ar: 'التبويبات تجمع المحتوى المتقارب على بُعد نقرة واحدة.',
      },
    });
  }

  // 6. Carousels and galleries.
  const arrows = buttons.filter((c) => !labelUsed(c) && /next|previous|prev|arrow|slide|carousel|right|left/i.test(`${c.ariaLabel} ${c.title}`));
  const nextArrow = arrows.find((c) => /next|right|slide/i.test(`${c.ariaLabel} ${c.title}`));
  if (nextArrow) {
    used.add(nextArrow);
    scenes.push({
      id: 'gallery',
      kind: 'gallery',
      title: 'Browse the gallery',
      url,
      steps: stepsOf([{ action: 'wait', ms: 500 }, clickStep(nextArrow), { action: 'wait', ms: 1500 }, clickStep(nextArrow), { action: 'wait', ms: 1500 }]),
      holdMs: 800,
      narration: { en: 'A carousel steps through the highlights one at a time.', ar: 'معرض متحرك يعرض أبرز الأعمال واحداً تلو الآخر.' },
    });
  }

  // 7. Language switch goes last: it changes everything at once.
  const langButtons = buttons.filter((c) => !labelUsed(c) && LANG.test(labelOf(c)));
  const isArabic = /^ar/i.test(input.pageLang || '');
  const target = langButtons.find((c) => (/^(ع|عربي|عربى|العربية|ar)/i.test(labelOf(c)) !== isArabic)) ?? langButtons[0];
  if (target) {
    langButtons.forEach((c) => used.add(c));
    const toArabic = /^(ع|عربي|عربى|العربية|ar)/i.test(labelOf(target));
    scenes.push({
      id: 'language',
      kind: 'language',
      title: toArabic ? 'One tap to العربية' : 'One tap to English',
      url,
      steps: stepsOf([{ action: 'wait', ms: 600 }, clickStep(target), { action: 'wait', ms: 1500 }]),
      holdMs: 2600,
      narration: {
        en: toArabic ? 'And the whole site is bilingual: one tap switches it to Arabic.' : 'And the whole site is bilingual: one tap switches it to English.',
        ar: toArabic ? 'والموقع ثنائي اللغة بالكامل: لمسة واحدة تنقل الصفحة كلها إلى العربية.' : 'والموقع ثنائي اللغة بالكامل: لمسة واحدة تنقل الصفحة كلها إلى الإنجليزية.',
      },
    });
  }

  // Everything else that was safe but not used is counted, not listed.
  const untouched = safe.filter((c) => !used.has(c)).length;
  const notes: string[] = [];
  notes.push(`I found ${scenes.length - 1} safe interaction${scenes.length === 2 ? '' : 's'} to show${input.scrollable ? ', plus a page worth scrolling' : ''}.`);
  const leaving = skipped.filter((s) => /leaves the site|another app|could submit/.test(s.reason));
  if (leaving.length) notes.push(`I left out ${leaving.length} control${leaving.length === 1 ? '' : 's'} that would leave the site or change data, for example "${leaving[0].label}".`);
  if (untouched > 0) notes.push(`${untouched} other control${untouched === 1 ? ' was' : 's were'} left alone because they do not add to the story.`);
  notes.push('Nothing is submitted, sent or paid for. Every scene only uses controls already on the page.');
  return { version: 1, scenes, notes, skipped };
}

function trimSentence(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('; '));
  return stop > 60 ? cut.slice(0, stop + 1) : `${cut.slice(0, cut.lastIndexOf(' '))}.`;
}

const listEn = (items: string[]) => (items.length <= 1 ? items[0] ?? '' : items.length === 2 ? `${items[0]} and ${items[1]}` : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);

/* ---------- In-page helpers used while recording ---------- */

/** Finds the element a step's target points at. Returns its viewport centre after scrolling it into view. */
export function locateTargetInPage(target: Target) {
  const norm = (s: string | null | undefined) => (s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 4 && r.height > 4 && cs.visibility !== 'hidden' && cs.display !== 'none';
  };
  const pool = target.selector
    ? Array.from(document.querySelectorAll(target.selector))
    : Array.from(document.querySelectorAll('button, a[href], [role="button"], [role="tab"], [role="switch"], [role="radio"], [role="menuitem"], input, select, textarea, label, [onclick]'));
  let best: Element | null = null;
  let bestScore = 0;
  for (const el of pool) {
    let score = 0;
    const text = norm(el.textContent).slice(0, 80);
    const aria = norm(el.getAttribute('aria-label'));
    const title = norm(el.getAttribute('title'));
    if (target.selector) score += 1;
    if (target.ariaLabel) {
      if (aria === norm(target.ariaLabel)) score += 6;
      else if (aria.includes(norm(target.ariaLabel))) score += 3;
      else continue;
    }
    if (target.text) {
      const nt = norm(target.text);
      if (text === nt || aria === nt || title === nt) score += 5;
      else if (text.startsWith(nt) || aria.includes(nt) || title.includes(nt)) score += 2;
      else continue;
    }
    if (target.href) {
      const href = el.getAttribute('href') || '';
      if (href === target.href) score += 4;
      else continue;
    }
    if (target.role) {
      const role = el.getAttribute('role') || (el.tagName === 'A' ? 'link' : el.tagName === 'BUTTON' ? 'button' : '');
      score += role === target.role ? 1 : -2;
    }
    if (!visible(el)) score -= 10;
    if (score > bestScore) {
      best = el;
      bestScore = score;
    }
  }
  if (!best) return { found: false as const };
  best.scrollIntoView({ block: 'center', inline: 'nearest' });
  const r = best.getBoundingClientRect();
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  const top = document.elementFromPoint(x, y);
  const covered = !top || (top !== best && !best.contains(top) && !top.contains(best));
  return {
    found: true as const,
    x,
    y,
    covered,
    label: (best.textContent || best.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 60),
    href: best.getAttribute('href') || '',
    tag: best.tagName.toLowerCase(),
  };
}

/** Injected into every page of a recording context: an on-screen cursor the director moves. */
export const CURSOR_INIT_SCRIPT = `(() => {
  const install = () => {
    if (!document.documentElement || document.getElementById('rawi-cursor')) return;
    const c = document.createElement('div');
    c.id = 'rawi-cursor';
    c.style.cssText = 'position:fixed;left:0;top:0;width:22px;height:22px;z-index:2147483647;pointer-events:none;opacity:0;filter:drop-shadow(0 2px 3px rgba(0,0,0,.45));transition:opacity .25s';
    c.innerHTML = '<svg width="22" height="22" viewBox="0 0 24 24"><path d="M4 2l16 9.5-7.2 1.6L9.5 20z" fill="#fff" stroke="#1f2937" stroke-width="1.6" stroke-linejoin="round"/></svg><div style="position:absolute;left:-20px;top:-20px;width:40px;height:40px;border-radius:50%;border:3px solid #6366f1;opacity:0;transform:scale(.4)"></div>';
    document.documentElement.appendChild(c);
    window.__rawiCursor = c;
    window.__rawiRing = c.firstElementChild.nextElementSibling;
  };
  install();
  document.addEventListener('DOMContentLoaded', install, { once: true });
})();`;

export function cursorMoveTo(args: { x: number; y: number; ms: number }): Promise<void> {
  return new Promise((resolve) => {
    const c = (window as unknown as { __rawiCursor?: HTMLElement }).__rawiCursor;
    if (!c) return resolve();
    const w = window as unknown as { __rawiCx?: number; __rawiCy?: number };
    const fromX = w.__rawiCx ?? -40;
    const fromY = w.__rawiCy ?? -40;
    const start = performance.now();
    const ease = (t: number) => 1 - Math.pow(1 - t, 3);
    c.style.opacity = '1';
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / args.ms);
      const e = ease(t);
      const x = fromX + (args.x - fromX) * e;
      const y = fromY + (args.y - fromY) * e;
      c.style.transform = `translate(${x - 3}px, ${y - 2}px)`;
      if (t < 1) requestAnimationFrame(step);
      else {
        w.__rawiCx = args.x;
        w.__rawiCy = args.y;
        resolve();
      }
    };
    requestAnimationFrame(step);
  });
}

export function cursorClick(): void {
  const w = window as unknown as { __rawiRing?: HTMLElement };
  const ring = w.__rawiRing;
  if (!ring) return;
  ring.style.transition = 'none';
  ring.style.opacity = '1';
  ring.style.transform = 'scale(.4)';
  requestAnimationFrame(() => {
    ring.style.transition = 'transform .5s ease-out, opacity .5s ease-out';
    ring.style.transform = 'scale(1)';
    ring.style.opacity = '0';
  });
}

export function cursorHide(): void {
  const c = (window as unknown as { __rawiCursor?: HTMLElement }).__rawiCursor;
  if (c) c.style.opacity = '0';
}
