#!/usr/bin/env node
import { createReadStream, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';

const HELP = `Usage: node scripts/analyze-k6.mjs <k6-raw.json> [options]

Options:
  --phase <name>       k6 phase tag to analyze (default: load)
  --skip <seconds>     drop requests that started in the first N seconds (default: 0)
  --bin <seconds>      bin width for the throughput table (default: 5)
  --summary <file>     k6 --summary-export file, used for dropped_iterations
  --csv <file>         write the bin table as CSV
  --json <file>        write the aggregate result as JSON
  --help               show this message
`;

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const options = {
    file: null,
    phase: 'load',
    skipSeconds: 0,
    binSeconds: 5,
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
    if (arg === '--phase' || arg === '--skip' || arg === '--bin' || arg === '--summary' || arg === '--csv' || arg === '--json') {
      const value = argv[i + 1];
      if (value === undefined) fail(`${arg} needs a value`);
      i += 1;
      if (arg === '--phase') options.phase = value;
      if (arg === '--skip') options.skipSeconds = Number(value);
      if (arg === '--bin') options.binSeconds = Number(value);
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

async function readPoints(file, phase) {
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
    if ((tags.phase || '') !== phase) continue;

    const durationMs = Number(row.data?.value);
    const endMs = Date.parse(row.data?.time);
    if (!Number.isFinite(durationMs) || !Number.isFinite(endMs)) continue;

    points.push({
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

function formatNumber(value, digits = 2) {
  return Number.isFinite(value) ? value.toFixed(digits) : 'n/a';
}

function formatP99(durations) {
  const value = quantile(durations, 0.99);
  return Number.isFinite(value) ? `${value.toFixed(1)} ms` : 'n/a';
}

const options = parseArgs(process.argv.slice(2));
const allPoints = await readPoints(options.file, options.phase);
if (allPoints.length === 0) {
  fail(`no http_req_duration points with phase=${JSON.stringify(options.phase)} in ${options.file}`);
}

const runStartMs = Math.min(...allPoints.map((point) => point.startMs));
const cutoffMs = runStartMs + options.skipSeconds * 1000;
const points = allPoints.filter((point) => point.startMs >= cutoffMs);
if (points.length === 0) fail('all requests were excluded by --skip');

const config = points[0].config;
const spanSeconds = (Math.max(...points.map((point) => point.startMs)) - Math.min(...points.map((point) => point.startMs))) / 1000;
const summary = summarize(points);
const p50 = quantile(summary.durations2xx, 0.5);
const p95 = quantile(summary.durations2xx, 0.95);
const p99 = quantile(summary.durations2xx, 0.99);
const p999 = quantile(summary.durations2xx, 0.999);
const max = summary.durations2xx.length > 0 ? Math.max(...summary.durations2xx) : NaN;
const goodputRps = spanSeconds > 0 ? summary.onTime / spanSeconds : NaN;
const bins = binPoints(points, options.binSeconds);

let droppedIterations = null;
if (options.summary) {
  const exported = JSON.parse(await readFile(options.summary, 'utf8'));
  droppedIterations = exported.metrics?.dropped_iterations?.values?.count ?? 0;
}

const statusText = Object.entries(summary.byStatus)
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([status, count]) => `${status}=${count}`)
  .join('  ');

process.stdout.write(`phase: ${options.phase}\n`);
process.stdout.write(`config: ${config}\n`);
process.stdout.write(`samples: ${summary.requests}  span: ${formatNumber(spanSeconds, 1)} s  skip: ${options.skipSeconds} s\n`);
process.stdout.write(`status: ${statusText}\n`);
process.stdout.write(
  `2xx p50/p95/p99/p99.9/max: ${formatNumber(p50, 1)} / ${formatNumber(p95, 1)} / ${formatNumber(p99, 1)} / ${formatNumber(p999, 1)} / ${formatNumber(max, 1)} ms\n`,
);
process.stdout.write(
  `on-time goodput (2xx <= 2000 ms): ${summary.onTime} requests  ${formatNumber(goodputRps, 2)} req/s\n`,
);
if (droppedIterations !== null) {
  process.stdout.write(`dropped_iterations: ${droppedIterations}${droppedIterations === 0 ? ' (valid)' : ' (INVALID RUN)'}\n`);
}

process.stdout.write(`\n${options.binSeconds}s bins\n`);
process.stdout.write('| t (s) | offered/s | 2xx/s | 429/s | 5xx/s | timeout/s | p99 2xx |\n');
process.stdout.write('|---:|---:|---:|---:|---:|---:|---:|\n');
for (const bin of bins) {
  const rate = (count) => formatNumber(count / options.binSeconds, 2);
  const t = (bin.startMs - runStartMs) / 1000;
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
        ((bin.startMs - runStartMs) / 1000).toFixed(2),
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
        droppedIterations,
      },
      null,
      2,
    )}\n`,
  );
}

if (droppedIterations !== null && droppedIterations !== 0) {
  process.exitCode = 2;
}
