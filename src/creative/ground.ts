/**
 * Grounding: keeps every spoken line tied to facts that are actually on the page.
 * A line fails when it contains a number or a persuasive claim that does not
 * appear verbatim in the brief. Rule-written lines pass by construction; lines
 * from a language model are checked and replaced when they fail.
 */
import type { CreativeBrief, NarrationLang, Plan, Script } from '../types.ts';
import { evidenceText } from './brief.ts';

/** Claims that need verbatim evidence; otherwise they are fabrication. */
const CLAIMS_EN = [
  'guaranteed', 'guarantee', '#1', 'number one', 'number 1', 'no. 1', 'best-in-class', 'award-winning', 'award winning',
  'trusted by', 'millions of', 'thousands of customers', 'free trial', '% off', 'percent off', 'discount', 'limited time',
  'order now', 'buy now', 'sign up today', "world's best", 'world’s best', 'leading provider', 'top-rated', 'top rated',
  '5-star', 'five-star', 'as seen on', 'bestseller', 'best seller', 'fastest', 'cheapest', 'the best', 'lowest price',
  'money-back', 'risk-free', 'award', 'certified', 'rated', 'stars', 'customers love', 'join millions', 'instantly',
];
const CLAIMS_AR = [
  'مضمون', 'ضمان مرة', 'الأفضل', 'رقم واحد', 'الرقم واحد', 'حائز على جوائز', 'آلاف العملاء', 'ملايين', 'خصم', 'لفترة محدودة',
  'اطلب الآن', 'اشترِ الآن', 'اشتري الآن', 'الأعلى تقييماً', 'الأسرع', 'الأرخص', 'الأوحد', 'الأفضل في المنطقة',
  'عملاؤنا سعداء', 'انضم إلى الآلاف',
];
const SPELLED_NUMBERS = new Set(['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'first', 'second', 'third', 'واحد', 'اثنان', 'ثلاثة', 'أربعة', 'خمسة', 'الأول', 'الثاني', 'الثالث']);

const normalize = (s: string) => s.toLowerCase().replace(/[’‘]/g, "'").replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه');

export interface GroundResult {
  ok: boolean;
  reason?: string;
}

/** Checks one line (either language) against the brief. `allowNumbers` permits procedural counts such as "three scenes". */
export function groundLine(line: string, brief: CreativeBrief, lang: NarrationLang, options: { allowNumbers?: string[] } = {}): GroundResult {
  const text = normalize(line);
  const evidence = normalize(evidenceText(brief));
  const allowed = new Set((options.allowNumbers ?? []).map((n) => normalize(String(n))));

  for (const m of text.matchAll(/\d[\d,.]*%?/g)) {
    const token = m[0].replace(/[,.]$/, '');
    if (allowed.has(token)) continue;
    if (evidence.includes(token)) continue;
    return { ok: false, reason: `number "${token}" is not on the page` };
  }
  for (const m of text.matchAll(/\b(one|two|three|four|five|six|seven|eight|nine|ten)\b/g)) {
    if (!SPELLED_NUMBERS.has(m[1])) return { ok: false, reason: `number word "${m[1]}" is not allowed` };
  }

  const claims = lang === 'ar' ? CLAIMS_AR : CLAIMS_EN;
  for (const claim of claims) {
    const needle = normalize(claim);
    if (!text.includes(needle)) continue;
    if (evidence.includes(needle)) continue;
    return { ok: false, reason: `claim "${claim}" is not on the page` };
  }
  return { ok: true };
}

/** Unsupported claims in a script as it stands: scene lines and the call to action that fail grounding. These stop approval. */
export function scriptBlockers(script: Script | undefined, plan: Plan | undefined): string[] {
  if (!script) return [];
  const allowNumbers = [String(script.duration)];
  const brief = script.brief;
  const out: string[] = [];
  const scenes = script.scenes.filter((s) => !plan || plan.scenes.some((p) => p.id === s.id));
  for (const [i, s] of scenes.entries()) {
    const en = failingLines([s.narration.en], brief, 'en', { allowNumbers });
    const ar = failingLines([s.narration.ar], brief, 'ar', { allowNumbers });
    if (en.length) out.push(`Scene ${i + 1} (“${s.onScreenText || s.id}”), English line: ${en[0].reason}.`);
    if (ar.length) out.push(`Scene ${i + 1} (“${s.onScreenText || s.id}”), Arabic line: ${ar[0].reason}.`);
  }
  const cta = failingLines([script.cta.en], brief, 'en', { allowNumbers });
  if (cta.length) out.push(`Call to action: ${cta[0].reason}.`);
  return out;
}

/** Checks a set of lines and returns the indices that fail. */
export function failingLines(lines: string[], brief: CreativeBrief, lang: NarrationLang, options: { allowNumbers?: string[] } = {}): Array<{ index: number; reason: string }> {
  const out: Array<{ index: number; reason: string }> = [];
  lines.forEach((line, index) => {
    const r = groundLine(line, brief, lang, options);
    if (!r.ok) out.push({ index, reason: r.reason ?? 'ungrounded' });
  });
  return out;
}
