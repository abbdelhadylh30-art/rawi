# Rawi

**Give it a website. Rawi explores it, directs a demo and narrates it — in English or Arabic.**

**Live showcase:** <https://rawi.abdelhadygabriel.me> — the studio running a real capture of [abdelhadygabriel.me](https://abdelhadygabriel.me), recorded by Rawi itself.

Rawi (راوي, "the narrator") is an AI director for websites. It opens a site in a real browser, works out which interactions are worth showing and safe to perform, shows you the plan, then records the scenes in a desktop and a mobile viewport with a cursor, camera zooms, captions and narration. You also get full-page screenshots of every page in both viewports.

```
https://yoursite.com ──►  Plan: 5 scenes ──► Approve ──►  desktop/walkthrough.mp4  (narrated)
                                                      mobile/walkthrough.mp4   (narrated)
                                                      */hero.png, */full.png, social-card.jpg, poster.jpg
```

Two modes:

| Mode | What happens | Best for |
| --- | --- | --- |
| **Directed demo** | Rawi finds switches, theme pickers, tabs, section navigation and language toggles, plans scenes around them and asks you to approve. Scenes are performed with a visible cursor, zoomed camera and a voice-over. | Showing what a site *does* |
| **Scroll-through** | Visits up to five pages and films each one from top to bottom with a caption. | Simple overviews, portfolios, documentation |

## Requirements

- **Node.js 22.18 or newer** (24 recommended). TypeScript runs directly in Node; there is no build step.
- **FFmpeg** with `libx264` (`ffmpeg -version`).
- Chromium, downloaded by Playwright on install.
- **For narration:** `pip install edge-tts` (free Microsoft neural voices), or an Azure Speech key, or an ElevenLabs key. Without any of these, videos are silent.

## Quick start

```bash
npm install
npx playwright install chromium
npm start                      # Rawi studio → http://127.0.0.1:4173
```

1. Paste a URL. Choose **Directed demo** or **Scroll-through**, the viewports, the narration language and a voice.
2. In directed mode Rawi returns a **plan**: a sentence about what it found, a list of scenes with the exact clicks each one makes, and what it refused to touch. Deselect anything you do not want and press **Record**.
3. Watch the stages run. Then switch between **Desktop / Mobile / Side by side** (keys `1`, `2`, `3`), jump between scenes with the chapter buttons, and download every file.
4. In directed mode, switch the narration to **English**, **العربية** or none at any time. Rawi re-edits the existing footage; nothing is re-recorded.

### Command line

```bash
npm run capture -- https://abdelhadygabriel.me/ --directed --narration en --auto-approve
npm run capture -- https://example.com --narration ar --voice ar-SA-HamedNeural
npm run capture -- http://localhost:3000 --allow-private              # a site on your own machine
```

| Flag | Meaning |
| --- | --- |
| `--directed` | Plan interactive scenes (with `--auto-approve` they are recorded without review) |
| `--narration en\|ar\|none` | Voice-over language (default none) |
| `--voice <name>` | A specific voice, e.g. `en-GB-RyanNeural`, `ar-EG-ShakirNeural` |
| `--tts edge\|azure\|elevenlabs` | Speech provider (default `edge`) |
| `--devices desktop,mobile` | Viewports (default both) |
| `--pages <1-5>` | Pages to visit in scroll-through mode (default 3) |
| `--vertical` | Also render a 9:16 cut of the mobile video |
| `--allow-private` | Allow localhost and private network addresses |

## Voices

Rawi ships with a voice list for both languages. The same names work on the free `edge` provider and on Azure.

| Language | Voice | Character |
| --- | --- | --- |
| English | `en-US-AvaNeural` (default) | US English, warm and confident |
| English | `en-GB-RyanNeural` | British English, calm narrator |
| Arabic | `ar-EG-SalmaNeural` (default) | Egyptian Arabic, friendly |
| Arabic | `ar-EG-ShakirNeural` | Egyptian Arabic, confident |
| Arabic | `ar-SA-HamedNeural` · `ar-SA-ZariyahNeural` | Gulf Arabic, formal / warm |

For Azure set `AZURE_SPEECH_KEY` and `AZURE_SPEECH_REGION`; for ElevenLabs set `ELEVENLABS_API_KEY` (one voice can then speak both languages). Details and pricing are in `RESEARCH.md`.

## What you get

| File | What it is |
| --- | --- |
| `walkthrough.mp4` | 1440×900 (desktop) or 390×844 (mobile) H.264 video with AAC narration where selected: title card → scenes with captions, cursor and zooms → outro card. |
| `walkthrough-vertical.mp4` | Optional 1080×1920 cut of the mobile video for Reels, Shorts and TikTok. |
| `page-1/hero.png`, `page-1/full.png` | Above the fold and the whole page. In scroll mode, one pair per page (`page-N/`). |
| `social-card.jpg` | 1200×630 Open Graph image cropped from the desktop hero. |
| `poster.jpg` | First frame of the video, for embedding. |
| `raw/<device>.webm` | The unedited footage, kept so the video can be re-edited without re-recording. |
| `manifest.json` | Everything the studio needs: plan, scenes with timestamps, chapters, quality checks, warnings. |

## Safety

- The server binds to `127.0.0.1` and rejects requests with a foreign `Host` header or a cross-origin `Origin`.
- The URL guard blocks private, loopback and link-local addresses (including cloud metadata IPs) before a browser is pointed at them, and re-checks every request the browser makes. **Allow local addresses** is an explicit opt-in.
- The director never plans a click on anything that submits, sends, pays, deletes, logs in or leaves the site (external links, `tel:`, `mailto:`, WhatsApp). It never types into forms. Each click is checked again a moment before it happens.
- In the studio, nothing is recorded until you approve the plan and the script.
- On the hosted worker, every capture belongs to the browser that created it. The studio keeps a random owner token in `localStorage` and sends it as `x-rawi-owner` (or `?o=` on media links); the worker stores only its hash, so visitors cannot list, watch or delete one another's captures. A job without an owner hash is reachable by nobody — not even an anonymous caller — and on boot the worker assigns a random owner to any job left over from before ownership existed (the quarantine). The hosted worker also ignores `allowPrivate`: only the local studio (`npm start`, bound to `127.0.0.1`) can capture local addresses.
- Client addresses for the rate limits are read the fail-closed way: Railway's edge rewrites `x-forwarded-for` / `x-real-ip` with the address it saw, so that address is what counts. Vercel's `x-vercel-forwarded-for` passes through Railway untouched and could be forged by anyone calling the Railway domain directly, so it is honoured only when the request proves it came through Vercel — a shared secret (`RAWI_PROXY_KEY` on the worker, sent as `x-rawi-proxy` by the front proxy) or a `RAWI_TRUSTED_PROXY_IPS` entry matching the proxy hop. Without that proof every visitor of the hosted studio shares the proxy's budget, which is safe but tighter. `GET /api/whoami` shows how the worker resolved the caller, so the trust can be verified on the live deployment.

## Creative intelligence

Rawi writes a script before anything is recorded, and you review it in the script studio:

1. **Content brief** — the page's own words are collected verbatim (headline, description, navigation, calls to action, headings, paragraphs, list items) plus the interactions the director found. Nothing else may be used.
2. **Three creative modes** — *Professional* (polished and concise, with a title card), *Viral-style* (fast and conversational; no title card, the hook plays over the product, subtitles and a short call to action) and *Brand story* (problem → opportunity → product → experience → resolution, at a slower pace). Each mode also sets a delivery preset for the voice (rate, pitch, trailing pause, and the longest pause kept between sentences). The editor fits every narrated scene to its line — footage is sped up to at most 2.5× and then trimmed — and joins scenes with hard cuts, so the voice and the picture stay together instead of the picture running on in silence.
3. **Script** — three opening hooks with different angles, one spoken line per scene in English *and* Arabic, an on-screen label per scene, a call to action, a title, a description, caption copy and hashtags, all written to the target length (15–90 s).
4. **Review and edit** — pick a hook, edit any line, change the call to action, regenerate the hooks or rewrite the whole script with a different mode, tone or audience, then record.

Two writers produce the same `Script` shape:

- **Built-in writer** (default, no configuration): templates in each mode with native English and Arabic, filled only with facts from the brief.
- **Language model** (optional): any OpenAI-compatible chat endpoint — set `RAWI_LLM_BASE_URL`, `RAWI_LLM_API_KEY` and `RAWI_LLM_MODEL` (for example z.ai GLM, OpenAI or OpenRouter; a 45-second script is one call of roughly 2–3k tokens). Every line the model writes is checked against the brief: a number, superlative or persuasive claim that is not on the page causes that line to fall back to the built-in one, and the substitution is listed in the script's warnings. If the model is unreachable, the built-in writer is used and says so.

### Quality card

Every rendered video gets a measured technical score (frame size, frame rate, narration track, loudness, black gaps, frozen frames, web playback readiness, duration) worth 20% of the rubric. The six creative dimensions (script, hook, delivery, visual storytelling, pacing, accuracy) are shown as *needs review* until a person rates them in the studio — a clean render is never reported as a creatively successful video.

## Limits of v1

- The director's judgement is rule-based. It recognises common patterns (segmented switches, theme pickers, tabs, section navigation, language toggles, carousels) and leaves the rest alone. An LLM planner can replace `buildPlan` to write better scenes; see `ARCHITECTURE.md`.
- The built-in writer quotes English page copy inside Arabic lines rather than translating it; configure a language model for fully Arabic narration of English sites, and review the Arabic lines either way.
- Authenticated areas are not supported yet.
- Sites that block headless browsers will fail to load; the manifest records what failed.

## Deploy

The hosted product is two pieces, matching the architecture in `ARCHITECTURE.md`:

- **Frontend on Vercel** (repo root): `index.html` is the studio UI, `demo.html` a recorded example, and `vercel.json` proxies `/api/*` to the worker, so the browser only ever talks to one origin.
- **Worker on Railway** (`worker/`): a Docker image (Node 22 + Chromium + FFmpeg) that runs the capture engine and serves the API and the files it produces.

Railway, step by step:

1. Push this repository to GitHub.
2. Railway → **New Project → Deploy from GitHub repo** and pick it. Railway reads the **root-level** `railway.json`, which points at `worker/Dockerfile` — Railway only auto-detects config-as-code at the repo root, so a config living inside `worker/` would be silently ignored and the service would fall back to `npm start` (the local studio, bound to `127.0.0.1`).
3. Add a **volume mounted at `/data`** — job history and every produced file live there.
4. **Generate a public domain** for the service. The frontend's rewrite in `vercel.json` (repo root) must point at it — it currently targets `https://rawi-production-2eb5f61a.up.railway.app`, Railway's generated domain for the `rawi` service in the `production` environment. If you rename the service or prefer a cleaner name (e.g. generate a domain named `rawi-worker`), update the `destination` in `vercel.json` to match.
5. Vercel → the `rawi` project → **Settings → Git** → connect `abbdelhadylh30-art/rawi`. From then on every push to `main` deploys the frontend (the deployable files live at the repo root, so no Root Directory setting is needed).

Env vars the worker accepts: `RAWI_DATA_DIR` (default `/data`), `RAWI_MAX_JOBS_PER_HOUR` (default 12 per client address and per owner), `RAWI_MAX_RUNS` (finished runs kept, default 40), `RAWI_RETENTION_HOURS` (default 72), `RAWI_JOB_TIMEOUT_MIN` (default 20), `RAWI_LLM_BASE_URL` / `RAWI_LLM_API_KEY` / `RAWI_LLM_MODEL` (optional scriptwriting model), `RAWI_PROXY_KEY` and `RAWI_TRUSTED_PROXY_IPS` (see Safety: how the front proxy's client address is trusted), `PORT` (set by the platform).

For the worker alone, without Docker: `RAWI_DATA_DIR=./data node worker/server.ts` — same API, same UI at the worker's own origin.

## Project layout

```
src/
  config.ts      device profiles, defaults, limits
  types.ts       Plan, Scene, Step, manifest, job
  guard.ts       URL normalisation + SSRF protection
  discover.ts    in-page scripts: link ranking, banner dismissal, scrolling
  director.ts    the director: reads interactive elements, writes the plan, cursor + targeting
  narrate.ts     text-to-speech providers and the voice list
  browser.ts     shared Playwright helpers (settle, guards, overlays)
  record.ts      records pages (scroll mode) or scenes (directed mode)
  post.ts        the editor: cuts scenes, zooms, captions, narration, MP4 export
  capture.ts     orchestrates a run; re-renders from raw footage
  runner.ts      job queue with the plan → approve → record flow
  store.ts       job history in data/jobs.json
  server.ts      node:http API + SSE + media streaming (CORS, rate limits, /healthz for hosted mode)
  cli.ts         `capture` and `serve` commands
worker/          Dockerfile + the worker entry point (hosted captures; the Railway config lives at the repo root: railway.json)
index.html / demo.html / vercel.json   the Vercel deployment at the repo root (UI + example + rewrites)
public/index.html        the studio dashboard (single file)
scripts/build-demo.ts    embeds a finished run into a standalone demo page
```

## Scripts

| Command | Purpose |
| --- | --- |
| `npm start` | Rawi studio on http://127.0.0.1:4173 (data in `./data`) |
| `npm run capture -- <url> [flags]` | Capture from the command line (output in `./out`) |
| `npm run typecheck` | Type-check with `tsc` |
| `npm test` | Unit and API tests (URL guard, scriptwriting and grounding, ownership, rate limits, restart recovery) |
| `npm run demo -- <run-dir> <out.html>` | Build a standalone demo page from a finished capture |
