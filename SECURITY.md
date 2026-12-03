# Security & Privacy Policy — SnapBooth

This document defines the privacy guarantees, threat model, browser security controls, and hosting trade-offs for SnapBooth.

---

## 1. Hosting Visibility & Access Model

- **Public Static Hosting (GitHub Pages):** When hosted on free GitHub Pages (`https://YOUR-USERNAME.github.io/snapbooth/`), **both the repository source code and the deployed web application are publicly accessible**. GitHub Pages does not support server-side authentication or fail-closed access gating.
- **No Frontend Secrets:** SnapBooth contains zero passwords, API keys, tokens, personal information, or test photographs. Never hardcode secrets into HTML, CSS, or JavaScript.
- **Private Deployment Alternative:** If private access control is required before serving the app, host the static directory behind an authenticated reverse proxy (e.g., Nginx/Caddy Basic Auth, OIDC/SSO proxy, Cloudflare Access, or Authelia) instead of plain public GitHub Pages.

---

## 2. Privacy & Data Handling

- **Device-Only Storage:** Captured frames and photostrip exports stay strictly on the visitor's device inside browser memory (`blob:` Object URLs) and `IndexedDB` (`snapbooth_local_db`). Never uses `localStorage` for photographs.
- **Zero Server Uploads:** SnapBooth never transmits photographs, video streams, metadata, or identifiers over the network (`connect-src 'none'` in CSP).
- **24-Hour Automatic Expiration:** Every `IndexedDB` session and photo record carries `createdAt` and `expiresAt` (`+24h`) timestamps. Expired records are automatically deleted on app startup, before session retrieval, and before session updates.
- **Immediate Delete Action:** Clicking **Delete Photos**, **Start New Session**, or **Retake** deletes stored records from `IndexedDB` and revokes temporary `blob:` Object URLs.
- **No Third-Party Tracking:** Zero third-party scripts, fonts, CDNs, analytics, or telemetry.

---

## 3. Content Security Policy & Browser Controls

`index.html` enforces a strict client-side policy via `<meta>`:

```html
<meta name="referrer" content="no-referrer">
<meta
  http-equiv="Content-Security-Policy"
  content="default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; media-src 'self' mediastream:; connect-src 'none'; object-src 'none'; base-uri 'self'; form-action 'none';"
>
```

### Compatibility & GitHub Pages Limitations
- **Compatible with GitHub Pages:** All directives above work cleanly under `https://YOUR-USERNAME.github.io/snapbooth/` because all scripts (`./js/*.js`) and styles (`./css/styles.css`) are same-origin (`'self'`) with zero inline `<script>` or `<style>` blocks, and captured images use `blob:` URLs (`img-src 'self' blob:`).
- **HTTP Header Limitation on GitHub Pages:** GitHub Pages does **not** allow configuring custom HTTP response headers. Consequently, header-only directives (`frame-ancestors 'none'`, `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `Permissions-Policy`) cannot be injected on GitHub Pages—though GitHub Pages enforces HTTPS automatically, which provides the Secure Context required for `getUserMedia()`.
- **Self-Hosted Production Headers:** When deploying behind your own reverse proxy or web server, send these full HTTP response headers:

```http
Strict-Transport-Security: max-age=31536000; includeSubDomains
Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; media-src 'self' mediastream:; connect-src 'none'; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'; upgrade-insecure-requests
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
Permissions-Policy: camera=(self), microphone=(), geolocation=(), interest-cohort=()
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Resource-Policy: same-origin
```

---

## 4. Client-Side Implementation Controls

- **Input Validation:** Screen names, filter identifiers, and numeric bounds are validated against explicit allowlists (`validateAllowlist`, `validateIntRange`).
- **XSS Prevention:** UI text updates use `textContent` exclusively (never `innerHTML`).
- **Minimal Camera Permissions:** Requests `{ video: { facingMode: { ideal: 'user' }, ... }, audio: false }` so microphone permission is never requested.
- **Resource Cleanup:**
  - Stops all `MediaStreamTrack`s after capture completes, on cancel, on navigation away from the camera, on track interruption, and on `pagehide` / `beforeunload`.
  - Revokes temporary `blob:` Object URLs on filter switch, retake, delete, download completion, and page unload.
  - Clears intermediate `<canvas>` buffers and closes `ImageBitmap` instances immediately after rendering.

---

## 5. Operational Considerations

1. **24-Hour Expiration Semantics:** Browser `IndexedDB` has no background OS-level TTL daemon. Records expire when timestamps are checked on page load/access or during an active session; visitors can clear data immediately at any time via **Delete Photos**.
2. **Shared / Kiosk Devices:** On a shared browser profile within the 24-hour window, a subsequent visitor could restore an un-deleted session unless the previous visitor clicks **Delete Photos** or **Start New Session**.
3. **Browser Origin Isolation:** `IndexedDB` data is scoped per origin (`https://YOUR-USERNAME.github.io`). Switching from `http://localhost` to `github.io` starts with a fresh local store.
