# Privacy Virtualization Framework (PVF)

A browser extension + network proxy system that virtualizes user identity across web sessions, preventing cross-session tracking on government and general websites.

---

## Project Structure

```text
pvf-extension/
├── manifest.json          ← Extension config (Manifest V3)
├── background.js          ← Service worker: session management, request sanitization
├── content.js             ← Content script: injects inject.js + message bridge
├── inject.js              ← Page context: overrides fingerprinting + storage APIs
├── popup.html             ← Extension popup UI
├── popup.js               ← Popup logic
├── utils/
│   └── identity.js        ← Session ID + fingerprint profile generation
├── proxy/
│   ├── server.js          ← Node.js HTTP proxy (header/cookie sanitization)
│   └── package.json
└── automation/
    ├── test.js            ← Puppeteer evaluation suite
    └── package.json
```

---

## Setup

### 1. Browser Extension

1. Open Chrome → `chrome://extensions`
2. Enable **Developer Mode** (top right toggle)
3. Click **Load unpacked**
4. Select the `pvf-extension/` folder

The PVF icon will appear in your toolbar. Click it to see session info and reset your identity.

---

### 2. Network Proxy (optional)

```bash
cd proxy/
npm install
npm start
```

Then configure your browser to use `http://localhost:3000` as proxy.

To target specific sites:

```bash
TARGET_SITE=https://uidai.gov.in npm start
TARGET_SITE=https://india.gov.in npm start
```

---

### 3. Automated Testing

```bash
cd automation/
npm install
node test.js /path/to/pvf-extension
```

Test against specific sites:

```bash
TEST_URL=https://amiunique.org/fingerprint node test.js /path/to/pvf-extension
TEST_URL=https://browserleaks.com/canvas node test.js /path/to/pvf-extension
```

Notes:

- The automation runner now launches each test session with an isolated temporary browser profile.
- Canvas linkability checks are based on a full canvas SHA-256 hash (not only a short data URL prefix).

### 3.1 One-Click Multi-Site Automation

Run all default targets and get one combined summary:

```bash
cd automation/
npm install
npm run test:all -- /path/to/pvf-extension
```

Fast mode (fewer sessions per site):

```bash
npm run test:all:fast -- /path/to/pvf-extension
```

Custom site list (comma-separated):

```bash
TEST_URLS=https://uidai.gov.in/,https://www.youtube.com npm run test:all -- /path/to/pvf-extension
```

Generated combined outputs:

- `automation/reports/pvf-aggregate-summary.json`
- `automation/reports/pvf-aggregate-summary.md`

Per-site outputs are also saved under `automation/reports/`.

---

## What Each Layer Does

| Layer | Mechanism | Tracking Vector Addressed |
| --- | --- | --- |
| Storage Virtualization | Prefixes localStorage/sessionStorage keys with session ID | Persistent storage tracking |
| Canvas Handling | Leaves native canvas APIs untouched for compatibility | Canvas stability / site compatibility |
| Navigator Spoofing | Overrides platform, CPU, screen, language properties | Passive fingerprinting |
| WebGL Override | Returns fake vendor/renderer strings | WebGL fingerprinting |
| Audio Handling | Leaves native audio APIs untouched for compatibility | Audio stability / site compatibility |
| Timezone Spoofing | Returns session-scoped timezone offset | Timezone fingerprinting |
| Header Stripping | Removes Referer, X-Client-Data headers | Request-level tracking |
| Cookie Sanitization | Converts persistent cookies to session-only | Cookie-based tracking |
| Tracking Param Stripping | Removes utm_*, fbclid, gclid from URLs | URL-based tracking |

---

## Runtime Mode and Linkability

PVF now runs in a stable, compatibility-first configuration:

- Session mode defaults to `BALANCED`
- No randomized canvas/audio noise is applied
- Linkability score is reported as a stable non-random value in extension state

### 1) Fingerprint Vector

For each session, PVF builds a feature vector:

`V = [platform, hardwareConcurrency, languages, timezoneOffset, screen, webglVendor, webglRenderer]`

### 2) Linkability Score

PVF compares current and previous session vectors using weighted similarity.

$$
S = \sum_{i=1}^{n} w_i \cdot sim(v_i^{current}, v_i^{previous})
$$

$$
LinkabilityScore = 100 \times S
$$

- Score range: `0..100`
- Higher score = more similar = more linkable
- Lower score = less linkable

### 3) Mode Selection

Mode selection is currently compatibility-focused and fixed to `BALANCED` at session creation.

This keeps behavior predictable for real-world sites while still applying cookie/header/storage protections.

1. Measure linkability
2. Decide mode by threshold rules
3. Apply protection depth in request + fingerprint layers

### New: Per-Site Adaptive Mode

- PVF now computes an effective mode per domain.
- You can keep one global default mode and override mode for a specific hostname.
- Request sanitization and fingerprint spoof depth now use the domain's effective mode.

### New: Auto Fallback on Breakage Signals

- When repeated page runtime errors are detected, PVF auto-downgrades only that site using this order: STRICT -> BALANCED -> SAFE.
- When login failure patterns are detected, PVF immediately downgrades only that site.
- This improves compatibility without disabling protection globally.

### New: Multi-Session Trend Output

Automation now supports configurable session count:

```bash
SESSIONS=8 TEST_URL=https://amiunique.org/fingerprint node test.js /path/to/pvf-extension
```

Generated files:

- `pvf-report.json` (full run + analysis)
- `pvf-trends.json` (session-to-session linkability score trend)

Validation details included in reports:

- `canvasFingerprintPrefix` (quick visual sanity check)
- `canvasFingerprintHash` (authoritative value used for linkability decisions)

---

## Evaluation Sites

- [https://amiunique.org/fingerprint](https://amiunique.org/fingerprint)
- [https://browserleaks.com/canvas](https://browserleaks.com/canvas)
- [https://browserleaks.com/webgl](https://browserleaks.com/webgl)
- [https://coveryourtracks.eff.org](https://coveryourtracks.eff.org)

---

## Key Design Decisions

1. **Session-stable, not per-request random** — values change between sessions, not between calls. This prevents breakage while still defeating cross-session linkability.
2. **Page context injection** — fingerprinting APIs must be overridden in the actual page's JS context, not the isolated content script context.
3. **Non-destructive** — websites continue to work normally (login, navigation, forms all function).

---

## Limitations

- Does not protect against IP-based tracking (use a VPN or Tor for that)
- Some sites may detect the extension via inconsistencies between JS-reported and browser-reported values
- Manifest V3 `webRequest` blocking has reduced capabilities compared to MV2

---

## References

- [Browser Fingerprinting — EFF](https://coveryourtracks.eff.org)
- [AmIUnique Research](https://amiunique.org)
- [Chrome Extension MV3 Docs](https://developer.chrome.com/docs/extensions/mv3/)
