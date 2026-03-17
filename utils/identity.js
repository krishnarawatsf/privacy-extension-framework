// utils/identity.js
// Generates and manages session-based virtual identities

/**
 * Generates a unique session ID using random seed + timestamp.
 * This ID is used to namespace all storage keys, isolating sessions.
 * @returns {string} Base64-encoded session ID
 */
function generateSessionId() {
  const seed = Math.random().toString(36).substring(2);
  const time = Date.now().toString(36);
  const extra = crypto.getRandomValues(new Uint8Array(8))
    .reduce((acc, b) => acc + b.toString(16).padStart(2, '0'), '');
  return btoa(seed + time + extra).replace(/=/g, '');
}

/**
 * Generates a deterministic fingerprint profile.
 * No randomized/noise values are used.
 * @param {string} sessionId
 * @returns {object} Fingerprint override values
 */
function generateFingerprintProfile(sessionId) {
  void sessionId;
  return {
    platform: 'MacIntel',
    hardwareConcurrency: 8,
    vendor: 'Google Inc.',
    languages: ['en-US', 'en'],
    timezoneOffset: -330,
    screenWidth: 1440,
    screenHeight: 900,
    colorDepth: 24,
    pixelRatio: 2,
    webglVendor: 'Google Inc. (Apple)',
    webglRenderer: 'ANGLE (Apple, Apple GPU, OpenGL)',
  };
}

// Export for use in background.js (service worker context)
// (No ES module syntax for MV3 service worker compatibility — use global assignment)
if (typeof self !== 'undefined') {
  self.generateSessionId = generateSessionId;
  self.generateFingerprintProfile = generateFingerprintProfile;
}
