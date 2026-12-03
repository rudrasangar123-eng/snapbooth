# SnapBooth

SnapBooth is a standalone, client-side Warm Retro photobooth web application built with HTML5, CSS3, and Vanilla JavaScript. It runs entirely in the visitor's browser with zero frameworks, zero external runtime dependencies, and zero server-side photo storage.

- **Deployment target:** GitHub Pages project site (`https://YOUR-USERNAME.github.io/snapbooth/`)
- **Local development address:** `http://localhost`
- **Architecture type:** Standalone static web application (not WordPress)

---

## Project Structure

```text
snapbooth/
├── .nojekyll           # Disables Jekyll processing on GitHub Pages
├── index.html          # Semantic HTML5 shell, 4-screen UI, and meta CSP
├── README.md           # Architecture, local testing, and GitHub Pages guide
├── SECURITY.md         # Privacy, threat model, and GitHub Pages limitations
├── css/
│   └── styles.css      # Warm Retro Photobooth theme and responsive layouts
└── js/
    ├── app.js          # UI state machine, lifecycle orchestration, session recovery
    ├── camera.js       # Browser MediaDevices / getUserMedia() countdown & capture
    ├── processor.js    # Canvas filters, frame capture, and photostrip export
    ├── storage.js      # IndexedDB temporary local storage with 24-hour expiry
    └── utils.js        # Input validation, abortable timers, and cleanup helpers
```

---

## Architecture Overview

### 1. Client-Only Processing & Storage
All camera capture, countdown timing, Canvas filtering, photostrip composition, and temporary storage occur strictly inside the visitor's browser:

1. **Camera (`js/camera.js`):** Requests video-only access (`{ video: { facingMode: { ideal: 'user' }, ... }, audio: false }`) via `navigator.mediaDevices.getUserMedia()`, runs a 3-second countdown per shot across 4 frames with ~2-second pauses, stops all `MediaStreamTrack`s automatically after capture or cancellation, and handles permission/device errors gracefully.
2. **Processing (`js/processor.js`):** Captures frames onto offscreen `<canvas>` elements, preserves original unfiltered `Blob`s, applies 6 non-destructive Canvas pixel filters (`Original`, `Vintage Film`, `Classic B&W`, `Portra`, `Disposable Camera`, `Soft Dream`), and exports the final 4-frame Warm Retro photostrip PNG locally.
3. **Storage (`js/storage.js`):** Stores the active session metadata (`sessionId`, `createdAt`, `expiresAt`, `selectedFilter`, `screenState`) and the 4 original `Blob` frames in browser `IndexedDB` (`snapbooth_local_db`). Every startup, read, and update purges records older than 24 hours (`86,400,000 ms`). Retaking, starting a new session, or clicking **Delete Photos** wipes IndexedDB and revokes temporary `blob:` URLs.
4. **Orchestration & Validation (`js/app.js`, `js/utils.js`):** Manages the 4 navigable screens (`Welcome`, `Camera`, `Preview`, `Result`), restores unexpired sessions on page refresh or reopen, validates inputs against strict allowlists, and prevents stale async filter/camera race conditions.

### 2. GitHub Pages Path & HTTPS Compatibility
- All asset and module references in `index.html` (`./css/styles.css`, `./js/app.js`) and ES module imports (`./camera.js`, `./processor.js`, `./storage.js`, `./utils.js`) use relative paths so the app works directly under `/snapbooth/` without hardcoding a domain or root-relative `/...` prefix.
- GitHub Pages serves project sites over **HTTPS**, providing the browser Secure Context (`window.isSecureContext === true`) required by `getUserMedia()` and `IndexedDB`.
- **Public Visibility Note:** On free GitHub Pages, both the repository source code and the hosted website are publicly accessible (GitHub Pages does not provide server-side authentication or custom HTTP response headers). Visitor photographs still remain strictly on each visitor's own device in `IndexedDB` and are never uploaded.

---

## Local Development & `/snapbooth/` Path Testing

Opening `index.html` over `file://` will fail because ES modules require HTTP/HTTPS MIME types and `getUserMedia()` requires a Secure Context (`http://localhost` or `https://`).

### Option A: Serve under `http://localhost:8080/snapbooth/` (Matches GitHub Pages Subpath)
Because the project folder is named `snapbooth`, serving its parent directory lets you test the exact `/snapbooth/` URL structure locally:

```sh
# From inside the snapbooth project directory:
cd ..
python3 -m http.server 8080 --bind localhost
```

Then open:

```text
http://localhost:8080/snapbooth/
```

### Option B: Serve at Root (`http://localhost:8080/`)

```sh
# From inside the snapbooth project directory:
python3 -m http.server 8080 --bind localhost
```

Then open `http://localhost:8080/`.
