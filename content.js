// content.js
// Runs in content script context (isolated from page JS).
// Injects inject.js into the page's actual JS context (window scope),
// and acts as a message bridge between inject.js and background.js.

(function () {
  'use strict';

  // ── Step 1: Inject inject.js into page context BEFORE any page scripts run ──
  const script = document.createElement('script');
  script.src = chrome.runtime.getURL('inject.js');
  script.onload = () => script.remove(); // clean up after injection
  (document.head || document.documentElement).appendChild(script);

  // ── Step 2: Bridge messages from inject.js (page context) to background.js ──
  // inject.js uses window.postMessage to request the sessionId.
  // This content script relays that request to background.js and sends the reply back.

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    if (!event.data || !event.data.pvf) return; // only handle PVF messages

    const { type, requestId } = event.data;
    const hostname = window.location.hostname || '';

    if (type === 'PVF_GET_SESSION_ID') {
      chrome.runtime.sendMessage({ type: 'GET_SESSION_ID', hostname }, (response) => {
        if (chrome.runtime.lastError) {
          console.warn('[PVF Content] Message error:', chrome.runtime.lastError.message);
          return;
        }
        // Send reply back to inject.js in page context
        window.postMessage({
          pvf: true,
          type: 'PVF_SESSION_RESPONSE',
          requestId,
          sessionId: response.sessionId,
          fingerprintProfile: response.fingerprintProfile,
          protectionMode: response.protectionMode,
          linkabilityScore: response.linkabilityScore,
        }, '*');
      });
    }

    if (type === 'PVF_STORAGE_ISOLATED') {
      chrome.runtime.sendMessage({ type: 'STORAGE_ISOLATED' });
    }

    if (type === 'PVF_PAGE_ERROR') {
      chrome.runtime.sendMessage({ type: 'PAGE_ERROR', hostname, detail: event.data.detail || '' }, (response) => {
        if (response && response.fallbackApplied && response.result) {
          console.warn('[PVF] Site mode downgraded due to page error:', response.result);
        }
      });
    }

    if (type === 'PVF_LOGIN_FAILURE') {
      chrome.runtime.sendMessage({ type: 'LOGIN_FAILURE', hostname, detail: event.data.detail || '' }, (response) => {
        if (response && response.fallbackApplied && response.result) {
          console.warn('[PVF] Site mode downgraded due to login failure:', response.result);
        }
      });
    }
  });

  console.log('[PVF] Content script initialized.');
})();
