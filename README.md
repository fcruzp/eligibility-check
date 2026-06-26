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
│   └── eligibility.js   ← Core business logic and main entry point
├── tests/
│   └── eligibility.test.js  ← Jest test suite (10 tests)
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
Test Suites: 1 passed, 1 total
Tests:       10 passed, 10 total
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
Rate limiting is handled at the workflow orchestration layer (Exercise 1), not in this function. This function focuses on correctness and error handling.

---

## Testing strategy

Tests mock the API layer using `jest.mock('./src/api')` — no real HTTP calls are made.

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
| isSurveyRecent — recent date | Unit test for date comparison logic |
| isSurveyRecent — old date | Unit test for date comparison logic |

---

## AI assistance

This solution was developed with Claude (Anthropic) as a thinking partner. The reasoning, design decisions, and code structure were guided by the author — Claude helped implement and structure what was already designed through discussion. The author can explain every line of code and every design decision.