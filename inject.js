// inject.js
// Executes in the PAGE's JS context (not isolated content script context).
// This is necessary to override built-in browser APIs like localStorage, canvas, navigator, etc.
// It communicates with content.js via window.postMessage.

(function () {
  'use strict';

  // ── Step 1: Request session info from content.js / background.js ─────────

  let SESSION_ID = null;
  let FP_PROFILE = null;
  let PROTECTION_MODE = 'BALANCED';
  let reportedPageErrors = 0;
  let reportedLoginFailures = 0;

  const requestId = Math.random().toString(36).substring(2);

  const sessionReady = new Promise((resolve) => {
    window.addEventListener('message', function handler(event) {
      if (
        event.data &&
        event.data.pvf &&
        event.data.type === 'PVF_SESSION_RESPONSE' &&
        event.data.requestId === requestId
      ) {
        SESSION_ID = event.data.sessionId;
        FP_PROFILE = event.data.fingerprintProfile;
        PROTECTION_MODE = event.data.protectionMode || 'BALANCED';
        window.removeEventListener('message', handler);
        resolve();
      }
    });
  });

  window.postMessage({ pvf: true, type: 'PVF_GET_SESSION_ID', requestId }, '*');

  function reportPageError(detail) {
    if (reportedPageErrors >= 2) return;
    reportedPageErrors += 1;
    window.postMessage({
      pvf: true,
      type: 'PVF_PAGE_ERROR',
      detail: String(detail || '').slice(0, 160),
    }, '*');
  }

  function reportLoginFailure(detail) {
    if (reportedLoginFailures >= 1) return;
    reportedLoginFailures += 1;
    window.postMessage({
      pvf: true,
      type: 'PVF_LOGIN_FAILURE',
      detail: String(detail || '').slice(0, 160),
    }, '*');
  }

  window.addEventListener('error', (event) => {
    const message = event && event.message ? event.message : 'runtime-error';
    reportPageError(message);
  }, true);

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event && event.reason ? String(event.reason) : 'promise-rejection';
    reportPageError(reason);
  });

  document.addEventListener('submit', (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;

    const passwordInput = form.querySelector('input[type="password"]');
    if (!passwordInput) return;

    const beforeUrl = location.href;
    setTimeout(() => {
      const samePage = location.href === beforeUrl;
      const stillHasPasswordField = Boolean(document.querySelector('input[type="password"]'));
      const text = ((document.body && document.body.innerText) || '').toLowerCase();
      const hasErrorHint = text.includes('invalid') || text.includes('incorrect') || text.includes('try again');

      if (samePage && stillHasPasswordField && hasErrorHint) {
        reportLoginFailure('possible-login-failure');
      }
    }, 2500);
  }, true);

  // ── Step 2: Storage Virtualization ───────────────────────────────────────
  // Prefix all localStorage/sessionStorage keys with session ID.
  // Sites work normally, but keys are scoped to the session.

  function virtualizeStorage(storageObj, label) {
    const originalSetItem = storageObj.setItem.bind(storageObj);
    const originalGetItem = storageObj.getItem.bind(storageObj);
    const originalRemoveItem = storageObj.removeItem.bind(storageObj);
    const originalKey = storageObj.key.bind(storageObj);

    Object.defineProperty(storageObj, 'setItem', {
      value: function (key, value) {
        if (!SESSION_ID) return originalSetItem(key, value); // fallback
        window.postMessage({ pvf: true, type: 'PVF_STORAGE_ISOLATED' }, '*');
        return originalSetItem(SESSION_ID + '_' + key, value);
      },
      writable: false,
      configurable: false,
    });

    Object.defineProperty(storageObj, 'getItem', {
      value: function (key) {
        if (!SESSION_ID) return originalGetItem(key);
        return originalGetItem(SESSION_ID + '_' + key);
      },
      writable: false,
      configurable: false,
    });

    Object.defineProperty(storageObj, 'removeItem', {
      value: function (key) {
        if (!SESSION_ID) return originalRemoveItem(key);
        return originalRemoveItem(SESSION_ID + '_' + key);
      },
      writable: false,
      configurable: false,
    });
  }

  // Apply storage virtualization immediately
  // (synchronous — SESSION_ID is used when available; fallback if not yet set)
  try {
    virtualizeStorage(window.localStorage, 'localStorage');
    virtualizeStorage(window.sessionStorage, 'sessionStorage');
  } catch (e) {
    console.warn('[PVF] Storage override failed:', e);
  }

  // ── Step 3: Fingerprint Safety Mode ─────────────────────────────────────
  // Do not mutate canvas/audio outputs. Keep page behavior native and stable.

  sessionReady.then(() => {
    // Keep native APIs untouched in SAFE mode for maximum compatibility.
    if (PROTECTION_MODE === 'SAFE') {
      console.log('[PVF] Inject initialized in SAFE mode. Session:', SESSION_ID ? SESSION_ID.substring(0, 8) + '...' : 'pending');
      return;
    }

    // ── Step 4: Navigator Property Spoofing ───────────────────────────────
    // Override navigator properties that are commonly fingerprinted.

    const nav = FP_PROFILE || {};

    const defineNav = (prop, value) => {
      try {
        Object.defineProperty(navigator, prop, { get: () => value, configurable: true });
      } catch (e) { /* already non-configurable — skip */ }
    };

    defineNav('platform', nav.platform || 'Win32');
    defineNav('hardwareConcurrency', nav.hardwareConcurrency || 4);
    defineNav('vendor', nav.vendor || 'Google Inc.');
    defineNav('languages', nav.languages || ['en-US', 'en']);
    defineNav('language', (nav.languages || ['en-US'])[0]);

    // Spoof screen dimensions
    try {
      Object.defineProperty(window.screen, 'width', { get: () => nav.screenWidth || 1920 });
      Object.defineProperty(window.screen, 'height', { get: () => nav.screenHeight || 1080 });
      Object.defineProperty(window.screen, 'colorDepth', { get: () => 24 });
      Object.defineProperty(window.devicePixelRatio !== undefined ? window : window, 'devicePixelRatio', {
        get: () => nav.pixelRatio || 1,
      });
    } catch (e) { /* skip */ }

    // ── Step 5: WebGL Fingerprint Protection ──────────────────────────────

    const overrideWebGL = (ctx) => {
      if (!ctx) return;
      const originalGetParameter = ctx.prototype.getParameter;
      ctx.prototype.getParameter = function (param) {
        if (param === 37445) return nav.webglVendor || 'FakeVendor';   // UNMASKED_VENDOR_WEBGL
        if (param === 37446) return nav.webglRenderer || 'FakeRenderer'; // UNMASKED_RENDERER_WEBGL
        return originalGetParameter.call(this, param);
      };
    };

    overrideWebGL(WebGLRenderingContext);
    if (typeof WebGL2RenderingContext !== 'undefined') overrideWebGL(WebGL2RenderingContext);

    // ── Step 6: AudioContext ───────────────────────────────────────────────
    // Keep native audio behavior to avoid site breakage and synthetic noise.

    // ── Step 7: Timezone Spoofing ──────────────────────────────────────────

    if (PROTECTION_MODE === 'STRICT') {
      try {
        const targetOffset = nav.timezoneOffset !== undefined ? nav.timezoneOffset : new Date().getTimezoneOffset();
        Date.prototype.getTimezoneOffset = function () {
          return targetOffset;
        };
      } catch (e) { /* skip */ }
    }

    console.log('[PVF] Inject script fully initialized. Mode:', PROTECTION_MODE, 'Session:', SESSION_ID ? SESSION_ID.substring(0, 8) + '...' : 'pending');
  });

})();
