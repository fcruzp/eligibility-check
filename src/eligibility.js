/**
 * eligibility.js
 *
 * Core business logic for the Servicios Proactivos eligibility check.
 *
 * This module determines which households qualify for outreach notification
 * by applying eligibility rules and cross-referencing with Supérate.
 *
 * ELIGIBILITY CRITERIA:
 *   1. poverty_index <= poverty_index_max (Carmen's approved threshold)
 *   2. last_survey_date is within max_survey_age_months
 *   3. enrollment_status in Supérate is "not_enrolled" (or 404)
 *
 * ERROR ISOLATION PRINCIPLE:
 *   A single failed Supérate request must never stop the batch.
 *   Failed households are collected in the `failed` array and returned
 *   alongside eligible households for separate handling (logging,
 *   retry queue, MAP report).
 *
 * RATE LIMIT HANDLING (see docs/RATE_LIMITING.md):
 *   api.js already retries an individual 429 a couple of times. If several
 *   households IN A ROW still come back rate-limited, that's a signal the
 *   whole quota window is exhausted, not bad luck on one request — so this
 *   loop trips a circuit breaker and pauses the entire batch for
 *   RATE_LIMIT_COOLDOWN_MS before continuing. Households that end up in
 *   `failed` for this reason get one more automatic pass at the end of the
 *   run (see the retry sweep below), since by then the quota has almost
 *   certainly reset — no need for a persisted dead-letter collection the
 *   way Punto Solidario (W2) needs one, because Supérate's quota is known
 *   and short (200 req/min) rather than undocumented.
 *
 * PAGINATION:
 *   Total pages are calculated dynamically from the `total` field
 *   returned by SIUBEN on the first page. This avoids hardcoding
 *   assumptions about batch size.
 */

const { fetchHouseholdsPage, fetchEnrollmentStatus } = require('./api');
const { sleep } = require('./sleep');

// Number of consecutive 429s that trips the circuit breaker. 3 is high
// enough to not overreact to one-off retries already absorbed by api.js,
// low enough to stop hammering a quota that's clearly exhausted.
const RATE_LIMIT_TRIP_THRESHOLD = 3;

// Matches Supérate's documented quota window (200 req/min, per the
// Solution Design) — pausing for one full window gives the quota time to
// reset before resuming.
const RATE_LIMIT_COOLDOWN_MS = 60_000;

/**
 * Checks whether a household's survey data is recent enough to trust.
 *
 * @param {string} last_survey_date - ISO date string from SIUBEN
 * @param {number} max_survey_age_months - Maximum acceptable age in months
 * @returns {boolean} true if survey is within the acceptable range
 */
function isSurveyRecent(last_survey_date, max_survey_age_months) {
  const surveyDate = new Date(last_survey_date);
  const cutoffDate = new Date();

  // Calculate cutoff by subtracting months from today
  cutoffDate.setMonth(cutoffDate.getMonth() - max_survey_age_months);

  return surveyDate >= cutoffDate;
}

/**
 * Fetches all pages from SIUBEN for the given poverty index threshold.
 * Calculates total pages dynamically from the first response.
 *
 * @param {number} poverty_index_max - Carmen's approved threshold
 * @returns {Promise<Array>} flat array of all household records
 */
async function fetchAllHouseholds(poverty_index_max) { //LEE SIUBEN - LLAMADO POR LOOP DE SUPERATE
  const allHouseholds = [];

  // Fetch first page to get the total count
  const firstPage = await fetchHouseholdsPage(1, poverty_index_max);
  allHouseholds.push(...firstPage.results);

  // Calculate remaining pages dynamically — never hardcode 250
  const totalPages = Math.ceil(firstPage.total / 100);

  // Fetch remaining pages sequentially to respect rate limits
  for (let page = 2; page <= totalPages; page++) {
    const data = await fetchHouseholdsPage(page, poverty_index_max);
    allHouseholds.push(...data.results);
  }

  return allHouseholds;
}

/**
 * Main eligibility function — entry point for the Servicios Proactivos workflow.
 *
 * Fetches all qualifying households from SIUBEN, applies eligibility filters,
 * and cross-references with Supérate to return only households that are
 * not yet enrolled and should receive outreach notification.
 *
 * @param {Object} params
 * @param {number} params.poverty_index_max - Maximum poverty index (Carmen's threshold)
 * @param {number} params.max_survey_age_months - Maximum acceptable survey age in months
 *
 * @returns {Promise<{
 *   eligible: Array,        - Households that passed all filters and are not_enrolled
 *   failed: Array,          - Households where Supérate check failed (non-rate-limit errors)
 *   skipped: Array,         - Households excluded due to outdated survey data
 *   retryAttempted: Array,  - All households that entered the rate-limit retry sweep (audit trail)
 *   escalated: Array        - Households still rate-limited after the sweep (production support queue for Miguel)
 * }>}
 */
async function checkHouseholdEligibility({ poverty_index_max, max_survey_age_months }) { //LEE SUPERATE - LOOP PRINCIPAL
  const eligible = [];
  const failed = [];
  const skipped = [];

  // Step 1: Fetch all households from SIUBEN
  // poverty_index filter is applied at the source via query parameter
  console.log(`Fetching households with poverty_index <= ${poverty_index_max}...`);
  const households = await fetchAllHouseholds(poverty_index_max);
  console.log(`Retrieved ${households.length} households from SIUBEN.`);

  // Step 2: Process each household
  // Tracks 429s in a row across households — see RATE_LIMIT_TRIP_THRESHOLD above
  let consecutiveRateLimitFailures = 0;

  for (const household of households) {
    const { cedula, last_survey_date } = household;

    // Filter 1: Survey recency check
    // Households with outdated survey data are excluded but tracked separately
    // so MAP coordinators can prioritize field re-surveys
    if (!isSurveyRecent(last_survey_date, max_survey_age_months)) {
      console.log(`Skipping ${cedula}: survey data older than ${max_survey_age_months} months`);
      skipped.push({
        cedula,
        reason: 'survey_outdated',
        last_survey_date
      });
      continue;
    }

    // Filter 2: Supérate enrollment check
    // ERROR ISOLATION: catch errors per household — never stop the batch
    try {
      const enrollment = await fetchEnrollmentStatus(cedula);
      consecutiveRateLimitFailures = 0;

      // Only not_enrolled households receive outreach notification
      // enrolled: already receiving support — exclude
      // pending: application in progress — exclude
      // not_enrolled: qualifies for notification — include
      if (enrollment.enrollment_status === 'not_enrolled') {
        eligible.push(household);
        console.log(`✓ Eligible: ${cedula}`);
      } else {
        console.log(`Excluded ${cedula}: status is "${enrollment.enrollment_status}"`);
      }

    } catch (error) {
      // Supérate call failed — log the failure and continue with next household
      // This household will appear in the MAP report for manual follow-up.
      // api.js already retried a lone 429 a couple of times — if we're here
      // with status 429, the quota was still exhausted after those retries.
      const isRateLimited = error.status === 429;
      console.error(`✗ Failed to check ${cedula}: ${error.message}`);
      failed.push({
        cedula,
        household,
        reason: isRateLimited ? 'superate_rate_limited' : 'superate_check_failed',
        error: error.message
      });

      if (isRateLimited) {
        consecutiveRateLimitFailures++;
        if (consecutiveRateLimitFailures >= RATE_LIMIT_TRIP_THRESHOLD) {
          console.warn(
            `${consecutiveRateLimitFailures} consecutive Supérate rate limit errors — ` +
            `pausing ${RATE_LIMIT_COOLDOWN_MS / 1000}s for the quota window to reset`
          );
          await sleep(RATE_LIMIT_COOLDOWN_MS);
          consecutiveRateLimitFailures = 0;
        }
      } else {
        consecutiveRateLimitFailures = 0;
      }
    }
  }

  // Step 2.5: Retry sweep for households that only failed due to rate limiting.
  // By the time the main loop finishes, the quota window has reset many times
  // over, so this single extra pass recovers most of them without needing a
  // persisted dead-letter collection or waiting for next month's run.
  //
  // Two collections are produced here (see docs/RATE_LIMITING.md):
  //   retryAttempted — every household that entered this sweep, recovered or not.
  //                    Audit trail: shows what triggered a second pass.
  //   escalated      — the subset still failing after the sweep. These are removed
  //                    from `failed` and surfaced separately as Miguel's production
  //                    support queue. His alternate workflow uses this list as input
  //                    instead of querying SIUBEN from scratch, so each entry carries
  //                    the full household data alongside the error.
  const rateLimitEntries = failed.filter((f) => f.reason === 'superate_rate_limited');

  const retryAttempted = rateLimitEntries.map(({ household, error }) => ({
    ...household,
    originalError: error
  }));

  const escalated = [];

  if (rateLimitEntries.length > 0) {
    console.log(`\nRetrying ${rateLimitEntries.length} household(s) that failed due to rate limiting...`);

    for (let i = failed.length - 1; i >= 0; i--) {
      const entry = failed[i];
      if (entry.reason !== 'superate_rate_limited') continue;

      try {
        const enrollment = await fetchEnrollmentStatus(entry.cedula);
        failed.splice(i, 1);

        if (enrollment.enrollment_status === 'not_enrolled') {
          eligible.push(entry.household);
          console.log(`✓ Eligible on retry: ${entry.cedula}`);
        } else {
          console.log(`Excluded ${entry.cedula} on retry: status is "${enrollment.enrollment_status}"`);
        }
      } catch (error) {
        // Exhausted all retries including the sweep — move to escalated instead of
        // leaving in `failed`, so `failed` stays as genuinely non-rate-limit errors
        // and Miguel's team sees a clean, dedicated queue for their alternate workflow.
        console.error(`✗ Escalated to production support: ${entry.cedula}: ${error.message}`);
        escalated.push({ ...entry.household, error: error.message });
        failed.splice(i, 1);
      }
    }
  }

  // `household` was only needed internally for the retry sweep — strip it
  // before returning so the public `failed` shape stays { cedula, reason, error }
  for (const entry of failed) {
    delete entry.household;
  }

  // Step 3: Summary log for audit trail
  console.log(`\n=== ELIGIBILITY CHECK SUMMARY ===`);
  console.log(`✓ Eligible (not_enrolled):         ${eligible.length}`);
  console.log(`⚠ Skipped (survey outdated):       ${skipped.length}`);
  console.log(`✗ Failed (Supérate error):          ${failed.length}`);
  console.log(`↺ Rate-limit retry attempted:       ${retryAttempted.length}`);
  console.log(`⚡ Escalated (production support):  ${escalated.length}`);
  console.log(`Total processed:                    ${households.length}`);

  return { eligible, failed, skipped, retryAttempted, escalated };
}

module.exports = { checkHouseholdEligibility, fetchAllHouseholds, isSurveyRecent };