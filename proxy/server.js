// proxy/server.js
// Node.js privacy proxy — sanitizes HTTP headers, cookies, and tracking params.
// Run with: node server.js

const express = require('express');
const { createProxyMiddleware } = require('http-proxy-middleware');

const app = express();
const PORT = 3000;
const TARGET = process.env.TARGET_SITE || 'https://india.gov.in';

// ── Tracking param blocklist ───────────────────────────────────────────────
const TRACKING_PARAMS = [
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'fbclid', 'gclid', 'msclkid', 'twclid', '_ga', 'ref', 'mc_cid', 'mc_eid',
];

// ── Headers to strip from outgoing requests ────────────────────────────────
const STRIP_REQUEST_HEADERS = [
  'referer', 'origin', 'x-client-data', 'x-requested-with',
  'x-forwarded-for', 'x-real-ip',
];

// ── Headers to strip from responses ───────────────────────────────────────
const STRIP_RESPONSE_HEADERS = [
  'etag', 'last-modified', 'server', 'x-powered-by', 'x-request-id',
];

// ── Request sanitizer middleware ───────────────────────────────────────────
app.use((req, res, next) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  // Strip tracking query parameters
  let stripped = false;
  TRACKING_PARAMS.forEach(param => {
    if (url.searchParams.has(param)) {
      url.searchParams.delete(param);
      stripped = true;
    }
  });

  if (stripped) {
    req.url = url.pathname + (url.search || '');
    console.log(`[PVF Proxy] Stripped tracking params → ${req.url}`);
  }

  next();
});

// ── Proxy middleware ───────────────────────────────────────────────────────
app.use('/', createProxyMiddleware({
  target: TARGET,
  changeOrigin: true,
  selfHandleResponse: false,

  onProxyReq: (proxyReq, req, res) => {
    // Strip tracking request headers
    STRIP_REQUEST_HEADERS.forEach(h => proxyReq.removeHeader(h));

    // Log sanitized request
    console.log(`[PVF Proxy] → ${req.method} ${req.url}`);
  },

  onProxyRes: (proxyRes, req, res) => {
    // Strip tracking response headers
    STRIP_RESPONSE_HEADERS.forEach(h => delete proxyRes.headers[h]);

    // Cookie sanitization — remove persistent tracking cookies
    if (proxyRes.headers['set-cookie']) {
      proxyRes.headers['set-cookie'] = proxyRes.headers['set-cookie'].map(cookie => {
        return cookie
          .replace(/Expires=[^;]+;?\s*/gi, '')   // Remove expiry → makes cookie session-only
          .replace(/Max-Age=[^;]+;?\s*/gi, '')    // Remove max-age
          .replace(/SameSite=[^;]+;?\s*/gi, 'SameSite=Strict; ') // Enforce strict
          .replace(/Domain=[^;]+;?\s*/gi, '');    // Remove domain (prevents cross-domain sharing)
      });
    }

    // CSP relaxation (optional — remove if sites break)
    delete proxyRes.headers['content-security-policy'];
    delete proxyRes.headers['x-frame-options'];

    console.log(`[PVF Proxy] ← ${proxyRes.statusCode} ${req.url}`);
  },

  onError: (err, req, res) => {
    console.error('[PVF Proxy] Error:', err.message);
    res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end('PVF Proxy Error: ' + err.message);
  },
}));

app.listen(PORT, () => {
  console.log(`\n[PVF Proxy] Running on http://localhost:${PORT}`);
  console.log(`[PVF Proxy] Proxying → ${TARGET}`);
  console.log('[PVF Proxy] Stripping tracking headers, cookies, and URL params.\n');
});
