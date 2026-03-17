// background.js
// Service worker — manages session lifecycle and responds to messages from content/inject scripts

importScripts('utils/identity.js');

// ─── Session State ───────────────────────────────────────────────────────────

let currentSessionId = null;
let fingerprintProfile = null;
let previousFingerprintProfile = null;
let linkabilityScore = 0;
let protectionMode = 'BALANCED';
let siteModes = {};
let siteHealth = {};
let sessionInitInFlight = null;
let sessionStats = {
  cookiesBlocked: 0,
  storageKeysIsolated: 0,
  requestsSanitized: 0,
  sessionStartTime: null,
};

const MODE_THRESHOLDS = {
  STRICT: 70,
  BALANCED: 40,
};

const ESSENTIAL_COOKIE_HINTS = [
  'session', 'sess', 'sid', 'auth', 'token', 'jwt', 'csrf', 'xsrf',
  'state', 'nonce', 'login', 'userid', 'user_id', 'cart', 'locale',
  'lang', '__host-', '__secure-', 'phpsessid', 'jsessionid'
];

const TRACKING_COOKIE_HINTS = [
  '_ga', '_gid', '_gat', '_gcl', '_fbp', '_fbc', '_clck', '_clsk', '_hj',
  'amcv', 'optimizely', 'vwo', 'mixpanel', 'segment', 'analytics',
  'doubleclick', 'ad', 'pixel', 'utm', 'visitor', 'tracking'
];

const IMPORTANT_COOKIE_HINTS = [
  ...ESSENTIAL_COOKIE_HINTS,
  'pref', 'consent', 'geo', 'region', 'country', 'rollout', 'ynid', 'gps', 'ysc',
  'aka_a2', 'optanon', 'awsalb', 'awsalbcors', 'pim-session-id'
];

const HIGH_CONFIDENCE_TRACKING_HINTS = [
  '_ga', '_gid', '_gat', '_gcl', '_fbp', '_fbc', '_clck', '_clsk', '_hj'
];

const MAJOR_SITE_SUFFIXES = [
  'google.com', 'youtube.com', 'facebook.com', 'instagram.com', 'x.com', 'twitter.com',
  'amazon.com', 'microsoft.com', 'apple.com', 'linkedin.com', 'github.com', 'wikipedia.org',
  'netflix.com', 'whatsapp.com', 'irctc.co.in'
];

const DANGEROUS_DOMAIN_BLOCKLIST = [
  'testsafebrowsing.appspot.com',
  'malware.testcategory.com',
  'phishing.testcategory.com'
];

const DANGEROUS_HOST_KEYWORDS = [
  'phishing', 'malware', 'credential-verify', 'account-verify', 'crypto-drainer', 'keygen', 'cracked-download'
];

const SECURITY_RULE_BASE_ID = 820000;
const SECURITY_RULE_SPAN = 500;

function numberSimilarity(a, b, maxDelta) {
  if (typeof a !== 'number' || typeof b !== 'number') return 0;
  const delta = Math.abs(a - b);
  return Math.max(0, 1 - delta / maxDelta);
}

function arraySimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || b.length === 0) return 0;
  const same = a.filter((v) => b.includes(v)).length;
  return same / Math.max(a.length, b.length);
}

// Weighted similarity score in [0,100]. Higher means more linkable.
function calculateLinkabilityScore(current, previous) {
  if (!current || !previous) return 0;

  const weights = {
    platform: 0.16,
    hardwareConcurrency: 0.12,
    languages: 0.12,
    timezoneOffset: 0.10,
    screen: 0.16,
    webglVendor: 0.16,
    webglRenderer: 0.18,
  };

  let similarity = 0;
  similarity += (current.platform === previous.platform ? 1 : 0) * weights.platform;
  similarity += numberSimilarity(current.hardwareConcurrency, previous.hardwareConcurrency, 8) * weights.hardwareConcurrency;
  similarity += arraySimilarity(current.languages, previous.languages) * weights.languages;
  similarity += numberSimilarity(current.timezoneOffset, previous.timezoneOffset, 720) * weights.timezoneOffset;

  const screenCurrent = `${current.screenWidth}x${current.screenHeight}`;
  const screenPrevious = `${previous.screenWidth}x${previous.screenHeight}`;
  similarity += (screenCurrent === screenPrevious ? 1 : 0) * weights.screen;
  similarity += (current.webglVendor === previous.webglVendor ? 1 : 0) * weights.webglVendor;
  similarity += (current.webglRenderer === previous.webglRenderer ? 1 : 0) * weights.webglRenderer;

  return Math.round(similarity * 100);
}

function chooseMode(score) {
  if (score > MODE_THRESHOLDS.STRICT) return 'STRICT';
  if (score >= MODE_THRESHOLDS.BALANCED) return 'BALANCED';
  return 'SAFE';
}

function normalizeHostname(hostname) {
  return String(hostname || '').trim().toLowerCase();
}

function normalizeCookieDomain(domain) {
  return normalizeHostname(String(domain || '').replace(/^\./, ''));
}

function hostnameMatchesSuffix(hostname, suffix) {
  const host = normalizeHostname(hostname);
  const s = normalizeHostname(suffix);
  return host === s || host.endsWith(`.${s}`);
}

function isMajorWebsite(hostname) {
  const host = normalizeHostname(hostname);
  return MAJOR_SITE_SUFFIXES.some((suffix) => hostnameMatchesSuffix(host, suffix));
}

function isDangerousHostname(hostname) {
  const host = normalizeHostname(hostname);
  if (!host) return false;
  if (DANGEROUS_DOMAIN_BLOCKLIST.some((domain) => hostnameMatchesSuffix(host, domain))) return true;
  return DANGEROUS_HOST_KEYWORDS.some((kw) => host.includes(kw));
}

function isLocalAddress(hostname) {
  const host = normalizeHostname(hostname);
  return host === 'localhost' || host === '127.0.0.1' || host.endsWith('.local');
}

function getPolicyForHost(hostname) {
  const host = normalizeHostname(hostname);
  const siteOverride = host && siteModes[host] ? siteModes[host] : null;

  let effectiveMode = protectionMode;
  if (siteOverride) {
    effectiveMode = siteOverride;
  } else if (host && isMajorWebsite(host)) {
    // Compatibility safeguard for high-traffic sites.
    effectiveMode = protectionMode === 'STRICT' ? 'BALANCED' : 'SAFE';
  }

  const strictHeaders = ['referer', 'origin', 'x-client-data', 'x-requested-with', 'x-forwarded-for', 'x-real-ip'];
  const balancedHeaders = ['referer', 'x-client-data', 'x-requested-with'];
  const safeHeaders = ['x-client-data'];

  const headerBlocklist = effectiveMode === 'STRICT'
    ? strictHeaders
    : effectiveMode === 'SAFE'
      ? safeHeaders
      : balancedHeaders;

  return {
    host,
    siteOverride,
    isMajorWebsite: Boolean(host && isMajorWebsite(host)),
    effectiveMode,
    headerBlocklist,
  };
}

function nextLowerMode(mode) {
  if (mode === 'STRICT') return 'BALANCED';
  if (mode === 'BALANCED') return 'SAFE';
  return 'SAFE';
}

function getEffectiveMode(hostname) {
  return getPolicyForHost(hostname).effectiveMode;
}

async function persistModeState() {
  await chrome.storage.session.set({ protectionMode, siteModes, siteHealth });
}

async function applySiteFallback(hostname, reason) {
  const host = normalizeHostname(hostname);
  if (!host) return null;

  const currentMode = getEffectiveMode(host);
  const downgraded = nextLowerMode(currentMode);
  if (downgraded === currentMode) return null;

  siteModes[host] = downgraded;
  siteHealth[host] = {
    ...(siteHealth[host] || {}),
    lastFallbackReason: reason,
    lastFallbackAt: Date.now(),
  };
  await persistModeState();
  console.log('[PVF] Site fallback applied:', host, currentMode, '->', downgraded, '| reason:', reason);

  return { hostname: host, previousMode: currentMode, protectionMode: downgraded, reason };
}

/**
 * Initialize or restore session on startup.
 */
async function initSession() {
  const stored = await chrome.storage.session.get([
    'sessionId',
    'fingerprintProfile',
    'previousFingerprintProfile',
    'sessionStats',
    'linkabilityScore',
    'protectionMode',
    'siteModes',
    'siteHealth',
  ]);

  if (stored.sessionId) {
    currentSessionId = stored.sessionId;
    fingerprintProfile = stored.fingerprintProfile;
    previousFingerprintProfile = stored.previousFingerprintProfile || null;
    sessionStats = stored.sessionStats || sessionStats;
    linkabilityScore = typeof stored.linkabilityScore === 'number' ? stored.linkabilityScore : 0;
    protectionMode = stored.protectionMode || 'BALANCED';
    siteModes = stored.siteModes || {};
    siteHealth = stored.siteHealth || {};
    console.log('[PVF] Restored session:', currentSessionId);
  } else {
    await createNewSession();
  }
}

/**
 * Create a brand-new session and persist it.
 */
async function createNewSession() {
  if (fingerprintProfile) {
    previousFingerprintProfile = fingerprintProfile;
  }

  currentSessionId = generateSessionId();
  fingerprintProfile = generateFingerprintProfile(currentSessionId);
  linkabilityScore = 0;
  protectionMode = 'BALANCED';

  sessionStats = {
    cookiesBlocked: 0,
    storageKeysIsolated: 0,
    requestsSanitized: 0,
    sessionStartTime: Date.now(),
  };
  siteModes = {};
  siteHealth = {};

  await chrome.storage.session.set({
    sessionId: currentSessionId,
    fingerprintProfile,
    previousFingerprintProfile,
    sessionStats,
    linkabilityScore,
    protectionMode,
    siteModes,
    siteHealth,
  });

  console.log('[PVF] New session created:', currentSessionId, '| mode:', protectionMode, '| score:', linkabilityScore);
}

async function persistStats() {
  await chrome.storage.session.set({ sessionStats });
}

function isEssentialCookie(name) {
  const n = String(name || '').toLowerCase();
  return ESSENTIAL_COOKIE_HINTS.some((hint) => n.includes(hint));
}

function isTrackingCookie(name) {
  const n = String(name || '').toLowerCase();
  return TRACKING_COOKIE_HINTS.some((hint) => n.includes(hint));
}

function isImportantCookie(name) {
  const n = String(name || '').toLowerCase();
  return IMPORTANT_COOKIE_HINTS.some((hint) => n.includes(hint));
}

function isHighConfidenceTrackingCookie(name) {
  const n = String(name || '').toLowerCase();
  return HIGH_CONFIDENCE_TRACKING_HINTS.some((hint) => n.includes(hint));
}

function shouldRejectCookie(cookie) {
  if (!cookie || !cookie.name) return false;

  const host = normalizeCookieDomain(cookie.domain);
  const policy = getPolicyForHost(host);
  const mode = policy.effectiveMode;
  const majorWebsite = policy.isMajorWebsite;

  if (isEssentialCookie(cookie.name)) return false;

  const tracking = isTrackingCookie(cookie.name);
  const important = isImportantCookie(cookie.name);
  const isPersistent = typeof cookie.expirationDate === 'number' && cookie.expirationDate > 0;

  // Compatibility first for major websites: remove only high-confidence trackers.
  if (majorWebsite) {
    if (isHighConfidenceTrackingCookie(cookie.name)) return true;
    if (!important && tracking) return true;
    // Keep non-persistent cookies by default; reject unknown persistent cookies.
    return !important && isPersistent;
  }

  if (mode === 'SAFE') {
    return tracking;
  }
  if (mode === 'BALANCED') {
    return tracking;
  }

  // STRICT: block tracking cookies and most non-essential cookies.
  if (tracking) return true;
  return isPersistent;
}

function cookieToRemovalUrl(cookie) {
  const protocol = cookie.secure ? 'https' : 'http';
  const host = normalizeCookieDomain(cookie.domain);
  const path = cookie.path || '/';
  return `${protocol}://${host}${path}`;
}

async function removeCookieWithPolicy(cookie, reason) {
  try {
    await chrome.cookies.remove({
      url: cookieToRemovalUrl(cookie),
      name: cookie.name,
      storeId: cookie.storeId,
    });
    sessionStats.cookiesBlocked++;
    await persistStats();
    console.log('[PVF] Cookie removed:', cookie.name, '| domain:', cookie.domain, '| reason:', reason);
  } catch (error) {
    console.warn('[PVF] Cookie removal failed:', cookie && cookie.name, error && error.message ? error.message : error);
  }
}

async function ensureSessionReady() {
  if (currentSessionId && fingerprintProfile) return;

  if (!sessionInitInFlight) {
    sessionInitInFlight = (async () => {
      await initSession();
      if (!currentSessionId || !fingerprintProfile) {
        await createNewSession();
      }
    })().finally(() => {
      sessionInitInFlight = null;
    });
  }

  await sessionInitInFlight;
}

async function configureSecurityRules() {
  if (!chrome.declarativeNetRequest || !chrome.declarativeNetRequest.updateDynamicRules) {
    return;
  }

  const removeRuleIds = Array.from({ length: SECURITY_RULE_SPAN }, (_, idx) => SECURITY_RULE_BASE_ID + idx);
  const addRules = [];

  DANGEROUS_DOMAIN_BLOCKLIST.forEach((domain, idx) => {
    addRules.push({
      id: SECURITY_RULE_BASE_ID + idx,
      priority: 1,
      action: { type: 'block' },
      condition: {
        urlFilter: `||${domain}^`,
        resourceTypes: ['main_frame'],
      },
    });
  });

  DANGEROUS_HOST_KEYWORDS.forEach((kw, idx) => {
    addRules.push({
      id: SECURITY_RULE_BASE_ID + 100 + idx,
      priority: 1,
      action: { type: 'block' },
      condition: {
        regexFilter: `^https?://[^/]*${kw}[^/]*`,
        resourceTypes: ['main_frame'],
      },
    });
  });

  addRules.push({
    id: SECURITY_RULE_BASE_ID + 300,
    priority: 1,
    action: {
      type: 'redirect',
      redirect: {
        transform: { scheme: 'https' },
      },
    },
    condition: {
      urlFilter: '|http://',
      resourceTypes: ['main_frame'],
      excludedRequestDomains: ['localhost', '127.0.0.1'],
    },
  });

  try {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds,
      addRules,
    });
    console.log('[PVF] Security rules configured:', addRules.length);
  } catch (error) {
    console.warn('[PVF] Failed to configure security rules:', error && error.message ? error.message : error);
  }
}

// ─── Message Handler ─────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'GET_SESSION_ID') {
    ensureSessionReady().then(() => {
      const host = normalizeHostname(msg.hostname);
      const effectiveMode = getEffectiveMode(host);
      const siteOverride = host ? siteModes[host] || null : null;
      const health = host ? siteHealth[host] || null : null;

      sendResponse({
        sessionId: currentSessionId,
        fingerprintProfile,
        protectionMode: effectiveMode,
        globalProtectionMode: protectionMode,
        linkabilityScore,
        hostname: host || null,
        siteOverride,
        modeScope: siteOverride ? 'SITE' : 'GLOBAL',
        lastFallbackReason: health && health.lastFallbackReason ? health.lastFallbackReason : null,
        lastFallbackAt: health && health.lastFallbackAt ? health.lastFallbackAt : null,
      });
    }).catch((error) => {
      sendResponse({
        sessionId: null,
        fingerprintProfile: null,
        protectionMode: 'BALANCED',
        globalProtectionMode: 'BALANCED',
        linkabilityScore: 0,
        error: error && error.message ? error.message : 'Session initialization failed',
      });
    });
    return true;
  }

  if (msg.type === 'GET_STATS') {
    ensureSessionReady().then(() => {
      const host = normalizeHostname(msg.hostname);
      const effectiveMode = getEffectiveMode(host);
      const siteOverride = host ? siteModes[host] || null : null;
      const health = host ? siteHealth[host] || null : null;

      sendResponse({
        stats: sessionStats,
        sessionId: currentSessionId,
        protectionMode: effectiveMode,
        globalProtectionMode: protectionMode,
        linkabilityScore,
        hostname: host || null,
        siteOverride,
        modeScope: siteOverride ? 'SITE' : 'GLOBAL',
        lastFallbackReason: health && health.lastFallbackReason ? health.lastFallbackReason : null,
        lastFallbackAt: health && health.lastFallbackAt ? health.lastFallbackAt : null,
      });
    }).catch((error) => {
      sendResponse({
        stats: sessionStats,
        sessionId: null,
        protectionMode: 'BALANCED',
        globalProtectionMode: 'BALANCED',
        linkabilityScore: 0,
        error: error && error.message ? error.message : 'Session initialization failed',
      });
    });
    return true;
  }

  if (msg.type === 'RESET_SESSION') {
    createNewSession().then(() => {
      sendResponse({
        success: true,
        sessionId: currentSessionId,
        protectionMode,
        globalProtectionMode: protectionMode,
        linkabilityScore,
      });
    });
    return true; // async
  }

  if (msg.type === 'SET_MODE') {
    const requestedMode = String(msg.mode || '').toUpperCase();
    const host = normalizeHostname(msg.hostname);
    if (!['SAFE', 'BALANCED', 'STRICT'].includes(requestedMode)) {
      sendResponse({ success: false, error: 'Invalid mode' });
      return true;
    }
    if (host) {
      siteModes[host] = requestedMode;
    } else {
      protectionMode = requestedMode;
    }
    persistModeState().then(() => {
      const siteOverride = host ? siteModes[host] : null;
      sendResponse({
        success: true,
        protectionMode: host ? siteModes[host] : protectionMode,
        globalProtectionMode: protectionMode,
        hostname: host || null,
        siteOverride,
        modeScope: siteOverride ? 'SITE' : 'GLOBAL',
      });
    });
    return true;
  }

  if (msg.type === 'PAGE_ERROR') {
    const host = normalizeHostname(msg.hostname);
    if (!host) {
      sendResponse({ success: false, error: 'Missing hostname' });
      return true;
    }

    const health = siteHealth[host] || { pageErrors: 0, loginFailures: 0 };
    health.pageErrors = (health.pageErrors || 0) + 1;
    siteHealth[host] = health;

    const shouldFallback = health.pageErrors >= 2;
    if (!shouldFallback) {
      persistModeState().then(() => {
        sendResponse({ success: true, fallbackApplied: false, pageErrors: health.pageErrors });
      });
      return true;
    }

    applySiteFallback(host, 'PAGE_ERROR').then((result) => {
      siteHealth[host].pageErrors = 0;
      persistModeState().then(() => {
        sendResponse({
          success: true,
          fallbackApplied: Boolean(result),
          result,
        });
      });
    });
    return true;
  }

  if (msg.type === 'LOGIN_FAILURE') {
    const host = normalizeHostname(msg.hostname);
    if (!host) {
      sendResponse({ success: false, error: 'Missing hostname' });
      return true;
    }

    const health = siteHealth[host] || { pageErrors: 0, loginFailures: 0 };
    health.loginFailures = (health.loginFailures || 0) + 1;
    siteHealth[host] = health;

    applySiteFallback(host, 'LOGIN_FAILURE').then((result) => {
      siteHealth[host].loginFailures = 0;
      persistModeState().then(() => {
        sendResponse({
          success: true,
          fallbackApplied: Boolean(result),
          result,
        });
      });
    });
    return true;
  }

  if (msg.type === 'STORAGE_ISOLATED') {
    sessionStats.storageKeysIsolated++;
    persistStats();
    return false;
  }
});

// ─── Web Request Sanitization ────────────────────────────────────────────────

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    let requestHost = '';
    try {
      requestHost = new URL(details.url).hostname;
    } catch (e) {
      requestHost = '';
    }

    const policy = getPolicyForHost(requestHost);
    const blocklist = policy.headerBlocklist;

    const headers = details.requestHeaders.filter(h => {
      const name = h.name.toLowerCase();
      return !blocklist.includes(name);
    });

    sessionStats.requestsSanitized++;
    persistStats();

    return { requestHeaders: headers };
  },
  { urls: ['<all_urls>'] },
  ['blocking', 'requestHeaders']
);

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.type !== 'main_frame') return {};

    let parsed;
    try {
      parsed = new URL(details.url);
    } catch (e) {
      return {};
    }

    const host = normalizeHostname(parsed.hostname);
    if (!host) return {};

    if (isDangerousHostname(host)) {
      sessionStats.requestsSanitized++;
      persistStats();
      console.warn('[PVF] Blocked dangerous navigation:', details.url);
      return { cancel: true };
    }

    // Force secure transport where possible.
    if (parsed.protocol === 'http:' && !isLocalAddress(host)) {
      const secureUrl = `https://${host}${parsed.pathname || '/'}${parsed.search || ''}${parsed.hash || ''}`;
      sessionStats.requestsSanitized++;
      persistStats();
      return { redirectUrl: secureUrl };
    }

    return {};
  },
  { urls: ['<all_urls>'] },
  ['blocking']
);

// ─── Cookie Policy Enforcement ──────────────────────────────────────────────

chrome.cookies.onChanged.addListener((changeInfo) => {
  if (!changeInfo || changeInfo.removed || !changeInfo.cookie) return;

  const cookie = changeInfo.cookie;
  if (!shouldRejectCookie(cookie)) return;

  removeCookieWithPolicy(cookie, 'NON_ESSENTIAL_COOKIE_POLICY');
});

// ─── Startup ─────────────────────────────────────────────────────────────────

chrome.runtime.onStartup.addListener(() => {
  console.log('[PVF] Browser started — creating new session.');
  createNewSession();
  configureSecurityRules();
});

chrome.runtime.onInstalled.addListener(() => {
  console.log('[PVF] Extension installed — initializing session.');
  initSession();
  configureSecurityRules();
});

initSession();
configureSecurityRules();
