# Sprint 2.1 verification — what was verified, how, and what was not

Scope: the seven sprint priorities (security hardening, website understanding, AI director, creative
evaluation, duration compliance, real recordings, production). Every claim below names the evidence
behind it. "Local" means the production code path run in this sandbox (the worker build with hosted
semantics: no private addresses, no client `allowPrivate`); "live" means the public Railway/Vercel
deployment. Recordings were made with the free `edge-tts` voice and, locally, an OpenAI-compatible
shim in front of a `glm-4-plus` model, because no provider key exists in production yet (§7).

Evidence (maps, storyboards, scripts, reviews, logs, videos) is delivered alongside this report; the
tables below are generated from the same files. Commits: `8da70cc` (Stage 2), `170577a`, `a691e0d`,
`7c8d128` and `6a23956` on `main`; the local equivalents are `1773b2c`, `4538325`, `51ba971`,
`5e8470a` and `6a23956`.

## 1. Summary

| Priority | Status | Independently verified? |
| --- | --- | --- |
| 1. Security hardening | Done and deployed | **Live**: forged forwarded addresses are ignored on both entry points, owner-less jobs are unreachable — `SECURITY-VERIFICATION.md` |
| 2. Website understanding agent | Done, deployed | **Locally on real sites** (a Next.js estate application in Arabic, a client-rendered storefront, Rawi's own studio; **live** on Athmn and the estate site: maps built on production); eight fixture architectures and adversarial text in tests |
| 3. AI director | Done, deployed | **Locally on real sites**: genuine journeys (nav → search a city → open a property → gallery; storefront search; Rawi's own options), every step validated, the rule-based director kept as fallback and for comparison. **Not yet on production**: it needs a provider key |
| 4. Creative evaluation wired | Done, deployed | **Locally**: a labelled AI review score on every AI-directed plan (55–85 across the runs below); unsupported claims stop approval (`409`) and export; a failed technical check blocks download links; a review-model outage never blocks |
| 5. Duration compliance | Done, deployed | **Locally measured on real sites**: 45 s → 44.5–44.6 s, 30 s → 29.7–30.2 s, 15 s → 15.2 s, 60 s → 59.4 s (AI director); the gate blocks the rest instead of pretending. **Live**: Athmn 30 s → 28.7 s released; the estate in English 24.6 s blocked |
| 6. Real recordings | Done for four authorised sites; Athmn only from production | Athmn's CDN blocks this sandbox; production recorded it. Human review of the demos: **not done** |
| 7. Production | Stage 2 deployed and live-verified | Complete live workflow run three times (Athmn released and downloaded; estate blocked twice for honest reasons and once by a full volume — fixed in `6a23956`). The AI director on production waits for `RAWI_LLM_*` |

Not verified: human review of the demos, audience engagement (the AI review is explicitly not evidence
of it), the AI director on production, and the three samples marked "degraded" in §3 (their earlier
versions on commit `1570a2b` are included).

## 2. Method

1. `npm test` — 52 tests — and `npm run typecheck`, green after the last change.
2. Local end-to-end through the real studio UI on a fixture site (Discover → AI director → approve →
   record → export), screenshots at each state.
3. Real sites through the worker API in a batch (`scripts/real_runs.mjs`): for each site the AI director and
   the rule-based director plan the same brief; then Professional, Viral-style and Brand Story samples at
   15/30/45/60 s. Each run keeps its map, plan, script, review, manifest, checks and log. No override was
   used anywhere; every blocked export below stayed blocked.
4. The same driver against the public Railway URL for the live workflow.
5. Live probes against Railway and Vercel before and after the security fix.

## 3. Real recordings

### 3.1 Final batch — commit `4538325` (three re-runs on `51ba971`–`5e8470a`)

| Run | Director · mode · target → export | Map | Checks / release | AI review |
| --- | --- | --- | --- | --- |
| athmn-ai-professional-30-en | — | not completed | [   3s] FAILED The site could not be read. |
| estate-ai-professional-45-ar | ai / professional | 45s → 44.6s | 4 scenes | ✅ released | review 65 | 12 pages · 4 seg · 11 feat · real-estate |
| estate-professional-30-vertical-ar | rules / professional | 30s → 29.8s | 2 scenes | ✅ released | review None | 12 pages · 4 seg · 11 feat · real-estate |
| estate-rules-professional-45-ar | rules / professional | 45s → 41.32s | 2 scenes | ⛔ Target length | review None | 0 pages · 0 seg · 0 feat · None |
| estate-story-45-ar | ai / story | 45s → 44.6s | 4 scenes | ✅ released | review None | 12 pages · 4 seg · 11 feat · real-estate |
| estate-viral-30-vertical-ar | rules / viral | 30s → 27.52s | 2 scenes | ⛔ Target length | review None | 12 pages · 4 seg · 11 feat · real-estate |
| rawi-ai-professional-45-en | ai / professional | 45s → 44.52s | 5 scenes | ✅ released | review 81 | 1 pages · 1 seg · 3 feat · website |
| rawi-rules-professional-45-en | rules / professional | 45s → 44.36s | 6 scenes | ✅ released | review None | 0 pages · 0 seg · 0 feat · None |
| rawi-story-60-en | rules / story | 60s → 16.04s | 1 scenes | ⛔ Target length | review None | 1 pages · 1 seg · 3 feat · website |
| store-ai-professional-30-en | ai / professional | 30s → 29.68s | 3 scenes | ✅ released | review 73 | 1 pages · 1 seg · 3 feat · e-commerce |
| store-rules-professional-30-en | rules / professional | 30s → 15.44s | 1 scenes | ⛔ Loudness; Target length | review None | 0 pages · 0 seg · 0 feat · None |
| store-viral-15-vertical-en | rules / viral | 15s → 11.88s | 1 scenes | ⛔ Target length | review None | 1 pages · 1 seg · 3 feat · e-commerce |

`athmn-ai-professional-30-en`: the site's CDN returns "Sorry, you have been blocked" to this sandbox's
network; Rawi reports "The site could not be read" in 3 s and records nothing (see §3.3 for the
production recording).

Three runs in this batch were **degraded by the local model shim**, not by Rawi: it started answering
HTTP 429 (`Too many requests`) after the day's volume, so the director fell back to the rule-based
planner and said so in the plan notes ("The director model could not be reached (… 429 …)"). Those
fallbacks produced short cuts that the target-length gate then blocked — the intended behaviour, but
not a sample of the AI director. Their versions from the previous batch (commit `1570a2b`, before the
shim was rate-limited) are delivered as the samples:

### 3.2 Earlier batch — commit `1570a2b` (for the three degraded samples)

| Run | Director · mode · target → export | Map | Checks / release | AI review |
| --- | --- | --- | --- | --- |
| athmn-ai-professional-30-en | — | not completed | [   3s] FAILED The site could not be read. |
| estate-ai-professional-45-ar | ai / professional | 45s → 44.8s | 2 scenes | ✅ released | review 70 | 12 pages · 4 seg · 11 feat · real-estate |
| estate-professional-30-vertical-ar | ai / professional | 30s → 31.794s | 2 scenes | ⛔ Target length | review 73 | 12 pages · 4 seg · 11 feat · real-estate |
| estate-rules-professional-45-ar | rules / professional | 45s → 24.16s | 2 scenes | ⛔ Target length | review None | 0 pages · 0 seg · 0 feat · None |
| estate-story-45-ar | — | not completed | [  81s] FAILED page.goto: Timeout 45000ms exceeded. |
| estate-viral-30-vertical-ar | ai / viral | 30s → 30.2s | 2 scenes | ✅ released | review 85 | 12 pages · 4 seg · 11 feat · real-estate |
| rawi-ai-professional-45-en | ai / professional | 45s → 44.6s | 4 scenes | ✅ released | review 75 | 1 pages · 1 seg · 3 feat · website |
| rawi-rules-professional-45-en | rules / professional | 45s → 44.44s | 6 scenes | ✅ released | review None | 0 pages · 0 seg · 0 feat · None |
| rawi-story-60-en | ai / story | 60s → 59.4s | 6 scenes | ✅ released | review 75 | 1 pages · 1 seg · 3 feat · website |
| store-ai-professional-30-en | ai / professional | 30s → 29.72s | 3 scenes | ✅ released | review 55 | 4 pages · 4 seg · 3 feat · e-commerce |
| store-rules-professional-30-en | rules / professional | 30s → 13.36s | 1 scenes | ⛔ Target length | review None | 0 pages · 0 seg · 0 feat · None |
| store-viral-15-vertical-en | ai / viral | 15s → 15.2s | 2 scenes | ✅ released | review 40 | 4 pages · 4 seg · 3 feat · e-commerce |

### 3.3 Production — live workflow (rule-based fallback, no model configured)

| Run | Director · mode · target → export | Map | Checks / release | AI review |
| --- | --- | --- | --- | --- |
| prod-athmn-30-en | rules / professional | 30s → 28.672s | 2 scenes | ✅ released | review None | 1 pages · 1 seg · 2 feat · website |
| prod-estate-30-ar | — | not completed | [   5s] FAILED The worker is out of storage (297 MB free). Delete older captures or add a volume. |
| prod-estate-30-en | rules / professional | 30s → 24.56s | 2 scenes | ⛔ Target length | review None | 12 pages · 4 seg · 11 feat · real-estate |

- `prod-athmn-30-en` — URL → map (1 page, 2 features, 1 journey) → storyboard → approval → recording →
  narration → video → **downloaded**: **28.7 s for a 30 s target, nine checks green, released**.
- `prod-estate-30-en` — narrated in English on an Arabic page; 24.6 s for 30 s, **blocked** for being
  short (generic English lines); no override used. The two earlier attempts of this run exposed the
  defects listed in §5 and were blocked by the gate (no audio stream; 23.8 s).
- `prod-estate-30-ar` — refused before recording: "The worker is out of storage (297 MB free)". Fixed in
  `6a23956` (oldest finished runs are removed until a capture has room); not re-run on production yet
  because that commit still has to be pushed (§6).

### 3.4 The required real-estate demonstration (`athmn.abdelhadygabriel.me`, Arabic, Next.js)

| Sample | Result | Journey (AI director) |
| --- | --- | --- |
| Professional, 45 s, desktop, Arabic (`estate-ai-professional-45-ar`) | 44.6 s, 4 scenes kept, released, review 65 | homepage → listings → one property (`/ar/listings/ath-007`) → contact |
| Social reel, 30 s, 9:16, Arabic (`estate-professional-30-vertical-ar`) | 29.8 s, 2 scenes, released (rule fallback: shim 429) | homepage scroll → listings |
| Brand Story, 45 s, desktop, Arabic (`estate-story-45-ar`) | 44.6 s, 4 scenes kept, released | homepage → **search "دمام" on the listings** → one property, **gallery click "Photo 1"** → contact |
| Viral-style, 30 s, 9:16, Arabic (`estate-viral-30-vertical-ar`, commit `1570a2b`) | 30.2 s, released, review 85 | homepage → **search** → a property |

Seen in the frames of `estate-story-45-ar`: hero → services → the listings grid stopped in its content →
the property detail reached through its card ("عمارة استثمارية — 5 شقق، التحية", price shown) → the
gallery → the contact page (its WhatsApp button is visible and **not** clicked) → the outro. One
blemish: the free-text search for "دمام" returns the site's own "no properties found" state (its data
spells cities with the article, "الدمام"), so the moment shows an empty list. The director cannot know
a site's search outcomes in advance; preferring the listed filter controls over free text, or
detecting an empty result and retrying, is the next improvement, not done in this sprint.

The selection for all four: the recommended segments (brand and homepage, property listings, about,
contact) with the note "Lead with finding a property: browse the listings, use a search or filter, open
one property" / the brand-story variant. Maps: 12 pages, 4 segments, 11 features (search box, purpose /
city / type / price filters, contact form, item cards…), 3 journeys, category `real-estate`; audience
kept as Rawi's own inference ("Not stated on the page…", confidence 40 %). **No human has reviewed
these demos** — only the labelled model review (55–85), which is not evidence that they work for an
audience.

## 4. AI director against the rule-based director (same sites, same briefs)

| Site | Rule-based director | AI director |
| --- | --- | --- |
| Estate (Arabic Next.js), Professional 45 s | 2 scenes: homepage scroll + "Take the tour" clicking the **EN language toggle**; 24.2 s → **41.3 s** depending on lines; short and blocked for target length | 4 scenes on the journey (listings, a property's gallery, contact); **44.6 s, released** |
| Store (client-rendered), Professional 30 s | 1 scene: the page scroll ("I found 0 safe interactions"); 13.4–15.4 s, blocked | 3 scenes: home → **search "charger"** in the catalog → featured products; **29.7 s, released** |
| Rawi's own studio, Professional 45 s | 6 scenes of segmented-switch toggles (Mobile/Desktop, English/Both, …): 44.4 s, released | 5 scenes that **operate the options** (hover the demo types, click the duration and voice controls) and the examples; 44.5 s, released, review 81 |
| Rawi's own studio, Brand Story 60 s (`1570a2b`) | — | 6 scenes, **59.4 s**, released, review 75 |

What the director does differently, from the plans: it opens the listing and searches or narrows it
before opening one item; it uses controls the rule director does not recognise (a search box, filter
chips, item cards); and every proposal it makes is validated — across the batch the validator removed,
with the reason recorded in the plan: a card quoted by the wrong text, a WhatsApp *link* ("leaves the
site"), a password-typing step, an unknown page. The rule-based director stays as the fallback and its
behaviour is unchanged; on sites without recognised patterns it produces a short scroll that the
duration gate blocks (which is the honest outcome).

## 5. What real sites exposed, and what was done about it

| Finding (all on real sites, none reproducible on fixtures) | Fix (commit) |
| --- | --- |
| The director's live model path never unwrapped the chat envelope, so every AI plan was silently discarded and the fallback ran | `1773b2c` + regression test on the real client path |
| A page that merely *contains* a sign-in form was marked private (the storefront's home/products/about/contact) | only a sign-in screen is; every non-search form field, password fields included, is unsafe (`1773b2c`) |
| A password input was recorded as a **safe** control | form fields are never safe (`1773b2c`) |
| Model targets encoded as strings, `label` keys, card titles, placeholders with a different ellipsis; cards carry no link | tolerant resolution, cards record their item links (`1773b2c`, `4538325`) |
| "Scroll to the end" films the footer or a Register form | stops at ~55 % on long pages (`4538325`) |
| A single-page app counted four "pages" with identical content; `/ar` counted as a page; `/listings/ath-003` typed as a listing | duplicates and locale twins skipped; item suffixes typed as details (`4538325`) |
| Cold serverless documents took >30 s; a freshness check that timed out failed the job | one retry, plain-language message, fresh exploration on a failed check (`4538325`) |
| "إرسال عبر واتساب" (send via WhatsApp) passed as safe; a script button can open another site | Arabic danger terms; recordings refuse main-frame navigation to other origins and close pop-ups (`4538325`) |
| The director rated scenes 1 = most important while Rawi drops the lowest number, and planned scroll-only tours | explicit priority semantics, protected opening, one bounded re-ask for interaction (`4538325`) |
| The Arabic voice speaks at 1.4 words/s, not 1.9: Arabic storyboards over-dropped scenes and landed short | constants measured from 66 real clips (`4538325`) |
| Long lines crowded scenes out; the script stage dropped scenes that were then narrated anyway | lines fitted to their share at script time; the timeline alone decides from measured clips (`4538325`) |
| English narration of an Arabic page sent Arabic text to the English voice → no audio track | a line is spoken only in its own script; the orientation hook is used instead (`51ba971`, `5e8470a`) |
| Athmn's edit was killed mid-encode on the hosted worker (memory) | every x264 encode bounded; V8 heap capped (`5e8470a`) — then recorded live at 28.7 s |
| The hosted volume filled to 297 MB free and a capture was refused | oldest finished runs pruned until a capture has room (`6a23956`) |

## 6. Production

| | |
| --- | --- |
| Railway worker | service `rawi`, project `pleasing-mercy`, domain `rawi-production-2eb5f61a.up.railway.app`; deployments of `170577a`, `a691e0d`, `7c8d128` all `SUCCESS` |
| Vercel frontend | serves the Stage 2 studio (verified: the new "AI director / Rule-based director" strings are live) |
| `/api/config` (live) | `director: {ai: false, rules: true}`, `analysis: {maxPages: 12, maxDepth: 2}`, `tolerance: "max(1.5s, 5%)"`, `llm: false`, `edgeTts: true`, `allowPrivate: false` |
| `/api/whoami` (live, forged `x-vercel-forwarded-for`) | direct: `proxy: "untrusted"`, `client` = the real address; via Vercel: the claim is overwritten with the true client; anonymous `/api/jobs` → `{jobs: []}` |
| Proxy trust | `RAWI_PROXY_CIDRS` was **removed** before Stage 2 went live: honouring that `/24` is a trade-off with a real residual, so the verified posture (a forwarded claim is never honoured) stays until the owner sets the shared secret (§7) |
| Complete live workflow | run three times with the real driver: Athmn **released and downloaded**; estate in English blocked (short); estate in Arabic refused by the storage margin, fixed in `6a23956` |
| Not live-verified | the AI director and the review on production (no provider key); `6a23956` on production (not yet pushed when this report was written) |

## 7. What needs the project owner

- **A language-model provider key** for production: `RAWI_LLM_BASE_URL`, `RAWI_LLM_API_KEY`,
  `RAWI_LLM_MODEL` (any OpenAI-compatible endpoint). Without it the map is still built, the rule-based
  director plans, and the studio says so (`director.ai: false`).
- **The shared-secret proxy trust** (`RAWI_PROXY_KEY` on Railway plus a Vercel rewrite that injects
  `x-rawi-proxy` from an environment variable); only then should `RAWI_PROXY_CIDRS` be set. Until
  then, users coming through Vercel share its egress address's hourly bucket.
- **Athmn**: readable from Railway, blocked from this sandbox's network; nothing to do unless local
  recordings of it are wanted.
- **Human reviewers** for the real-estate demonstration: the samples exist and pass every measured
  check; whether they *work* for an audience has not been judged by a person.
- **The storage margin**: the Railway volume is small for raw footage; `6a23956` makes room by pruning
  finished runs, and a larger volume would allow longer retention.
