#!/usr/bin/env node
// Summarize an Unposed blink test for your DEV post.
//
// Usage:
//   npm run summarize -- "<path to>/Pictures/Unposed/blink-test-YYYYMMDD-HHMMSS/results.csv"
//
// Prints a Markdown table you can paste straight into the post, plus how often
// the SDK itself saw a blink within 200 ms of each kept frame.

import { readFileSync } from 'node:fs';

const file = process.argv[2];
if (!file) {
    console.error('Give the path to results.csv, e.g. npm run summarize -- ~/Pictures/Unposed/blink-test-20261228-091500/results.csv');
    process.exit(1);
}

const [header, ...lines] = readFileSync(file, 'utf8').trim().split(/\r?\n/);
const cols = header.split(',');
const rows = lines.map((line) => Object.fromEntries(line.split(',').map((v, i) => [cols[i], v])));

function stats(mode) {
    const shots = rows.filter((r) => r.mode === mode);
    const closed = shots.filter((r) => r.label === 'closed').length;
    const nearBlink = shots.filter((r) => r.sdk_blink_gap_ms !== '' && Number(r.sdk_blink_gap_ms) < 200).length;
    const fallback = shots.filter((r) => r.fallback === 'true').length;
    return { total: shots.length, closed, nearBlink, fallback };
}

const pct = (n, d) => (d ? `${Math.round((n / d) * 100)}%` : '–');
const t = stats('timer');
const u = stats('unposed');

console.log('| Mode | Photos | Eyes closed or half-closed (blind label) | Rate |');
console.log('| --- | --- | --- | --- |');
console.log(`| Plain 3-second timer | ${t.total} | ${t.closed} | ${pct(t.closed, t.total)} |`);
console.log(`| Unposed | ${u.total} | ${u.closed} | ${pct(u.closed, u.total)} |`);
console.log('');
console.log(`SDK saw a blink within 200 ms of the kept frame: timer ${t.nearBlink}/${t.total}, Unposed ${u.nearBlink}/${u.total}.`);
if (u.fallback) console.log(`Unposed fell back to "closest it could get" on ${u.fallback} of ${u.total} shots.`);
console.log('One person, one room, one lighting setup. A fair check of the app, not a study.');
