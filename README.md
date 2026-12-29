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
- In the studio, nothing is recorded until you approve the plan.

## Limits of v1

- The director's judgement is rule-based. It recognises common patterns (segmented switches, theme pickers, tabs, section navigation, language toggles, carousels) and leaves the rest alone. An LLM planner can replace `buildPlan` to write better scenes and copy; see `ARCHITECTURE.md`.
- Narration text is templated. Arabic narration in particular does not translate page content; it describes the scene.
- Authenticated areas are not supported yet.
- Sites that block headless browsers will fail to load; the manifest records what failed.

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
  server.ts      node:http API + SSE + media streaming
  cli.ts         `capture` and `serve` commands
public/index.html        the studio dashboard (single file)
scripts/build-demo.ts    embeds a finished run into a standalone demo page
```

## Scripts

| Command | Purpose |
| --- | --- |
| `npm start` | Rawi studio on http://127.0.0.1:4173 (data in `./data`) |
| `npm run capture -- <url> [flags]` | Capture from the command line (output in `./out`) |
| `npm run typecheck` | Type-check with `tsc` |
| `npm run demo -- <run-dir> <out.html>` | Build a standalone demo page from a finished capture |
