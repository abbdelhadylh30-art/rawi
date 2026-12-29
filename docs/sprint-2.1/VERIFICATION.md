# Sprint 2.1 verification — what was verified, how, and what was not

Scope: the seven sprint priorities (security hardening, website understanding, AI director, creative
evaluation, duration compliance, real recordings, production). Every claim below names the evidence
behind it. "Local" means the production code path run in this sandbox (worker build, hosted
semantics: no private addresses, no client `allowPrivate`); "live" means the public Railway/Vercel
deployment. Recordings were made with the free `edge-tts` voice and a local OpenAI-compatible shim in
front of a `glm-4-plus` model, because no provider key exists in production yet (see §7).

The scripts, storyboards, maps and videos referenced here are under `docs/sprint-2.1/evidence/`.

## 1. Summary

| Priority | Status | Independently verified? |
| --- | --- | --- |
| 1. Security hardening | Done and deployed (Stage 1, `60670fe`); Stage 2 keeps the mechanism | **Live**: forged forwarded addresses ignored, owner-less jobs unreachable — see `SECURITY-VERIFICATION.md` |
| 2. Website understanding agent | Done (Stage 2) | **Locally, on real sites**: the Arabic Next.js estate application, a client-rendered storefront and Rawi's own studio were mapped (pages, segments, features, journeys, confidences); fixture tests cover eight architectures; adversarial text is kept as data |
| 3. AI director | Done (Stage 2) | **Locally, on real sites**: genuine journeys (nav click → listing → open a property → back → contact) with every step validated; rule-based director kept as fallback and for comparison |
| 4. Creative evaluation wired | Done (Stage 2) | **Locally**: labelled AI review score on every AI-directed plan; unsupported claims stop approval (`409`) and export; the review model's *availability* is never a blocker |
| 5. Duration compliance | Done (Stage 2) | **Locally**: 30 s and 45 s targets met within ±1.5 s / 5 % on real sites; 15 s and 60 s measured below; footage never sped up past 1.5× |
| 6. Real recordings | In progress at the time of writing | Athmn **could not be recorded from this sandbox** (its CDN blocks the sandbox's network); the required real-estate demonstration was made on the authorised `athmn.abdelhadygabriel.me` |
| 7. Production | Stage 1 deployed; Stage 2 push pending approval | `/api/config` on production reports `llm:false`: **the AI director cannot run there until a provider key is set** |

Not verified: human review of the demos (no reviewers were involved), audience engagement (the AI
review is explicitly not evidence of it), Athmn recordings, and the complete live workflow *with* the
AI director on production.

## 2. Method

1. Unit and API tests: `npm test` (49 tests) and `npm run typecheck`, run after the last change.
2. Local end-to-end through the real studio UI on a fixture site (Discover → AI director → approve →
   record → export), with screenshots at each state.
3. Real sites through the worker API in a batch (`scripts/real_runs.mjs`): for each site the AI
   director and the rule-based director plan the same brief; then Professional, Viral-style and Brand
   Story samples at 15/30/45/60 s. Each run keeps its map, plan, script, review, manifest, checks and
   log. Nothing was overridden unless the log says so.
4. Live probes against Railway and Vercel before and after the security fix.

## 3. Real recordings

(filled from the batch results — see the table at the end of this file)

## 4. AI director against the rule-based director

(filled from the batch results)

## 5. Limits found on real sites (and what was done about them)

(filled from the batch results)

## 6. Production

(filled after the Stage 2 deploy)

## 7. What needs the project owner

- **A language-model provider key** for production: `RAWI_LLM_BASE_URL`, `RAWI_LLM_API_KEY`,
  `RAWI_LLM_MODEL` (any OpenAI-compatible endpoint). Without it the map is still built, the rule-based
  director plans, and the studio says so.
- **The shared-secret proxy trust** (`RAWI_PROXY_KEY` on Railway plus a Vercel rewrite that injects
  `x-rawi-proxy` from an environment variable) replaces the `/24` range now in
  `RAWI_PROXY_CIDRS`; the Vercel variable must be created by hand.
- **Athmn**: the WAF of its CDN (`secureservercdn2.net`) blocks datacenter networks; a recording of
  it needs an allowance for the worker's egress address.
- **Human reviewers** for the required demonstration: the three real-estate samples exist; their
  quality has only been judged by a model, which this sprint explicitly does not treat as engagement.
