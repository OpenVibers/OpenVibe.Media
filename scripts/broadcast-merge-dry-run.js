#!/usr/bin/env node
'use strict';
/**
 * Broadcast merge dry run (plan-continuity-1217 "Tidy up what already split"): read-only, for the operator.
 * Lists the owner's broadcast groups in the last 30 days whose sealed parts are less than 30 minutes apart and whose
 * previous broadcast ended by grace expiry (not a deliberate creator end), without merging or changing anything.
 *
 *   node scripts/broadcast-merge-dry-run.js [--days 30] [--gap-minutes 30] [--now <RFC3339>] [--out <report.json>] [--json]
 *
 * The default report is written under <data>/reports/broadcast-merge-dry-run-<time>.json and the summary is printed.
 * `--now` makes the 30-day cutoff and report time reproducible. Exit codes: 0 done, 1 error, 2 bad usage.
 */
const path = require('path');

function reportCountsLines(report) {
    const c = report.counts;
    const lines = [`Window ${c.eligible_broadcasts} eligible of ${c.scanned_broadcasts} scanned broadcast(s); ${c.groups} candidate group(s), ${c.broadcasts_in_groups} broadcast(s).`];
    if (report.truncated) {
        lines.push(`Showing ${report.limits.groups_returned} of ${c.groups} groups and ${report.limits.broadcasts_returned} of ${c.broadcasts_in_groups} grouped broadcasts (truncated).`);
    }
    return lines;
}

async function run(args, { log = console.log, error = console.error } = {}) {
    try {
        await main(args, log);
        return 0;
    } catch (err) {
        error(err.exitCode === 2 ? err.message : (err.stack || err));
        return err.exitCode === 2 ? 2 : 1;
    }
}

async function main(args, log) {
    const has = (name) => args.includes(`--${name}`);
    const arg = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null; };
    const usage = (msg) => { throw Object.assign(new Error(`broadcast-merge-dry-run: ${msg}`), { exitCode: 2 }); };
    if (has('apply')) usage('this is a dry run only; it never applies joins');
    for (const flag of ['days', 'gap-minutes', 'now', 'out']) if (has(flag) && !arg(flag)) usage(`--${flag} needs a value`);
    const days = arg('days') === null ? 30 : Number(arg('days'));
    const gapMinutes = arg('gap-minutes') === null ? 30 : Number(arg('gap-minutes'));
    if (!Number.isInteger(days) || days < 1 || days > 90) usage('--days must be an integer 1-90');
    if (!Number.isInteger(gapMinutes) || gapMinutes < 1 || gapMinutes > 120) usage('--gap-minutes must be an integer 1-120');
    const nowArg = arg('now');

    const database = require('../server/db/database');
    const { planMergeDryRun, writeReport, parseNowArg } = require('../server/broadcasts/merge-dry-run');
    const now = nowArg === null ? Date.now() : parseNowArg(nowArg);
    if (!Number.isFinite(now)) usage('--now must be a timezone-qualified RFC 3339 instant with a real calendar date');
    const text = (ms) => `${(Number(ms) / 1000).toFixed(1)} s`;
    // Read reports use a SELECT-only handle: no owner migrations, no direct migration URL, no writes.
    const reader = await database.openReadOnly();
    let report;
    try {
        report = await reader.read(async (view) => await planMergeDryRun({ database: view, now, days, gap_minutes: gapMinutes }));
    } finally {
        await reader.close();
    }
    const file = writeReport(report, arg('out') ? path.resolve(arg('out')) : null);
    if (has('json')) {
        log(JSON.stringify({ ...report, report: file }, null, 2));
    } else {
        const c = report.counts;
        log(`Broadcast merge dry run (read-only, no writes), ${report.generated_at}`);
        for (const line of reportCountsLines(report)) log(line);
        for (const [name, count] of Object.entries(c.skipped)) log(`  skipped ${name.padEnd(20)} ${count}`);
        log('');
        for (const group of report.groups) {
            log(`  ${group.owner_subject}: ${group.object_ids.join(' → ')} (${group.part_count} sealed parts, media ${text(group.media_ms)}, elapsed ${text(group.elapsed_ms)}, gaps ${text(group.gap_ms)})`);
            for (const join of group.joins) console.log(`      ${join.from_object_id} → ${join.to_object_id}: gap ${text(join.gap_ms)}`);
        }
        log('');
        log('Nothing was merged or changed. This is a dry run report only.');
        log(`Report: ${file}`);
    }
}

// A piped stdout may still have pending writes after close() returns. Do not force exit.
if (require.main === module) run(process.argv.slice(2)).then((code) => { process.exitCode = code; });
module.exports = { run, reportCountsLines };
