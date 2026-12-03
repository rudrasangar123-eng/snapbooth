/**
 * Photo processing module.
 * Applies fast, non-destructive Canvas API filters in browser memory using downscaled
 * preview buffers for instant mobile switching while preserving full-resolution originals
 * for final photostrip composition.
 */

import { nextAnimationFrame, revokeObjectUrlSafe } from './utils.js';

/** @type {ReadonlyArray<{ id: string, label: string }>} */
export const FILTER_OPTIONS = Object.freeze([
  Object.freeze({ id: 'original', label: 'Original' }),
  Object.freeze({ id: 'vintage-film', label: 'Vintage Film' }),
  Object.freeze({ id: 'classic-bw', label: 'Classic B&W' }),
  Object.freeze({ id: 'portra', label: 'Portra' }),
  Object.freeze({ id: 'disposable-camera', label: 'Disposable Camera' }),
  Object.freeze({ id: 'soft-dream', label: 'Soft Dream' }),
]);

/** @type {readonly string[]} */
export const SUPPORTED_FILTERS = Object.freeze(FILTER_OPTIONS.map((option) => option.id));

const PREVIEW_MAX_WIDTH = 480;

/**
 * Precomputed 256-entry tonal S-curve lookup table for Classic B&W to avoid per-pixel Math.sin().
 */
const CLASSIC_BW_LUT = (() => {
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v += 1) {
    const norm = v / 255;
    const curved = norm + 0.08 * Math.sin(norm * Math.PI * 2 - Math.PI) * -1;
    const mapped = curved * 255 * 1.04 - 4;
    lut[v] = mapped <= 0 ? 0 : mapped >= 255 ? 255 : mapped | 0;
  }
  return lut;
})();

/**
 * Look up the display label for a validated filter identifier.
 * @param {string} filterId
 * @returns {string}
 */
export function getFilterLabel(filterId) {
  const match = FILTER_OPTIONS.find((option) => option.id === filterId);
  return match ? match.label : 'Original';
}

/**
 * Clamp a numeric channel value into the 8-bit [0, 255] range.
 * @param {number} value
 * @returns {number}
 */
function clampByte(value) {
  if (value <= 0) {
    return 0;
  }
  if (value >= 255) {
    return 255;
  }
  return value | 0;
}

/**
 * Fast deterministic pseudo-random value in [-1, 1] per pixel index for subtle film grain.
 * @param {number} index
 * @param {number} seed
 * @returns {number}
 */
function deterministicGrain(index, seed) {
  let x = (index + 1) * 374761393 + seed * 668265263;
  x = (x ^ (x >>> 13)) * 1274126177;
  x = x ^ (x >>> 16);
  return (x & 0xffff) / 32767.5 - 1;
}

function applyVintageFilmLoop(data) {
  for (let i = 0, p = 0; i < data.length; i += 4, p += 1) {
    let r = (data[i] - 128) * 0.90 + 132;
    let g = (data[i + 1] - 128) * 0.90 + 131;
    let b = (data[i + 2] - 128) * 0.90 + 127;

    const midLum = 0.299 * r + 0.587 * g + 0.114 * b;
    r = midLum + (r - midLum) * 0.82;
    g = midLum + (g - midLum) * 0.82;
    b = midLum + (b - midLum) * 0.82;

    const hw = midLum > 90 ? (midLum - 90) / 165 : 0;
    const grain = deterministicGrain(p, 17) * 6.5;

    data[i] = clampByte(r + 10 * hw + 4 + grain);
    data[i + 1] = clampByte(g + 5 * hw + 2 + grain);
    data[i + 2] = clampByte(b - 9 * hw + grain);
  }
}

function applyClassicBwLoop(data) {
  for (let i = 0, p = 0; i < data.length; i += 4, p += 1) {
    const base = (0.32 * data[i] + 0.57 * data[i + 1] + 0.11 * data[i + 2]) | 0;
    const gray = clampByte(CLASSIC_BW_LUT[base] + deterministicGrain(p, 29) * 2.5);
    data[i] = gray;
    data[i + 1] = gray;
    data[i + 2] = gray;
  }
}

function applyPortraLoop(data) {
  for (let i = 0; i < data.length; i += 4) {
    let r = (data[i] - 128) * 0.93 + 131;
    let g = (data[i + 1] - 128) * 0.93 + 129;
    let b = (data[i + 2] - 128) * 0.93 + 126;

    const midLum = 0.299 * r + 0.587 * g + 0.114 * b;
    r = midLum + (r - midLum) * 0.93 + 6;
    g = midLum + (g - midLum) * 0.93 + 2.5;
    b = midLum + (b - midLum) * 0.93 - 5;

    data[i] = clampByte(r);
    data[i + 1] = clampByte(g);
    data[i + 2] = clampByte(b);
  }
}

function applyDisposableCameraLoop(data, width, height) {
  const halfW = width * 0.5 || 1;
  const halfH = height * 0.5 || 1;
  const invHalfW = 1 / halfW;
  const invHalfH = 1 / halfH;

  let i = 0;
  let p = 0;
  for (let y = 0; y < height; y += 1) {
    const dy = (y - halfH) * invHalfH;
    const dySq = dy * dy;
    for (let x = 0; x < width; x += 1) {
      const dx = (x - halfW) * invHalfW;
      const distSq = dx * dx + dySq;
      const flashFactor = 1.09 - 0.16 * (distSq > 1.4 ? 1.4 : distSq);

      let r = (data[i] - 128) * 1.06 + 130;
      let g = (data[i + 1] - 128) * 1.06 + 129;
      let b = (data[i + 2] - 128) * 1.06 + 126;

      const midLum = 0.299 * r + 0.587 * g + 0.114 * b;
      r = (midLum + (r - midLum) * 1.04) * flashFactor + 5;
      g = (midLum + (g - midLum) * 1.04) * flashFactor + 4;
      b = (midLum + (b - midLum) * 1.04) * flashFactor - 2;

      const grain = deterministicGrain(p, 43) * 8.5;
      data[i] = clampByte(r + grain);
      data[i + 1] = clampByte(g + grain);
      data[i + 2] = clampByte(b + grain);

      i += 4;
      p += 1;
    }
  }
}

function applySoftDreamLoop(data) {
  for (let i = 0; i < data.length; i += 4) {
    const rawR = data[i];
    const rawG = data[i + 1];
    const rawB = data[i + 2];
    const lum = 0.299 * rawR + 0.587 * rawG + 0.114 * rawB;

    let r = (rawR - 128) * 0.85 + 136;
    let g = (rawG - 128) * 0.85 + 135;
    let b = (rawB - 128) * 0.85 + 135;

    const midLum = 0.299 * r + 0.587 * g + 0.114 * b;
    r = midLum + (r - midLum) * 0.84;
    g = midLum + (g - midLum) * 0.84;
    b = midLum + (b - midLum) * 0.84;

    const airyGlow = lum > 70 ? (lum - 70) / 185 : 0;
    data[i] = clampByte(r + 7 + 5 * airyGlow);
    data[i + 1] = clampByte(g + 4 + 4 * airyGlow);
    data[i + 2] = clampByte(b + 5 + 6 * airyGlow);
  }
}

/**
 * Apply a balanced photographic filter directly to RGBA ImageData pixels.
 * Dispatches once per image into tight specialized loops for fast mobile execution.
 * @param {{ data: Uint8ClampedArray, width: number, height: number }} imageData
 * @param {string} filterId
 */
export function applyPixelFilter(imageData, filterId) {
  if (!imageData || !imageData.data || filterId === 'original') {
    return;
  }

  switch (filterId) {
    case 'vintage-film':
      applyVintageFilmLoop(imageData.data);
      break;
    case 'classic-bw':
      applyClassicBwLoop(imageData.data);
      break;
    case 'portra':
      applyPortraLoop(imageData.data);
      break;
    case 'disposable-camera':
      applyDisposableCameraLoop(imageData.data, imageData.width, imageData.height);
      break;
    case 'soft-dream':
      applySoftDreamLoop(imageData.data);
      break;
    default:
      break;
  }
}

/**
 * Encode an HTMLCanvasElement into a Blob asynchronously with PNG fallback.
 * @param {HTMLCanvasElement} canvas
 * @param {string} mimeType
 * @param {number} quality
 * @returns {Promise<Blob>}
 */
function canvasToBlob(canvas, mimeType, quality) {
  return new Promise((resolve, reject) => {
    if (typeof canvas.toBlob !== 'function') {
      reject(new Error('Canvas Blob export is unavailable in this browser.'));
      return;
    }
    canvas.toBlob(
      (blob) => {
        if (blob) {
          resolve(blob);
          return;
        }
        canvas.toBlob((fallbackBlob) => {
          if (fallbackBlob) {
            resolve(fallbackBlob);
          } else {
            reject(new Error('Failed to encode captured frame.'));
          }
        }, 'image/png');
      },
      mimeType,
      quality
    );
  });
}

/**
 * Decode an image Blob into a drawable CanvasImageSource and a cleanup callback.
 * Uses createImageBitmap when available with an HTMLImageElement fallback.
 * @param {Blob} blob
 * @returns {Promise<{ source: CanvasImageSource, width: number, height: number, release: () => void }>}
 */
async function decodeBlobForCanvas(blob) {
  if (typeof globalThis.createImageBitmap === 'function') {
    const bitmap = await globalThis.createImageBitmap(blob);
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      release: () => {
        if (typeof bitmap.close === 'function') {
          bitmap.close();
        }
      },
    };
  }

  const tempUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise((resolve, reject) => {
      const imageEl = new Image();
      imageEl.onload = () => resolve(imageEl);
      imageEl.onerror = () => reject(new Error('Unable to decode captured image blob.'));
      imageEl.src = tempUrl;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      release: () => revokeObjectUrlSafe(tempUrl),
    };
  } catch (error) {
    revokeObjectUrlSafe(tempUrl);
    throw error;
  }
}

/**
 * Capture a single frame from a live <video> element into an in-memory Blob and Object URL.
 * Mirrors horizontally by default to match the front-facing viewfinder preview.
 * @param {HTMLVideoElement} videoEl
 * @param {{ maxWidth?: number, mimeType?: string, quality?: number, mirror?: boolean }} [options]
 * @returns {Promise<{ blob: Blob, objectUrl: string, width: number, height: number, capturedAt: number }>}
 */
export async function captureVideoFrame(videoEl, options = {}) {
  if (!videoEl || !videoEl.videoWidth || !videoEl.videoHeight) {
    throw new Error('Camera video stream has no active frame yet.');
  }

  const maxWidth = options.maxWidth ?? 1280;
  const mimeType = options.mimeType ?? 'image/jpeg';
  const quality = options.quality ?? 0.92;
  const mirror = options.mirror ?? true;

  const sourceWidth = videoEl.videoWidth;
  const sourceHeight = videoEl.videoHeight;
  const scale = sourceWidth > maxWidth ? maxWidth / sourceWidth : 1;
  const targetWidth = Math.max(1, Math.round(sourceWidth * scale));
  const targetHeight = Math.max(1, Math.round(sourceHeight * scale));

  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight;

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    canvas.width = 0;
    canvas.height = 0;
    throw new Error('Unable to acquire 2D Canvas context for capture.');
  }

  try {
    ctx.save();
    if (mirror) {
      ctx.translate(targetWidth, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(videoEl, 0, 0, targetWidth, targetHeight);
    ctx.restore();

    const blob = await canvasToBlob(canvas, mimeType, quality);
    const objectUrl = URL.createObjectURL(blob);

    return {
      blob,
      objectUrl,
      width: targetWidth,
      height: targetHeight,
      capturedAt: Date.now(),
    };
  } finally {
    ctx.clearRect(0, 0, targetWidth, targetHeight);
    canvas.width = 0;
    canvas.height = 0;
  }
}

/**
 * Build downscaled ImageData buffers once per session for fast mobile filter previews,
 * leaving the original full-resolution Blobs completely untouched.
 * @param {Array<{ blob: Blob, width: number, height: number, capturedAt: number }>} originalFrames
 * @param {{ maxWidth?: number }} [options]
 * @returns {Promise<Array<{ width: number, height: number, data: Uint8ClampedArray, capturedAt: number }>>}
 */
export async function buildPreviewBaseFrames(originalFrames, options = {}) {
  if (!Array.isArray(originalFrames) || originalFrames.length === 0) {
    return [];
  }

  const maxWidth = options.maxWidth ?? PREVIEW_MAX_WIDTH;
  const previewBases = [];

  for (const frame of originalFrames) {
    const decoded = await decodeBlobForCanvas(frame.blob);
    const srcW = frame.width || decoded.width;
    const srcH = frame.height || decoded.height;
    const scale = srcW > maxWidth ? maxWidth / srcW : 1;
    const width = Math.max(1, Math.round(srcW * scale));
    const height = Math.max(1, Math.round(srcH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    if (!ctx) {
      decoded.release();
      canvas.width = 0;
      canvas.height = 0;
      throw new Error('Unable to acquire 2D Canvas context for preview scaling.');
    }

    try {
      ctx.drawImage(decoded.source, 0, 0, width, height);
      const imageData = ctx.getImageData(0, 0, width, height);
      previewBases.push({
        width,
        height,
        data: new Uint8ClampedArray(imageData.data),
        capturedAt: frame.capturedAt,
      });
    } finally {
      decoded.release();
      ctx.clearRect(0, 0, width, height);
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  return previewBases;
}

/**
 * Render filtered preview frames from pre-decoded downscaled buffers, yielding between frames
 * via requestAnimationFrame so rapid filter switching never freezes the mobile UI.
 * @param {Array<{ width: number, height: number, data: Uint8ClampedArray, capturedAt: number }>} previewBaseFrames
 * @param {Array<{ blob: Blob, objectUrl: string, width: number, height: number, capturedAt: number }>} originalFrames
 * @param {string} filterId
 * @param {{ isCancelled?: () => boolean }} [options]
 * @returns {Promise<Array<{ blob: Blob, objectUrl: string, width: number, height: number, capturedAt: number, filter: string, isOriginalAlias: boolean }>>}
 */
export async function applyFilterToPreviewFrames(previewBaseFrames, originalFrames, filterId, options = {}) {
  const safeFilter = SUPPORTED_FILTERS.includes(filterId) ? filterId : 'original';

  if (safeFilter === 'original') {
    return originalFrames.map((frame) => ({
      ...frame,
      filter: 'original',
      isOriginalAlias: true,
    }));
  }

  if (!Array.isArray(previewBaseFrames) || previewBaseFrames.length === 0) {
    return applyFilterToFrames(originalFrames, safeFilter, options);
  }

  const results = [];
  const canvas = document.createElement('canvas');

  try {
    for (let index = 0; index < previewBaseFrames.length; index += 1) {
      if (options.isCancelled?.()) {
        releaseFilteredFrames(results);
        return [];
      }

      const base = previewBaseFrames[index];
      canvas.width = base.width;
      canvas.height = base.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('Unable to acquire 2D Canvas context for preview filter.');
      }

      const workingPixels = new Uint8ClampedArray(base.data);
      const imageData =
        typeof ImageData === 'function'
          ? new ImageData(workingPixels, base.width, base.height)
          : { data: workingPixels, width: base.width, height: base.height };

      applyPixelFilter(imageData, safeFilter);
      ctx.putImageData(imageData, 0, 0);

      const blob = await canvasToBlob(canvas, 'image/jpeg', 0.88);
      if (options.isCancelled?.()) {
        releaseFilteredFrames(results);
        return [];
      }

      const objectUrl = URL.createObjectURL(blob);
      results.push({
        blob,
        objectUrl,
        width: base.width,
        height: base.height,
        capturedAt: base.capturedAt,
        filter: safeFilter,
        isOriginalAlias: false,
      });

      if (index < previewBaseFrames.length - 1) {
        await nextAnimationFrame();
      }
    }

    return results;
  } catch (error) {
    releaseFilteredFrames(results);
    throw error;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/**
 * Render a non-destructive full-resolution filtered copy of a single preserved original frame.
 * Returns the original frame untouched when filterId is 'original'.
 * @param {{ blob: Blob, objectUrl: string, width: number, height: number, capturedAt: number }} originalFrame
 * @param {string} filterId
 * @param {{ mimeType?: string, quality?: number }} [options]
 * @returns {Promise<{ blob: Blob, objectUrl: string, width: number, height: number, capturedAt: number, filter: string, isOriginalAlias: boolean }>}
 */
export async function applyFilterToFrame(originalFrame, filterId, options = {}) {
  const safeFilter = SUPPORTED_FILTERS.includes(filterId) ? filterId : 'original';

  if (safeFilter === 'original') {
    return {
      ...originalFrame,
      filter: 'original',
      isOriginalAlias: true,
    };
  }

  const mimeType = options.mimeType ?? 'image/jpeg';
  const quality = options.quality ?? 0.92;
  const decoded = await decodeBlobForCanvas(originalFrame.blob);

  const width = originalFrame.width || decoded.width;
  const height = originalFrame.height || decoded.height;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;

  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    decoded.release();
    canvas.width = 0;
    canvas.height = 0;
    throw new Error('Unable to acquire 2D Canvas context for filter processing.');
  }

  try {
    ctx.drawImage(decoded.source, 0, 0, width, height);
    const imageData = ctx.getImageData(0, 0, width, height);
    applyPixelFilter(imageData, safeFilter);
    ctx.putImageData(imageData, 0, 0);

    const blob = await canvasToBlob(canvas, mimeType, quality);
    const objectUrl = URL.createObjectURL(blob);

    return {
      blob,
      objectUrl,
      width,
      height,
      capturedAt: originalFrame.capturedAt,
      filter: safeFilter,
      isOriginalAlias: false,
    };
  } finally {
    decoded.release();
    ctx.clearRect(0, 0, width, height);
    canvas.width = 0;
    canvas.height = 0;
  }
}

/**
 * Apply the selected filter consistently across all preserved full-resolution original frames.
 * Processes sequentially and yields cleanly to minimize mobile Canvas memory spikes and UI jank.
 * @param {Array<{ blob: Blob, objectUrl: string, width: number, height: number, capturedAt: number }>} originalFrames
 * @param {string} filterId
 * @param {{ isCancelled?: () => boolean }} [options]
 * @returns {Promise<Array<{ blob: Blob, objectUrl: string, width: number, height: number, capturedAt: number, filter: string, isOriginalAlias: boolean }>>}
 */
export async function applyFilterToFrames(originalFrames, filterId, options = {}) {
  if (!Array.isArray(originalFrames) || originalFrames.length === 0) {
    return [];
  }

  const results = [];
  try {
    for (let i = 0; i < originalFrames.length; i += 1) {
      if (options.isCancelled?.()) {
        releaseFilteredFrames(results);
        return [];
      }
      const processed = await applyFilterToFrame(originalFrames[i], filterId);
      results.push(processed);
      if (i < originalFrames.length - 1 && filterId !== 'original') {
        await nextAnimationFrame();
      }
    }
    return results;
  } catch (error) {
    releaseFilteredFrames(results);
    throw error;
  }
}

/**
 * Revoke temporary Object URLs created for filtered copies without revoking preserved original URLs.
 * @param {Array<{ objectUrl?: string, isOriginalAlias?: boolean }>} frames
 * @returns {Array<never>}
 */
export function releaseFilteredFrames(frames) {
  if (Array.isArray(frames)) {
    for (const frame of frames) {
      if (frame && !frame.isOriginalAlias) {
        revokeObjectUrlSafe(frame.objectUrl);
      }
    }
  }
  return [];
}

/**
 * Hydrate stored frame records (from IndexedDB Blobs) with fresh in-memory Object URLs.
 * @param {Array<{ blob: Blob, width: number, height: number, capturedAt: number }>} storedFrames
 * @returns {Array<{ blob: Blob, objectUrl: string, width: number, height: number, capturedAt: number }>}
 */
export function hydrateCapturedFrames(storedFrames) {
  if (!Array.isArray(storedFrames)) {
    return [];
  }
  return storedFrames.map((frame) => ({
    blob: frame.blob,
    objectUrl: URL.createObjectURL(frame.blob),
    width: frame.width,
    height: frame.height,
    capturedAt: frame.capturedAt,
  }));
}

/**
 * Revoke all temporary Object URLs held by original captured frames and return an empty list.
 * @param {Array<{ objectUrl?: string }>} frames
 * @returns {Array<never>}
 */
export function releaseCapturedFrames(frames) {
  if (Array.isArray(frames)) {
    for (const frame of frames) {
      revokeObjectUrlSafe(frame?.objectUrl);
    }
  }
  return [];
}

/**
 * Draw an image source centered/cropped ("cover" fit) into a target rectangle on Canvas.
 * @param {CanvasRenderingContext2D} ctx
 * @param {CanvasImageSource} source
 * @param {number} srcWidth
 * @param {number} srcHeight
 * @param {number} dx
 * @param {number} dy
 * @param {number} dWidth
 * @param {number} dHeight
 */
function drawCoverImage(ctx, source, srcWidth, srcHeight, dx, dy, dWidth, dHeight) {
  const srcRatio = srcWidth / srcHeight;
  const dstRatio = dWidth / dHeight;

  let sx = 0;
  let sy = 0;
  let sWidth = srcWidth;
  let sHeight = srcHeight;

  if (srcRatio > dstRatio) {
    sWidth = srcHeight * dstRatio;
    sx = (srcWidth - sWidth) * 0.5;
  } else if (srcRatio < dstRatio) {
    sHeight = srcWidth / dstRatio;
    sy = (srcHeight - sHeight) * 0.5;
  }

  ctx.drawImage(source, sx, sy, sWidth, sHeight, dx, dy, dWidth, dHeight);
}

/**
 * Compose a high-resolution Warm Retro 4-frame photobooth strip using the selected filter
 * applied to the preserved full-resolution original photographs.
 * @param {Array<{ blob: Blob, objectUrl: string, width: number, height: number, capturedAt: number }>} originalFrames
 * @param {{ filter?: string, mimeType?: string, quality?: number }} [options]
 * @returns {Promise<{ blob: Blob, objectUrl: string, width: number, height: number, filter: string }>}
 */
export async function composePhotoboothStrip(originalFrames, options = {}) {
  if (!Array.isArray(originalFrames) || originalFrames.length === 0) {
    throw new Error('No captured photographs available to compose a photostrip.');
  }

  const safeFilter = SUPPORTED_FILTERS.includes(options.filter ?? '')
    ? String(options.filter)
    : 'original';
  const mimeType = options.mimeType ?? 'image/png';
  const quality = options.quality ?? 0.94;

  const stripWidth = 800;
  const paddingX = 40;
  const paddingTop = 40;
  const frameWidth = stripWidth - paddingX * 2;
  const frameHeight = Math.round((frameWidth * 3) / 4);
  const frameGap = 24;
  const footerHeight = 136;
  const frameCount = Math.min(4, originalFrames.length);
  const stripHeight =
    paddingTop + frameCount * frameHeight + Math.max(0, frameCount - 1) * frameGap + footerHeight;

  const stripCanvas = document.createElement('canvas');
  stripCanvas.width = stripWidth;
  stripCanvas.height = stripHeight;

  const stripCtx = stripCanvas.getContext('2d');
  if (!stripCtx) {
    stripCanvas.width = 0;
    stripCanvas.height = 0;
    throw new Error('Unable to acquire 2D Canvas context for photostrip composition.');
  }

  const filteredFrames = await applyFilterToFrames(originalFrames.slice(0, frameCount), safeFilter);

  try {
    // Warm matte paper background (#FFFCF6) and border (#D4C6B0)
    stripCtx.fillStyle = '#FFFCF6';
    stripCtx.fillRect(0, 0, stripWidth, stripHeight);

    stripCtx.strokeStyle = '#D4C6B0';
    stripCtx.lineWidth = 2;
    stripCtx.strokeRect(1, 1, stripWidth - 2, stripHeight - 2);

    for (let i = 0; i < filteredFrames.length; i += 1) {
      const y = paddingTop + i * (frameHeight + frameGap);
      const decoded = await decodeBlobForCanvas(filteredFrames[i].blob);
      try {
        drawCoverImage(
          stripCtx,
          decoded.source,
          decoded.width,
          decoded.height,
          paddingX,
          y,
          frameWidth,
          frameHeight
        );
      } finally {
        decoded.release();
      }

      stripCtx.strokeStyle = 'rgba(48, 37, 31, 0.16)';
      stripCtx.lineWidth = 1.5;
      stripCtx.strokeRect(paddingX, y, frameWidth, frameHeight);
    }

    // Hairline divider and SnapBooth stamp footer
    const dividerY = stripHeight - footerHeight + 26;
    stripCtx.strokeStyle = '#DED2BE';
    stripCtx.lineWidth = 1.5;
    stripCtx.beginPath();
    stripCtx.moveTo(paddingX, dividerY);
    stripCtx.lineTo(stripWidth - paddingX, dividerY);
    stripCtx.stroke();

    stripCtx.fillStyle = '#30251F';
    stripCtx.textAlign = 'center';
    stripCtx.font = 'bold 34px Georgia, "Palatino Linotype", serif';
    stripCtx.fillText('SnapBooth', stripWidth * 0.5, dividerY + 48);

    stripCtx.fillStyle = '#6B5A50';
    stripCtx.font = '16px ui-monospace, "Cascadia Mono", Consolas, monospace';
    stripCtx.fillText(
      `${getFilterLabel(safeFilter).toUpperCase()}  \u00B7  ${frameCount} FRAMES`,
      stripWidth * 0.5,
      dividerY + 82
    );

    const blob = await canvasToBlob(stripCanvas, mimeType, quality);
    const objectUrl = URL.createObjectURL(blob);

    return {
      blob,
      objectUrl,
      width: stripWidth,
      height: stripHeight,
      filter: safeFilter,
    };
  } finally {
    releaseFilteredFrames(filteredFrames);
    stripCtx.clearRect(0, 0, stripWidth, stripHeight);
    stripCanvas.width = 0;
    stripCanvas.height = 0;
  }
}
