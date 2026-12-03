/**
 * Utility helpers.
 * Provides strict input validation, cancellable timing, and temporary resource cleanup helpers.
 */

/**
 * Validate an integer within an inclusive range.
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @returns {number | null}
 */
export function validateIntRange(value, min, max) {
  const num = Number(value);
  if (!Number.isInteger(num) || num < min || num > max) {
    return null;
  }
  return num;
}

/**
 * Validate a string value against an explicit allowlist.
 * @param {unknown} value
 * @param {readonly string[]} allowlist
 * @returns {string | null}
 */
export function validateAllowlist(value, allowlist) {
  if (typeof value !== 'string') {
    return null;
  }
  return allowlist.includes(value) ? value : null;
}

/**
 * Create a standardized AbortError instance.
 * @param {string} [message]
 * @returns {Error}
 */
export function createAbortError(message = 'Operation aborted') {
  if (typeof DOMException === 'function') {
    return new DOMException(message, 'AbortError');
  }
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

/**
 * Wait for a duration in milliseconds, supporting clean cancellation via AbortSignal.
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
export function delay(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  return new Promise((resolve, reject) => {
    let timerId = null;

    const onAbort = () => {
      if (timerId !== null) {
        globalThis.clearTimeout(timerId);
        timerId = null;
      }
      reject(createAbortError());
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    timerId = globalThis.setTimeout(() => {
      timerId = null;
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, ms);
  });
}

/**
 * Safely revoke a temporary Object URL if valid.
 * @param {string | null | undefined} objectUrl
 */
export function revokeObjectUrlSafe(objectUrl) {
  if (
    typeof objectUrl === 'string' &&
    objectUrl.startsWith('blob:') &&
    typeof URL !== 'undefined' &&
    typeof URL.revokeObjectURL === 'function'
  ) {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Register a cleanup callback on page lifecycle exit events.
 * @param {() => void} cleanupFn
 * @returns {() => void} Unregister function
 */
export function registerUnloadCleanup(cleanupFn) {
  if (typeof cleanupFn !== 'function' || typeof window === 'undefined') {
    return () => {};
  }
  window.addEventListener('pagehide', cleanupFn);
  window.addEventListener('beforeunload', cleanupFn);
  return () => {
    window.removeEventListener('pagehide', cleanupFn);
    window.removeEventListener('beforeunload', cleanupFn);
  };
}
