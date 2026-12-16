#!/usr/bin/env node
import { createReadStream, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';

const HELP = `Usage: node scripts/analyze-k6.mjs <k6-raw.json> [options]

Options:
  --phase <name>          k6 phase tag to analyze (default: load)
  --skip <seconds>        drop requests that started in the first N seconds from p99 (default: 0)
  --bin <seconds>         bin width for the throughput table (default: 5)
  --load-seconds <n>      fixed load window; also enables probe recovery-tail analysis
  --probe-phase <name>    phase tag for probes (default: probe)
  --probe-threshold <ms>  slow-probe threshold; defaults to 1.5 × --idle-p99
  --idle-p99 <ms>         idle p99 for this config; threshold becomes 1.5 × value
  --summary <file>        k6 --summary-export file, used for dropped_iterations
  --csv <file>            write the bin table as CSV
  --json <file>           write the aggregate result as JSON
  --help                  show this message
`;

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const options = {
    file: null,
    phase: 'load',
    probePhase: 'probe',
    skipSeconds: 0,
    binSeconds: 5,
    loadSeconds: null,
    probeThreshold: null,
    idleP99: null,
    summary: null,
    csv: null,
    json: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help') {
      process.stdout.write(HELP);
      process.exit(0);
    }
    if (
      arg === '--phase' ||
      arg === '--probe-phase' ||
      arg === '--skip' ||
      arg === '--bin' ||
      arg === '--load-seconds' ||
      arg === '--probe-threshold' ||
      arg === '--idle-p99' ||
      arg === '--summary' ||
      arg === '--csv' ||
      arg === '--json'
    ) {
      const value = argv[i + 1];
      if (value === undefined) fail(`${arg} needs a value`);
      i += 1;
      if (arg === '--phase') options.phase = value;
      if (arg === '--probe-phase') options.probePhase = value;
      if (arg === '--skip') options.skipSeconds = Number(value);
      if (arg === '--bin') options.binSeconds = Number(value);
      if (arg === '--load-seconds') options.loadSeconds = Number(value);
      if (arg === '--probe-threshold') options.probeThreshold = Number(value);
      if (arg === '--idle-p99') options.idleP99 = Number(value);
      if (arg === '--summary') options.summary = value;
      if (arg === '--csv') options.csv = value;
      if (arg === '--json') options.json = value;
      continue;
    }
    if (arg.startsWith('-')) fail(`unknown option: ${arg}`);
    if (options.file !== null) fail(`only one raw file is supported, got ${arg}`);
    options.file = arg;
  }

  if (!options.file) fail('missing k6 raw JSON file\n\n' + HELP);
  if (!Number.isFinite(options.skipSeconds) || options.skipSeconds < 0) fail('--skip must be >= 0');
  if (!Number.isFinite(options.binSeconds) || options.binSeconds <= 0) fail('--bin must be > 0');
  if (options.loadSeconds !== null && (!Number.isFinite(options.loadSeconds) || options.loadSeconds <= 0)) {
    fail('--load-seconds must be > 0');
  }
  if (options.probeThreshold !== null && (!Number.isFinite(options.probeThreshold) || options.probeThreshold <= 0)) {
    fail('--probe-threshold must be > 0');
  }
  if (options.idleP99 !== null && (!Number.isFinite(options.idleP99) || options.idleP99 <= 0)) {
    fail('--idle-p99 must be > 0');
  }
  return options;
}

function quantile(values, q) {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

function statusClass(status) {
  if (status === '0') return 'timeout';
  if (status.startsWith('2')) return '2xx';
  if (status === '429') return '429';
  if (status.startsWith('5')) return '5xx';
  return 'other';
}

async function readPoints(file, phaseSet) {
  const points = [];
  const input = createReadStream(file, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });

  for await (const line of lines) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row.type !== 'Point' || row.metric !== 'http_req_duration') continue;
    const tags = row.data?.tags || row.tags || {};
    const phase = tags.phase || '';
    if (!phaseSet.has(phase)) continue;

    const durationMs = Number(row.data?.value);
    const endMs = Date.parse(row.data?.time);
    if (!Number.isFinite(durationMs) || !Number.isFinite(endMs)) continue;

    points.push({
      phase,
      startMs: endMs - durationMs,
      endMs,
      durationMs,
      status: String(tags.status ?? '0'),
      config: tags.config || 'unknown',
    });
  }

  return points;
}

function summarize(points) {
  const durations2xx = points
    .filter((point) => point.status.startsWith('2'))
    .map((point) => point.durationMs);
  const onTime = points.filter(
    (point) => point.status.startsWith('2') && point.durationMs <= 2000,
  ).length;

  const byStatus = {};
  const byClass = { '2xx': 0, '429': 0, '5xx': 0, timeout: 0, other: 0 };
  for (const point of points) {
    byStatus[point.status] = (byStatus[point.status] || 0) + 1;
    byClass[statusClass(point.status)] += 1;
  }

  return {
    requests: points.length,
    byStatus,
    byClass,
    onTime,
    durations2xx,
  };
}

function binPoints(points, binSeconds) {
  if (points.length === 0) return [];
  const minStart = Math.min(...points.map((point) => point.startMs));
  const maxStart = Math.max(...points.map((point) => point.startMs));
  const binMs = binSeconds * 1000;
  const binCount = Math.floor((maxStart - minStart) / binMs) + 1;
  const bins = Array.from({ length: binCount }, (_, index) => ({
    index,
    startMs: minStart + index * binMs,
    count: 0,
    '2xx': 0,
    '429': 0,
    '5xx': 0,
    timeout: 0,
    other: 0,
    onTime: 0,
    durations2xx: [],
  }));

  for (const point of points) {
    const index = Math.floor((point.startMs - minStart) / binMs);
    const bin = bins[index];
    if (!bin) continue;
    bin.count += 1;
    bin[statusClass(point.status)] += 1;
    if (point.status.startsWith('2')) {
      bin.durations2xx.push(point.durationMs);
      if (point.durationMs <= 2000) bin.onTime += 1;
    }
  }

  return bins;
}

function analyzeProbes(probePoints, loadStopMs, thresholdMs) {
  const slow = [];
  let ignored429 = 0;

  for (const point of probePoints) {
    // Recovery tail only cares about probes that finish after the load stops.
    if (point.endMs <= loadStopMs) continue;

    const cls = statusClass(point.status);
    if (cls === '429') {
      // A probe that lands just as load stops can be shed while the queue
      // drains. That is not recovery evidence; ignore it for one second.
      if (point.startMs < loadStopMs + 1000) {
        ignored429 += 1;
        continue;
      }
      slow.push(point);
      continue;
    }

    const failed = cls === '5xx' || cls === 'timeout';
    if (failed || point.durationMs > thresholdMs) slow.push(point);
  }

  const lastSlowEndMs = slow.reduce(
    (latest, point) => Math.max(latest, point.endMs),
    loadStopMs,
  );

  return {
    thresholdMs,
    probeRequests: probePoints.length,
    slowAfterStop: slow.length,
    ignored429,
    recoveryTailSeconds: Math.max(0, (lastSlowEndMs - loadStopMs) / 1000),
  };
}

function formatNumber(value, digits = 2) {
  return Number.isFinite(value) ? value.toFixed(digits) : 'n/a';
}

function formatP99(durations) {
  const value = quantile(durations, 0.99);
  return Number.isFinite(value) ? `${value.toFixed(1)} ms` : 'n/a';
}

const options = parseArgs(process.argv.slice(2));
const allPoints = await readPoints(options.file, new Set([options.phase, options.probePhase]));
if (allPoints.length === 0) {
  fail(`no http_req_duration points with phase=${JSON.stringify(options.phase)} in ${options.file}`);
}

const loadAll = allPoints.filter((point) => point.phase === options.phase);
if (loadAll.length === 0) {
  fail(`no http_req_duration points with phase=${JSON.stringify(options.phase)} in ${options.file}`);
}
const probePoints = allPoints.filter((point) => point.phase === options.probePhase);

const loadStartMs = Math.min(...loadAll.map((point) => point.startMs));
let loadStopMs = null;
let loadPoints = loadAll;
if (options.loadSeconds !== null) {
  loadStopMs = loadStartMs + options.loadSeconds * 1000;
  loadPoints = loadAll.filter(
    (point) => point.startMs >= loadStartMs && point.startMs < loadStopMs,
  );
  if (loadPoints.length === 0) fail('no load requests inside --load-seconds window');
}

const cutoffMs = loadStartMs + options.skipSeconds * 1000;
const p99Points = options.skipSeconds > 0
  ? loadPoints.filter((point) => point.startMs >= cutoffMs)
  : loadPoints;
if (p99Points.length === 0) fail('all requests were excluded by --skip');

const config = loadPoints[0].config;
const spanSeconds =
  options.loadSeconds ??
  (Math.max(...loadPoints.map((point) => point.startMs)) -
    Math.min(...loadPoints.map((point) => point.startMs))) /
    1000;
const summary = summarize(loadPoints);
const p99Durations = p99Points
  .filter((point) => point.status.startsWith('2'))
  .map((point) => point.durationMs);
const p50 = quantile(p99Durations, 0.5);
const p95 = quantile(p99Durations, 0.95);
const p99 = quantile(p99Durations, 0.99);
const p999 = quantile(p99Durations, 0.999);
const max = p99Durations.length > 0 ? Math.max(...p99Durations) : NaN;
const goodputRps = spanSeconds > 0 ? summary.onTime / spanSeconds : NaN;
const bins = binPoints(loadPoints, options.binSeconds);

const probeThreshold =
  options.probeThreshold ?? (options.idleP99 !== null ? options.idleP99 * 1.5 : null);
const probes =
  loadStopMs !== null && probeThreshold !== null && probePoints.length > 0
    ? analyzeProbes(probePoints, loadStopMs, probeThreshold)
    : null;

let droppedIterations = null;
if (options.summary) {
  const exported = JSON.parse(await readFile(options.summary, 'utf8'));
  // k6 --summary-export puts the count directly on the metric object; older
  // tooling used a values wrapper. Read both, never default to 0.
  const dropped = exported.metrics?.dropped_iterations;
  const count = dropped?.count ?? dropped?.values?.count;
  droppedIterations = count === undefined ? null : Number(count);
}

const statusText = Object.entries(summary.byStatus)
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([status, count]) => `${status}=${count}`)
  .join('  ');

process.stdout.write(`phase: ${options.phase}\n`);
process.stdout.write(`config: ${config}\n`);
process.stdout.write(
  `samples: ${summary.requests}  span: ${formatNumber(spanSeconds, 1)} s  skip: ${options.skipSeconds} s (p99 only)\n`,
);
process.stdout.write(`status: ${statusText}\n`);
process.stdout.write(
  `2xx p50/p95/p99/p99.9/max: ${formatNumber(p50, 1)} / ${formatNumber(p95, 1)} / ${formatNumber(p99, 1)} / ${formatNumber(p999, 1)} / ${formatNumber(max, 1)} ms\n`,
);
process.stdout.write(
  `on-time goodput (2xx <= 2000 ms): ${summary.onTime} requests  ${formatNumber(goodputRps, 2)} req/s\n`,
);
if (probes !== null) {
  process.stdout.write(
    `probe threshold: ${formatNumber(probes.thresholdMs, 1)} ms  slow after stop: ${probes.slowAfterStop}  ignored 429: ${probes.ignored429}\n`,
  );
  process.stdout.write(`recovery tail: ${formatNumber(probes.recoveryTailSeconds, 1)} s\n`);
}
if (droppedIterations !== null) {
  process.stdout.write(`dropped_iterations: ${droppedIterations}${droppedIterations === 0 ? ' (valid)' : ' (INVALID RUN)'}\n`);
} else if (options.summary) {
  process.stdout.write('dropped_iterations: unknown (not in summary)\n');
}

process.stdout.write(`\n${options.binSeconds}s bins\n`);
process.stdout.write('| t (s) | offered/s | 2xx/s | 429/s | 5xx/s | timeout/s | p99 2xx |\n');
process.stdout.write('|---:|---:|---:|---:|---:|---:|---:|\n');
for (const bin of bins) {
  const rate = (count) => formatNumber(count / options.binSeconds, 2);
  const t = (bin.startMs - loadStartMs) / 1000;
  process.stdout.write(
    `| ${formatNumber(t, 0)} | ${rate(bin.count)} | ${rate(bin['2xx'])} | ${rate(bin['429'])} | ${rate(bin['5xx'])} | ${rate(bin.timeout)} | ${formatP99(bin.durations2xx)} |\n`,
  );
}

if (options.csv) {
  const rows = ['t_seconds,offered_per_s,twoxx_per_s,four29_per_s,fivexx_per_s,timeout_per_s,on_time_goodput_per_s,p99_2xx_ms'];
  for (const bin of bins) {
    const p99Bin = quantile(bin.durations2xx, 0.99);
    rows.push(
      [
        ((bin.startMs - loadStartMs) / 1000).toFixed(2),
        (bin.count / options.binSeconds).toFixed(4),
        (bin['2xx'] / options.binSeconds).toFixed(4),
        (bin['429'] / options.binSeconds).toFixed(4),
        (bin['5xx'] / options.binSeconds).toFixed(4),
        (bin.timeout / options.binSeconds).toFixed(4),
        (bin.onTime / options.binSeconds).toFixed(4),
        Number.isFinite(p99Bin) ? p99Bin.toFixed(3) : '',
      ].join(','),
    );
  }
  writeFileSync(options.csv, `${rows.join('\n')}\n`);
}

if (options.json) {
  writeFileSync(
    options.json,
    `${JSON.stringify(
      {
        phase: options.phase,
        config,
        skipSeconds: options.skipSeconds,
        loadSeconds: options.loadSeconds,
        requests: summary.requests,
        byStatus: summary.byStatus,
        byClass: summary.byClass,
        spanSeconds,
        p50Ms: p50,
        p95Ms: p95,
        p99Ms: p99,
        p999Ms: p999,
        maxMs: max,
        onTimeGoodputRequests: summary.onTime,
        onTimeGoodputRps: goodputRps,
        probe: probes,
        droppedIterations,
      },
      null,
      2,
    )}\n`,
  );
}

if (options.summary && droppedIterations !== 0) {
  process.exitCode = 2;
}
