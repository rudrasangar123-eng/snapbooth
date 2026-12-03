/**
 * Local storage module (Phase 4: IndexedDB Temporary Photo Storage).
 * Stores original unfiltered photographs as Blobs and session metadata strictly on
 * the visitor's device with a hard 24-hour expiration policy. Never uses localStorage.
 */

import { SUPPORTED_FILTERS } from './processor.js';
import { validateAllowlist } from './utils.js';

export const DB_NAME = 'snapbooth_local_db';
export const DB_VERSION = 1;
export const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

export const STORE_SESSIONS = 'sessions';
export const STORE_PHOTOS = 'photos';
const VALID_SCREEN_STATES = Object.freeze(['preview', 'result']);

/**
 * Check whether IndexedDB is available in the current environment.
 * @param {typeof globalThis} [env]
 * @returns {boolean}
 */
export function isIndexedDBSupported(env = globalThis) {
  return Boolean(env?.indexedDB && typeof env.indexedDB.open === 'function');
}

/**
 * Translate IndexedDB failures into safe, user-friendly status details.
 * @param {unknown} error
 * @returns {{ code: string, message: string }}
 */
export function classifyStorageError(error) {
  const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : 'UnknownError';

  switch (name) {
    case 'StorageUnavailableError':
      return {
        code: 'storage-unavailable',
        message: 'Temporary local storage is unavailable in this browser. Photos remain in memory for this tab only.',
      };
    case 'QuotaExceededError':
    case 'NS_ERROR_DOM_QUOTA_REACHED':
      return {
        code: 'quota-exceeded',
        message: 'Device storage is full. Photos remain in memory for this session without saving locally.',
      };
    case 'SecurityError':
    case 'InvalidStateError':
      return {
        code: 'storage-blocked',
        message: 'Local browser storage is blocked by privacy settings. Photos remain in memory for this tab only.',
      };
    default:
      return {
        code: 'storage-error',
        message: 'Could not access local browser storage. Photos remain in memory for this tab only.',
      };
  }
}

/**
 * Determine whether a stored session or photo record has expired (24 hours).
 * @param {{ createdAt?: number, expiresAt?: number } | null | undefined} record
 * @param {number} [now]
 * @returns {boolean}
 */
export function isRecordExpired(record, now = Date.now()) {
  if (!record || typeof record !== 'object') {
    return true;
  }
  const { createdAt, expiresAt } = record;
  if (!Number.isFinite(createdAt) || !Number.isFinite(expiresAt)) {
    return true;
  }
  if (now >= expiresAt) {
    return true;
  }
  if (now - createdAt >= SESSION_TTL_MS) {
    return true;
  }
  return false;
}

/**
 * Generate a unique local session identifier without storing any user/device PII.
 * @returns {string}
 */
function generateSessionId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `sb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Run a sequence of IDB requests synchronously within onsuccess callbacks so the
 * transaction never auto-commits between async microtasks across browsers.
 * @param {IDBTransaction} tx
 * @param {(done: (value: unknown) => void, fail: (err: unknown) => void) => void} runner
 * @returns {Promise<any>}
 */
function runTransaction(tx, runner) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let txCompleted = false;
    let hasResult = false;
    let resultValue;

    function maybeResolve() {
      if (!settled && txCompleted && hasResult) {
        settled = true;
        resolve(resultValue);
      }
    }

    function fail(err) {
      if (!settled) {
        settled = true;
        reject(err instanceof Error ? err : new Error('IndexedDB transaction failed.'));
      }
    }

    tx.oncomplete = () => {
      txCompleted = true;
      maybeResolve();
    };
    tx.onabort = () => fail(tx.error ?? new Error('IndexedDB transaction aborted.'));
    tx.onerror = () => fail(tx.error ?? new Error('IndexedDB transaction failed.'));

    try {
      runner(
        (value) => {
          resultValue = value;
          hasResult = true;
          maybeResolve();
        },
        fail
      );
    } catch (err) {
      fail(err);
    }
  });
}

/**
 * Purge expired sessions and expired/orphaned photos using direct IDB request callbacks.
 * @param {IDBObjectStore} sessionStore
 * @param {IDBObjectStore} photoStore
 * @param {number} now
 * @param {(info: { purgedSessions: number, validSessions: Array<any> }) => void} onDone
 * @param {(err: unknown) => void} onError
 */
function purgeExpiredWithCallbacks(sessionStore, photoStore, now, onDone, onError) {
  const sessionsReq = sessionStore.getAll();
  sessionsReq.onerror = () => onError(sessionsReq.error);
  sessionsReq.onsuccess = () => {
    const sessions = Array.isArray(sessionsReq.result) ? sessionsReq.result : [];
    const validSessions = [];
    const validSessionIds = new Set();
    let purgedSessions = 0;

    for (const session of sessions) {
      if (isRecordExpired(session, now)) {
        sessionStore.delete(session.sessionId);
        purgedSessions += 1;
      } else {
        validSessions.push(session);
        validSessionIds.add(session.sessionId);
      }
    }

    const photosReq = photoStore.getAll();
    photosReq.onerror = () => onError(photosReq.error);
    photosReq.onsuccess = () => {
      const photos = Array.isArray(photosReq.result) ? photosReq.result : [];
      for (const photo of photos) {
        if (isRecordExpired(photo, now) || !validSessionIds.has(photo.sessionId)) {
          photoStore.delete(photo.photoId);
        }
      }
      onDone({ purgedSessions, validSessions });
    };
  };
}

/**
 * Create a StorageController bound to an environment (injectable for testing).
 * @param {{ env?: typeof globalThis, now?: () => number }} [options]
 */
export function createStorageController(options = {}) {
  const env = options.env ?? globalThis;
  const nowFn = options.now ?? (() => Date.now());

  /** @type {Promise<IDBDatabase> | null} */
  let dbPromise = null;

  /**
   * Open (and initialize schema if needed) the SnapBooth IndexedDB database.
   * @returns {Promise<IDBDatabase>}
   */
  function openDatabase() {
    if (!isIndexedDBSupported(env)) {
      const err = new Error('IndexedDB is not supported or is disabled.');
      err.name = 'StorageUnavailableError';
      return Promise.reject(err);
    }

    if (dbPromise) {
      return dbPromise;
    }

    dbPromise = new Promise((resolve, reject) => {
      let request;
      try {
        request = env.indexedDB.open(DB_NAME, DB_VERSION);
      } catch (openErr) {
        dbPromise = null;
        reject(openErr);
        return;
      }

      request.onupgradeneeded = () => {
        const db = request.result;

        if (!db.objectStoreNames.contains(STORE_SESSIONS)) {
          const sessionStore = db.createObjectStore(STORE_SESSIONS, { keyPath: 'sessionId' });
          sessionStore.createIndex('expiresAt', 'expiresAt', { unique: false });
        }

        if (!db.objectStoreNames.contains(STORE_PHOTOS)) {
          const photoStore = db.createObjectStore(STORE_PHOTOS, { keyPath: 'photoId' });
          photoStore.createIndex('sessionId', 'sessionId', { unique: false });
          photoStore.createIndex('expiresAt', 'expiresAt', { unique: false });
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        db.onclose = () => {
          dbPromise = null;
        };
        resolve(db);
      };

      request.onerror = () => {
        dbPromise = null;
        reject(request.error ?? new Error('Unable to open IndexedDB database.'));
      };

      request.onblocked = () => {
        dbPromise = null;
        const err = new Error('IndexedDB upgrade was blocked by another open tab.');
        err.name = 'InvalidStateError';
        reject(err);
      };
    });

    return dbPromise;
  }

  /**
   * Purge all expired records older than SESSION_TTL_MS.
   * @returns {Promise<number>} Number of expired sessions purged.
   */
  async function purgeExpiredSessions() {
    const db = await openDatabase();
    const tx = db.transaction([STORE_SESSIONS, STORE_PHOTOS], 'readwrite');
    const sessionStore = tx.objectStore(STORE_SESSIONS);
    const photoStore = tx.objectStore(STORE_PHOTOS);

    return runTransaction(tx, (done, fail) => {
      purgeExpiredWithCallbacks(
        sessionStore,
        photoStore,
        nowFn(),
        ({ purgedSessions }) => done(purgedSessions),
        fail
      );
    });
  }

  /**
   * Save a newly captured 4-photo session in IndexedDB, replacing any previous session
   * so duplicate sessions do not accumulate.
   * @param {{
   *   frames: Array<{ blob: Blob, width: number, height: number, capturedAt: number }>,
   *   selectedFilter?: string,
   *   screenState?: 'preview' | 'result',
   * }} payload
   * @returns {Promise<{ sessionId: string, createdAt: number, expiresAt: number, selectedFilter: string, screenState: string }>}
   */
  async function saveSession(payload) {
    const frames = payload?.frames;
    if (!Array.isArray(frames) || frames.length === 0) {
      throw new Error('Cannot save an empty session.');
    }

    const selectedFilter = validateAllowlist(payload.selectedFilter, SUPPORTED_FILTERS) ?? 'original';
    const screenState = validateAllowlist(payload.screenState, VALID_SCREEN_STATES) ?? 'preview';
    const createdAt = nowFn();
    const expiresAt = createdAt + SESSION_TTL_MS;
    const sessionId = generateSessionId();

    const db = await openDatabase();
    const tx = db.transaction([STORE_SESSIONS, STORE_PHOTOS], 'readwrite');
    const sessionStore = tx.objectStore(STORE_SESSIONS);
    const photoStore = tx.objectStore(STORE_PHOTOS);

    return runTransaction(tx, (done) => {
      sessionStore.clear();
      photoStore.clear();

      sessionStore.put({
        sessionId,
        createdAt,
        expiresAt,
        selectedFilter,
        screenState,
        photoCount: frames.length,
      });

      frames.forEach((frame, index) => {
        photoStore.put({
          photoId: `${sessionId}:${index}`,
          sessionId,
          frameIndex: index,
          blob: frame.blob,
          width: frame.width,
          height: frame.height,
          capturedAt: frame.capturedAt ?? createdAt,
          createdAt,
          expiresAt,
        });
      });

      done({
        sessionId,
        createdAt,
        expiresAt,
        selectedFilter,
        screenState,
      });
    });
  }

  /**
   * Retrieve the latest unexpired session and its original unfiltered photo Blobs.
   * Always purges expired sessions before returning.
   * @returns {Promise<{
   *   sessionId: string,
   *   createdAt: number,
   *   expiresAt: number,
   *   selectedFilter: string,
   *   screenState: 'preview' | 'result',
   *   frames: Array<{ blob: Blob, width: number, height: number, capturedAt: number }>,
   * } | null>}
   */
  async function getActiveSession() {
    const db = await openDatabase();
    const now = nowFn();
    const tx = db.transaction([STORE_SESSIONS, STORE_PHOTOS], 'readwrite');
    const sessionStore = tx.objectStore(STORE_SESSIONS);
    const photoStore = tx.objectStore(STORE_PHOTOS);

    return runTransaction(tx, (done, fail) => {
      purgeExpiredWithCallbacks(
        sessionStore,
        photoStore,
        now,
        ({ validSessions }) => {
          if (validSessions.length === 0) {
            done(null);
            return;
          }

          validSessions.sort((a, b) => b.createdAt - a.createdAt);
          const latest = validSessions[0];

          const photosReq = photoStore.index('sessionId').getAll(latest.sessionId);
          photosReq.onerror = () => fail(photosReq.error);
          photosReq.onsuccess = () => {
            const storedPhotos = Array.isArray(photosReq.result) ? photosReq.result : [];
            const validPhotos = storedPhotos
              .filter((photo) => photo && photo.blob && !isRecordExpired(photo, now))
              .sort((a, b) => a.frameIndex - b.frameIndex);

            if (validPhotos.length !== latest.photoCount || validPhotos.length === 0) {
              sessionStore.delete(latest.sessionId);
              for (const photo of storedPhotos) {
                photoStore.delete(photo.photoId);
              }
              done(null);
              return;
            }

            done({
              sessionId: latest.sessionId,
              createdAt: latest.createdAt,
              expiresAt: latest.expiresAt,
              selectedFilter: validateAllowlist(latest.selectedFilter, SUPPORTED_FILTERS) ?? 'original',
              screenState: validateAllowlist(latest.screenState, VALID_SCREEN_STATES) ?? 'preview',
              frames: validPhotos.map((photo) => ({
                blob: photo.blob,
                width: photo.width,
                height: photo.height,
                capturedAt: photo.capturedAt,
              })),
            });
          };
        },
        fail
      );
    });
  }

  /**
   * Update filter or UI stage on an active unexpired session.
   * Rejects and deletes the session if it has reached the 24-hour expiry threshold.
   * @param {string} sessionId
   * @param {{ selectedFilter?: string, screenState?: 'preview' | 'result' }} updates
   * @returns {Promise<{ updated: boolean, expired: boolean }>}
   */
  async function updateSession(sessionId, updates) {
    if (typeof sessionId !== 'string' || !sessionId) {
      return { updated: false, expired: false };
    }

    const db = await openDatabase();
    const now = nowFn();
    const tx = db.transaction([STORE_SESSIONS, STORE_PHOTOS], 'readwrite');
    const sessionStore = tx.objectStore(STORE_SESSIONS);
    const photoStore = tx.objectStore(STORE_PHOTOS);

    return runTransaction(tx, (done, fail) => {
      purgeExpiredWithCallbacks(
        sessionStore,
        photoStore,
        now,
        ({ validSessions }) => {
          const existing = validSessions.find((s) => s.sessionId === sessionId);
          if (!existing || isRecordExpired(existing, now)) {
            done({ updated: false, expired: true });
            return;
          }

          const nextFilter =
            updates.selectedFilter !== undefined
              ? validateAllowlist(updates.selectedFilter, SUPPORTED_FILTERS) ?? existing.selectedFilter
              : existing.selectedFilter;

          const nextScreen =
            updates.screenState !== undefined
              ? validateAllowlist(updates.screenState, VALID_SCREEN_STATES) ?? existing.screenState
              : existing.screenState;

          sessionStore.put({
            ...existing,
            selectedFilter: nextFilter,
            screenState: nextScreen,
          });

          done({ updated: true, expired: false });
        },
        fail
      );
    });
  }

  /**
   * Immediately delete all locally stored SnapBooth sessions and photographs.
   * @returns {Promise<void>}
   */
  async function deleteAllLocalData() {
    if (!isIndexedDBSupported(env)) {
      return;
    }

    const db = await openDatabase();
    const tx = db.transaction([STORE_SESSIONS, STORE_PHOTOS], 'readwrite');
    return runTransaction(tx, (done) => {
      tx.objectStore(STORE_SESSIONS).clear();
      tx.objectStore(STORE_PHOTOS).clear();
      done(undefined);
    });
  }

  /**
   * Close any open database handle cleanly (useful in lifecycle or tests).
   */
  async function close() {
    if (!dbPromise) {
      return;
    }
    try {
      const db = await dbPromise;
      db.close();
    } catch {
      // Ignore close errors if opening failed.
    } finally {
      dbPromise = null;
    }
  }

  return {
    purgeExpiredSessions,
    saveSession,
    getActiveSession,
    updateSession,
    deleteAllLocalData,
    close,
  };
}

const defaultStorage = createStorageController();

export const purgeExpiredSessions = () => defaultStorage.purgeExpiredSessions();
export const saveSession = (payload) => defaultStorage.saveSession(payload);
export const getActiveSession = () => defaultStorage.getActiveSession();
export const updateSession = (sessionId, updates) => defaultStorage.updateSession(sessionId, updates);
export const deleteAllLocalData = () => defaultStorage.deleteAllLocalData();
