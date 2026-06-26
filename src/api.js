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
 */

/**
 * Fetches one page of households from SIUBEN.
 * 
 * @param {number} page - Page number starting from 1
 * @param {number} poverty_index_max - Maximum poverty index to filter at source
 * @returns {Promise<{ total: number, results: Array }>}
 */
async function fetchHouseholdsPage(page, poverty_index_max) {
  const url = `https://siuben.gob.do/households?poverty_index_max=${poverty_index_max}&page=${page}&page_size=100`;
  
  const response = await fetch(url);
  
  if (!response.ok) {
    throw new Error(`SIUBEN error on page ${page}: HTTP ${response.status}`);
  }
  
  return response.json();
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
  
  const response = await fetch(url);
  
  // 404 = not found in Supérate → treat as not_enrolled per spec
  if (response.status === 404) {
    return { cedula, enrollment_status: 'not_enrolled' };
  }
  
  if (!response.ok) {
    throw new Error(`Superate error for cedula ${cedula}: HTTP ${response.status}`);
  }
  
  return response.json();
}

module.exports = { fetchHouseholdsPage, fetchEnrollmentStatus };