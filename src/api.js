/**
 * api.js
 *
 * HTTP client functions for SIUBEN and Supérate APIs.
 *
 * In production these call real endpoints.
 * In tests, these functions are mocked — no real HTTP calls are made.
 *
 * Separating API calls from business logic makes the code:
 *   - Testable without a real network
 *   - Easy to swap implementations (e.g. OpenFn adaptors)
 *   - Clear about what external dependencies exist
 *
 * RATE LIMIT RESILIENCE (see docs/RATE_LIMITING.md):
 *   Both SIUBEN and Supérate document a request quota (100 req/min and
 *   200 req/min respectively per the Solution Design). A 429 here is an
 *   expected, transient condition — not a hard failure — so each call is
 *   wrapped in withRetry() before giving up. Thrown errors carry a
 *   `.status` (and `.retryAfterSeconds` when present) so callers — notably
 *   the circuit breaker in eligibility.js — can tell a rate limit apart
 *   from a real failure without parsing the error message.
 */

const { withRetry } = require('./retry');

const RETRYABLE_STATUS = (status) => status === 429 || status >= 500;

function httpError(message, response) {
  const error = new Error(message);
  error.status = response.status;
  const retryAfter = response.headers?.get?.('Retry-After');
  if (retryAfter) {
    error.retryAfterSeconds = Number(retryAfter);
  }
  return error;
}

/**
 * Fetches one page of households from SIUBEN.
 *
 * @param {number} page - Page number starting from 1
 * @param {number} poverty_index_max - Maximum poverty index to filter at source
 * @returns {Promise<{ total: number, results: Array }>}
 */
async function fetchHouseholdsPage(page, poverty_index_max) {
  const url = `https://siuben.gob.do/households?poverty_index_max=${poverty_index_max}&page=${page}&page_size=100`;

  return withRetry(
    async () => {
      const response = await fetch(url);

      if (!response.ok) {
        throw httpError(`SIUBEN error on page ${page}: HTTP ${response.status}`, response);
      }

      return response.json();
    },
    { isRetryable: (error) => RETRYABLE_STATUS(error.status) }
  );
}

/**
 * Checks enrollment status for a single household in Supérate.
 *
 * HTTP 404 is treated as not_enrolled per the API specification.
 * All other non-2xx responses are thrown as errors.
 *
 * @param {string} cedula - National ID of the household head
 * @returns {Promise<{ cedula: string, enrollment_status: string }>}
 */
async function fetchEnrollmentStatus(cedula) {
  const url = `https://superate.gob.do/enrollment-status?cedula=${cedula}`;

  return withRetry(
    async () => {
      const response = await fetch(url);

      // 404 = not found in Supérate → treat as not_enrolled per spec
      if (response.status === 404) {
        return { cedula, enrollment_status: 'not_enrolled' };
      }

      if (!response.ok) {
        throw httpError(`Superate error for cedula ${cedula}: HTTP ${response.status}`, response);
      }

      return response.json();
    },
    { isRetryable: (error) => RETRYABLE_STATUS(error.status) }
  );
}

module.exports = { fetchHouseholdsPage, fetchEnrollmentStatus };