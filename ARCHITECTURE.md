# Architecture

Rawi is an AI director for websites: it reads a site, writes a plan of scenes, performs them in a real browser, and edits the footage into a narrated video. This document explains how v1 works and how it grows.

## The flow

```
 URL ──► Understand ──► Map ──► [select] ──► Plan (AI or rules) ──► Review ──► Approve ──► Narrate ──► Fit ──► Record ──► Edit ──► Checks ──► Files
         explore.ts     classify.ts  you     ai/director.ts       model     you      narrate.ts  timeline.ts  record.ts   post.ts   evaluate.ts
                                              + ai/validate.ts
```

*Understand* is a bounded, same-origin crawl (`src/intelligence/`): page, depth and time limits, `robots.txt` respected, sign-in/cart/admin areas never entered, two 404s in a link family end it. Each page's structure is read by `extract.ts` (headings, sections, navigation, CTAs, forms without values, controls classified and judged safe or not, repeated item groups, framework hints) and screenshotted (desktop always, phone for the entry page). `classify.ts` turns pages into **segments** (by path section and type), **features** (the safe, telling interactions) and **journeys** (multi-page trips), and infers purpose and audience from the page's own words with a confidence. `refine.ts` lets a model sharpen wording — every id it mentions must already exist and anything that fails validation is dropped. `validateAnalysis` checks references, ranges and text before a map is stored. Maps are stored per site (`data/analyses/`) and reused while the entry page is unchanged.

*Plan* has two directors. The **rule-based director** (`director.ts`, unchanged) reads the entry page's controls. The **AI director** (`ai/director.ts`) shows the model the map — pages it may use, their safe controls, the user's selection, a time budget — with the website content wrapped as untrusted data and hard rules (only listed pages and controls, typing only into listed search controls, never submit, log in, pay or leave the site). Its reply goes through the **browser action validator** (`ai/validate.ts`): unknown pages and controls, unsafe controls, typing into non-search fields, disallowed keys and ungrounded narration are removed and recorded; a plan left with fewer than two scenes is rejected and the rule director plans instead, with a journey through the selected catalog when the map offers one. Every step the recorder performs is re-checked immediately before it happens (`unsafeReason`), and `navigate` steps only reach discovered pages.

*Review* (`planning.ts`): `judgeScript` scores the script when a model is configured — labelled as an opinion of the writing, not engagement. Grounding failures in the script are **blockers** that stop approval (`409`) until fixed or explicitly overridden (audited).

*Fit* (`timeline.ts`): once narration is synthesized the clip lengths are exact, so the storyboard is sized to the target (drop lowest-priority scenes, tighten waits, lengthen holds) before anything is recorded; the editor never plays footage faster than 1.5×. The target length is then a blocking check on the export along with frame size, narration track, black gaps, playback readiness and duration; a failed blocking check blocks download links until overridden.

| Stage | What it does | Output |
| --- | --- | --- |
| **Read** | Loads the entry page, dismisses consent banners, reads the brand name, headline and description, ranks internal links (scroll mode) and lists every interactive element (directed mode). | site info, candidates |
| **Plan** | The director decides which interactions are worth showing and safe to perform, writes scenes (clicks, scrolls, holds) with a caption and narration in English and Arabic, and records what it refused and why. | `Plan` |
| **Approve** | The studio shows the plan. Nothing is recorded until you press Record; you can drop scenes. | approved scene ids |
| **Narrate** | Each scene's sentence becomes an audio clip; a scene's hold is stretched to fit its narration. | mp3 per scene |
| **Record** | One browser context per viewport with video on. A visible cursor moves to each target and clicks; every scene's start and end time and zoom point are logged. | raw footage + journal |
| **Edit** | Per-scene clips (cut, zoom, caption, freeze-frame padding) are rendered one at a time, joined without re-encoding, then narration is laid underneath. | `walkthrough.mp4` |

Every stage's output is kept in the run folder (`manifest.json`, `narration/`, `raw/`), so **re-editing never re-records**: switching the narration language takes about a minute.

## The director

`director.ts` has two halves.

**Judgement (`buildPlan`).** Today it is rule-based, which keeps it fast, free and predictable. It recognises patterns that make good scenes:

| Pattern | How it is recognised | Scene |
| --- | --- | --- |
| Segmented switches | 2–4 sibling buttons with short labels, one marked pressed | Click the other option, then back |
| Theme pickers | `aria-label` / `title` mention theme, colour, dark, light… | Switch to another theme |
| Section navigation | In-page `#` links or labelled buttons in `nav` / `header` | Tour up to three sections |
| Tabs | `[role=tab]` outside navigation | Open each tab |
| Carousels | Next / previous controls | Advance twice |
| Language switch | Buttons labelled EN / ع / Arabic… | Switch language (always the finale) |

**Safety is a hard layer under the judgement.** A control is never planned if its label matches submit, send, pay, delete, login, subscribe, publish… or if it leaves the site (external link, `tel:`, `mailto:`, WhatsApp). Form fields are never typed into. The executor checks each target again immediately before clicking, and verifies that nothing covers it.

**Execution.** Targets are resolved by aria-label, text, href or selector; a cursor overlay is injected into the page; real mouse events perform the click. On mobile, controls hidden inside a hamburger menu are reported as "could not find" rather than guessed at.

### Where the LLM goes

The plan is the seam. The scriptwriter (`src/creative/`) already sits on it: it takes the plan's scenes and writes narration from the page's own text, grounded so nothing is invented, in both English and Arabic. An LLM planner can still replace `buildPlan` itself to choose scenes from the real content (what the product *does*, not just which patterns exist) and return the same `Plan` shape.

## Creative layer

```
page ─► collectEvidenceInPage ─► brief ─► rules writer ─┐
                                   │                    ├─► ground ─► Script ─► script studio ─► approve
                                   └─► llm writer ──────┘
Script ─► scenesWithScript ─► narrate(performance) ─► captions ─► produceVideo(style) ─► evaluateTechnical
```

| Module | Responsibility |
| --- | --- |
| `creative/brief.ts` | Verbatim facts from the page and what is missing; the reference for every grounding check. |
| `creative/rules.ts` | Built-in writer: three modes, three hooks, scene lines in EN and AR, length fitting. |
| `creative/llm.ts` | OpenAI-compatible chat access with a hard timeout, retries and JSON extraction. |
| `creative/ground.ts` | Rejects numbers, superlatives and persuasive claims that the brief does not contain. |
| `creative/scriptwriter.ts` | Orchestrates brief → writer → checks → `Script`; replaces ungrounded model lines with built-in ones. |
| `creative/evaluate.ts` | Measures the rendered file and scores the technical dimension; records creative judgements. |

The runner writes the script while a job is `planned`, stores the edited script on approval, and `capture.ts` feeds the script's lines to the narrator instead of the plan's placeholders. Re-edits (`/render`) reuse the raw footage with the current script. Of the open-source browser-agent frameworks, **Stagehand** (TypeScript, MIT, built on Playwright) is the closest fit: its `observe` step returns candidate elements for a natural-language instruction, which is what an LLM planner needs, while every action can remain a deterministic Playwright call. browser-use, Skyvern and LaVague are Python and aim at fully autonomous navigation, which is more freedom than a recorder should have. Midscene's vision-driven approach is worth borrowing later for canvas-based interfaces.

## The editor

Scenes are cut from the raw recording using the timing journal (the recorder tracks wall-clock time to within about 0.15 s). Each scene clip is rendered on its own:

```
raw ──seek──► trim ──► freeze-pad ──► zoom ──► caption overlay ──► dip to black ──► clip.mp4
```

*Zoom* eases toward the clicked point (scale with per-frame expressions, then crop) and eases out before the scene ends. Clips are joined with the concat demuxer (`-c copy`), so memory stays flat however many scenes there are; an earlier crossfade-chain design was killed after exceeding 6 GB on a five-scene video. Narration clips are placed with `adelay` and mixed in a final pass that copies the video stream.

## Narration

`narrate.ts` speaks one sentence per scene through a provider:

| Provider | Cost | Arabic | Use |
| --- | --- | --- | --- |
| `edge` (default) | Free; unofficial client of Microsoft's neural voices | Egyptian, Gulf and 16 more locales | Prototypes, local use |
| `azure` | $15 per 1M characters, 0.5M free per month | Same voices, official API | Production default |
| `elevenlabs` | $0.08 per 1K characters ($0.04 Turbo) | 70–90+ languages, one voice for both | When one consistent voice matters most |

Identical text, voice and performance are cached by hash, so re-edits are instant. Arabic narration is Modern Standard Arabic in an Egyptian or Gulf voice; see `RESEARCH.md` for the comparison.

Each creative mode carries a `VoicePerformance` (rate, pitch, trailing pause) applied per provider. `edge-tts` also writes word-timed subtitles, which the editor groups into readable lines and burns in at the bottom of the frame; other providers get proportional timing. The final mix is normalised to -16 LUFS.

## Manual mode

`src/manual/` is a second way to make a video: the studio shows a real browser page on the worker and
lets its owner drive it.

- `session.ts` — one Chromium, one context, one page per session. The context gets the automatic
  captures' address guard on every request, plus `acceptDownloads: false`, `serviceWorkers: 'block'`
  and no WebSocket relay (a handshake is not a routed request, so the guard never sees one). Chrome's
  screencast (`Page.startScreencast`) supplies the frames, acknowledged by frame number — without the
  acknowledgement Chromium sends its first frame and then stops. A recording is the same frames written
  on a fixed 25 fps clock into FFmpeg (`veryfast`, bounded x264), so pressing record reloads nothing;
  `droppedFrames` counts what FFmpeg could not take in time. Inputs from the studio are checked
  (`checkedInput`: clamped coordinates, an allow-list of keys, 500 characters of text) and applied one
  after another — a press, its moves and its release are several browser commands each, and applied
  concurrently a release can overtake its press.
- `manager.ts` — sessions belong to owner-token hashes like jobs (`data/manual.json`, files under
  `data/manual/<id>/`), are limited (live count, idle time, absolute age, clip and screenshot counts),
  pruned by retention, and hold the automatic queue: a browser each is too much for one worker, and a
  job that is recording holds the worker for the same reason. A restart closes what was live, keeps
  finished clips and removes a clip cut off mid-encode.
- `server.ts` — `/api/manual…` with the owner checks of `/api/jobs…`, and the live socket on
  `/api/manual/:id/ws` (`ws` on the HTTP server's `upgrade`). It opens only for the worker's own address
  or `RAWI_STUDIO_ORIGINS`, carries nothing until the owner token arrives in the first message, closes
  after three wrong answers, and pushes frames at most every 90 ms.
- the studio (`public/index.html`, `#manualPanel`) — the page as an `<img>` fed by the socket, pointer
  and wheel events mapped to the viewport, keystrokes through a hidden input so mobile keyboards and
  IMEs work, toolbar (record, screenshot, back/forward/reload, layout, end), clips and screenshots with
  downloads, recent sessions.

## Security model

| Threat | Control |
| --- | --- |
| SSRF to internal services / cloud metadata | `assertSafeUrl` resolves DNS and rejects private ranges; every browser request passes the same check. The hosted worker ignores the client's `allowPrivate` flag; only the local studio honours it. |
| Cross-user access to captures | Every job carries the hash of a random owner token kept in the browser; list, read, media, approve, render and delete all require a matching token. A job with no owner hash matches no token and is never listed or reachable; on boot the worker quarantines such legacy jobs by assigning them a random owner. |
| Forged client addresses (rate-limit bypass) | Railway's edge overwrites `x-forwarded-for` / `x-real-ip`, so the last `x-forwarded-for` entry is the address that pays the budget. Vercel's `x-vercel-forwarded-for` passes through Railway untouched and is forgeable by a direct caller, so it is honoured only with a shared `x-rawi-proxy` secret or a hop in `RAWI_TRUSTED_PROXY_IPS`; otherwise the claim is logged as untrusted and ignored. Verified against the live endpoint with forged headers (see `docs/sprint-2.1/SECURITY-VERIFICATION.md`). |
| Abuse of submissions | Per-address and per-owner hourly limits, counted from the forwarded client address behind Vercel and Railway; malformed requests do not consume budget. |
| Jobs stuck after a restart | On boot, jobs left `running` are marked failed with an explanation; finished runs are pruned by count and age, and — before a capture starts — oldest first whenever the data volume has less free space than the capture needs. |
| Malicious site driving the local API | Server refuses non-local `Host` headers, cross-origin `Origin` on writes, and requires `application/json`. |
| Manual mode as a remote-controlled browser | Typed addresses are checked before loading and every request of the page is checked again on the hosted worker; downloads, service workers and page WebSockets are off; dialogs are dismissed, never accepted; the live socket needs the owner token in its first message and a listed origin; inputs are validated, clamped and applied in order; sessions are limited in time, count and output. |
| Accidental destructive actions | Planning refuses unsafe targets; the executor re-checks; approval is required; nothing is typed into forms. |
| Credential leakage | No credentials exist in v1. Login support must inject secrets only inside the worker and never write them to the manifest. |

## Growing into a hosted product

| Replace | With | When |
| --- | --- | --- |
| `store.ts` (jobs.json) | PostgreSQL + Prisma | Multiple users or machines |
| `runner.ts` queue | BullMQ + Redis | Separate worker containers |
| `data/runs/*` | S3-compatible storage | Files must outlive the machine |
| `public/index.html` | Next.js + Tailwind | The studio outgrows one file |
| Rule-based planner | LLM planner (Stagehand `observe` + structured output) | You want scene choice and copy written from real content |
| FFmpeg editor | Remotion | Motion graphics: animated cursors, brand templates, audio-synced titles |

Two features worth building next because no competitor has them: **change detection** (re-capture on a schedule, diff the screenshots, refresh outdated scenes) and **authenticated captures** (login step before the first scene, secrets kept in the worker only).
