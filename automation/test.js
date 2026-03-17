// automation/test.js
// Puppeteer-based evaluation script for the Privacy Virtualization Framework.
// Tests cookie behavior, fingerprint stability, and session linkability.
// Run: node test.js

const puppeteer = require('puppeteer');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const path = require('path');

const TEST_URL = process.env.TEST_URL || 'https://amiunique.org/fingerprint';
const SESSIONS = Number(process.env.SESSIONS || 5); // Number of simulated sessions

function numberSimilarity(a, b, maxDelta) {
  if (typeof a !== 'number' || typeof b !== 'number') return 0;
  const delta = Math.abs(a - b);
  return Math.max(0, 1 - delta / maxDelta);
}

function textSimilarity(a, b) {
  return String(a || '') === String(b || '') ? 1 : 0;
}

function sha256(input) {
  return crypto.createHash('sha256').update(String(input || '')).digest('hex');
}

function classifyRunStatus(baseline, sessions, canvasMatches, hasComparableCanvas) {
  const baselineError = baseline && baseline.error ? baseline.error : '';
  const sessionErrors = (sessions || []).map((s) => (s && s.error ? s.error : '')).filter(Boolean);
  const hasSuccessfulSession = (sessions || []).some((s) => !s.error);

  const blockedIndicators = ['ERR_HTTP2_PROTOCOL_ERROR', 'ERR_BLOCKED_BY_CLIENT', 'ERR_CONNECTION_RESET', 'ERR_CONNECTION_CLOSED'];
  const baselineBlockedLike = blockedIndicators.some((needle) => baselineError.includes(needle));
  const allBlockedLike = sessionErrors.length > 0
    && sessionErrors.every((msg) => blockedIndicators.some((needle) => msg.includes(needle)));
  const someBlockedLike = sessionErrors.some((msg) => blockedIndicators.some((needle) => msg.includes(needle)));

  if (baselineBlockedLike && !hasSuccessfulSession && (allBlockedLike || someBlockedLike || sessionErrors.length === 0)) {
    return { status: 'BLOCKED', reason: 'Navigation blocked by remote site/network policy' };
  }

  if (!hasComparableCanvas) {
    return { status: 'INCONCLUSIVE', reason: 'Insufficient successful sessions with comparable canvas data' };
  }

  if (canvasMatches === true) {
    return { status: 'FAIL', reason: 'Canvas fingerprint stayed stable across sessions' };
  }

  return { status: 'PASS', reason: 'Canvas fingerprint varied across sessions' };
}

function createTempProfileDir(sessionNumber) {
  const prefix = path.join(os.tmpdir(), `pvf-session-${sessionNumber}-`);
  return fs.mkdtempSync(prefix);
}

function calculateLinkabilityScore(current, previous, canvasEqual) {
  if (!current || !previous) return 0;

  const weights = {
    platform: 0.16,
    hardwareConcurrency: 0.12,
    language: 0.12,
    timezoneOffset: 0.10,
    screen: 0.16,
    vendor: 0.14,
    canvas: 0.20,
  };

  let similarity = 0;
  similarity += textSimilarity(current.platform, previous.platform) * weights.platform;
  similarity += numberSimilarity(current.hardwareConcurrency, previous.hardwareConcurrency, 8) * weights.hardwareConcurrency;
  similarity += textSimilarity(current.language, previous.language) * weights.language;
  similarity += numberSimilarity(current.timezoneOffset, previous.timezoneOffset, 720) * weights.timezoneOffset;
  similarity += textSimilarity(`${current.screenWidth}x${current.screenHeight}`, `${previous.screenWidth}x${previous.screenHeight}`) * weights.screen;
  similarity += textSimilarity(current.vendor, previous.vendor) * weights.vendor;
  similarity += (canvasEqual ? 1 : 0) * weights.canvas;

  return Math.round(similarity * 100);
}

// ── Utility ────────────────────────────────────────────────────────────────

function log(msg) {
  const ts = new Date().toISOString().substring(11, 19);
  console.log(`[${ts}] ${msg}`);
}

function logSeparator(label) {
  console.log('\n' + '─'.repeat(60));
  console.log(`  ${label}`);
  console.log('─'.repeat(60));
}

// ── Per-Session Evaluation ─────────────────────────────────────────────────

async function runSession(sessionNumber, extensionPath) {
  logSeparator(`SESSION ${sessionNumber}`);

  const profileDir = createTempProfileDir(sessionNumber);
  log(`Using temp profile: ${profileDir}`);

  const browser = await puppeteer.launch({
    headless: 'new',
    userDataDir: profileDir,
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
      '--no-sandbox',
      '--disable-setuid-sandbox',
    ],
  });

  const page = await browser.newPage();
  const results = { sessionNumber, cookies: [], localStorage: {}, userAgent: '', fingerprintHash: '' };

  try {
    log(`Navigating to ${TEST_URL}...`);
    await page.goto(TEST_URL, { waitUntil: 'networkidle2', timeout: 30000 });

    // Collect cookies
    results.cookies = await page.cookies();
    log(`Cookies found: ${results.cookies.length}`);
    results.cookies.forEach(c => {
      log(`  Cookie: ${c.name} | session=${!c.expires || c.expires === -1} | domain=${c.domain}`);
    });

    // Collect localStorage keys
    results.localStorage = await page.evaluate(() => {
      const data = {};
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        data[key] = localStorage.getItem(key);
      }
      return data;
    });
    log(`localStorage keys: ${Object.keys(results.localStorage).length}`);

    // Collect navigator/fingerprint data
    results.fingerprintData = await page.evaluate(() => ({
      platform: navigator.platform,
      hardwareConcurrency: navigator.hardwareConcurrency,
      vendor: navigator.vendor,
      language: navigator.language,
      userAgent: navigator.userAgent,
      screenWidth: screen.width,
      screenHeight: screen.height,
      colorDepth: screen.colorDepth,
      timezoneOffset: new Date().getTimezoneOffset(),
    }));

    log('Fingerprint data collected:');
    Object.entries(results.fingerprintData).forEach(([k, v]) => log(`  ${k}: ${v}`));

    // Canvas fingerprint test
    const canvasDataUrl = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 200; canvas.height = 50;
      const ctx = canvas.getContext('2d');
      ctx.textBaseline = 'top';
      ctx.font = '14px Arial';
      ctx.fillText('PVF test 1234 ❤', 2, 2);
      return canvas.toDataURL();
    });
    results.canvasFingerprintPrefix = canvasDataUrl.substring(0, 80);
    results.canvasFingerprintHash = sha256(canvasDataUrl);
    log(`Canvas fingerprint prefix: ${results.canvasFingerprintPrefix}`);
    log(`Canvas fingerprint hash: ${results.canvasFingerprintHash}`);

  } catch (err) {
    log(`Error during session: ${err.message}`);
    results.error = err.message;
  }

  await browser.close();
  fs.rmSync(profileDir, { recursive: true, force: true });
  return results;
}

// ── Basic Session Test (no extension, for baseline) ────────────────────────

async function runBaselineSession() {
  logSeparator('BASELINE (no extension)');
  const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
  const page = await browser.newPage();
  const results = { sessionNumber: 'baseline' };

  try {
    await page.goto(TEST_URL, { waitUntil: 'networkidle2', timeout: 30000 });
    results.cookies = await page.cookies();
    results.fingerprintData = await page.evaluate(() => ({
      platform: navigator.platform,
      hardwareConcurrency: navigator.hardwareConcurrency,
      vendor: navigator.vendor,
      language: navigator.language,
      screenWidth: screen.width,
      screenHeight: screen.height,
    }));
    const canvasDataUrl = await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 200; c.height = 50;
      const ctx = c.getContext('2d');
      ctx.fillText('PVF test 1234 ❤', 2, 2);
      return c.toDataURL();
    });
    results.canvasFingerprintPrefix = canvasDataUrl.substring(0, 80);
    results.canvasFingerprintHash = sha256(canvasDataUrl);
    log(`Baseline cookies: ${results.cookies.length}`);
    log(`Baseline canvas prefix: ${results.canvasFingerprintPrefix}`);
    log(`Baseline canvas hash: ${results.canvasFingerprintHash}`);
  } catch (err) {
    log('Baseline error: ' + err.message);
    results.error = err.message;
  }

  await browser.close();
  return results;
}

// ── Linkability Analysis ───────────────────────────────────────────────────

function analyzeResults(baseline, sessions) {
  logSeparator('EVALUATION RESULTS');

  // Cookie analysis
  const sessionCookieCounts = sessions.map(s => s.cookies ? s.cookies.length : 0);
  const persistentCookies = sessions.map(s =>
    s.cookies ? s.cookies.filter(c => c.expires && c.expires > 0).length : 0
  );
  console.log(`\n📊 Cookie Analysis`);
  console.log(`  Baseline cookies: ${baseline.cookies ? baseline.cookies.length : 'N/A'}`);
  sessions.forEach((s, i) => {
    console.log(`  Session ${i + 1} cookies: ${s.cookies ? s.cookies.length : 'N/A'} (persistent: ${persistentCookies[i]})`);
  });

  // Accepted vs rejected cookies (simple viewer summary)
  const baselineCookieNames = new Set((baseline.cookies || []).map((c) => c.name));
  const sessionCookieNames = new Set(
    sessions.flatMap((s) => (s.cookies || []).map((c) => c.name))
  );
  const acceptedCookieNames = Array.from(sessionCookieNames).sort();
  const rejectedCookieNames = Array.from(baselineCookieNames)
    .filter((name) => !sessionCookieNames.has(name))
    .sort();
  const newInSessionsCookieNames = Array.from(sessionCookieNames)
    .filter((name) => !baselineCookieNames.has(name))
    .sort();

  console.log(`\n🍪 Cookie Decision Summary`);
  console.log(`  Accepted (${acceptedCookieNames.length}): ${acceptedCookieNames.length ? acceptedCookieNames.join(', ') : 'none'}`);
  console.log(`  Rejected (${rejectedCookieNames.length}): ${rejectedCookieNames.length ? rejectedCookieNames.join(', ') : 'none'}`);
  console.log(`  New in sessions (${newInSessionsCookieNames.length}): ${newInSessionsCookieNames.length ? newInSessionsCookieNames.join(', ') : 'none'}`);

  // Canvas fingerprint linkability
  console.log(`\n🎨 Canvas Fingerprint Linkability`);
  const validCanvasHashes = sessions
    .map((s) => s.canvasFingerprintHash)
    .filter((h) => typeof h === 'string' && h.length > 0);
  const hasComparableCanvas = validCanvasHashes.length >= 2;
  const canvasMatches = hasComparableCanvas
    ? validCanvasHashes.every((h) => h === validCanvasHashes[0])
    : null;
  if (!hasComparableCanvas) {
    console.log('  ⚠ INCONCLUSIVE: Need at least 2 successful sessions with canvas hashes');
  } else if (canvasMatches) {
    console.log('  ❌ FAIL: Canvas fingerprint is SAME across sessions (linkable)');
  } else {
    console.log('  ✅ PASS: Canvas fingerprint DIFFERS across sessions (not linkable)');
  }
  console.log(`  Baseline prefix: ${baseline.canvasFingerprintPrefix}`);
  console.log(`  Baseline hash:   ${baseline.canvasFingerprintHash}`);
  sessions.forEach((s, i) => {
    console.log(`  Session ${i + 1} prefix: ${s.canvasFingerprintPrefix}`);
    console.log(`  Session ${i + 1} hash:   ${s.canvasFingerprintHash}`);
  });

  // Navigator spoofing
  console.log(`\n🖥️ Navigator Spoofing`);
  if (baseline.fingerprintData) {
    sessions.forEach((s, i) => {
      const differs = JSON.stringify(s.fingerprintData) !== JSON.stringify(baseline.fingerprintData);
      console.log(`  Session ${i + 1} vs baseline: ${differs ? '✅ DIFFERS' : '❌ SAME'}`);
    });
  }

  // Overall verdict
  console.log(`\n🏁 Overall Verdict`);
  if (!hasComparableCanvas) {
    console.log('  ⚠ INCONCLUSIVE — Not enough successful sessions to evaluate linkability');
  } else {
    const allDifferent = !canvasMatches;
    console.log(allDifferent
      ? '  ✅ PASS — Sessions appear unlinkable via fingerprint'
      : '  ❌ FAIL — Some fingerprint signals are linkable across sessions');
  }

  // Session trend analysis
  console.log(`\n📉 Linkability Score Trend (Session-to-Session)`);
  const trends = [];
  for (let i = 1; i < sessions.length; i++) {
    const previous = sessions[i - 1];
    const current = sessions[i];
    const canvasEqual = previous.canvasFingerprintHash === current.canvasFingerprintHash;
    const score = calculateLinkabilityScore(current.fingerprintData, previous.fingerprintData, canvasEqual);
    trends.push({
      fromSession: previous.sessionNumber,
      toSession: current.sessionNumber,
      score,
    });
    console.log(`  Session ${previous.sessionNumber} -> ${current.sessionNumber}: ${score}/100`);
  }

  if (trends.length) {
    const avg = Math.round(trends.reduce((sum, t) => sum + t.score, 0) / trends.length);
    const max = Math.max(...trends.map(t => t.score));
    const min = Math.min(...trends.map(t => t.score));
    console.log(`  Average: ${avg}/100 | Min: ${min}/100 | Max: ${max}/100`);
  }

  console.log('\n' + '─'.repeat(60) + '\n');

  const runStatus = classifyRunStatus(baseline, sessions, canvasMatches, hasComparableCanvas);
  console.log(`\n🧾 Run Status`);
  console.log(`  ${runStatus.status}: ${runStatus.reason}`);

  return {
    status: runStatus.status,
    statusReason: runStatus.reason,
    canvasMatches,
    trends,
    acceptedCookieNames,
    rejectedCookieNames,
    newInSessionsCookieNames,
  };
}

// ── Main ───────────────────────────────────────────────────────────────────

(async () => {
  const extensionPath = process.argv[2] || '../pvf-extension';
  log(`PVF Evaluation Suite`);
  log(`Testing URL: ${TEST_URL}`);
  log(`Extension path: ${extensionPath}`);
  log(`Running ${SESSIONS} sessions\n`);

  const baseline = await runBaselineSession();

  const sessionResults = [];
  for (let i = 1; i <= SESSIONS; i++) {
    const result = await runSession(i, extensionPath);
    sessionResults.push(result);
  }

  const analysis = analyzeResults(baseline, sessionResults);

  // Save report
  const report = { timestamp: new Date().toISOString(), baseline, sessions: sessionResults, analysis };
  fs.writeFileSync('pvf-report.json', JSON.stringify(report, null, 2));
  log('Report saved to pvf-report.json');

  if (analysis && analysis.trends) {
    fs.writeFileSync('pvf-trends.json', JSON.stringify(analysis.trends, null, 2));
    log('Trend report saved to pvf-trends.json');
  }
})();
