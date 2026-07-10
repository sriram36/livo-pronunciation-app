function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * fetch() with a hard timeout. Node's fetch never times out on its own, so a slow
 * or hanging upstream (Azure/OpenAI having a bad day) would otherwise hold the whole
 * request - and the user's spinner - open indefinitely.
 */
async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err.name === 'AbortError') {
      const e = new Error('An upstream service took too long to respond. Please try again.');
      e.status = 504;
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

/**
 * Retries once (by default) on transient upstream failures - rate limits, brief
 * 5xx blips, connection resets - before giving up. Azure/OpenAI both occasionally
 * return a one-off 429/503 under load; a single retry with a short backoff turns
 * that from "the demo is broken" into "the user never noticed."
 */
async function fetchWithRetry(url, options = {}, { timeoutMs = 15000, retries = 1, retryDelayMs = 700 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchWithTimeout(url, options, timeoutMs);
      if (!res.ok && RETRYABLE_STATUSES.has(res.status) && attempt < retries) {
        await sleep(retryDelayMs * (attempt + 1));
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await sleep(retryDelayMs * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

module.exports = { fetchWithTimeout, fetchWithRetry };
