# Architecture

Rawi is an AI director for websites: it reads a site, writes a plan of scenes, performs them in a real browser, and edits the footage into a narrated video. This document explains how v1 works and how it grows.

## The flow

```
 URL ──► Read the site ──► Plan ──► Approve ──► Narrate ──► Record (per viewport) ──► Edit ──► Files
         discover.ts       director.ts   studio      narrate.ts     record.ts            post.ts
                                          (you)
```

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

The plan is the seam. An LLM planner replaces `buildPlan` and returns the same `Plan` shape, which lets it:

- choose scenes from the real content (what the product *does*, not just which patterns exist);
- write narration from the page's own text, grounded so nothing is invented;
- translate narration properly for Arabic instead of templates.

The safety layer, the approval step and the executor stay exactly as they are. Of the open-source browser-agent frameworks, **Stagehand** (TypeScript, MIT, built on Playwright) is the closest fit: its `observe` step returns candidate elements for a natural-language instruction, which is what an LLM planner needs, while every action can remain a deterministic Playwright call. browser-use, Skyvern and LaVague are Python and aim at fully autonomous navigation, which is more freedom than a recorder should have. Midscene's vision-driven approach is worth borrowing later for canvas-based interfaces.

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

Identical text and voice are cached by hash, so re-edits are instant. Arabic narration is Modern Standard Arabic in an Egyptian or Gulf voice; see `RESEARCH.md` for the comparison.

## Security model

| Threat | Control |
| --- | --- |
| SSRF to internal services / cloud metadata | `assertSafeUrl` resolves DNS and rejects private ranges; every browser request passes the same check. |
| Malicious site driving the local API | Server refuses non-local `Host` headers, cross-origin `Origin` on writes, and requires `application/json`. |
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
