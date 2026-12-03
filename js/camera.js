/**
 * Camera module.
 * Manages navigator.mediaDevices.getUserMedia(), live preview binding,
 * 3-second countdown + automatic 4-shot capture sequencing, error classification,
 * and complete MediaStreamTrack / timer / listener cleanup.
 */

import { createAbortError, delay } from './utils.js';

export const DEFAULT_TOTAL_SHOTS = 4;
export const DEFAULT_COUNTDOWN_SECONDS = 3;
export const DEFAULT_SHOT_INTERVAL_MS = 2000;

/** @type {MediaStreamConstraints} */
export const PREFERRED_CAMERA_CONSTRAINTS = Object.freeze({
  video: Object.freeze({
    facingMode: Object.freeze({ ideal: 'user' }),
    width: Object.freeze({ ideal: 1280 }),
    height: Object.freeze({ ideal: 960 }),
  }),
  audio: false,
});

/** @type {MediaStreamConstraints} */
export const FALLBACK_CAMERA_CONSTRAINTS = Object.freeze({
  video: true,
  audio: false,
});

/**
 * Check whether the current browser context supports MediaDevices camera capture.
 * Requires a secure context (HTTPS or localhost).
 * @param {typeof globalThis} [env]
 * @returns {boolean}
 */
export function isMediaCaptureSupported(env = globalThis) {
  return Boolean(
    env?.isSecureContext &&
      env?.navigator?.mediaDevices &&
      typeof env.navigator.mediaDevices.getUserMedia === 'function'
  );
}

/**
 * Translate browser MediaDevices errors into clear, visitor-friendly messages.
 * @param {unknown} error
 * @returns {{ code: string, message: string }}
 */
export function classifyCameraError(error) {
  const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : 'UnknownError';

  switch (name) {
    case 'SecurityError':
    case 'InsecureContextError':
      return {
        code: 'insecure-context',
        message: 'Camera access requires a secure HTTPS or localhost connection.',
      };
    case 'UnsupportedError':
      return {
        code: 'unsupported',
        message: 'Camera capture is not supported in this browser. Please try a modern browser.',
      };
    case 'NotAllowedError':
    case 'PermissionDeniedError':
      return {
        code: 'permission-denied',
        message: 'Camera permission was denied. Please allow camera access in your browser settings and try again.',
      };
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return {
        code: 'camera-unavailable',
        message: 'No camera was detected on this device. Connect a camera and try again.',
      };
    case 'NotReadableError':
    case 'TrackStartError':
      return {
        code: 'camera-busy',
        message: 'Your camera is currently in use by another app or browser tab. Close it and try again.',
      };
    case 'OverconstrainedError':
    case 'ConstraintNotSatisfiedError':
      return {
        code: 'constraints-failed',
        message: 'Your camera could not match the requested video settings. Please try again.',
      };
    case 'TrackEndedError':
      return {
        code: 'camera-interrupted',
        message: 'Camera access was interrupted. Please check your camera connection and retry.',
      };
    default:
      return {
        code: 'camera-error',
        message: 'Unable to access your camera right now. Please check permissions and try again.',
      };
  }
}

/**
 * Stop all active tracks on a MediaStream and detach from any video element.
 * @param {MediaStream | null | undefined} stream
 * @param {HTMLVideoElement | null} [videoEl]
 */
export function stopCameraStream(stream, videoEl = null) {
  if (stream && typeof stream.getTracks === 'function') {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore track stop failures during cleanup.
      }
    }
  }
  if (videoEl) {
    videoEl.srcObject = null;
  }
}

/**
 * Request a MediaStream with fallback if ideal constraints fail.
 * @param {MediaDevices} mediaDevices
 * @returns {Promise<MediaStream>}
 */
async function requestStreamWithFallback(mediaDevices) {
  try {
    return await mediaDevices.getUserMedia(PREFERRED_CAMERA_CONSTRAINTS);
  } catch (error) {
    const errName = error && typeof error === 'object' && 'name' in error ? error.name : '';
    if (errName === 'OverconstrainedError' || errName === 'ConstraintNotSatisfiedError') {
      return mediaDevices.getUserMedia(FALLBACK_CAMERA_CONSTRAINTS);
    }
    throw error;
  }
}

/**
 * Create an isolated camera session controller that prevents concurrent sessions
 * and guarantees track, timer, and listener cleanup on exit or interruption.
 * @param {{ env?: typeof globalThis }} [options]
 */
export function createCameraController(options = {}) {
  const env = options.env ?? globalThis;

  let sessionId = 0;
  /** @type {'idle' | 'requesting' | 'ready' | 'capturing' | 'error'} */
  let status = 'idle';
  /** @type {MediaStream | null} */
  let activeStream = null;
  /** @type {HTMLVideoElement | null} */
  let boundVideoEl = null;
  /** @type {AbortController | null} */
  let captureAbortController = null;
  /** @type {Promise<{ stream: MediaStream }> | null} */
  let pendingStartPromise = null;
  /** @type {Array<() => void>} */
  let trackListenerCleanups = [];

  function detachTrackListeners() {
    for (const cleanup of trackListenerCleanups) {
      cleanup();
    }
    trackListenerCleanups = [];
  }

  /**
   * Stop any active camera session, abort pending countdowns/prompts, and release tracks.
   */
  function stop() {
    sessionId += 1;

    if (captureAbortController) {
      captureAbortController.abort();
      captureAbortController = null;
    }

    detachTrackListeners();
    stopCameraStream(activeStream, boundVideoEl);

    activeStream = null;
    boundVideoEl = null;
    pendingStartPromise = null;
    status = 'idle';
  }

  /**
   * Request camera permission and bind the live feed to videoEl.
   * Prevents duplicate simultaneous getUserMedia() requests.
   * @param {HTMLVideoElement} videoEl
   * @param {{ onInterrupted?: (info: { code: string, message: string }) => void }} [hooks]
   * @returns {Promise<{ stream: MediaStream }>}
   */
  async function start(videoEl, hooks = {}) {
    if (!videoEl) {
      throw new Error('A target video element is required to start the camera.');
    }

    if (status === 'capturing') {
      throw new Error('Cannot restart camera while a capture sequence is running.');
    }

    if (status === 'ready' && activeStream && boundVideoEl === videoEl) {
      return { stream: activeStream };
    }

    if (status === 'requesting' && pendingStartPromise) {
      return pendingStartPromise;
    }

    if (!env.isSecureContext) {
      status = 'error';
      const secError = new Error('Secure context required');
      secError.name = 'InsecureContextError';
      throw secError;
    }

    if (!isMediaCaptureSupported(env)) {
      status = 'error';
      const unsupportedError = new Error('MediaDevices API unavailable');
      unsupportedError.name = 'UnsupportedError';
      throw unsupportedError;
    }

    stop();

    const mySessionId = ++sessionId;
    status = 'requesting';
    boundVideoEl = videoEl;

    pendingStartPromise = (async () => {
      try {
        const stream = await requestStreamWithFallback(env.navigator.mediaDevices);

        if (mySessionId !== sessionId) {
          stopCameraStream(stream, null);
          throw createAbortError('Camera start cancelled before stream became ready.');
        }

        activeStream = stream;
        videoEl.srcObject = stream;

        if (typeof videoEl.play === 'function') {
          try {
            await videoEl.play();
          } catch (playErr) {
            if (mySessionId !== sessionId) {
              stopCameraStream(stream, videoEl);
              throw createAbortError('Camera playback cancelled.');
            }
            // Some browsers reject play() when metadata isn't ready yet; muted+autoplay still renders once ready.
            if (playErr?.name === 'NotAllowedError') {
              throw playErr;
            }
          }
        }

        if (mySessionId !== sessionId) {
          stopCameraStream(stream, videoEl);
          throw createAbortError('Camera start cancelled during playback setup.');
        }

        const tracks = typeof stream.getVideoTracks === 'function' ? stream.getVideoTracks() : [];
        for (const track of tracks) {
          if (typeof track.addEventListener === 'function') {
            const onEnded = () => {
              if (mySessionId !== sessionId) {
                return;
              }
              stop();
              status = 'error';
              const interruptedErr = new Error('Camera track ended unexpectedly');
              interruptedErr.name = 'TrackEndedError';
              hooks.onInterrupted?.(classifyCameraError(interruptedErr));
            };
            track.addEventListener('ended', onEnded, { once: true });
            trackListenerCleanups.push(() => {
              track.removeEventListener('ended', onEnded);
            });
          }
        }

        status = 'ready';
        return { stream };
      } catch (error) {
        if (error?.name !== 'AbortError' && mySessionId === sessionId) {
          detachTrackListeners();
          stopCameraStream(activeStream, boundVideoEl);
          activeStream = null;
          boundVideoEl = null;
          status = 'error';
        }
        throw error;
      } finally {
        if (mySessionId === sessionId) {
          pendingStartPromise = null;
        }
      }
    })();

    return pendingStartPromise;
  }

  /**
   * Run the automatic 4-shot sequence: 3s countdown -> flash -> capture -> ~2s pause -> repeat.
   * Stops the camera stream automatically once all shots complete.
   * @template T
   * @param {{
   *   totalShots?: number,
   *   countdownSeconds?: number,
   *   shotIntervalMs?: number,
   *   onCountdownTick?: (secondsLeft: number, shotIndex: number, totalShots: number) => void,
   *   onBeforeCapture?: (shotIndex: number, totalShots: number) => void,
   *   onCaptureShot: (shotIndex: number) => Promise<T> | T,
   *   onProgress?: (capturedCount: number, totalShots: number, frame: T) => void,
   *   onWaitingNext?: (nextShotNumber: number, totalShots: number) => void,
   * }} config
   * @returns {Promise<T[]>}
   */
  async function runCaptureSequence(config) {
    if (status !== 'ready' || !activeStream) {
      throw new Error('Camera is not ready for capture.');
    }
    if (typeof config?.onCaptureShot !== 'function') {
      throw new Error('onCaptureShot callback is required.');
    }

    const totalShots = config.totalShots ?? DEFAULT_TOTAL_SHOTS;
    const countdownSeconds = config.countdownSeconds ?? DEFAULT_COUNTDOWN_SECONDS;
    const shotIntervalMs = config.shotIntervalMs ?? DEFAULT_SHOT_INTERVAL_MS;

    const controller = new AbortController();
    captureAbortController = controller;
    const { signal } = controller;

    status = 'capturing';
    /** @type {T[]} */
    const capturedFrames = [];

    try {
      for (let shotIndex = 0; shotIndex < totalShots; shotIndex += 1) {
        for (let secondsLeft = countdownSeconds; secondsLeft >= 1; secondsLeft -= 1) {
          if (signal.aborted) {
            throw createAbortError();
          }
          config.onCountdownTick?.(secondsLeft, shotIndex, totalShots);
          await delay(1000, signal);
        }

        if (signal.aborted) {
          throw createAbortError();
        }

        config.onBeforeCapture?.(shotIndex, totalShots);
        const frame = await config.onCaptureShot(shotIndex);

        if (signal.aborted) {
          throw createAbortError();
        }

        capturedFrames.push(frame);
        config.onProgress?.(capturedFrames.length, totalShots, frame);

        if (shotIndex < totalShots - 1) {
          config.onWaitingNext?.(shotIndex + 2, totalShots);
          await delay(shotIntervalMs, signal);
        }
      }

      stop();
      return capturedFrames;
    } catch (error) {
      if (captureAbortController === controller) {
        captureAbortController = null;
      }
      if (error?.name !== 'AbortError' && status === 'capturing') {
        status = activeStream ? 'ready' : 'error';
      }
      throw error;
    }
  }

  return {
    getStatus: () => status,
    isActive: () => Boolean(activeStream),
    start,
    runCaptureSequence,
    stop,
  };
}
