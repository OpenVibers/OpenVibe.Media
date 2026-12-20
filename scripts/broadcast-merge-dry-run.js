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

(async () => {
    const args = process.argv.slice(2);
    const has = (name) => args.includes(`--${name}`);
    const arg = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null; };
    const usage = (msg) => { console.error(`broadcast-merge-dry-run: ${msg}`); process.exit(2); };
    if (has('apply')) usage('this is a dry run only; it never applies joins');
    for (const flag of ['days', 'gap-minutes', 'now', 'out']) if (has(flag) && !arg(flag)) usage(`--${flag} needs a value`);
    const days = arg('days') === null ? 30 : Number(arg('days'));
    const gapMinutes = arg('gap-minutes') === null ? 30 : Number(arg('gap-minutes'));
    if (!Number.isInteger(days) || days < 1 || days > 90) usage('--days must be an integer 1-90');
    if (!Number.isInteger(gapMinutes) || gapMinutes < 1 || gapMinutes > 120) usage('--gap-minutes must be an integer 1-120');
    const nowArg = arg('now');
    const RFC3339_TZ = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
    const now = nowArg === null ? Date.now() : (RFC3339_TZ.test(nowArg) ? Date.parse(nowArg) : NaN);
    if (!Number.isFinite(now)) usage('--now must be a timezone-qualified RFC 3339 instant');

    const database = require('../server/db/database');
    const { planMergeDryRun, writeReport } = require('../server/broadcasts/merge-dry-run');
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
        console.log(JSON.stringify({ ...report, report: file }, null, 2));
    } else {
        const c = report.counts;
        console.log(`Broadcast merge dry run (read-only, no writes), ${report.generated_at}`);
        console.log(`Window ${c.eligible_broadcasts} eligible of ${c.scanned_broadcasts} scanned broadcast(s); ${c.groups} candidate group(s), ${c.broadcasts_in_groups} broadcast(s).`);
        for (const [name, count] of Object.entries(c.skipped)) console.log(`  skipped ${name.padEnd(20)} ${count}`);
        console.log('');
        for (const group of report.groups) {
            console.log(`  ${group.owner_subject}: ${group.object_ids.join(' → ')} (${group.part_count} sealed parts, media ${text(group.media_ms)}, elapsed ${text(group.elapsed_ms)}, gaps ${text(group.gap_ms)})`);
            for (const join of group.joins) console.log(`      ${join.from_object_id} → ${join.to_object_id}: gap ${text(join.gap_ms)}`);
        }
        console.log('');
        console.log('Nothing was merged or changed. This is a dry run report only.');
        console.log(`Report: ${file}`);
    }
    process.exit(0);
})().catch((err) => { console.error(err && err.stack ? err.stack : err); process.exit(1); });
