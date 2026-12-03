/**
 * SnapBooth application entry point.
 * Orchestrates UI navigation, camera capture, fast preview filtering,
 * IndexedDB 24-hour session recovery, and mobile/desktop photostrip saving.
 */

import {
  DEFAULT_COUNTDOWN_SECONDS,
  DEFAULT_SHOT_INTERVAL_MS,
  DEFAULT_TOTAL_SHOTS,
  classifyCameraError,
  createCameraController,
} from './camera.js';
import {
  SUPPORTED_FILTERS,
  applyFilterToPreviewFrames,
  buildPreviewBaseFrames,
  captureVideoFrame,
  composePhotoboothStrip,
  getFilterLabel,
  hydrateCapturedFrames,
  releaseCapturedFrames,
  releaseFilteredFrames,
} from './processor.js';
import {
  classifyStorageError,
  deleteAllLocalData,
  getActiveSession,
  saveSession,
  updateSession,
} from './storage.js';
import {
  buildShareFile,
  canShareFile,
  delay,
  registerUnloadCleanup,
  revokeObjectUrlSafe,
  saveStripToDevice,
  validateAllowlist,
} from './utils.js';

const SCREENS = Object.freeze(['landing', 'camera', 'preview', 'result']);

const camera = createCameraController();

const uiState = {
  activeScreen: 'landing',
  capturedCount: 0,
  selectedFilter: 'original',
  sessionId: null,
  sessionExpiresAt: null,
  capturedFrames: [],
  previewBaseFrames: [],
  previewCache: new Map(),
  filteredFrames: [],
  filterRequestId: 0,
  filterRafId: null,
  composedStrip: null,
  composeInFlight: null,
  isDownloading: false,
  toastTimerId: null,
  flashTimerId: null,
};

/**
 * Clear pending UI animation/toast timers cleanly.
 */
function clearUiTimers() {
  if (uiState.toastTimerId !== null) {
    window.clearTimeout(uiState.toastTimerId);
    uiState.toastTimerId = null;
  }
  if (uiState.flashTimerId !== null) {
    window.clearTimeout(uiState.flashTimerId);
    uiState.flashTimerId = null;
  }
  if (uiState.filterRafId !== null) {
    window.cancelAnimationFrame(uiState.filterRafId);
    uiState.filterRafId = null;
  }
}

/**
 * Revoke and clear any cached composed photostrip export.
 */
function clearComposedStrip() {
  uiState.composeInFlight = null;
  if (uiState.composedStrip) {
    revokeObjectUrlSafe(uiState.composedStrip.objectUrl);
    uiState.composedStrip = null;
  }
  hideDownloadFallback();
}

/**
 * Hide and reset the mobile save fallback container.
 */
function hideDownloadFallback() {
  const box = document.getElementById('download-fallback');
  const link = document.getElementById('download-fallback-link');
  const img = document.getElementById('download-fallback-img');
  const shareBtn = document.getElementById('btn-share-fallback');

  if (box) {
    box.hidden = true;
  }
  if (link instanceof HTMLAnchorElement) {
    link.removeAttribute('href');
  }
  if (img instanceof HTMLImageElement) {
    img.removeAttribute('src');
    img.hidden = true;
  }
  if (shareBtn instanceof HTMLButtonElement) {
    shareBtn.hidden = true;
  }
}

/**
 * Reveal the mobile-friendly fallback save controls pointing to the persisted strip Blob URL.
 * @param {{ objectUrl: string, fileName: string }} strip
 * @param {{ showImage: boolean, canShare: boolean, noteText: string }} options
 */
function showDownloadFallback(strip, options) {
  const box = document.getElementById('download-fallback');
  const note = document.getElementById('download-fallback-note');
  const link = document.getElementById('download-fallback-link');
  const img = document.getElementById('download-fallback-img');
  const shareBtn = document.getElementById('btn-share-fallback');

  if (!box) {
    return;
  }

  if (note) {
    note.textContent = options.noteText;
  }
  if (link instanceof HTMLAnchorElement) {
    link.href = strip.objectUrl;
    link.download = strip.fileName;
  }
  if (img instanceof HTMLImageElement) {
    if (options.showImage) {
      img.src = strip.objectUrl;
      img.hidden = false;
    } else {
      img.removeAttribute('src');
      img.hidden = true;
    }
  }
  if (shareBtn instanceof HTMLButtonElement) {
    shareBtn.hidden = !options.canShare;
  }

  box.hidden = false;
}

/**
 * Display a brief, accessible status message.
 * @param {string} message
 */
function showToast(message) {
  const toastEl = document.getElementById('ui-toast');
  if (!toastEl) {
    return;
  }

  if (uiState.toastTimerId !== null) {
    window.clearTimeout(uiState.toastTimerId);
  }

  toastEl.textContent = message;
  toastEl.hidden = false;

  uiState.toastTimerId = window.setTimeout(() => {
    toastEl.hidden = true;
    toastEl.textContent = '';
    uiState.toastTimerId = null;
  }, 3400);
}

/**
 * Trigger the brief shutter flash animation inside the viewfinder.
 */
function triggerFlash() {
  const flashEl = document.getElementById('camera-flash');
  if (!flashEl) {
    return;
  }

  if (uiState.flashTimerId !== null) {
    window.clearTimeout(uiState.flashTimerId);
  }

  flashEl.classList.remove('is-flashing');
  // Force reflow so rapid consecutive flashes re-trigger reliably.
  void flashEl.offsetWidth;
  flashEl.classList.add('is-flashing');

  uiState.flashTimerId = window.setTimeout(() => {
    flashEl.classList.remove('is-flashing');
    uiState.flashTimerId = null;
  }, 280);
}

/**
 * Update the capture progress readout (0/4 through 4/4).
 * @param {number} count
 */
function updateCaptureProgress(count) {
  uiState.capturedCount = count;

  const counterEl = document.getElementById('capture-counter');
  if (counterEl) {
    counterEl.textContent = `${count}/${DEFAULT_TOTAL_SHOTS}`;
  }

  const pips = document.querySelectorAll('#capture-pips .pip');
  pips.forEach((pip, index) => {
    pip.classList.toggle('is-filled', index < count);
  });
}

/**
 * Render or clear in-memory captured frames across Preview and Result screens.
 * @param {Array<{ objectUrl: string }>} frames
 */
function renderCapturedFrames(frames) {
  const imgNodes = document.querySelectorAll('.captured-frame-img[data-frame-slot]');
  for (const img of imgNodes) {
    if (!(img instanceof HTMLImageElement)) {
      continue;
    }
    const slotAttr = img.getAttribute('data-frame-slot');
    const slotIndex = Number(slotAttr);
    const frame = Number.isInteger(slotIndex) ? frames[slotIndex] : null;
    const container = img.closest('.photo-placeholder, .photostrip-frame');

    if (frame && typeof frame.objectUrl === 'string') {
      img.src = frame.objectUrl;
      img.hidden = false;
      container?.classList.add('has-photo');
    } else {
      img.removeAttribute('src');
      img.hidden = true;
      container?.classList.remove('has-photo');
    }
  }
}

/**
 * Release all cached filtered preview URLs across every filter slot.
 */
function clearPreviewCache() {
  for (const frames of uiState.previewCache.values()) {
    releaseFilteredFrames(frames);
  }
  uiState.previewCache.clear();
  uiState.previewBaseFrames = [];
  uiState.filteredFrames = [];
}

/**
 * Release all in-memory captured, cached, and composed Object URLs and clear preview images.
 * Does not erase IndexedDB storage so sessions survive page refresh or browser restart.
 */
function clearCapturedSession() {
  uiState.filterRequestId += 1;
  if (uiState.filterRafId !== null) {
    window.cancelAnimationFrame(uiState.filterRafId);
    uiState.filterRafId = null;
  }

  uiState.sessionId = null;
  uiState.sessionExpiresAt = null;
  clearComposedStrip();
  clearPreviewCache();
  uiState.capturedFrames = releaseCapturedFrames(uiState.capturedFrames);
  renderCapturedFrames([]);
  updateCaptureProgress(0);
}

/**
 * Erase both in-memory frames and persisted IndexedDB session records.
 */
async function deleteStoredSession() {
  clearCapturedSession();
  try {
    await deleteAllLocalData();
  } catch {
    // Gracefully ignore storage errors when deleting local data.
  }
}

/**
 * Check whether the active in-memory session has passed its 24-hour expiry timestamp.
 * @returns {boolean}
 */
function isActiveSessionExpired() {
  return Boolean(uiState.sessionExpiresAt && Date.now() >= uiState.sessionExpiresAt);
}

/**
 * Clean up an expired session and return the visitor to the landing screen.
 */
function handleExpiredSession() {
  void deleteStoredSession();
  void applyFilterPreview('original', { persist: false });
  navigateTo('landing');
  showToast('Your 24-hour photobooth session expired and was removed.');
}

/**
 * Update the camera viewfinder overlay state.
 * @param {{
 *   badge?: string,
 *   showVideo?: boolean,
 *   showOverlay?: boolean,
 *   showCountdown?: boolean,
 *   countdownText?: string,
 *   message?: string,
 *   isError?: boolean,
 *   showRetry?: boolean,
 *   canCapture?: boolean,
 * }} state
 */
function setCameraViewState(state) {
  const videoEl = document.getElementById('camera-video');
  const overlayEl = document.getElementById('camera-overlay');
  const badgeEl = document.getElementById('camera-status-badge');
  const ringEl = document.getElementById('countdown-ring');
  const countdownEl = document.getElementById('countdown-display');
  const msgEl = document.getElementById('camera-status-message');
  const retryBtn = document.getElementById('btn-retry-camera');
  const captureBtn = document.getElementById('btn-capture');

  if (videoEl instanceof HTMLVideoElement && typeof state.showVideo === 'boolean') {
    videoEl.hidden = !state.showVideo;
  }
  if (overlayEl && typeof state.showOverlay === 'boolean') {
    overlayEl.hidden = !state.showOverlay;
  }
  if (overlayEl && typeof state.isError === 'boolean') {
    overlayEl.classList.toggle('is-error', state.isError);
  }
  if (badgeEl && typeof state.badge === 'string') {
    badgeEl.textContent = state.badge;
  }
  if (ringEl && typeof state.showCountdown === 'boolean') {
    ringEl.hidden = !state.showCountdown;
  }
  if (countdownEl && typeof state.countdownText === 'string') {
    countdownEl.textContent = state.countdownText;
  }
  if (msgEl && typeof state.message === 'string') {
    msgEl.textContent = state.message;
  }
  if (retryBtn instanceof HTMLButtonElement && typeof state.showRetry === 'boolean') {
    retryBtn.hidden = !state.showRetry;
  }
  if (captureBtn instanceof HTMLButtonElement && typeof state.canCapture === 'boolean') {
    captureBtn.disabled = !state.canCapture;
  }
}

/**
 * Display a friendly camera error inside the viewfinder.
 * @param {{ code?: string, message: string }} errorInfo
 */
function showCameraError(errorInfo) {
  setCameraViewState({
    badge: 'Camera Offline',
    showVideo: false,
    showOverlay: true,
    showCountdown: false,
    isError: true,
    message: errorInfo.message,
    showRetry: true,
    canCapture: false,
  });
}

/**
 * Initialize or resume the webcam stream when entering the Camera screen.
 */
async function enterCameraScreen() {
  const videoEl = document.getElementById('camera-video');
  if (!(videoEl instanceof HTMLVideoElement)) {
    return;
  }

  const currentStatus = camera.getStatus();
  if (currentStatus === 'capturing') {
    return;
  }

  if (currentStatus === 'ready' && camera.isActive()) {
    setCameraViewState({
      badge: 'Camera Live',
      showVideo: true,
      showOverlay: false,
      isError: false,
      showRetry: false,
      canCapture: true,
    });
    return;
  }

  updateCaptureProgress(0);
  setCameraViewState({
    badge: 'Connecting',
    showVideo: false,
    showOverlay: true,
    showCountdown: false,
    isError: false,
    message: 'Requesting camera permission…',
    showRetry: false,
    canCapture: false,
  });

  try {
    await camera.start(videoEl, {
      onInterrupted: (info) => {
        if (uiState.activeScreen === 'camera') {
          showCameraError(info);
        }
      },
    });

    if (uiState.activeScreen !== 'camera') {
      camera.stop();
      return;
    }

    setCameraViewState({
      badge: 'Camera Live',
      showVideo: true,
      showOverlay: false,
      isError: false,
      showRetry: false,
      canCapture: true,
    });
  } catch (error) {
    if (error?.name === 'AbortError' || uiState.activeScreen !== 'camera') {
      return;
    }
    showCameraError(classifyCameraError(error));
  }
}

/**
 * Pre-compose the full-resolution photostrip when entering Result so tapping Download
 * keeps user gesture activation intact on iPhone Safari and Android Chrome.
 * @param {string} filterId
 * @returns {Promise<{ blob: Blob, objectUrl: string, fileName: string, filter: string }>}
 */
function prepareComposedStrip(filterId) {
  if (uiState.composedStrip && uiState.composedStrip.filter === filterId) {
    return Promise.resolve(uiState.composedStrip);
  }
  if (uiState.composeInFlight && uiState.composeInFlight.filter === filterId) {
    return uiState.composeInFlight.promise;
  }

  const sourceFrames = uiState.capturedFrames;
  const promise = composePhotoboothStrip(sourceFrames, { filter: filterId })
    .then((strip) => {
      if (uiState.capturedFrames !== sourceFrames || uiState.selectedFilter !== filterId) {
        revokeObjectUrlSafe(strip.objectUrl);
        return null;
      }

      if (uiState.composedStrip && uiState.composedStrip.objectUrl !== strip.objectUrl) {
        revokeObjectUrlSafe(uiState.composedStrip.objectUrl);
      }

      const entry = {
        ...strip,
        fileName: `snapbooth-strip-${filterId}.png`,
      };
      uiState.composedStrip = entry;
      return entry;
    })
    .finally(() => {
      if (uiState.composeInFlight?.promise === promise) {
        uiState.composeInFlight = null;
      }
    });

  uiState.composeInFlight = { filter: filterId, promise };
  return promise;
}

/**
 * Synchronize visible screen section, camera lifecycle, and header step indicator.
 * @param {string} targetScreen
 */
function navigateTo(targetScreen) {
  const validScreen = validateAllowlist(targetScreen, SCREENS);
  if (!validScreen) {
    return;
  }

  const previousScreen = uiState.activeScreen;
  if (previousScreen === 'camera' && validScreen !== 'camera') {
    camera.stop();
  }

  uiState.activeScreen = validScreen;

  const screenNodes = document.querySelectorAll('[data-screen]');
  for (const node of screenNodes) {
    const isMatch = node.getAttribute('data-screen') === validScreen;
    node.hidden = !isMatch;
  }

  const navButtons = document.querySelectorAll('.stage-nav-item[data-nav-target]');
  for (const btn of navButtons) {
    const isMatch = btn.getAttribute('data-nav-target') === validScreen;
    if (isMatch) {
      btn.setAttribute('aria-current', 'step');
    } else {
      btn.removeAttribute('aria-current');
    }
  }

  if (validScreen === 'camera') {
    void enterCameraScreen();
  } else if ((validScreen === 'preview' || validScreen === 'result') && uiState.sessionId) {
    if (isActiveSessionExpired()) {
      handleExpiredSession();
      return;
    }
    void syncSessionUpdate({ screenState: validScreen });
  }

  if (validScreen === 'result' && uiState.capturedFrames.length > 0) {
    void prepareComposedStrip(uiState.selectedFilter).catch(() => {
      // Errors are surfaced cleanly if the user taps Download.
    });
  } else if (validScreen !== 'result') {
    hideDownloadFallback();
  }

  const activeHeading = document.querySelector(
    `[data-screen="${validScreen}"] h1, [data-screen="${validScreen}"] h2`
  );
  if (activeHeading instanceof HTMLElement) {
    activeHeading.setAttribute('tabindex', '-1');
    activeHeading.focus({ preventScroll: true });
  }
}

/**
 * Start the automatic 4-photo countdown and capture sequence.
 */
async function startCaptureSequence() {
  const videoEl = document.getElementById('camera-video');
  if (!(videoEl instanceof HTMLVideoElement) || camera.getStatus() !== 'ready') {
    return;
  }

  clearCapturedSession();
  const partialFrames = [];

  setCameraViewState({
    badge: 'Session Active',
    showVideo: true,
    showOverlay: true,
    showCountdown: true,
    countdownText: String(DEFAULT_COUNTDOWN_SECONDS),
    message: `Pose 1 of ${DEFAULT_TOTAL_SHOTS} — get ready…`,
    isError: false,
    showRetry: false,
    canCapture: false,
  });

  try {
    const frames = await camera.runCaptureSequence({
      totalShots: DEFAULT_TOTAL_SHOTS,
      countdownSeconds: DEFAULT_COUNTDOWN_SECONDS,
      shotIntervalMs: DEFAULT_SHOT_INTERVAL_MS,
      onCountdownTick: (secondsLeft, shotIndex, totalShots) => {
        setCameraViewState({
          badge: `Pose ${shotIndex + 1} / ${totalShots}`,
          showVideo: true,
          showOverlay: true,
          showCountdown: true,
          countdownText: String(secondsLeft),
          message: `Pose ${shotIndex + 1} of ${totalShots} — hold still…`,
          isError: false,
          showRetry: false,
          canCapture: false,
        });
      },
      onBeforeCapture: () => {
        setCameraViewState({
          showOverlay: false,
        });
        triggerFlash();
      },
      onCaptureShot: async () => {
        const frame = await captureVideoFrame(videoEl);
        partialFrames.push(frame);
        return frame;
      },
      onProgress: (capturedCount) => {
        updateCaptureProgress(capturedCount);
      },
      onWaitingNext: (nextShotNumber, totalShots) => {
        setCameraViewState({
          badge: `Pose ${nextShotNumber} Next`,
          showVideo: true,
          showOverlay: true,
          showCountdown: false,
          message: `Captured! Next pose (${nextShotNumber} of ${totalShots}) in a moment…`,
          isError: false,
          showRetry: false,
          canCapture: false,
        });
      },
    });

    uiState.capturedFrames = frames;
    uiState.previewBaseFrames = await buildPreviewBaseFrames(frames);
    const initialFiltered = await applyFilterToPreviewFrames(
      uiState.previewBaseFrames,
      frames,
      uiState.selectedFilter
    );
    uiState.previewCache.set(uiState.selectedFilter, initialFiltered);
    uiState.filteredFrames = initialFiltered;
    renderCapturedFrames(initialFiltered);

    try {
      const saved = await saveSession({
        frames,
        selectedFilter: uiState.selectedFilter,
        screenState: 'preview',
      });
      uiState.sessionId = saved.sessionId;
      uiState.sessionExpiresAt = saved.expiresAt;
    } catch (storageError) {
      uiState.sessionId = null;
      uiState.sessionExpiresAt = null;
      showToast(classifyStorageError(storageError).message);
    }

    await delay(280);
    if (uiState.activeScreen === 'camera') {
      navigateTo('preview');
    }
  } catch (error) {
    releaseCapturedFrames(partialFrames);

    if (error?.name === 'AbortError' || uiState.activeScreen !== 'camera') {
      updateCaptureProgress(0);
      return;
    }

    camera.stop();
    showCameraError(classifyCameraError(error));
  }
}

/**
 * Persist filter or screen updates for the active session, enforcing 24-hour expiry.
 * @param {{ selectedFilter?: string, screenState?: 'preview' | 'result' }} updates
 */
async function syncSessionUpdate(updates) {
  if (!uiState.sessionId) {
    return;
  }
  if (isActiveSessionExpired()) {
    handleExpiredSession();
    return;
  }
  try {
    const result = await updateSession(uiState.sessionId, updates);
    if (result.expired && uiState.sessionId) {
      handleExpiredSession();
    }
  } catch {
    // Keep in-memory session usable if IndexedDB becomes unavailable mid-session.
  }
}

/**
 * Synchronize filter pill UI state and labels immediately upon tap.
 * @param {string} validFilter
 */
function updateFilterSelectionUi(validFilter) {
  uiState.selectedFilter = validFilter;
  const label = getFilterLabel(validFilter);

  const previewScope = document.getElementById('preview-filter-scope');
  const resultScope = document.getElementById('result-filter-scope');
  if (previewScope) {
    previewScope.setAttribute('data-filter', validFilter);
  }
  if (resultScope) {
    resultScope.setAttribute('data-filter', validFilter);
  }

  const previewLabelEl = document.getElementById('preview-filter-label');
  const resultLabelEl = document.getElementById('result-filter-label');
  if (previewLabelEl) {
    previewLabelEl.textContent = label;
  }
  if (resultLabelEl) {
    resultLabelEl.textContent = `${label} · 4 Frames`;
  }

  const filterButtons = document.querySelectorAll('[data-filter-option]');
  for (const btn of filterButtons) {
    const isActive = btn.getAttribute('data-filter-option') === validFilter;
    btn.classList.toggle('is-active', isActive);
    btn.setAttribute('aria-pressed', String(isActive));
  }
}

/**
 * Apply the selected filter using downscaled preview buffers, requestAnimationFrame coalescing,
 * and per-session caching so mobile filter switching stays fast and non-destructive.
 * @param {string} filterId
 * @param {{ persist?: boolean }} [options]
 */
async function applyFilterPreview(filterId, options = {}) {
  const validFilter = validateAllowlist(filterId, SUPPORTED_FILTERS);
  if (!validFilter) {
    return;
  }

  const persist = options.persist ?? true;
  if (persist && isActiveSessionExpired()) {
    handleExpiredSession();
    return;
  }

  if (uiState.composedStrip && uiState.composedStrip.filter !== validFilter) {
    clearComposedStrip();
  }

  updateFilterSelectionUi(validFilter);

  if (uiState.capturedFrames.length === 0) {
    return;
  }

  // Cancel any queued rAF filter task and invalidate older in-flight jobs.
  const requestId = ++uiState.filterRequestId;
  if (uiState.filterRafId !== null) {
    window.cancelAnimationFrame(uiState.filterRafId);
    uiState.filterRafId = null;
  }

  // Serve directly from session cache when already rendered.
  const cachedFrames = uiState.previewCache.get(validFilter);
  if (cachedFrames) {
    uiState.filteredFrames = cachedFrames;
    renderCapturedFrames(cachedFrames);
    if (persist && uiState.sessionId) {
      await syncSessionUpdate({ selectedFilter: validFilter });
    }
    return;
  }

  await new Promise((resolve) => {
    uiState.filterRafId = window.requestAnimationFrame(() => {
      uiState.filterRafId = null;
      resolve();
    });
  });

  if (requestId !== uiState.filterRequestId) {
    return;
  }

  try {
    if (uiState.previewBaseFrames.length === 0) {
      uiState.previewBaseFrames = await buildPreviewBaseFrames(uiState.capturedFrames);
      if (requestId !== uiState.filterRequestId) {
        return;
      }
    }

    const processedFrames = await applyFilterToPreviewFrames(
      uiState.previewBaseFrames,
      uiState.capturedFrames,
      validFilter,
      { isCancelled: () => requestId !== uiState.filterRequestId }
    );

    if (requestId !== uiState.filterRequestId) {
      releaseFilteredFrames(processedFrames);
      return;
    }

    uiState.previewCache.set(validFilter, processedFrames);
    uiState.filteredFrames = processedFrames;
    renderCapturedFrames(processedFrames);

    if (persist && uiState.sessionId) {
      await syncSessionUpdate({ selectedFilter: validFilter });
    }
  } catch {
    if (requestId === uiState.filterRequestId) {
      showToast('Unable to apply that filter right now. Please try another.');
    }
  }
}

/**
 * Compose (if needed) and save the full-resolution Warm Retro photostrip across desktop & mobile.
 */
async function downloadComposedStrip() {
  if (isActiveSessionExpired()) {
    handleExpiredSession();
    return;
  }

  if (uiState.capturedFrames.length === 0) {
    showToast('Capture four photos first to download your photostrip.');
    return;
  }

  if (uiState.isDownloading) {
    return;
  }

  const downloadBtn = document.getElementById('btn-download');
  const originalText = downloadBtn?.textContent ?? 'Download';
  uiState.isDownloading = true;
  if (downloadBtn instanceof HTMLButtonElement) {
    downloadBtn.disabled = true;
  }

  try {
    let strip =
      uiState.composedStrip && uiState.composedStrip.filter === uiState.selectedFilter
        ? uiState.composedStrip
        : null;

    if (!strip) {
      if (downloadBtn instanceof HTMLButtonElement) {
        downloadBtn.textContent = 'Preparing Strip…';
      }
      strip = await prepareComposedStrip(uiState.selectedFilter);
    }

    if (!strip) {
      return;
    }

    const saveResult = await saveStripToDevice({
      blob: strip.blob,
      objectUrl: strip.objectUrl,
      fileName: strip.fileName,
    });

    if (saveResult.method === 'web-share') {
      hideDownloadFallback();
      showToast('Photostrip ready to save or share.');
    } else if (saveResult.method === 'share-cancelled') {
      // User dismissed share sheet; show subtle fallback so they can still save if desired.
      showDownloadFallback(strip, {
        showImage: true,
        canShare: saveResult.canShare,
        noteText: 'Tap Share / Save Image or press and hold the strip below to save.',
      });
    } else if (saveResult.method === 'anchor-download') {
      if (saveResult.showFallback) {
        showDownloadFallback(strip, {
          showImage: false,
          canShare: saveResult.canShare,
          noteText:
            'Download started. If your mobile browser did not save it, tap Share / Save or Open Strip Image:',
        });
      }
      showToast('Photostrip download started.');
    } else {
      showDownloadFallback(strip, {
        showImage: true,
        canShare: saveResult.canShare,
        noteText: 'Press and hold the strip image to Save to Photos, or tap Open Strip Image:',
      });
      showToast('Tap and hold the strip image or use Open Strip Image to save.');
    }
  } catch {
    showToast('Unable to save the photostrip right now. Please try again.');
  } finally {
    uiState.isDownloading = false;
    if (downloadBtn instanceof HTMLButtonElement) {
      downloadBtn.disabled = false;
      downloadBtn.textContent = originalText;
    }
  }
}

/**
 * Trigger Web Share directly from the fallback button inside a fresh user gesture.
 */
async function triggerFallbackShare() {
  const strip = uiState.composedStrip;
  if (!strip) {
    return;
  }
  const file = buildShareFile(strip.blob, strip.fileName);
  if (!canShareFile(file)) {
    showToast('Sharing is unavailable here — tap Open Strip Image or press and hold the image.');
    return;
  }
  try {
    await navigator.share({
      files: [file],
      title: 'SnapBooth Photostrip',
    });
  } catch (error) {
    if (error?.name !== 'AbortError') {
      showToast('Unable to open share sheet — tap Open Strip Image or press and hold to save.');
    }
  }
}

/**
 * Reset in-memory session state, delete stored session data, and reset filter selection.
 */
async function resetSession() {
  camera.stop();
  await deleteStoredSession();
  await applyFilterPreview('original', { persist: false });
}

/**
 * Restore an unexpired session from IndexedDB on startup, if one exists.
 */
async function restoreStoredSession() {
  try {
    const stored = await getActiveSession();
    if (!stored) {
      return;
    }

    // Do not interrupt if the visitor already started using the booth while IDB opened.
    if (uiState.activeScreen !== 'landing' || uiState.capturedFrames.length > 0) {
      return;
    }

    const hydratedFrames = hydrateCapturedFrames(stored.frames);
    uiState.sessionId = stored.sessionId;
    uiState.sessionExpiresAt = stored.expiresAt;
    uiState.capturedFrames = hydratedFrames;
    uiState.previewBaseFrames = await buildPreviewBaseFrames(hydratedFrames);
    updateCaptureProgress(hydratedFrames.length);

    await applyFilterPreview(stored.selectedFilter, { persist: false });
    navigateTo(stored.screenState);
    showToast('Previous session restored (auto-expires after 24 hours).');
  } catch {
    // Unavailable/blocked IndexedDB degrades silently to the normal landing screen.
  }
}

/**
 * Wire UI event handlers for all four screens and camera actions.
 */
function bindUiEvents() {
  const navTargets = document.querySelectorAll('[data-nav-target]');
  for (const trigger of navTargets) {
    trigger.addEventListener('click', () => {
      const target = trigger.getAttribute('data-nav-target');
      if (target) {
        navigateTo(target);
      }
    });
  }

  document.getElementById('btn-start-booth')?.addEventListener('click', () => {
    void deleteStoredSession();
    navigateTo('camera');
  });

  document.getElementById('btn-cancel-camera')?.addEventListener('click', () => {
    camera.stop();
    clearCapturedSession();
    navigateTo('landing');
  });

  document.getElementById('btn-retry-camera')?.addEventListener('click', () => {
    camera.stop();
    void enterCameraScreen();
  });

  document.getElementById('btn-capture')?.addEventListener('click', () => {
    void startCaptureSequence();
  });

  document.getElementById('filter-pills')?.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) {
      return;
    }
    const button = target.closest('[data-filter-option]');
    if (!button) {
      return;
    }
    const filterId = button.getAttribute('data-filter-option');
    if (filterId) {
      void applyFilterPreview(filterId);
    }
  });

  document.getElementById('btn-retake')?.addEventListener('click', () => {
    void (async () => {
      await deleteStoredSession();
      navigateTo('camera');
    })();
  });

  document.getElementById('btn-continue-result')?.addEventListener('click', () => {
    navigateTo('result');
  });

  document.getElementById('btn-download')?.addEventListener('click', () => {
    void downloadComposedStrip();
  });

  document.getElementById('btn-share-fallback')?.addEventListener('click', () => {
    void triggerFallbackShare();
  });

  document.getElementById('btn-new-session')?.addEventListener('click', () => {
    void (async () => {
      await resetSession();
      navigateTo('landing');
    })();
  });

  document.getElementById('btn-delete-photos')?.addEventListener('click', () => {
    void (async () => {
      await resetSession();
      navigateTo('landing');
      showToast('All stored photos deleted.');
    })();
  });
}

/**
 * Initialize SnapBooth UI, lifecycle cleanup, and local session recovery.
 */
function initApp() {
  registerUnloadCleanup(() => {
    camera.stop();
    clearUiTimers();
    clearCapturedSession();
  });

  bindUiEvents();
  clearCapturedSession();
  void applyFilterPreview('original', { persist: false });
  navigateTo('landing');
  void restoreStoredSession();
}

document.addEventListener('DOMContentLoaded', initApp);
