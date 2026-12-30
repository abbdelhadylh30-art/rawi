# Manual mode — what was verified, how, and what was not

Manual mode gives the studio a second way to make a video: Rawi opens the site in a browser on the
worker and streams it to the studio; the owner clicks, scrolls and types, presses **Record** to turn
the same picture into an MP4, **Screenshot** to keep the moment, and downloads both.

Scope of this report: the implementation in commit `4ad3cab` (on top of `6a23956`, the storage fix, and
`5d9268e`). "Local" means the production code path run in this sandbox: a real worker, a real
Chromium and FFmpeg. Evidence (studio screenshots, clips, the test log) is delivered alongside.

## 1. Summary

| Area | Status | Verified how |
| --- | --- | --- |
| Live picture, input, recording, screenshots, downloads | Done | **In a real browser against a fixture site and three real sites** (an Arabic Next.js estate site, a public Wikipedia page, Rawi's own studio) with hosted semantics (no private addresses) |
| Hosted refusal of private addresses | Done | **Live on a second worker instance with hosted settings**: a session on a loopback or `localhost` address is refused before a browser starts |
| Ownership and the live socket | Done | 12 tests: stranger cannot list/read/record/delete/download; nothing flows before the owner token arrives; three wrong tokens close the socket; foreign origins refused; no WebSocket from the page is relayed |
| Limits | Done | Tests: a recording stops at its limit by itself, screenshot cap, a too-short recording is refused, an abandoned session closes and its recording is finished, a restart leaves nothing live and drops a partial clip |
| One browser at a time | Done | Tests: a recording job blocks a session; a live session holds the queue and the job runs when it ends |
| Production | **Not yet** | The commits are not on GitHub: the push needs an approval that has not been given yet (§5) |

Not verified: the live deployment (socket through Vercel's proxy or direct to Railway, Railway's CPU
under a recording, Athmn — readable only from Railway), and human review of the clips.

## 2. Method

1. `npm test` — 63 tests green on the final code before the last test was added; `test/manual.test.ts`
   alone — 12 tests green after it (the added test is a pop-up adoption test; no product code changed
   after the full run).
2. The studio page driven in a real Chromium by Playwright (`scripts/manual_ui_e2e.mjs`), exactly as
   a visitor uses it: switch to Manual mode, open the site, wait for the picture, click / type / scroll
   through the live view, record while scrolling, stop, screenshot, switch layout, record again, end
   the session, download. Screenshots of the studio at each step.
3. The same against real sites with hosted settings (`allowPrivate: false`), so every request of the
   page passes the address guard.
4. A second worker instance with `allowPrivate: false` for the hosted refusal test.

## 3. Real recordings through the studio (final code)

| Site | Layout · target | Open → first picture | Live frames while scrolling | Clip | Frames dropped |
| --- | --- | --- | --- | --- | --- |
| `athmn.abdelhadygabriel.me` (Arabic Next.js estate site) | desktop 1440×900 | 4.1 s | 8 in 0.8 s | 6.48 s · 162 frames at 25 fps · 1298 kbit/s · 1026 KB | 0 |
| same | mobile 390×844 | — | — | 2.32 s · 58 frames · 38 KB | 0 |
| `en.wikipedia.org/wiki/Riyadh` (public third-party page) | desktop | 0.7 s | 7 in 0.8 s | 7.04 s · 176 frames · 1806 kbit/s · 1552 KB | 0 |
| same | mobile | — | — | 2.32 s · 58 frames · 48 KB | 0 |
| `rawi.abdelhadygabriel.me` (Rawi's own studio page) | desktop | 0.3 s | 7 in 0.8 s | 6.48 s · 162 frames · 938 kbit/s · 742 KB | 0 |
| same | mobile | — | — | 2.32 s · 58 frames · 37 KB | 0 |

Every clip: H.264, `yuv420p`, limited range BT.709, 25 fps, one frame for every 40 ms of wall time
(frames = duration × 25); one viewport screenshot per session (1440×900 PNG); downloads answered
`200` with `video/mp4` / `image/png` and the byte count of the file on disk; no console errors in the
studio page; the remote page's text selection was empty after every click-and-move burst (see §4).

The live view is throttled on purpose to one frame every 90 ms (≈11 fps) and only sends when the page
repaints; the recording takes every screencast frame.

On the fixture site through the studio: the search box reached by Tab, "sourdough" typed through the
live view, Enter → `/courses?q=sourdough`; a 4.0 s clip (100 frames, 302 KB); a whole-page screenshot
1440×1241.

**No human has watched these clips.** They pass every measured check; whether they look right to a
person has not been judged by one.

## 4. What building it exposed, and what was done

| Finding | Cause | Fix |
| --- | --- | --- |
| After the first frame the live view froze | Screencast frames were acknowledged with the wrong parameter name; Chromium sends its first frame and then waits for an acknowledgement that never comes | Acknowledge by frame number (`sessionId`); verified: frames now arrive on every navigation, scroll and layout change |
| A plain click on a text page left the button pressed and later moves drag-selected text (seen on Wikipedia) | Inputs were applied concurrently: a press is three browser commands, and a release could overtake its press | Inputs applied strictly in arrival order; regression test, and the remote selection is checked empty on every real-site run |
| Clips were five times larger than needed | `ultrafast` x264 | `veryfast` crf 21: 8.2 MB → 1.6 MB for the same 7 s, visually indistinguishable in a side-by-side crop; encodes 170 frames/s for 1440×900 on two threads (needs 25) |
| Clips came out full-range | Screencast JPEGs are full-range BT.601 | Converted to limited-range BT.709 on encode |
| A session that could not be opened left its folder behind | cleanup used a non-recursive remove | recursive remove, verified in the hosted-refusal test |
| The first page was mistaken for a pop-up and closed | the context announces every new page, the first one included | the pop-up handler is attached only once the first page exists; pop-up adoption has its own test |
| The test suite appeared to hang after the last test | the manager's 5-second sweep timer kept the process alive | timers are unref'd; the process exits after close |

## 5. Security review of the feature

Checked and verified:

- **Addresses.** A typed address is validated (`normalizeUrl`) and resolved before loading; with
  hosted settings a loopback target is refused (test), and every request the page makes — navigations,
  frames, images — passes `assertSafeUrl` again; a refused main-frame navigation is written to the
  session notes for the owner.
- **The browser.** `acceptDownloads: false`, `serviceWorkers: 'block'`, and no WebSocket from the
  page is relayed (a handshake is not a routed request, so the address guard never sees one) — test:
  a page that opens a WebSocket to the worker's own machine never reaches a server.
- **Pop-ups and dialogs.** A tab the page opens replaces the view and the opener is closed (test); a
  dialog is dismissed, never accepted, and noted.
- **The live socket.** Opens only for the worker's own address or an origin in `RAWI_STUDIO_ORIGINS`
  (tests: foreign origin 403, listed origin and own address admitted); carries nothing until the owner
  token arrives in the first message; three wrong answers close it; a socket that never identifies
  itself is closed after 5 s; sockets are rate-limited per address.
- **Input.** Coordinates are clamped to the viewport ± 60 px, keys are matched against an allow-list
  (no browser shortcuts, no unknown keys), text is cut to 500 characters, unknown message types are
  ignored (unit test).
- **Ownership.** Sessions are keyed by the SHA-256 of the owner token like jobs; files are served only
  for names listed in the session's record (path traversal test); nothing is returned without the hash.
- **Resource use.** One live session per worker and the automatic queue waits while one is live (and
  the other way round); idle and absolute time limits; recording, clip and screenshot caps; a session
  makes room through the same free-space pruning as automatic captures and is refused when the volume
  is short; frames are throttled per socket and never queued beyond 2 MB.

Residual risks, stated:

- The page runs in the same headless Chromium as automatic captures (container root, no OS sandbox):
  unchanged by this feature.
- The clip and screenshots contain whatever the site shows: signing into an account in a manual
  session would record the session. The README says so.
- WebRTC from the page is not restricted.

## 6. Production — verified after the push

Pushed to `main` with the owner's approval: `main` = `f330742216fe` (storage fix `75273ed`, report
`05ecd50`, manual mode `04952eb`, this report `f330742`). Railway deployments of `f330742` succeeded
(`66178ad6`, and `36a2e33c` again after the setting below); Vercel serves the new studio.

| Check on the live site | Result |
| --- | --- |
| `/api/config` | `manual.enabled: true`; `wsUrl: wss://rawi-production-2eb5f61a.up.railway.app` (from Railway's own `RAILWAY_PUBLIC_DOMAIN`, so `RAWI_WS_ORIGIN` was not needed); limits 15 min / 5 min idle / 3 min per recording / 10 clips / 40 screenshots / one live session |
| Storage fix (`6a23956`) | A probe job that was refused with "out of storage (297 MB free)" before now passes the space check (it fails later on its unresolvable address, as meant). The automatic Arabic estate job `prod-estate-30-ar`, refused for storage before, completed: **29.8 s for a 30 s target, released with no blockers, five files downloaded** in 64 s |
| Socket through the front proxy | `wss://rawi.abdelhadygabriel.me/api/manual/:id/ws` → HTTP 404: the Vercel rewrite does not carry WebSocket upgrades |
| Socket straight to the worker | Admitted once `RAWI_STUDIO_ORIGINS=https://rawi.abdelhadygabriel.me` was set on the service; a foreign origin (`https://evil.example`) → 403; a wrong owner token → closed 4001 with nothing received |
| The studio's choice | In both live runs the studio opened the socket straight to the Railway domain named in `wsUrl` (open after 632 ms and 250 ms); one socket per session, closed 4000 when the session ended; no console errors |

Live runs of the public studio (`https://rawi.abdelhadygabriel.me`) in a real browser, hosted settings:

| Site | Open → first picture | Desktop clip | Mobile clip | Screenshot | Downloads |
| --- | --- | --- | --- | --- | --- |
| `athmn.com` (readable only from Railway; its CDN blocks this sandbox) | 2.5 s | 6.76 s · 169 frames at 25 fps · 1440×900 · 1.50 MB | 2.92 s · 73 frames · 390×844 · 0.54 MB | 1440×900 PNG · 226 KB | `200`, `video/mp4` with byte ranges, `image/png` |
| `athmn.abdelhadygabriel.me` (Arabic estate site) | 4.5 s | 7.2 s · 1440×900 · 683 KB | 2.4 s · 390×844 · 38 KB | 1440×900 PNG · 424 KB | `200` |

No frame was dropped on the worker in either run; a frame extracted from the Athmn clip shows the page
sharp with its own colours. The sessions were ended from the studio and their files stayed listed.

Two things the live run showed, fixed in the follow-up commit: the download name used the layout the
session had at download time (a desktop clip offered as `rawi-mobile-…` after switching), and the
configuration advertised 780×1688 for mobile video where Chrome's screencast frames are the
viewport's 390×844. A clip and a screenshot now remember the layout they were taken in.

Still not verified on production: the restart path with a live session (the worker restarted twice
during deployment; the sessions open before a restart did not reappear as live, but they belonged to
other owner tokens, so that is not evidence — the automatic test covers it locally); a session left
to close by itself on the idle limit; a heavy site's CPU cost while recording (the two sites above
are light). The AI director and the review remain off on production until a language model is
configured (`RAWI_LLM_BASE_URL` / `RAWI_LLM_API_KEY` / `RAWI_LLM_MODEL`); manual mode does not need
one.
