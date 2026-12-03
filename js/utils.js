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
 * Yield cleanly to the next browser paint frame (falling back to setTimeout when rAF is unavailable).
 * Supports cancellation via AbortSignal.
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
export function nextAnimationFrame(signal) {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  return new Promise((resolve, reject) => {
    const useRaf =
      typeof globalThis.requestAnimationFrame === 'function' &&
      typeof document !== 'undefined' &&
      document.visibilityState !== 'hidden';

    let handle = null;

    const onAbort = () => {
      if (handle !== null) {
        if (useRaf && typeof globalThis.cancelAnimationFrame === 'function') {
          globalThis.cancelAnimationFrame(handle);
        } else {
          globalThis.clearTimeout(handle);
        }
        handle = null;
      }
      reject(createAbortError());
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const complete = () => {
      handle = null;
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    };

    if (useRaf) {
      handle = globalThis.requestAnimationFrame(complete);
    } else {
      handle = globalThis.setTimeout(complete, 0);
    }
  });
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
 * Detect iOS / iPadOS Safari-like environments where <a download> on blob: URLs is restricted.
 * @param {Navigator | undefined} [nav]
 * @returns {boolean}
 */
export function isIosBrowser(nav = globalThis.navigator) {
  if (!nav) {
    return false;
  }
  const ua = typeof nav.userAgent === 'string' ? nav.userAgent : '';
  if (/iPad|iPhone|iPod/.test(ua)) {
    return true;
  }
  const platform = typeof nav.platform === 'string' ? nav.platform : '';
  return platform === 'MacIntel' && Number(nav.maxTouchPoints) > 1;
}

/**
 * Detect mobile/touch browser environments.
 * @param {typeof globalThis} [env]
 * @returns {boolean}
 */
export function isMobileBrowser(env = globalThis) {
  const nav = env?.navigator;
  if (!nav) {
    return false;
  }
  if (isIosBrowser(nav)) {
    return true;
  }
  const ua = typeof nav.userAgent === 'string' ? nav.userAgent : '';
  return /Android|Mobile|Silk|Kindle|Opera Mini/i.test(ua);
}

/**
 * Construct a File instance for Web Share API file sharing when supported.
 * @param {Blob} blob
 * @param {string} fileName
 * @returns {File | null}
 */
export function buildShareFile(blob, fileName) {
  if (!blob || typeof globalThis.File !== 'function') {
    return null;
  }
  try {
    return new globalThis.File([blob], fileName, {
      type: blob.type || 'image/png',
      lastModified: Date.now(),
    });
  } catch {
    return null;
  }
}

/**
 * Check whether Web Share API can share the provided File object.
 * @param {File | null} file
 * @param {Navigator | undefined} [nav]
 * @returns {boolean}
 */
export function canShareFile(file, nav = globalThis.navigator) {
  if (!file || !nav || typeof nav.share !== 'function') {
    return false;
  }
  if (typeof nav.canShare === 'function') {
    try {
      return Boolean(nav.canShare({ files: [file] }));
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Save or share a composed photostrip Blob across Desktop, Android Chrome, and iPhone Safari.
 * Keeps Object URLs alive for the caller to manage (never revokes prematurely).
 * @param {{
 *   blob: Blob,
 *   objectUrl: string,
 *   fileName: string,
 *   env?: typeof globalThis,
 *   doc?: Document,
 * }} params
 * @returns {Promise<{ method: 'anchor-download' | 'web-share' | 'share-cancelled' | 'manual-fallback', showFallback: boolean, showFallbackImage: boolean, canShare: boolean }>}
 */
export async function saveStripToDevice({
  blob,
  objectUrl,
  fileName,
  env = globalThis,
  doc = globalThis.document,
}) {
  const nav = env?.navigator;
  const ios = isIosBrowser(nav);
  const mobile = isMobileBrowser(env);
  const file = buildShareFile(blob, fileName);
  const shareSupported = canShareFile(file, nav);

  if (ios) {
    if (shareSupported && file) {
      try {
        await nav.share({
          files: [file],
          title: 'SnapBooth Photostrip',
        });
        return {
          method: 'web-share',
          showFallback: false,
          showFallbackImage: false,
          canShare: true,
        };
      } catch (error) {
        if (error?.name === 'AbortError') {
          return {
            method: 'share-cancelled',
            showFallback: false,
            showFallbackImage: false,
            canShare: true,
          };
        }
        // Fall through to manual long-press/open fallback when share fails or gesture expired.
      }
    }

    return {
      method: 'manual-fallback',
      showFallback: true,
      showFallbackImage: true,
      canShare: shareSupported,
    };
  }

  const probeLink = doc && typeof doc.createElement === 'function' ? doc.createElement('a') : null;
  const supportsAnchorDownload = Boolean(probeLink && 'download' in probeLink);

  if (supportsAnchorDownload && doc?.body) {
    try {
      const link = doc.createElement('a');
      link.href = objectUrl;
      link.download = fileName;
      link.rel = 'noopener';
      doc.body.appendChild(link);
      link.click();
      link.remove();

      return {
        method: 'anchor-download',
        showFallback: mobile,
        showFallbackImage: false,
        canShare: shareSupported,
      };
    } catch {
      // Fall through to Web Share or manual fallback below.
    }
  }

  if (shareSupported && file) {
    try {
      await nav.share({
        files: [file],
        title: 'SnapBooth Photostrip',
      });
      return {
        method: 'web-share',
        showFallback: false,
        showFallbackImage: false,
        canShare: true,
      };
    } catch (error) {
      if (error?.name === 'AbortError') {
        return {
          method: 'share-cancelled',
          showFallback: false,
          showFallbackImage: false,
          canShare: true,
        };
      }
    }
  }

  return {
    method: 'manual-fallback',
    showFallback: true,
    showFallbackImage: true,
    canShare: shareSupported,
  };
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
