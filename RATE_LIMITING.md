# Rate limit handling — Supérate enrollment check

This document explains how `checkHouseholdEligibility` handles HTTP 429
("rate limit exceeded") responses from Supérate, why the design looks the
way it does, and how it relates to the OpenFn Workflow 1 design described in
`Servicios_Proactivos_Solution_Design_Francisco_Cruz.pdf`.

## The problem

Before this change, `eligibility.js` caught *any* error from
`fetchEnrollmentStatus()` the same way — log it, push it to `failed` with
`reason: 'superate_check_failed'`, move on to the next household. That's the
right instinct for error isolation (a single bad record must never stop a
25,000-household batch), but it treated a 429 exactly like a permanent
failure:

- No retry — a single transient rate limit hit immediately counted as a
  failure for that household.
- No distinction in the `failed` array between "Supérate is genuinely
  broken for this cedula" and "we got rate limited."
- No recovery path within the same run — a rate-limited household only got
  retried whenever someone manually reprocessed the `failed` list, which in
  practice meant waiting for the next monthly cycle.

This was also inconsistent with the Solution Design PDF itself: Workflow 1
Step 2 (SIUBEN pagination) explicitly calls for "retry with exponential
backoff on 429 responses," but Step 4 (Supérate enrollment check) only
described generic error isolation, with no equivalent strategy for 429s.

## The design

Three layers, split across the same module boundaries the project already
uses (HTTP concerns in `api.js`, batch/business logic in `eligibility.js`):

### 1. Per-request retry with exponential backoff (`src/api.js`, `src/retry.js`)

Every call to `fetchEnrollmentStatus()` (and `fetchHouseholdsPage()`, since
SIUBEN documents the same kind of quota) is wrapped in `withRetry()`. On a
429 or 5xx, it retries up to twice with exponential backoff (500ms, 1000ms,
plus jitter), honoring the `Retry-After` header when the server sends one.
Non-retryable errors (4xx other than 429) fail immediately — there's no
point retrying a malformed request.

This absorbs the common case: an isolated 429 caused by bursty timing, not
an actually exhausted quota.

### 2. Circuit breaker for sustained rate limiting (`src/eligibility.js`)

If a household still comes back rate-limited after `api.js` gives up on its
own retries, that's a different signal than a one-off hiccup — it likely
means the whole quota window is exhausted, and retrying the very next
household immediately would just produce another 429.

The main loop tracks **consecutive** 429s across households
(`consecutiveRateLimitFailures`). Any success or non-429 error resets the
counter. Once it reaches `RATE_LIMIT_TRIP_THRESHOLD` (3), the loop pauses
for `RATE_LIMIT_COOLDOWN_MS` (60 seconds — Supérate's documented quota
window is 200 req/min) before continuing. This stops the batch from
hammering an already-saturated API while still keeping the rest of the run
moving forward once the quota has had time to recover.

### 3. End-of-run retry sweep with two output collections

Households that end up in `failed` with `reason: 'superate_rate_limited'`
get one more automatic pass *after* the main loop finishes. By then, given a
25,000-household batch takes well over the 60-second quota window to process,
the quota has reset many times over — so this single sweep recovers the vast
majority of rate-limited records within the same run.

The sweep produces two dedicated collections (returned alongside `eligible`,
`failed`, and `skipped`):

**`retryAttempted`** — every household that entered the sweep, recovered or
not. Shape: full SIUBEN household data + `originalError`. This is the audit
trail: "47 households needed a retry pass — 35 recovered, 12 were escalated."

**`escalated`** — the subset still failing after the sweep. Shape: full SIUBEN
household data + `error`. These are removed from `failed` and surfaced as a
dedicated production support queue for Miguel's team. His alternate workflow
uses this collection as its input instead of querying SIUBEN from scratch —
the full household record is already there.

The regular `failed` array is kept clean: only genuine non-rate-limit errors
(`reason: 'superate_check_failed'`). `escalated` is explicitly different from
`failed` to avoid mixing up "API returned a bad response" with "we got
throttled and couldn't recover automatically."

This is intentionally lighter than the dead-letter + overnight retry
machinery designed for Workflow 2 / Punto Solidario. The difference is the
nature of the two rate limits: Supérate's quota is **documented** (200
req/min), so a circuit breaker plus one end-of-run sweep is enough to ride
it out. Punto Solidario's limit is **undocumented**, so W2 needs a heavier,
longer-horizon recovery path (retry x3 → dead letter collection → scheduled
overnight retry → human alert only as a last resort).

## Before / after

| | Before | After |
|---|---|---|
| Isolated 429 | Counted as a failure immediately | Retried transparently by `api.js`, usually invisible to the batch |
| Sustained rate limiting | Batch kept hammering the API at full speed | Circuit breaker pauses the whole batch for 60s after 3 consecutive 429s |
| Rate-limited households at end of loop | Sat in `failed` until the next monthly run | One automatic retry sweep before the function returns |
| `failed` entry shape | Lumped all errors together | Only genuine non-429 errors; shape `{ cedula, reason: 'superate_check_failed', error }` |
| `retryAttempted` | Did not exist | Audit trail of all households that entered the sweep; `{ ...household, originalError }` |
| `escalated` | Did not exist | Production support queue for Miguel: households exhausted all retries; `{ ...household, error }` — full SIUBEN data so his alternate workflow needs no extra SIUBEN call |

## 429 vs 500 — qué activa el circuit breaker y qué no

Ambos son retryables en `api.js` (`RETRYABLE_STATUS = status === 429 || status >= 500`),
pero su comportamiento diverge en `eligibility.js` después de que `api.js` agota sus reintentos:

| Después de que `api.js` se rinde | 429 | 500 |
|---|---|---|
| Incrementa contador del circuit breaker | ✓ | ✗ (resetea a 0) |
| Pausa el batch si llega a 3 consecutivos | ✓ | ✗ |
| `reason` en `failed` | `superate_rate_limited` | `superate_check_failed` |
| Entra al retry sweep | ✓ | ✗ |
| Puede terminar en `escalated` | ✓ | ✗ |

**Por qué esta distinción es correcta:** un 429 es una señal de cuota agotada —
afecta a *todos* los hogares del loop hasta que la ventana se resetee. Tiene
sentido pausar el batch entero. Un 500 es un error interno de Supérate con *ese
hogar específico*; los siguientes hogares probablemente van a responder bien.
Pausar el batch por un 500 sería excesivo. Además, un 500 en medio de una
racha de 429s resetea el contador a 0, lo que evita que el breaker se dispare
en falso por una mezcla de tipos de error.

## Where the logic lives

- `src/sleep.js` — single `sleep(ms)` helper, mocked in tests instead of
  injected as a parameter, so the public function signatures didn't need to
  change.
- `src/retry.js` — generic `withRetry(fn, { retries, baseDelayMs,
  isRetryable })`, used by `api.js`.
- `src/api.js` — attaches `error.status` (and `error.retryAfterSeconds` when
  present) to thrown errors, and wraps both Supérate and SIUBEN calls in
  `withRetry`.
- `src/eligibility.js` — owns the circuit breaker and the retry sweep, since
  both require state across multiple households that only the orchestrating
  loop can see.

See `tests/api.test.js` for retry/backoff coverage and
`tests/eligibility.test.js` (suite "Supérate rate limit handling") for the
circuit breaker and retry sweep behavior.
