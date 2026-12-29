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

(filled in after the deploy; see the end of this file)
