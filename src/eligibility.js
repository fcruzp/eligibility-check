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
 * PAGINATION:
 *   Total pages are calculated dynamically from the `total` field
 *   returned by SIUBEN on the first page. This avoids hardcoding
 *   assumptions about batch size.
 */

const { fetchHouseholdsPage, fetchEnrollmentStatus } = require('./api');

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
async function fetchAllHouseholds(poverty_index_max) {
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
 *   eligible: Array,   - Households that passed all filters and are not_enrolled
 *   failed: Array,     - Households where Supérate check failed (with error details)
 *   skipped: Array     - Households excluded due to outdated survey data
 * }>}
 */
async function checkHouseholdEligibility({ poverty_index_max, max_survey_age_months }) {
  const eligible = [];
  const failed = [];
  const skipped = [];

  // Step 1: Fetch all households from SIUBEN
  // poverty_index filter is applied at the source via query parameter
  console.log(`Fetching households with poverty_index <= ${poverty_index_max}...`);
  const households = await fetchAllHouseholds(poverty_index_max);
  console.log(`Retrieved ${households.length} households from SIUBEN.`);

  // Step 2: Process each household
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
      // This household will appear in the MAP report for manual follow-up
      console.error(`✗ Failed to check ${cedula}: ${error.message}`);
      failed.push({
        cedula,
        reason: 'superate_check_failed',
        error: error.message
      });
    }
  }

  // Step 3: Summary log for audit trail
  console.log(`\n=== ELIGIBILITY CHECK SUMMARY ===`);
  console.log(`✓ Eligible (not_enrolled):  ${eligible.length}`);
  console.log(`⚠ Skipped (survey outdated): ${skipped.length}`);
  console.log(`✗ Failed (Supérate error):   ${failed.length}`);
  console.log(`Total processed:             ${households.length}`);

  return { eligible, failed, skipped };
}

module.exports = { checkHouseholdEligibility, fetchAllHouseholds, isSurveyRecent };