# Junie Audit Report — 2026-12-23

## Scope and constraints

- Audited provider adapters, pro-academic preservation, and all 10 `app/api/**/route.ts` handlers.
- Work was performed on local branch `junie/audit-20261223`; nothing was pushed.
- `deploy/main.py` and `components/Humanizer.tsx` were not modified; default free/Human Corpus routing was left unchanged.
- Security review was read-only. Report-only findings below were not patched.

## Findings and patches

### Patched

| Severity | Finding | Location | Patch |
| --- | --- | --- | --- |
| HIGH | Cadence splitting on periods altered decimal percentages, URLs/DOIs, and math; flattened internal newlines; and dropped unterminated trailing text. | `lib/humanize-transforms.ts:342-410,475-509` | Sentence boundaries now require terminal punctuation followed by whitespace/end, retain exact separators and trailing fragments, and protect/restore URL, DOI, and LaTeX spans around rule processing. |
| MED | Sentence-start recapping treated `e.g.`, `i.e.`, `et al.`, and common abbreviations as sentence ends. | `lib/humanize-transforms.ts:345,494-497` | Abbreviation-aware guard prevents false capitalization. |
| HIGH | Pro-academic masking omitted URL/DOI spans, interpreted `$5 to $10` as math, inserted spaces around restored citations/math, accepted pivots that dropped digit-free formulas, and scrubbed after unmasking. | `lib/academic-inversion.ts:78-138,284-294` | Shared span patterns mask math/URLs/DOIs; currency ranges are exempt; restoration only inserts word-boundary spaces; pivots must retain each token exactly once; cliché scrubbing happens before unmasking. |
| MED | 5xx and network retries had no backoff, and discarded 5xx response bodies were not canceled. | `lib/providers.ts:94-124` | Retryable failures now wait `500ms * 2^attempt`; discarded response bodies are canceled. The default remains zero retries. |
| MED | Remote provider calls could send an empty `Bearer` token and fail with an opaque upstream authorization error. | `lib/providers.ts:1245-1270` | Key-required remote providers now fail locally with actionable setup guidance; pro-academic, local inference, and CLI providers are exempt. |
| MED | The rehumanize route checked the nonexistent `lmstudio` ID, rejecting keyless `lm-studio` requests. | `app/api/rehumanize/route.ts:40` | Corrected the provider ID. |
| LOW | Missing API keys on the humanize route were reported as “Missing required fields.” | `app/api/humanize/route.ts:125` | Replaced the generic message with provider-key setup guidance. |

### Report-only security and follow-up findings

| Severity | Finding | Location |
| --- | --- | --- |
| MED | Rate-limit keys trust caller-supplied `X-Forwarded-For`/`X-Real-IP`, allowing clients to vary the apparent IP and evade per-IP limits. The v1 handler forwards these headers. | `app/api/alternative/route.ts:10-11`; `app/api/detect/route.ts:20-21`; `app/api/grammar/route.ts:20-21`; `app/api/humanize-batch/route.ts:16-17`; `app/api/humanize/route.ts:88-89`; `app/api/model-score/route.ts:9-10`; `app/api/rehumanize/route.ts:19-20`; `app/api/upload/route.ts:63-64`; `app/api/v1/humanize/route.ts:5-10` |
| MED | Rate limits are held in a process-local `Map`; quotas do not aggregate across serverless instances and arbitrary caller-controlled keys can grow the map until cleanup. | `lib/rate-limit.ts:11-22,26-43` |
| MED | The background job POST/GET endpoints have no route-level rate-limit check. | `app/api/humanize-job/route.ts:29-40,65-76` |
| MED | Batch item failures and job-shuttle failures can return raw provider/upstream error text to clients. | `lib/providers.ts:905-908,984-986,1037-1039,1088-1090,1167-1169,1212-1214`; `app/api/humanize-batch/route.ts:69-72`; `app/api/humanize-job/route.ts:54-61,78-85` |
| MED | The timeout is cleared as soon as response headers arrive; subsequent response-body parsing is not covered by the abort timer and could stall beyond the configured timeout. | `lib/providers.ts:94-101,905-911,984-989,1037-1042,1088-1093,1167-1172,1212-1218` |

### Security sweep summary

- **SSRF:** No API route accepts an arbitrary fetch URL. Provider requests pass through an HTTPS host allowlist, with explicit fixed loopback exceptions for local inference. See `lib/providers.ts:35-51,74-75`; the job route uses a fixed shuttle path and validates job IDs at `app/api/humanize-job/route.ts:18-26,71-73`.
- **XSS:** No API route HTML sink was found. The security suite confirms user HTML is escaped before the existing `dangerouslySetInnerHTML` render path.
- **CORS:** No permissive CORS response headers were found in the route scan.
- **Hardcoded secrets:** No obvious API-key literal matched the credential-pattern scan; API credentials found in route code are read from environment variables.

## Verification

Baseline before source changes (captured during planning):

- `npm run test:unit`: **161 passed, 0 failed**.
- `npm run test:security`: **6 passed, 0 failed**.

Final verification:

| Command/group | Passed | Failed | Result |
| --- | ---: | ---: | --- |
| `npm run test:unit` (within `npm run test`) | 183 | 0 | PASS; 7 files |
| `npm run test:roadmap` | 8 | 0 | PASS |
| `npm run test:v1-forwarding` | 1 | 0 | PASS |
| `npm run test:security` (within `npm run test`) | 6 | 0 | PASS |
| `npm run test:inversion` | 15 | 0 | PASS |
| `npm run test:cli` | 18 | 0 | PASS; CLI TypeScript build succeeded |
| **`npm run test` total** | **231** | **0** | **PASS** |
| Standalone `npm run test:security` rerun | 6 | 0 | PASS |

Vitest emits its existing non-failing `configLoader: 'native'` compatibility warning. No test failures or skips were reported.

## Follow-up patch verification — 2026-12-23

The five MEDIUM findings listed as report-only in the initial audit were subsequently patched on local branch `junie/audit-20261223`. No remote push was performed, and `deploy/main.py` plus `components/Humanizer.tsx` remain unchanged.

| Severity | Finding patched | Verified patch locations | Focused regression coverage |
| --- | --- | --- | --- |
| MED | Caller-controlled IP headers could vary rate-limit keys. | `lib/rate-limit.ts:33-99`; centralized resolver used by `app/api/alternative/route.ts:10`, `app/api/detect/route.ts:20`, `app/api/grammar/route.ts:20`, `app/api/humanize-batch/route.ts:16`, `app/api/humanize-job/route.ts:32,80`, `app/api/humanize/route.ts:88`, `app/api/model-score/route.ts:9`, `app/api/rehumanize/route.ts:19`, and `app/api/upload/route.ts:63`; optional trusted-header setting documented in `.env.example:12-13`. | `tests/unit/rate-limit.test.ts`: trusted/configured/Vercel header precedence, rightmost forwarded hop, IP normalization/rejection, and route wiring. |
| MED | Caller-controlled keys could grow the process-local limiter map without bound. | `lib/rate-limit.ts:13-14,16-30,102-129`. | `tests/unit/rate-limit.test.ts`: exact 10,000-bucket cap, oldest-first deterministic eviction, and expired-entry purge before active eviction. |
| MED | Background job start and status endpoints had no route-level throttling. | `app/api/humanize-job/route.ts:31-38,78-86` | `tests/unit/humanize-job-route.test.ts`: 30/minute POST and 120/minute GET limits with separate buckets. |
| MED | Provider, batch, and job-shuttle errors could expose raw upstream text or credentials. | `lib/providers.ts:139-158,935-939,1014-1018,1068-1072,1120-1124,1200-1204,1246-1250`; `app/api/humanize-batch/route.ts:69-72`; `app/api/humanize-job/route.ts:63-75,97-111` | `tests/unit/providers-adapters.test.ts`, `tests/unit/humanize-batch-route.test.ts`, and `tests/unit/humanize-job-route.test.ts`: credential/markup redaction, bounded messages, fixed shuttle failures, and status-error passthrough sanitization. |
| MED | Provider timeout ended at response headers, leaving body reads unbounded. | `lib/providers.ts:94-135` | `tests/unit/providers-adapters.test.ts`: loopback response with stalled body times out; buffered responses preserve metadata; bodyless statuses remain supported; completed fetch leaves no timer armed. |

### Follow-up verification

| Command/group | Passed | Failed | Result |
| --- | ---: | ---: | --- |
| `npm run test:unit` (within final `npm run test`) | 202 | 0 | PASS; 10 files |
| `npm run test:roadmap` | 8 | 0 | PASS |
| `npm run test:v1-forwarding` | 1 | 0 | PASS |
| `npm run test:security` (within final `npm run test`) | 6 | 0 | PASS |
| `npm run test:inversion` | 15 | 0 | PASS |
| `npm run test:cli` | 18 | 0 | PASS; CLI TypeScript build succeeded |
| **Final `npm run test` total** | **250** | **0** | **PASS** |
| Standalone `npm run test:security` | 6 | 0 | PASS |
| `npx tsc --noEmit` | — | 0 | PASS |
| `git diff --check` | — | 0 | PASS |

The limiter trusts an explicitly configured proxy-overwritten header when set; otherwise it prefers Vercel platform headers and validates IP syntax before using a key. On non-Vercel self-hosted deployments, operators should configure `TRUSTED_CLIENT_IP_HEADER` to a header their proxy overwrites; the in-memory limiter remains per process and is not a shared cross-instance quota store.
