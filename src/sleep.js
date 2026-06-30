/**
 * sleep.js
 *
 * Tiny delay helper, isolated in its own module so tests can
 * jest.mock('../src/sleep') instead of threading a sleep function through
 * every public API signature.
 */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = { sleep };
