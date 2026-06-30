/**
 * retry.js
 *
 * Generic per-request retry with exponential backoff, used by api.js to
 * absorb transient failures (429, 5xx) without surfacing them to callers
 * on the first hiccup.
 */

const { sleep } = require('./sleep');

/**
 * Runs `fn`, retrying on retryable errors with exponential backoff + jitter.
 *
 * @param {() => Promise<any>} fn - operation to attempt
 * @param {Object} options
 * @param {number} [options.retries=2] - max retry attempts after the first try
 * @param {number} [options.baseDelayMs=500] - base delay, doubled each attempt
 * @param {(error: Error) => boolean} options.isRetryable - decides whether to retry
 * @returns {Promise<any>}
 */
async function withRetry(fn, { retries = 2, baseDelayMs = 500, isRetryable }) {
  let attempt = 0;

  while (true) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= retries || !isRetryable(error)) {
        throw error;
      }

      // Honor Retry-After when the server tells us exactly how long to wait
      const retryAfterMs = error.retryAfterSeconds ? error.retryAfterSeconds * 1000 : null;
      const backoffMs = retryAfterMs ?? baseDelayMs * 2 ** attempt + Math.floor(Math.random() * 100);

      await sleep(backoffMs);
      attempt++;
    }
  }
}

module.exports = { withRetry };
