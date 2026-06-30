/**
 * api.test.js
 *
 * Tests the retry/backoff resilience built into api.js. Unlike
 * eligibility.test.js (which mocks the whole api module), these tests mock
 * `global.fetch` directly so the real retry logic inside fetchEnrollmentStatus
 * / fetchHouseholdsPage actually runs.
 *
 * `../src/sleep` is mocked to resolve instantly — these tests verify retry
 * behavior, not real wall-clock backoff timing.
 */

jest.mock('../src/sleep', () => ({ sleep: jest.fn().mockResolvedValue(undefined) }));

const { sleep } = require('../src/sleep');
const { fetchEnrollmentStatus, fetchHouseholdsPage } = require('../src/api');

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  global.fetch = jest.fn();
});

describe('fetchEnrollmentStatus — retry on rate limit', () => {
  test('retries once on 429 then succeeds, without surfacing the error', async () => {
    global.fetch
      .mockResolvedValueOnce(jsonResponse(429, {}))
      .mockResolvedValueOnce(jsonResponse(200, { cedula: '001', enrollment_status: 'not_enrolled' }));

    const result = await fetchEnrollmentStatus('001');

    expect(result.enrollment_status).toBe('not_enrolled');
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  test('throws with status 429 once retries are exhausted', async () => {
    global.fetch.mockResolvedValue(jsonResponse(429, {}));

    await expect(fetchEnrollmentStatus('001')).rejects.toMatchObject({ status: 429 });
    // 1 initial attempt + 2 retries (default retries: 2)
    expect(global.fetch).toHaveBeenCalledTimes(3);
  });

  test('does not retry a non-retryable error (e.g. 400)', async () => {
    global.fetch.mockResolvedValue(jsonResponse(400, {}));

    await expect(fetchEnrollmentStatus('001')).rejects.toMatchObject({ status: 400 });
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  test('treats 404 as not_enrolled without retrying', async () => {
    global.fetch.mockResolvedValue(jsonResponse(404, {}));

    const result = await fetchEnrollmentStatus('001');

    expect(result.enrollment_status).toBe('not_enrolled');
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
});

describe('fetchHouseholdsPage — retry on rate limit', () => {
  test('retries on 429 then succeeds', async () => {
    global.fetch
      .mockResolvedValueOnce(jsonResponse(429, {}))
      .mockResolvedValueOnce(jsonResponse(200, { total: 1, results: [{ cedula: '001' }] }));

    const result = await fetchHouseholdsPage(1, 0.5);

    expect(result.total).toBe(1);
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });
});
