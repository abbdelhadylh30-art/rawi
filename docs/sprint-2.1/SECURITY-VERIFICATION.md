# Security verification — Sprint 2.1, Stage 1

All probes below were run against the **live** endpoints on 2026-12-29, not against unit tests.
Probe jobs used unresolvable `.invalid` hosts (no browser launched), a dedicated owner token,
and were deleted afterwards. Addresses in audit lines are SHA-256 prefixes, so each probe used a
distinct documentation-range address (`192.0.2.x`, `198.51.100.x`, `203.0.113.x`) and the recorded
fingerprint was matched against the candidates.

## Deployment state at the time of the probes

| | |
| --- | --- |
| Railway worker | service `rawi`, project `pleasing-mercy`, environment `production`, domain `rawi-production-2eb5f61a.up.railway.app` |
| Deployed commit | `ad369a8a3029` (`main`), deployment `d6eb5b66…`, status `SUCCESS`, image built from `worker/Dockerfile` (build log shows the 11 Docker steps) |
| Vercel frontend | project `rawi` (`prj_VG2v61f9fGhjbnfVGAHznxnNvsTb`), deployment `dpl_7Ax6ATVkDN7NwbeYThfF3BHNn3A2` `READY` at `ad369a8`; `index.html` byte-identical to the repo; `/api/*` rewritten to the Railway domain |
| Variables | `RAWI_MAX_RUNS=10`, `RAWI_RETENTION_HOURS=12`; **no `RAWI_LLM_*`** (so `/api/config` reports `llm:false`) |

## 1. Forwarded-address spoofing through the public Railway endpoint — BEFORE the fix

Code under test (`src/server.ts` @ `ad369a8`): `clientIp()` trusted `x-vercel-forwarded-for`
first, then `x-real-ip`, then the leftmost `x-forwarded-for`, whenever the socket peer was private —
which is every request behind Railway's edge.

| Probe | Headers sent (direct to the Railway domain) | Address recorded in the audit log | Result |
| --- | --- | --- | --- |
| A | `x-forwarded-for: 203.0.113.9`, `x-real-ip: 198.51.100.9`, `x-vercel-forwarded-for: 192.0.2.9` | `d27fb1b4` = **192.0.2.9** | **forged value accepted** |
| B | `x-forwarded-for: 203.0.113.10` only | `7cd7c636` = caller's real address | Railway overwrites it |
| C | `x-real-ip: 198.51.100.11` only | `7cd7c636` = caller's real address | Railway overwrites it |
| D | `x-vercel-forwarded-for: 192.0.2.12` only | `a823b83a` = **192.0.2.12** | **forged value accepted** |
| E | `x-forwarded-for: 203.0.113.13, 203.0.113.14` | `96365e5c` = caller's real address | Railway overwrites it |
| F | none | `be64d481` = caller's real address | — |

**Conclusion.** `x-forwarded-for` and `x-real-ip` are rewritten by Railway's edge and are safe.
`x-vercel-forwarded-for` is passed through untouched, and the code trusted it first, so any
caller that hits the Railway domain directly could rotate that header per request and never
exhaust the per-address budget (rate-limit bypass, and misleading audit attribution).

### Via the Vercel frontend

| Probe | Headers sent to `rawi.abdelhadygabriel.me` | Recorded |
| --- | --- | --- |
| G | all three forged (`192.0.2.200`, `203.0.113.200`, `198.51.100.200`) | `96365e5c` = caller's **real** address |

Vercel overwrites `x-vercel-forwarded-for` (and the others) with the true client address before
proxying to Railway. So the header is trustworthy *when the request really came through Vercel*;
the defect was that the worker could not tell a Vercel-set header from a forged one.

## 2. The fix

- `clientAddress()`: the budget is always charged to the address Railway's edge observed (last
  `x-forwarded-for` entry, else `x-real-ip`, else the socket peer). The Vercel claim is honoured
  only with a shared `x-rawi-proxy` secret (`RAWI_PROXY_KEY`) or a hop in `RAWI_TRUSTED_PROXY_IPS`
  (exact address or IPv4 CIDR). Anything else is recorded as `proxy: "untrusted"` and ignored.
- `GET /api/whoami` reports how the caller was resolved (`client`, `hop`, `claimed`, `proxy`) so
  the trust can be checked on the live deployment.

## 3. Owner-less jobs — BEFORE the fix

`canAccess()` returned true for any job without an owner hash, and `GET /api/jobs` listed such
jobs to anonymous callers. The boot-time quarantine (`quarantineLegacy()`) in `worker/server.ts`
already assigned random owners to legacy jobs, so the exposure was limited to the window before
the quarantine ran or to any path that created a job without an owner.

## 4. Regression tests (`test/server.test.ts`)

- an owner-less job is invisible to everyone (list, read, events, approve, sign, delete) even
  before the boot quarantine runs, and the quarantine still assigns it a random owner;
- a forged `x-vercel-forwarded-for` does not reset the budget; the edge-observed address pays;
  garbage headers fall back to the socket peer; the last `x-forwarded-for` entry is the one used;
- the proxy claim is honoured only behind the shared secret or an allowlisted hop (exact or
  CIDR); a wrong or partial secret is not the secret; a trusted proxy hop gets a larger, but
  finite, shared budget.

## 5. Live verification — AFTER deploying the fix

Deployed as `60670fec` on `main`: Railway deployment `SUCCESS` at 2026-12-29 20:03 UTC (image built from `worker/Dockerfile`), Vercel picked up the same commit. The probes below were run against the live endpoints after that deployment.

### 5.1 Forged client addresses are ignored

| Probe | Request | Result (`/api/whoami`) | Verdict |
| --- | --- | --- | --- |
| A | direct Railway, `x-vercel-forwarded-for: 8.8.4.4`, `x-forwarded-for: 1.1.1.1`, `x-real-ip: 9.9.9.9` (×4, 2026-12-29 21:58 UTC) | `client` = `hop` = `79.127.228.18` / `.17` (the address Railway's edge reports for the caller), `claimed: "8.8.4.4"`, `proxy: "untrusted"` | forged claim recorded as a claim, **never charged** |
| B | via Vercel, same forged headers (×3) | `client` = `hop` = `79.127.178.82` (Vercel's egress), `claimed` = `8.212.10.159` / `47.57.242.119` / `47.57.232.232` (the true client addresses Vercel wrote), `proxy: "untrusted"` | Vercel overwrites `x-vercel-forwarded-for` with the true client; the forged value never reaches the worker |
| C | 13 authenticated job creations, direct Railway, each with a different forged `x-vercel-forwarded-for` (`192.0.2.x`) | every audit line: `proxy: "untrusted"`, `ip` fingerprint = one of the two real egress addresses only; **0** of the 13 forged values appear as a recorded `ip`; the 13th request was refused `429` by the `owner:<hash>` bucket (the sandbox's egress address changes between connections, so the per-address bucket did not fill) | the budget is paid by the real address and the owner, not by a forged one |
| D | anonymous `GET /api/jobs` (direct and via Vercel) | `{ "jobs": [] }` | nothing is listed without a token |

`headersTrusted: true` in these outputs means only that Railway's own `x-forwarded-for` is used for the hop address — which Railway overwrites — not that a caller-supplied claim is believed.

### 5.2 What is live now, and what waits for the Stage 2 deploy

- `RAWI_PROXY_CIDRS=79.127.178.0/24` is set on the Railway service. The deployed `60670fe` worker does not read it yet, so requests via Vercel are charged to Vercel's egress address (probe B: `79.127.178.82`) and share its hourly bucket until the Stage 2 worker is deployed. After that deploy the same probe is expected to show `proxy: "trusted"`, `via: "range"`, with `client` = the true address; this will be re-run and recorded below.
- `RAWI_TRUSTED_PROXY_IPS` was removed: Vercel's egress moved between `79.127.178.81` and `.82` within minutes, so an exact allowlist would silently stop matching.

### 5.3 Residual risk (unchanged by the fix)

The `/24` is a CDN77 anycast block used by Vercel's edge. A caller that appears from inside that block could still have a claim honoured. The complete mitigation is the shared-secret mode: `RAWI_PROXY_KEY` on Railway and a Vercel rewrite that injects `x-rawi-proxy` from an environment variable (`vercel.json` `routes` + `transforms`). It needs a Vercel environment variable, which is a manual step for the project owner; the code for both ends is in this sprint and covered by the regression tests (`test/server.test.ts`: secret, allowlist and range modes).

## 6. Stage 2 live verification

Pending — recorded in `docs/sprint-2.1/VERIFICATION.md` once the Stage 2 worker is deployed: `proxy`/`via` through Vercel with `RAWI_PROXY_CIDRS` in effect, the `director` and `analysis` fields of `/api/config`, and one complete live workflow.
