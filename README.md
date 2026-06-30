# Household Eligibility Check

JavaScript implementation of the Servicios Proactivos eligibility check for the OpenFn practical assessment — Exercise 2.

---

## What it does

Fetches all households from SIUBEN below a given poverty index threshold, checks each one against Supérate's enrollment status, and returns only the households that qualify for outreach notification.

**Returns three arrays:**
- `eligible` — households that passed all filters and are `not_enrolled` in Supérate
- `failed` — households where the Supérate check failed, with error details (for MAP report / retry queue)
- `skipped` — households excluded due to outdated survey data (for field re-survey prioritization)

---

## Eligibility criteria

A household qualifies for notification if ALL three conditions are met:

1. `poverty_index <= poverty_index_max` — within Carmen's approved threshold
2. `last_survey_date` is within `max_survey_age_months` — data is current enough to trust
3. `enrollment_status` in Supérate is `not_enrolled` (or HTTP 404)

Households with `enrolled` or `pending` status are excluded — they are already receiving support or have an application in progress.

---

## Project structure

```
eligibility-check/
├── src/
│   ├── api.js           ← HTTP client functions for SIUBEN and Supérate
│   ├── eligibility.js   ← Core business logic and main entry point
│   ├── retry.js         ← Generic retry-with-backoff helper
│   └── sleep.js         ← Tiny delay helper (mocked in tests)
├── tests/
│   ├── api.test.js          ← Retry/backoff behavior (mocks fetch)
│   └── eligibility.test.js  ← Jest test suite for business logic
├── RATE_LIMITING.md     ← Design notes for Supérate 429 handling
└── package.json
```

---

## Dependencies

- Node.js 18+
- Jest (dev dependency — for tests only)

No production dependencies. The code uses the native `fetch` API available in Node.js 18+.

---

## Setup

```bash
npm install
```

---

## Run tests

```bash
npm test
```

For verbose output showing each test name:

```bash
npm run test:verbose
```

**Expected output:**
```
Test Suites: 2 passed, 2 total
Tests:       20 passed, 20 total
```

---

## Usage

```javascript
const { checkHouseholdEligibility } = require('./src/eligibility');

const result = await checkHouseholdEligibility({
  poverty_index_max: 0.40,       // Carmen's approved threshold
  max_survey_age_months: 18      // Maximum acceptable survey age
});

console.log(`Eligible for notification: ${result.eligible.length}`);
console.log(`Failed Supérate checks:    ${result.failed.length}`);
console.log(`Skipped (outdated survey): ${result.skipped.length}`);
```

---

## Design decisions

**Error isolation**
A single failed Supérate request never stops the batch. Each household is processed independently inside a try/catch. Failed households are collected in the `failed` array and returned alongside eligible households — they are never silently lost.

**Dynamic pagination**
Total pages are calculated from the `total` field returned by SIUBEN on the first request: `Math.ceil(total / page_size)`. The number of pages is never hardcoded — the function adapts automatically if the dataset size changes.

**Separation of concerns**
API calls (`api.js`) are separated from business logic (`eligibility.js`). This makes the code testable without real HTTP calls — Jest mocks the API module entirely, so tests run offline, fast, and with controlled data.

**Note on rate limiting**
Supérate's HTTP 429 responses are handled directly in this codebase: `api.js` retries individual requests with exponential backoff, and `eligibility.js` adds a circuit breaker that pauses the batch if several households in a row stay rate-limited, plus a retry sweep at the end of the run for any that are still stuck. See [RATE_LIMITING.md](RATE_LIMITING.md) for the full design and rationale. Bulk SIUBEN pagination rate limiting is still primarily a workflow-orchestration concern (Exercise 1), though `fetchHouseholdsPage` benefits from the same retry helper.

---

## Testing strategy

`eligibility.test.js` mocks the API layer using `jest.mock('./src/api')` — no real HTTP calls are made.
`api.test.js` mocks `global.fetch` directly instead, so the real retry/backoff logic inside `api.js` actually runs.

| Test | What it verifies |
|------|-----------------|
| includes not_enrolled | Core eligibility rule |
| excludes enrolled | Critical business rule — enrolled households must never be notified |
| excludes pending | Application in progress — exclude to avoid duplicate outreach |
| mixed statuses | Correct separation across a realistic batch |
| single failure does not stop batch | Core resilience requirement from the exercise |
| multiple failures collected | All failed records tracked, none lost |
| outdated survey excluded and tracked | Skipped array populated for MAP follow-up |
| pagination uses total field | Dynamic page count, never hardcoded |
| 3 consecutive 429s trip the circuit breaker | Batch pauses 60s instead of hammering an exhausted quota |
| success resets the consecutive 429 counter | Breaker doesn't over-trigger on isolated failures |
| rate-limited household recovers in retry sweep | Households aren't lost to a transient quota hit within the same run |
| still rate-limited after sweep stays in `failed` | Genuinely exhausted quota still surfaces for the MAP report |
| non-429 failure skips breaker/sweep | Regression check — other errors behave as before |
| api.js retries 429 then succeeds | Per-request backoff absorbs isolated rate limit hits |
| api.js gives up after retries exhausted | `error.status` propagates so callers can tell a 429 apart from a real failure |
| api.js does not retry non-retryable errors | Retrying a 400 would be pointless — fails fast |
| isSurveyRecent — recent date | Unit test for date comparison logic |
| isSurveyRecent — old date | Unit test for date comparison logic |

---

## AI assistance

This solution was developed with Claude (Anthropic) as a thinking partner. The reasoning, design decisions, and code structure were guided by the author — Claude helped implement and structure what was already designed through discussion. The author can explain every line of code and every design decision.