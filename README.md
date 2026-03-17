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

## Core Techniques

### 1. Session-Based Storage Virtualization

**Problem:** Websites use localStorage and sessionStorage to track users across page reloads and tab reopenings.

**Solution:** PVF intercepts all storage operations and prefixes keys with a unique session ID:

- Original key: `user_preferences`
- Virtualized key: `SESSION_ABC123_user_preferences`
- Each session sees its own isolated storage space
- Sites continue to function normally; they just never see data from other sessions

**Implementation:**

- Override `localStorage.setItem()`, `getItem()`, `removeItem()` in page context (inject.js)
- All storage operations are transparently scoped to current session

---

### 2. Fingerprint Spoofing (Navigator API Overrides)

**Problem:** Websites read navigator properties (platform, CPU cores, language, timezone, screen size, WebGL) to build stable user fingerprints.

**Solution:** PVF overrides these APIs per-session with fixed synthetic values:

```javascript
navigator.platform = 'MacIntel'        // Fixed per session
navigator.hardwareConcurrency = 8      // Fixed per session
navigator.languages = ['en-US', 'en']  // Fixed per session
screen.width = 1440                    // Fixed per session
screen.height = 900                    // Fixed per session
new Date().getTimezoneOffset() = -330  // Fixed per session
```

**Linkability:** Across sessions, these values change completely (unless manually set to same), breaking linkability.

**Implementation:**

- Override in page context using `Object.defineProperty()` on navigator/screen/Date objects
- Values are generated deterministically from fingerprint profile (no random noise)
- Each new session gets a new fingerprint profile, breaking cross-session links

---

### 3. Canvas & WebGL Protection

**Problem:** Canvas rendering and WebGL queries return consistent outputs that fingerprinters use to identify users.

**Solution:**

- **Canvas:** Left untouched for native browser performance (no synthetic noise)
- **WebGL:** Override `getParameter()` to return fake vendor/renderer strings

```javascript
ctx.getParameter(UNMASKED_VENDOR_WEBGL)   // Returns: 'Google Inc. (Apple)'
ctx.getParameter(UNMASKED_RENDERER_WEBGL) // Returns: 'ANGLE (Apple, Apple GPU, OpenGL)'
```

**Linkability:** WebGL queries return session-specific fake values, breaking linkability.

---

### 4. Request Header Sanitization

**Problem:** HTTP headers (Referer, X-Client-Data, X-Requested-With) leak browsing context and client info to servers.

**Solution:** PVF blocks sensitive headers per mode:

| Mode | Blocked Headers |
| --- | --- |
| SAFE | `X-Client-Data` only |
| BALANCED | `Referer`, `X-Client-Data`, `X-Requested-With` |
| STRICT | All sensitive headers |

**Implementation:**

- `background.js` listener on `chrome.webRequest.onBeforeSendHeaders`
- Domain-aware: adapts blocked header list per effective mode

---

### 5. Cookie Policy Engine

**Problem:** Persistent cookies are the primary tracking mechanism across sessions.

**Solution:** Intelligent cookie filtering with mode-aware and site-aware logic:

**Essential cookies** (always kept):

- `session`, `auth`, `token`, `csrf`, `login`, `cart`

**Tracking cookies** (usually rejected):

- `_ga`, `_gid`, `_fbp`, `_clck`, `analytics`, `visitor`

**Important cookies** (kept on major sites):

- Preference, locale, consent, consent-related cookies

**Behavior:**

- **Major sites** (YouTube, Google, Facebook, etc.): High compatibility — only remove clear trackers
- **Unknown sites** (BALANCED mode): Remove all tracking cookies
- **Unknown sites** (STRICT mode): Remove all cookies except essential

**Implementation:**

- `background.js` listener on `chrome.cookies.onChanged`
- Per-domain filtering based on `getPolicyForHost()` function
- Automatic removal via `chrome.cookies.remove()`

---

## The Adaptive Algorithm

### Overview

PVF uses a **closed-loop control system** that:

1. Measures cross-session fingerprint similarity (linkability score)
2. Selects protection depth based on that score
3. Applies appropriate sanitization across request and page layers
4. Auto-downgrades on site breakage to maintain usability

---

### Step 1: Fingerprint Similarity Measurement

**Fingerprint Vector** — For each session, PVF builds a feature vector:

$$V = [\text{platform}, \text{hardwareConcurrency}, \text{languages}, \text{timezoneOffset}, \text{screen}, \text{webglVendor}, \text{webglRenderer}]$$

**Linkability Score** — Compare current vs. previous session vectors:

$$
\text{LinkabilityScore} = 100 \times \sum_{i} w_i \cdot \text{sim}(v_i^{\text{current}}, v_i^{\text{previous}})
$$

Where $w_i$ are component weights and $\text{sim}$ is similarity (0.0 to 1.0):

| Feature | Weight | Similarity Function |
| --- | --- | --- |
| platform | 0.16 | exact match → 1; else → 0 |
| hardwareConcurrency | 0.12 | 1 - (\\|a - b\\| / 8) |
| languages | 0.12 | array overlap ratio |
| timezoneOffset | 0.10 | 1 - (\\|a - b\\| / 720) |
| screen size | 0.16 | exact match → 1; else → 0 |
| webglVendor | 0.16 | exact match → 1; else → 0 |
| webglRenderer | 0.18 | exact match → 1; else → 0 |

**Output:** Score in range [0, 100]
- **Score = 0:** Completely different (unlinkable)
- **Score = 50:** Moderately similar
- **Score = 100:** Identical (highly linkable)

---

### Step 2: Mode Selection

**Current Configuration:** PVF defaults to `BALANCED` mode at session creation for stability.

**Three Protection Modes:**

| Mode | Use Case | Header Blocking | Cookie Policy | Navigator Spoof |
| --- | --- | --- | --- | --- |
| **SAFE** | Maximum compatibility | X-Client-Data only | Keep important cookies | Minimal overrides |
| **BALANCED** | Default | Referer, X-Client-Data, X-Requested-With | Remove tracking cookies | Full spoofing |
| **STRICT** | Maximum privacy | All sensitive headers | Remove all non-essential | Aggressive spoofing |

**Per-Site Overrides:**

```javascript
if (domain === 'youtube.com') {
  effectiveMode = SAFE;  // Best compatibility
} else if (domain === 'tracking-heavy-site.com') {
  effectiveMode = STRICT; // Maximum privacy
}
```

---

### Step 3: Auto-Fallback on Breakage Signals

When PVF detects site breakage, it automatically downgrades protection:

#### Trigger 1: Repeated JavaScript Errors

```plaintext
if (pageErrorCount >= 2) {
  applySiteFallback(hostname, 'page-error');
  // STRICT → BALANCED → SAFE
}
```

#### Trigger 2: Login Failure Pattern

```plaintext
if (passwordFormSubmitted && samePageAfter2500ms && hasErrorHint) {
  applySiteFallback(hostname, 'login-failure');
  // Immediate downgrade
}
```

**Result:** Only that domain is downgraded; global mode remains unchanged.

---

### Step 4: Session Isolation in Automation

**Per-Session Profile Isolation:**

```bash
for session in 1..N:
  profileDir = /tmp/pvf-session-{N}-{RANDOM}
  launch Chrome with --user-data-dir=profileDir
  enable extension
  collect cookies + canvas hash
  close Chrome
  delete profileDir
```

**Canvas Linkability Check:**

```plaintext
baselineHash = SHA256(canvas.toDataURL())
session1Hash = SHA256(canvas.toDataURL())
session2Hash = SHA256(canvas.toDataURL())

if session1Hash === session2Hash === baselineHash:
  verdict = FAIL (linkable)
else:
  verdict = PASS (not linkable)
```

---

### Step 5: Trend Analysis

**Session-to-Session Linkability Trend:**

For each pair of consecutive sessions, compute linkability:

```plaintext
trend[i] = calculateLinkabilityScore(
  current=sessionData[i],
  previous=sessionData[i-1],
  canvasEqual=hash[i] === hash[i-1]
)
```

**Metrics:**

- Average trend score
- Min/max trend scores
- Consistency across runs

---

## Automation & Multi-Session Trend Output

PVF automation supports configurable session count for evaluating linkability trends:

```bash
SESSIONS=8 TEST_URL=https://amiunique.org/fingerprint node test.js /path/to/pvf-extension
```

Generated files:

- `pvf-report.json` (full run + analysis with baseline + all sessions)
- `pvf-trends.json` (session-to-session linkability score trend)

Validation details included in reports:

- `canvasFingerprintPrefix` (quick visual sanity check)
- `canvasFingerprintHash` (authoritative SHA-256 value used for linkability decisions)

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
