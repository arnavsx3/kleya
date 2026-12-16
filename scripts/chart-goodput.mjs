#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';

const HELP = `Usage: node scripts/chart-goodput.mjs <out.svg> <label=csv> [<label=csv> ...] [--c0 <rps>] [--trim-last <n>] [--subtitle <text>]

Plots on-time goodput against offered load from analyze-k6 CSV output.
The CSV must have the t_seconds,offered_per_s,on_time_goodput_per_s columns.
--trim-last drops the final N bins of each series (partial bins at ramp end).
--subtitle sets the setup label under the title.

Example:
  node scripts/chart-goodput.mjs results/summary/goodput-vs-offered.svg \\
    C=results/summary/knee-C-....csv A=results/summary/knee-A-....csv --c0 120 --trim-last 1
`;

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const options = {
    out: null,
    series: [],
    c0: null,
    trimLast: 0,
    subtitle:
      'Local stack, 8 vCPU; k6 open loop; 5 RPS probe excluded; knee ramps 10→200 RPS over 120 s, 20 s hold',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help') {
      process.stdout.write(HELP);
      process.exit(0);
    }
    if (arg === '--c0' || arg === '--trim-last' || arg === '--subtitle') {
      const value = argv[i + 1];
      if (value === undefined) fail(`${arg} needs a value`);
      if (arg === '--c0') options.c0 = Number(value);
      if (arg === '--trim-last') options.trimLast = Number(value);
      if (arg === '--subtitle') options.subtitle = value;
      i += 1;
      continue;
    }
    if (arg.startsWith('-')) fail(`unknown option: ${arg}`);
    if (options.out === null) {
      options.out = arg;
      continue;
    }
    const separator = arg.indexOf('=');
    if (separator <= 0) fail(`series must be label=csv, got ${arg}`);
    options.series.push({ label: arg.slice(0, separator), file: arg.slice(separator + 1) });
  }
  if (options.out === null) fail('missing output SVG path\n\n' + HELP);
  if (options.series.length === 0) fail('missing series\n\n' + HELP);
  if (options.c0 !== null && !Number.isFinite(options.c0)) fail('--c0 must be a number');
  if (!Number.isInteger(options.trimLast) || options.trimLast < 0) fail('--trim-last must be an integer >= 0');
  return options;
}

function parseCsv(file) {
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  const header = lines[0].split(',');
  const index = (name) => {
    const column = header.indexOf(name);
    if (column < 0) fail(`${file}: missing column ${name}`);
    return column;
  };
  const offeredColumn = index('offered_per_s');
  const goodputColumn = index('on_time_goodput_per_s');

  return lines.slice(1).map((line) => {
    const cells = line.split(',');
    return {
      offered: Number(cells[offeredColumn]),
      goodput: Number(cells[goodputColumn]),
    };
  }).filter((point) => Number.isFinite(point.offered) && Number.isFinite(point.goodput));
}

function roundUp(value, step) {
  return Math.ceil(value / step) * step;
}

function escapeXml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

const options = parseArgs(process.argv.slice(2));
const series = options.series.map(({ label, file }) => {
  const points = parseCsv(file);
  return {
    label,
    points: options.trimLast > 0 ? points.slice(0, Math.max(0, points.length - options.trimLast)) : points,
  };
});
for (const item of series) {
  if (item.points.length === 0) fail(`${item.label}: no usable rows`);
}

const palette = ['#2e6f9e', '#d1495b', '#4f8a5b', '#8a5c9e', '#b07a2a'];
const width = 960;
const height = 560;
const margin = { top: 78, right: 36, bottom: 76, left: 86 };
const plotWidth = width - margin.left - margin.right;
const plotHeight = height - margin.top - margin.bottom;

const maxOffered = Math.max(...series.flatMap((item) => item.points.map((point) => point.offered)));
const maxGoodput = Math.max(...series.flatMap((item) => item.points.map((point) => point.goodput)));
const xMax = roundUp(Math.max(maxOffered, 50), 50);
const yMax = roundUp(Math.max(maxGoodput, 25), 25);
const xTicks = Array.from({ length: Math.floor(xMax / 25) + 1 }, (_, index) => index * 25);
const yTicks = Array.from({ length: Math.floor(yMax / 25) + 1 }, (_, index) => index * 25);

const xScale = (value) => margin.left + (value / xMax) * plotWidth;
const yScale = (value) => margin.top + plotHeight - (value / yMax) * plotHeight;

const parts = [];
parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img">`);
parts.push('<rect width="100%" height="100%" fill="#ffffff"/>');
parts.push(`<text x="${margin.left}" y="32" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="20" font-weight="600" fill="#222">Kleya — on-time goodput vs offered load</text>`);
parts.push(`<text x="${margin.left}" y="54" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="12" fill="#666">${escapeXml(options.subtitle)}</text>`);

for (const tick of yTicks) {
  const y = yScale(tick);
  parts.push(`<line x1="${margin.left}" y1="${y}" x2="${margin.left + plotWidth}" y2="${y}" stroke="#e7e7e7" stroke-width="1"/>`);
  parts.push(`<text x="${margin.left - 10}" y="${y + 4}" text-anchor="end" font-family="system-ui, sans-serif" font-size="11" fill="#555">${tick}</text>`);
}
for (const tick of xTicks) {
  const x = xScale(tick);
  parts.push(`<line x1="${x}" y1="${margin.top}" x2="${x}" y2="${margin.top + plotHeight}" stroke="#e7e7e7" stroke-width="1"/>`);
  parts.push(`<text x="${x}" y="${margin.top + plotHeight + 20}" text-anchor="middle" font-family="system-ui, sans-serif" font-size="11" fill="#555">${tick}</text>`);
}

parts.push(`<line x1="${margin.left}" y1="${margin.top + plotHeight}" x2="${margin.left + plotWidth}" y2="${margin.top + plotHeight}" stroke="#333" stroke-width="1.2"/>`);
parts.push(`<line x1="${margin.left}" y1="${margin.top}" x2="${margin.left}" y2="${margin.top + plotHeight}" stroke="#333" stroke-width="1.2"/>`);
parts.push(`<text x="${margin.left + plotWidth / 2}" y="${height - 22}" text-anchor="middle" font-family="system-ui, sans-serif" font-size="13" fill="#333">offered load (req/s)</text>`);
parts.push(`<text x="22" y="${margin.top + plotHeight / 2}" text-anchor="middle" transform="rotate(-90 22 ${margin.top + plotHeight / 2})" font-family="system-ui, sans-serif" font-size="13" fill="#333">on-time goodput (2xx ≤ 2 s, req/s)</text>`);

if (options.c0 !== null) {
  const x = xScale(options.c0);
  parts.push(`<line x1="${x}" y1="${margin.top}" x2="${x}" y2="${margin.top + plotHeight}" stroke="#999" stroke-width="1.2" stroke-dasharray="5 5"/>`);
  parts.push(`<text x="${x + 6}" y="${margin.top + 16}" font-family="system-ui, sans-serif" font-size="11" fill="#777">C₀ = ${options.c0} RPS</text>`);
}

series.forEach((item, index) => {
  const color = palette[index % palette.length];
  const points = item.points
    .map((point) => `${xScale(point.offered).toFixed(1)},${yScale(point.goodput).toFixed(1)}`)
    .join(' ');
  parts.push(`<polyline points="${points}" fill="none" stroke="${color}" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/>`);
  for (const point of item.points) {
    parts.push(`<circle cx="${xScale(point.offered).toFixed(1)}" cy="${yScale(point.goodput).toFixed(1)}" r="2.4" fill="${color}"/>`);
  }
});

const legendX = margin.left + plotWidth - 132;
const legendY = margin.top + 8;
series.forEach((item, index) => {
  const color = palette[index % palette.length];
  const y = legendY + index * 24;
  parts.push(`<rect x="${legendX}" y="${y - 12}" width="148" height="20" fill="#ffffff" fill-opacity="0.9"/>`);
  parts.push(`<line x1="${legendX + 6}" y1="${y - 2}" x2="${legendX + 32}" y2="${y - 2}" stroke="${color}" stroke-width="2.4"/>`);
  parts.push(`<text x="${legendX + 40}" y="${y + 2}" font-family="system-ui, sans-serif" font-size="12" fill="#333">${escapeXml(item.label)}</text>`);
});

parts.push('</svg>');
writeFileSync(options.out, `${parts.join('\n')}\n`);
process.stdout.write(`wrote ${options.out}\n`);
