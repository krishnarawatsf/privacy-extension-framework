// run-all.js
// One-click multi-site PVF automation runner.
// Runs test.js for each URL, stores per-site artifacts, and writes an aggregate summary.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const DEFAULT_URLS = [
  'https://amiunique.org/fingerprint',
  'https://browserleaks.com/canvas',
  'https://uidai.gov.in/',
  'https://www.youtube.com',
  'https://www.royalenfield.com/in/en/home/',
  'https://www.jpmorganchase.com/',
];

function getTargetUrls() {
  const raw = process.env.TEST_URLS;
  if (!raw) return DEFAULT_URLS;
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function slugifyUrl(url) {
  return String(url)
    .replace(/^https?:\/\//i, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
}

function linkifyUrl(url) {
  return `[${url}](${url})`;
}

function normalizeUrlsInText(text) {
  return String(text || '').replace(/https?:\/\/[^\s;,)]+/g, (match) => `<${match}>`);
}

function summarizeSite(url, report) {
  const sessions = Array.isArray(report.sessions) ? report.sessions : [];
  const loadedSessions = sessions.filter((s) => !s.error).length;
  const sessionCookies = sessions.map((s) => (Array.isArray(s.cookies) ? s.cookies.length : 0));
  const minCookies = sessionCookies.length ? Math.min(...sessionCookies) : 0;
  const maxCookies = sessionCookies.length ? Math.max(...sessionCookies) : 0;

  const trends = (report.analysis && Array.isArray(report.analysis.trends))
    ? report.analysis.trends
    : [];
  const avgTrend = trends.length
    ? Math.round(trends.reduce((acc, t) => acc + Number(t.score || 0), 0) / trends.length)
    : null;

  const analysisStatus = report.analysis && report.analysis.status ? report.analysis.status : null;
  const canvasMatches = report.analysis ? report.analysis.canvasMatches : null;
  let verdict = analysisStatus || 'INCONCLUSIVE';
  if (!analysisStatus) {
    if (canvasMatches === true) verdict = 'FAIL';
    if (canvasMatches === false) verdict = 'PASS';
  }

  return {
    url,
    verdict,
    loadedSessions,
    totalSessions: sessions.length,
    baselineLoaded: !report.baseline?.error,
    baselineError: report.baseline?.error || null,
    statusReason: report.analysis?.statusReason || null,
    avgTrend,
    sessionCookieRange: `${minCookies}-${maxCookies}`,
  };
}

function writeSummaryMarkdown(summaryPath, run) {
  const lines = [];
  lines.push('# PVF Multi-Site Automation Summary');
  lines.push('');
  lines.push(`- Timestamp: ${run.timestamp}`);
  lines.push(`- Extension path: ${run.extensionPath}`);
  lines.push(`- Total targets: ${run.results.length}`);
  lines.push('');
  lines.push('| URL | Verdict | Loaded Sessions | Baseline | Avg Trend | Cookie Range |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const r of run.results) {
    lines.push(`| ${linkifyUrl(r.url)} | ${r.verdict} | ${r.loadedSessions}/${r.totalSessions} | ${r.baselineLoaded ? 'OK' : 'ERROR'} | ${r.avgTrend ?? 'N/A'} | ${r.sessionCookieRange} |`);
  }
  lines.push('');

  const withErrors = run.results.filter((r) => r.baselineError || r.loadedSessions < r.totalSessions);
  if (withErrors.length) {
    lines.push('## Notes');
    lines.push('');
    for (const r of withErrors) {
      const issues = [];
      if (r.baselineError) issues.push(`baseline error: ${normalizeUrlsInText(r.baselineError)}`);
      if (r.statusReason) issues.push(`status reason: ${normalizeUrlsInText(r.statusReason)}`);
      if (r.loadedSessions < r.totalSessions) issues.push(`session load errors: ${r.loadedSessions}/${r.totalSessions} loaded`);
      lines.push(`- ${linkifyUrl(r.url)}: ${issues.join('; ')}`);
    }
  }

  fs.writeFileSync(summaryPath, `${lines.join('\n')}\n`);
}

function main() {
  const extensionPath = process.argv[2];
  if (!extensionPath) {
    console.error('Usage: node run-all.js /absolute/path/to/pvf-extension');
    process.exit(1);
  }

  const urls = getTargetUrls();
  const automationDir = process.cwd();
  const resultsDir = path.join(automationDir, 'reports');
  fs.mkdirSync(resultsDir, { recursive: true });

  const runResults = [];

  for (const url of urls) {
    console.log('\n============================================================');
    console.log(`Running target: ${url}`);
    console.log('============================================================\n');

    const child = spawnSync(process.execPath, ['test.js', extensionPath], {
      cwd: automationDir,
      env: {
        ...process.env,
        TEST_URL: url,
      },
      stdio: 'inherit',
    });

    if (child.status !== 0) {
      console.error(`test.js exited with non-zero status for ${url}: ${child.status}`);
      runResults.push({
        url,
        verdict: 'ERROR',
        loadedSessions: 0,
        totalSessions: Number(process.env.SESSIONS || 5),
        baselineLoaded: false,
        baselineError: `test.js exited with status ${child.status}`,
        avgTrend: null,
        sessionCookieRange: 'N/A',
      });
      continue;
    }

    const reportPath = path.join(automationDir, 'pvf-report.json');
    const trendsPath = path.join(automationDir, 'pvf-trends.json');
    const slug = slugifyUrl(url);

    if (!fs.existsSync(reportPath)) {
      runResults.push({
        url,
        verdict: 'ERROR',
        loadedSessions: 0,
        totalSessions: Number(process.env.SESSIONS || 5),
        baselineLoaded: false,
        baselineError: 'Missing pvf-report.json after run',
        avgTrend: null,
        sessionCookieRange: 'N/A',
      });
      continue;
    }

    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    runResults.push(summarizeSite(url, report));

    fs.copyFileSync(reportPath, path.join(resultsDir, `${slug}-report.json`));
    if (fs.existsSync(trendsPath)) {
      fs.copyFileSync(trendsPath, path.join(resultsDir, `${slug}-trends.json`));
    }
  }

  const aggregate = {
    timestamp: new Date().toISOString(),
    extensionPath,
    results: runResults,
  };

  const aggregatePath = path.join(resultsDir, 'pvf-aggregate-summary.json');
  const markdownPath = path.join(resultsDir, 'pvf-aggregate-summary.md');

  fs.writeFileSync(aggregatePath, JSON.stringify(aggregate, null, 2));
  writeSummaryMarkdown(markdownPath, aggregate);

  console.log('\n============================================================');
  console.log('Multi-site run complete');
  console.log(`JSON summary: ${aggregatePath}`);
  console.log(`Markdown summary: ${markdownPath}`);
  console.log('============================================================\n');
}

main();