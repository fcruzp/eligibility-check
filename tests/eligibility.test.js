/**
 * eligibility.test.js
 *
 * Tests for the Servicios Proactivos eligibility check logic.
 *
 * TESTING STRATEGY:
 * The API calls (fetchHouseholdsPage, fetchEnrollmentStatus) are mocked
 * using Jest — no real HTTP calls are made. This allows tests to run
 * offline, fast, and with controlled data.
 *
 * We mock at the module level using jest.mock('./src/api') so that
 * every import of api.js in eligibility.js gets the mock version.
 *
 * WHAT WE TEST AND WHY:
 *
 * 1. Enrolled households are excluded
 *    The most critical business rule — notifying an already-enrolled
 *    household wastes resources and damages program credibility.
 *
 * 2. A single Supérate failure does not stop the batch
 *    Explicitly required by the exercise. With 25,000 households,
 *    transient API errors are inevitable. The batch must continue.
 *
 * 3. Outdated survey data is excluded and tracked separately
 *    Households with stale data cannot be reliably assessed.
 *    They must appear in the skipped array for MAP follow-up.
 *
 * 4. Pagination calculates total pages dynamically
 *    Hardcoding 250 pages would break if the dataset size changes.
 *    This test confirms the calculation uses the `total` field.
 */

const { checkHouseholdEligibility, isSurveyRecent } = require('../src/eligibility');

// Mock the entire api module — eligibility.js will use these mocks
// instead of making real HTTP calls
jest.mock('../src/api');
const { fetchHouseholdsPage, fetchEnrollmentStatus } = require('../src/api');

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Builds a mock SIUBEN household record.
 * survey_date defaults to 6 months ago (recent enough for 18-month threshold).
 */
function makeHousehold(cedula, options = {}) {
  const surveyDate = new Date();
  surveyDate.setMonth(surveyDate.getMonth() - (options.monthsAgo ?? 6));

  return {
    cedula,
    household_id: `HH-${cedula}`,
    poverty_index: options.poverty_index ?? 0.35,
    last_survey_date: surveyDate.toISOString().split('T')[0],
    phone_number: '+1-809-555-0100',
    num_dependents: 2,
    ...options
  };
}

/**
 * Sets up fetchHouseholdsPage to return a single page with the given households.
 * total is set to households.length so pagination stops after page 1.
 */
function mockSinglePage(households) {
  fetchHouseholdsPage.mockResolvedValueOnce({
    total: households.length,
    page: 1,
    page_size: 100,
    results: households
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// RESET MOCKS BETWEEN TESTS
// ─────────────────────────────────────────────────────────────────────────────

beforeEach(() => {
  jest.clearAllMocks();
});

// ─────────────────────────────────────────────────────────────────────────────
// TEST SUITE 1: Core eligibility rules
// ─────────────────────────────────────────────────────────────────────────────

describe('checkHouseholdEligibility — enrollment status rules', () => {

  test('includes not_enrolled households in eligible list', async () => {
    const household = makeHousehold('001-0000001-1');
    mockSinglePage([household]);

    fetchEnrollmentStatus.mockResolvedValueOnce({
      cedula: '001-0000001-1',
      enrollment_status: 'not_enrolled'
    });

    const { eligible, failed } = await checkHouseholdEligibility({
      poverty_index_max: 0.50,
      max_survey_age_months: 18
    });

    expect(eligible).toHaveLength(1);
    expect(eligible[0].cedula).toBe('001-0000001-1');
    expect(failed).toHaveLength(0);
  });

  test('excludes enrolled households from eligible list', async () => {
    // CRITICAL BUSINESS RULE: enrolled households must never be notified.
    // They are already receiving support — sending them outreach is incorrect.
    const household = makeHousehold('001-0000002-2');
    mockSinglePage([household]);

    fetchEnrollmentStatus.mockResolvedValueOnce({
      cedula: '001-0000002-2',
      enrollment_status: 'enrolled'
    });

    const { eligible, failed } = await checkHouseholdEligibility({
      poverty_index_max: 0.50,
      max_survey_age_months: 18
    });

    expect(eligible).toHaveLength(0);
    expect(failed).toHaveLength(0);
  });

  test('excludes pending households from eligible list', async () => {
    // pending = application in progress — exclude to avoid duplicate outreach
    const household = makeHousehold('001-0000003-3');
    mockSinglePage([household]);

    fetchEnrollmentStatus.mockResolvedValueOnce({
      cedula: '001-0000003-3',
      enrollment_status: 'pending'
    });

    const { eligible } = await checkHouseholdEligibility({
      poverty_index_max: 0.50,
      max_survey_age_months: 18
    });

    expect(eligible).toHaveLength(0);
  });

  test('correctly separates mixed enrollment statuses in the same batch', async () => {
    // Real batch will contain all three statuses — verify correct separation
    const households = [
      makeHousehold('001-0000001-1'), // not_enrolled → eligible
      makeHousehold('001-0000002-2'), // enrolled     → excluded
      makeHousehold('001-0000003-3'), // not_enrolled → eligible
      makeHousehold('001-0000004-4'), // pending      → excluded
    ];
    mockSinglePage(households);

    fetchEnrollmentStatus
      .mockResolvedValueOnce({ cedula: '001-0000001-1', enrollment_status: 'not_enrolled' })
      .mockResolvedValueOnce({ cedula: '001-0000002-2', enrollment_status: 'enrolled' })
      .mockResolvedValueOnce({ cedula: '001-0000003-3', enrollment_status: 'not_enrolled' })
      .mockResolvedValueOnce({ cedula: '001-0000004-4', enrollment_status: 'pending' });

    const { eligible, failed } = await checkHouseholdEligibility({
      poverty_index_max: 0.50,
      max_survey_age_months: 18
    });

    expect(eligible).toHaveLength(2);
    expect(eligible.map(h => h.cedula)).toEqual(['001-0000001-1', '001-0000003-3']);
    expect(failed).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// TEST SUITE 2: Error isolation
// ─────────────────────────────────────────────────────────────────────────────

describe('checkHouseholdEligibility — error isolation', () => {

  test('a single Supérate failure does not stop the batch', async () => {
    // CRITICAL REQUIREMENT from the exercise:
    // "A single failed Supérate API request should not stop the entire batch."
    // With 25,000 households, transient errors are inevitable in production.
    const households = [
      makeHousehold('001-0000001-1'), // will succeed → eligible
      makeHousehold('001-0000002-2'), // will FAIL    → goes to failed array
      makeHousehold('001-0000003-3'), // will succeed → eligible
    ];
    mockSinglePage(households);

    fetchEnrollmentStatus
      .mockResolvedValueOnce({ cedula: '001-0000001-1', enrollment_status: 'not_enrolled' })
      .mockRejectedValueOnce(new Error('Superate error for cedula 001-0000002-2: HTTP 503'))
      .mockResolvedValueOnce({ cedula: '001-0000003-3', enrollment_status: 'not_enrolled' });

    const { eligible, failed } = await checkHouseholdEligibility({
      poverty_index_max: 0.50,
      max_survey_age_months: 18
    });

    // Batch continued despite the failure — both valid households are eligible
    expect(eligible).toHaveLength(2);
    expect(eligible.map(h => h.cedula)).toEqual(['001-0000001-1', '001-0000003-3']);

    // Failed household is tracked — not silently lost
    expect(failed).toHaveLength(1);
    expect(failed[0].cedula).toBe('001-0000002-2');
    expect(failed[0].reason).toBe('superate_check_failed');
    expect(failed[0].error).toContain('503');
  });

  test('multiple failures are all collected in failed array', async () => {
    const households = [
      makeHousehold('001-0000001-1'),
      makeHousehold('001-0000002-2'),
      makeHousehold('001-0000003-3'),
    ];
    mockSinglePage(households);

    fetchEnrollmentStatus
      .mockRejectedValueOnce(new Error('HTTP 503'))
      .mockRejectedValueOnce(new Error('HTTP 504'))
      .mockResolvedValueOnce({ cedula: '001-0000003-3', enrollment_status: 'not_enrolled' });

    const { eligible, failed } = await checkHouseholdEligibility({
      poverty_index_max: 0.50,
      max_survey_age_months: 18
    });

    expect(eligible).toHaveLength(1);
    expect(failed).toHaveLength(2);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// TEST SUITE 3: Survey date filter
// ─────────────────────────────────────────────────────────────────────────────

describe('checkHouseholdEligibility — survey date filter', () => {

  test('excludes households with outdated survey and puts them in skipped', async () => {
    // Survey is 24 months old — exceeds the 18-month threshold
    const outdatedHousehold = makeHousehold('001-0000001-1', { monthsAgo: 24 });
    const recentHousehold   = makeHousehold('001-0000002-2', { monthsAgo: 6 });
    mockSinglePage([outdatedHousehold, recentHousehold]);

    // Supérate is only called for the recent household — not the outdated one
    fetchEnrollmentStatus.mockResolvedValueOnce({
      cedula: '001-0000002-2',
      enrollment_status: 'not_enrolled'
    });

    const { eligible, skipped } = await checkHouseholdEligibility({
      poverty_index_max: 0.50,
      max_survey_age_months: 18
    });

    expect(eligible).toHaveLength(1);
    expect(eligible[0].cedula).toBe('001-0000002-2');

    expect(skipped).toHaveLength(1);
    expect(skipped[0].cedula).toBe('001-0000001-1');
    expect(skipped[0].reason).toBe('survey_outdated');

    // Supérate was NOT called for the outdated household — saves API calls
    expect(fetchEnrollmentStatus).toHaveBeenCalledTimes(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// TEST SUITE 4: Pagination
// ─────────────────────────────────────────────────────────────────────────────

describe('fetchAllHouseholds — pagination', () => {

  test('calculates total pages dynamically from the total field', async () => {
    // total=250 with page_size=100 → 3 pages
    // This confirms we never hardcode the number of pages
    fetchHouseholdsPage
      .mockResolvedValueOnce({ total: 250, page: 1, page_size: 100, results: [makeHousehold('001-0000001-1')] })
      .mockResolvedValueOnce({ total: 250, page: 2, page_size: 100, results: [makeHousehold('001-0000002-2')] })
      .mockResolvedValueOnce({ total: 250, page: 3, page_size: 100, results: [makeHousehold('001-0000003-3')] });

    fetchEnrollmentStatus.mockResolvedValue({ enrollment_status: 'not_enrolled' });

    const { eligible } = await checkHouseholdEligibility({
      poverty_index_max: 0.50,
      max_survey_age_months: 18
    });

    // All 3 pages were fetched
    expect(fetchHouseholdsPage).toHaveBeenCalledTimes(3);
    expect(eligible).toHaveLength(3);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// TEST SUITE 5: isSurveyRecent unit test
// ─────────────────────────────────────────────────────────────────────────────

describe('isSurveyRecent', () => {

  test('returns true when survey is within the threshold', () => {
    const recentDate = new Date();
    recentDate.setMonth(recentDate.getMonth() - 6);
    expect(isSurveyRecent(recentDate.toISOString(), 18)).toBe(true);
  });

  test('returns false when survey exceeds the threshold', () => {
    const oldDate = new Date();
    oldDate.setMonth(oldDate.getMonth() - 24);
    expect(isSurveyRecent(oldDate.toISOString(), 18)).toBe(false);
  });
});