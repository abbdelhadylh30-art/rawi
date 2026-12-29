import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Plan } from '../src/types.ts';
import { buildBrief, type PageEvidence } from '../src/creative/brief.ts';
import { groundLine } from '../src/creative/ground.ts';
import { writeRulesScript, fitToDuration, applyHook, selectScenes } from '../src/creative/rules.ts';
import { writeScript, type ModelScript } from '../src/creative/scriptwriter.ts';
import { groupCaptions, parseSrt, proportionalCaptions, edgeTtsArgs } from '../src/narrate.ts';
import { wrapLines } from '../src/post.ts';

const evidence: PageEvidence = {
  title: 'Layan Clinics — Book a visit',
  description: 'Fixed-price clinic websites with online booking. 15-minute setup, bilingual pages.',
  siteName: 'Layan Clinics',
  ogTitle: 'Layan Clinics',
  lang: 'en',
  wordCount: 420,
  headline: 'Care that fits your day',
  headings: ['Care that fits your day', 'Our services', 'Pricing', 'Contact'],
  nav: ['Services', 'Pricing', 'Contact'],
  ctas: ['Book a visit', 'Call us'],
  paragraphs: ['Our clinics open early and close late, and every visit is booked online in under a minute.'],
  listItems: ['Same-day appointments', 'Arabic and English staff'],
  scrollHeight: 2400,
};

const plan: Plan = {
  version: 1,
  notes: [],
  skipped: [],
  scenes: [
    { id: 'intro', kind: 'intro', title: 'Care that fits your day', url: 'https://layan.example', steps: [{ action: 'wait', ms: 900 }, { action: 'scroll', to: 'bottom', ms: 6000 }, { action: 'wait', ms: 900 }, { action: 'scroll', to: 'top', ms: 1200 }], holdMs: 1200, narration: { en: 'intro', ar: 'مقدمة' } },
    { id: 'toggle-1', kind: 'toggle', title: 'Clinic or Patient: two ways in', url: 'https://layan.example', steps: [{ action: 'wait', ms: 700 }, { action: 'click', target: { text: 'Patient' }, label: 'Patient' }, { action: 'wait', ms: 900 }, { action: 'click', target: { text: 'Clinic' }, label: 'Clinic' }, { action: 'wait', ms: 700 }], holdMs: 1800, narration: { en: 'toggle', ar: 'مفتاح' } },
    { id: 'theme', kind: 'theme', title: 'Try the Royal theme', url: 'https://layan.example', steps: [{ action: 'wait', ms: 600 }, { action: 'click', target: { ariaLabel: 'Royal (deep teal & gold)' }, label: 'Royal (deep teal & gold)' }, { action: 'wait', ms: 1200 }], holdMs: 2200, narration: { en: 'theme', ar: 'مظهر' } },
    { id: 'tour', kind: 'tour', title: 'Take the tour', url: 'https://layan.example', steps: [{ action: 'wait', ms: 500 }, { action: 'click', target: { text: 'Services' }, label: 'Services' }, { action: 'wait', ms: 1700 }], holdMs: 1000, narration: { en: 'tour', ar: 'جولة' } },
    { id: 'language', kind: 'language', title: 'One tap to العربية', url: 'https://layan.example', steps: [{ action: 'wait', ms: 600 }, { action: 'click', target: { text: 'ع' }, label: 'ع' }, { action: 'wait', ms: 1500 }], holdMs: 2600, narration: { en: 'lang', ar: 'لغة' } },
  ],
};

const options = (mode: 'professional' | 'viral' | 'story', duration: 15 | 30 | 45 | 60 | 90 = 45) => ({ mode, duration, platform: 'web' as const, captionStyle: 'subtitle' as const, audience: 'clinic managers' });

test('the brief keeps only verbatim page facts and notes what is missing', () => {
  const brief = buildBrief(evidence, plan, options('professional'), 'https://layan.example', 'en');
  assert.equal(brief.offer, 'Fixed-price clinic websites with online booking');
  assert.deepEqual(brief.interactions.sort(), ['a language switch', 'a theme switcher', 'an audience switch', 'section navigation']);
  assert.equal(brief.audience, 'clinic managers');
  assert.ok(!brief.unknown.includes('who it is for'));
  const sparse = buildBrief({ ...evidence, description: '', headline: '' }, undefined, { ...options('professional'), audience: undefined }, 'https://layan.example', 'en');
  assert.ok(sparse.unknown.includes('what the site offers'));
  assert.ok(sparse.unknown.includes('who it is for'));
});

test('grounding rejects numbers and claims the page does not make, in both languages', () => {
  const brief = buildBrief(evidence, plan, options('professional'), 'https://layan.example', 'en');
  assert.equal(groundLine('Every visit is booked online in under a minute.', brief, 'en').ok, true);
  assert.equal(groundLine('Setup takes 15 minutes.', brief, 'en', { allowNumbers: ['45'] }).ok, true, '15 is on the page');
  assert.equal(groundLine('Trusted by 10,000 patients.', brief, 'en').ok, false);
  assert.equal(groundLine('Award-winning care.', brief, 'en').ok, false);
  assert.equal(groundLine('The best clinic in Cairo.', brief, 'en').ok, false);
  assert.equal(groundLine('رعاية مضمونة لآلاف العملاء.', brief, 'ar').ok, false);
  assert.equal(groundLine('حجز كل زيارة خلال دقيقة واحدة.', brief, 'ar').ok, true, 'spelled-out small numbers are allowed');
});

test('the three modes write different, grounded scripts with three hooks each', () => {
  const brief = buildBrief(evidence, plan, options('professional'), 'https://layan.example', 'en');
  const scripts = (['professional', 'viral', 'story'] as const).map((mode) => writeRulesScript(brief, plan, options(mode, 60)));
  for (const script of scripts) {
    assert.equal(script.hooks.length, 3);
    assert.equal(new Set(script.hooks.map((h) => h.angle)).size, 3, 'hooks take different angles');
    assert.ok(script.scenes.length >= 2 && script.scenes.length <= plan.scenes.length);
    for (const scene of script.scenes) {
      assert.ok(plan.scenes.some((p) => p.id === scene.id), 'scene ids come from the plan');
      assert.ok(scene.narration.en.length > 10 && scene.narration.ar.length > 10, 'both languages are written');
      assert.equal(groundLine(scene.narration.en, brief, 'en', { allowNumbers: [String(script.duration)] }).ok, true, `EN ${scene.id}: ${scene.narration.en}`);
      assert.equal(groundLine(scene.narration.ar, brief, 'ar', { allowNumbers: [String(script.duration)] }).ok, true, `AR ${scene.id}: ${scene.narration.ar}`);
    }
    assert.ok(script.title && script.description && script.cta.en && script.cta.ar);
    assert.ok(script.hashtags.length >= 1);
  }
  const openings = scripts.map((s) => s.scenes[0].narration.en);
  assert.equal(new Set(openings).size, 3, 'each mode opens differently');
  assert.notEqual(scripts[0].cta.en, scripts[1].cta.en);
  assert.match(scripts[1].title, /60 seconds/);
  assert.match(scripts[2].title, /idea behind/);
  const theme = scripts[0].scenes.find((s) => s.id === 'theme')!;
  assert.match(theme.narration.en, /Royal theme/);
  assert.doesNotMatch(theme.narration.en, /deep teal/);
});

test('scripts are trimmed to their target length and stay within tolerance', () => {
  const brief = buildBrief(evidence, plan, options('viral'), 'https://layan.example', 'en');
  for (const duration of [15, 30, 45] as const) {
    const script = writeRulesScript(brief, plan, options('viral', duration));
    assert.ok(script.estimatedDurationSec <= duration + 4 || script.scenes.length === 2, `${duration}s: ${script.estimatedDurationSec}s with ${script.scenes.length} scenes`);
    assert.ok(script.estimatedDurationSec <= 60, `${duration}s target produced ${script.estimatedDurationSec}s`);
  }
  const long = writeRulesScript(brief, plan, options('professional', 90));
  const trimmed = fitToDuration({ ...long, duration: 30 }, plan, 'en');
  assert.equal(trimmed.scenes.length, long.scenes.length, 'scenes are never dropped before narration; the timeline decides once the clips exist');
  assert.equal(typeof trimmed.estimatedDurationSec, 'number');
  const hooked = applyHook(long, 2);
  assert.equal(hooked.selectedHook, 2);
  assert.equal(hooked.scenes[0].narration.en, long.hooks[2].narration.en);
});

test('a model reply is used only where it stays grounded; everything else falls back to the built-in lines', async () => {
  const fabricated: ModelScript = {
    hooks: [{ angle: 'hype', en: 'Trusted by 10,000 patients across Cairo.', ar: 'موثوق من 10,000 مريض.' }],
    scenes: [
      { id: 'intro', visual: 'The page opens', en: 'Layan Clinics offers fixed-price clinic websites with online booking.', ar: 'تقدّم Layan Clinics مواقع عيادات بسعر ثابت مع حجز عبر الإنترنت.', onScreenText: 'Layan Clinics' },
      { id: 'theme', visual: 'Theme switch', en: 'Award-winning design that switches in one tap.', ar: 'تصميم حائز على جوائز يتغيّر بلمسة واحدة.', onScreenText: 'Themes' },
      { id: 'not-a-scene', visual: 'x', en: 'y', ar: 'z', onScreenText: '' },
    ],
    cta: { en: 'Book now and get 50% off.', ar: 'احجز الآن واحصل على خصم 50%.' },
    title: 'The #1 clinic platform',
    description: 'Built for clinics.',
    captionCopy: 'Book a visit.',
    hashtags: ['#Layan'],
  };
  const input = { evidence, plan, options: options('professional'), url: 'https://layan.example', language: 'en' as const };
  const script = await writeScript(input, { llm: null, complete: async () => fabricated });
  assert.equal(script.generator, 'llm');
  const intro = script.scenes.find((s) => s.id === 'intro')!;
  assert.equal(intro.narration.en, fabricated.scenes[0].en, 'grounded model line is kept');
  const theme = script.scenes.find((s) => s.id === 'theme')!;
  assert.notEqual(theme.narration.en, fabricated.scenes[1].en, 'ungrounded model line is replaced');
  assert.match(theme.narration.en, /theme switcher/i);
  assert.ok(!script.scenes.some((s) => s.id === 'not-a-scene'));
  assert.notEqual(script.hooks[0].narration.en, fabricated.hooks[0].en, 'ungrounded hook is discarded');
  assert.equal(script.hooks.length, 3);
  assert.match(script.cta.en, /layan\.example/);
  assert.notEqual(script.title, fabricated.title);
  assert.ok(script.warnings.some((w) => /Hook "hype"/.test(w)));
  assert.ok(script.warnings.some((w) => /Scene "theme"/.test(w)));
});

test('when the model cannot be reached the built-in writer produces the script and says so', async () => {
  const input = { evidence, plan, options: options('story'), url: 'https://layan.example', language: 'ar' as const };
  const script = await writeScript(input, { llm: null, complete: async () => { throw new Error('boom'); } });
  assert.equal(script.generator, 'rules');
  assert.equal(script.mode, 'story');
  assert.ok(script.warnings.some((w) => /could not be reached/.test(w)));
  assert.equal(script.scenes[0].narration.ar.length > 10, true);
});

test('user edits cannot inject scenes or oversized text', async () => {
  const { sanitiseScript } = await import('../src/runner.ts');
  const brief = buildBrief(evidence, plan, options('professional'), 'https://layan.example', 'en');
  const reference = writeRulesScript(brief, plan, options('professional'));
  const edited = sanitiseScript({ ...reference, scenes: [{ ...reference.scenes[0], narration: { en: 'x'.repeat(1000), ar: '' } }, { id: 'evil', visual: 'x', narration: { en: 'y', ar: '' }, onScreenText: '' }], title: 'x'.repeat(500), hashtags: ['#ok', 'bad tag'], selectedHook: 99 } as never, reference, plan, ['intro']);
  assert.deepEqual(edited.scenes.map((s) => s.id), ['intro']);
  assert.equal(edited.scenes[0].narration.en.length, 400);
  assert.ok(edited.title.length <= 95);
  assert.deepEqual(edited.hashtags, ['#ok']);
  assert.equal(edited.selectedHook, 0);
  assert.equal(edited.brief, reference.brief, 'the brief is never taken from the client');
});

test('captions are grouped into readable lines and the narrator formats negative rates safely', () => {
  const srt = '1\n00:00:00,100 --> 00:00:01,000\nOne tap\n\n2\n00:00:01,000 --> 00:00:02,000\nswitches the whole site\n\n3\n00:00:02,000 --> 00:00:03,000\nto Arabic.\n';
  const cues = parseSrt(srt, 'en');
  assert.ok(cues.length >= 1 && cues.length <= 2);
  assert.equal(cues[0].start, 0.1);
  assert.ok(cues[cues.length - 1].end >= 2.8);
  const proportional = proportionalCaptions('Four words here and then some more words to wrap around', 4, 'en');
  assert.ok(proportional.length >= 1 && proportional[0].start >= 0.15);
  const grouped = groupCaptions([{ text: 'a', start: 0, end: 0.2 }, { text: 'b', start: 0.2, end: 0.3 }], 'en');
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].end, 0.8, 'a cue is shown for at least 0.8s');
  const args = edgeTtsArgs('text', 'en-US-AvaNeural', '/tmp/x.mp3', { ratePercent: -5, pitchHz: -3, pauseAfterMs: 0 });
  assert.ok(args.includes('--rate=-5%'), 'a negative rate must use the = form');
  assert.ok(args.includes('--pitch=-3Hz'));
  assert.equal(wrapLines('one two three four five six seven', 11).length, 2, 'long lines split in two');
  assert.deepEqual(wrapLines('short', 40), ['short']);
});

test('scene selection always keeps the opening and prefers the most telling interactions', () => {
  const picked = selectScenes(plan, options('viral', 15), 'en');
  assert.equal(picked[0].kind, 'intro');
  assert.ok(picked.length >= 2);
  assert.ok(picked.length <= plan.scenes.length);
});

test('scenes are fitted to their narration: sped up to a cap, then trimmed', async () => {
  const { fitScene } = await import('../src/post.ts');
  assert.deepEqual(fitScene(10, undefined), { duration: 10, speed: 1 }, 'no narration: untouched');
  assert.deepEqual(fitScene(5, 8), { duration: 8.7, speed: 1 }, 'short footage is held on the last frame until the line ends');
  assert.equal(fitScene(16.8, 8).speed, 1.5, 'a long scene is sped up only to the cap (storyboards are sized before recording)');
  assert.equal(fitScene(16.8, 8).duration, 9.3, 'then trimmed to the line plus a short slack');
  assert.equal(fitScene(10, 8).speed, 1.15, 'a scene recorded just past its line needs only a nudge');
  assert.equal(fitScene(30, 2).speed, 1.5, 'speed is capped');
  assert.ok(fitScene(30, 2).duration <= 2 + 0.7 + 0.6 + 0.04, 'anything beyond the line plus slack is trimmed');
});

test('caption times follow the pauses that were removed', async () => {
  const { remapCues, trimmedPerSilence } = await import('../src/narrate.ts');
  const silences = [{ start: 2.0, end: 3.4 }, { start: 5.0, end: 5.3 }, { start: 7.0, end: 9.0 }];
  assert.deepEqual(trimmedPerSilence(silences, 0.45), [0.95, 0, 1.55]);
  const cues = [
    { text: 'first sentence', start: 0.1, end: 2.0 },
    { text: 'second', start: 3.4, end: 5.0 },
    { text: 'third', start: 5.3, end: 7.0 },
    { text: 'fourth', start: 9.0, end: 10.0 },
  ];
  const out = remapCues(cues, silences, 0.45);
  assert.deepEqual(out.map((c) => [c.start, c.end]), [[0.1, 2], [2.45, 4.05], [4.35, 6.05], [6.5, 7.5]]);
});
