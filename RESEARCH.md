# Research (checked 29 Dec 2026 against each vendor's own site)

The summary that started this project had a few details that did not hold up, so every row below was verified on the vendor's pages.

| | Tella Auto Capture | AclipA | InstaDemo | DashCast | **Rawi (this)** |
| --- | --- | --- | --- | --- | --- |
| What it makes from a URL | Screen-recording video with an animated cursor; chapters and suggested cuts | Narrated demo video **+ automated test + step-by-step guide with screenshots** | **Interactive clickable demos** (HTML clones) — not videos | Narrated tutorial video (MP4) + short social clips | Walkthrough video + full-page screenshots, **desktop and mobile from one run** |
| Availability | Beta; included with paid plans and the free trial, charged in credits per take | **Waitlist only** ("final stages before public launch") | Available now | Available now | Local v1 |
| Price | Not published per take | Not published | Free (3 demos) · Growth $49/mo · Pro $89/mo (page also shows $435 for 5 seats) | 5 free min + 5 after first video · Pack $6/55 min · Starter $9/140 min · Pro $19/375 min · Business $49/1,000 min | Free, runs on your machine |
| Desktop **and** mobile capture | Not mentioned | Claims "any screen size — desktop or mobile" | Not mentioned; web pages only | Mobile only as a "phone shape" for social clips | **Yes — the core feature, with a side-by-side viewer** |
| Screenshots as an output | No (video only) | Yes, inside the guide | Not as stills | No | Yes: above-the-fold + full page, every page, both viewports |
| Authenticated / logged-in flows | Yes — saved credentials, 1Password, 2FA hand-off; masks passwords | Claims to handle login flows | Not stated | Yes — you provide a test login; "passwords never reach the AI" | Not yet (design in ARCHITECTURE.md) |
| Localhost / staging / private hosts | **No** — public domains only | Not stated | Not stated | Not stated | **Yes** with the explicit "Allow local addresses" switch |
| AI voiceover / narration | Optional, costs credits per line | Yes, "studio quality AI voiceover", subtitles | n/a | Yes, word-synced subtitles in 25 languages | Not yet |
| How the AI is used | Explores the page, writes and test-runs a script, then records it; can be driven from Claude, ChatGPT, Cursor or any MCP client | Generates an editable script from a natural-language prompt | Clones pages | Explores, writes a YAML script, verifies, records | Deterministic explorer today; LLM planner is the designed next layer |

### Corrections to the earlier summary

- **InstaDemo is not a video tool** and its price is not $19/month. It builds interactive clickable demos; its pricing page lists Free / Growth $49 / Pro $129 (the home page shows $89 for Pro). The "$19/month" figure matches DashCast's Pro plan, not InstaDemo.
- **AclipA is not available yet** — the site is a waitlist. Its promise (video + test + guide from one script) is still the most complete vision in the field.
- **Tella Auto Capture cannot record localhost, IP addresses or intranet hosts**, and it outputs video only. It does support saved logins for signed-in apps.
- DashCast gives 5 free minutes at sign-up plus 5 more after the first video (Capterra's listing says 10 at sign-up; the vendor site says 5 + 5).

### The gap Rawi targets

None of the live competitors offer **desktop and mobile capture of the same site in one run**, and only the not-yet-launched AclipA treats screenshots as a first-class output alongside video. The "paste a URL, switch between desktop and mobile" experience is therefore an unoccupied position, and it is exactly what a portfolio or agency needs when presenting a site.

### Recommended features, in order

1. **Dual-viewport capture with a side-by-side viewer** — shipped in v1; make it the headline.
2. **Change detection and always-fresh demos** — re-capture on a schedule, pixel-diff the screenshots, alert on change and auto-refresh an embeddable widget. No competitor does this, and it turns a one-off recording into a subscription-worthy service.
3. **One capture, three outputs** — video, screenshot set and a step-by-step guide (AclipA's promise, executed while it is still in waitlist).
4. **Local-first development capture** — localhost and staging support (Tella explicitly cannot), which is valuable before a public launch.
5. **LLM click-through planner** with narration — the Tella/DashCast feature set, built on the existing timing journal.

## Voices for narration

| Option | Arabic voices | English voices | Price | Notes |
| --- | --- | --- | --- | --- |
| **Azure AI Speech** (neural) | Egyptian: Salma, Shakir · Saudi: Hamed, Zariyah · plus UAE, Kuwait, Qatar, Jordan, Lebanon and more | Ava, Andrew, Ryan and many others | $15 per 1M characters; 0.5M characters free each month on the free tier | Official API. The same voices power the free `edge` provider used in Rawi today, so prototypes carry over unchanged. |
| **ElevenLabs** | Arabic is inside its multilingual models (70+ languages on v3, 90+ on v4) | Large voice library | $0.08 per 1K characters for v4, v3 and Multilingual v2; $0.04 for Turbo models. Free plan: 10K characters (about 10 minutes). Creator plan $22/month for about 275K characters | The only option where a single voice speaks both languages with the same timbre. About five times the price of Azure. |
| `edge-tts` | Same list as Azure | Same | Free | An unofficial client of Microsoft's read-aloud service. Fine for development; do not ship a product on it. |
| SILMA TTS (open source) | Arabic and English, voice cloning | Yes | Free, Apache 2.0 | Listed in the awesome-ai-voice catalogue as the bilingual Arabic/English model. The self-hosting option if narration must run offline. |
| Kokoro, Piper and other small open models | No Arabic voice in the sources checked | Yes | Free | Fast on CPU, but not usable for Arabic narration. |

**Decision:** keep Microsoft's voices. Develop with `edge-tts`, move to Azure Speech for production (one environment variable pair), and offer ElevenLabs later as a premium "same voice in both languages" option.

### Limits of this research

- Prices and plan names were read from the vendors' pricing pages on 29 Dec 2026 and change often.
- The Arabic voice names come from the `edge-tts` voice list, which mirrors Azure's; the Azure documentation page's text-to-speech table did not load during the check.
- OpenAI's text-to-speech pricing and language list could not be verified in this session, so it is left out of the table.
- Nobody on this project listened to the generated Arabic audio; placement and levels were measured, pronunciation was not.

## Open-source browser agents (for the director's decision making)

| Framework | Language | How the AI chooses actions | Fit for Rawi |
| --- | --- | --- | --- |
| **Stagehand** (Browserbase, MIT) | TypeScript | Built on Playwright; `observe` returns candidate elements for an instruction, `act` performs one, and each step can be plain Playwright code | **Closest fit.** An LLM planner can use `observe` to find elements while every action stays deterministic and auditable. |
| browser-use | Python | DOM snapshot to the LLM; bring-your-own model | Popular for autonomous agents; more freedom than a recorder should have, and Python. |
| Skyvern | Python | Vision plus DOM; built around repeatable workflows | Interesting later for authenticated flows. |
| LaVague | Python | "Large Action Model" with retrieval | Research-oriented; heavy setup. |
| Midscene | TypeScript | Vision-driven (screenshots) with YAML scripts | Worth watching for canvas-based interfaces. |

Sources: [browserbash comparison](https://browserbash.com/blog/best-llm-browser-agents-2026), [AI browser automation tools overview](https://gist.github.com/kevinmichaelchen/9d77b8a681238cc45297dff969686175), [10 best AI browser agents](https://unbrowse.ai/blog/best-ai-browser-agents-2026).

**Decision:** do not adopt a framework yet. The rule-based director already produces a plan on the user's own site. When the LLM planner is added, use Stagehand's `observe` for element finding and keep Rawi's safety layer, approval step and executor.
