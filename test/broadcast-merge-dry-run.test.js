'use strict';
const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const cli = path.resolve(__dirname, '../scripts/broadcast-merge-dry-run.js');
const asOf = '2026-12-17T16:00:00Z';
const ts = (minute) => new Date(Date.parse('2026-12-16T22:00:00Z') + minute * 60_000).toISOString();
const part = (vod_id, from, to, extra = {}) => ({
    vod_id, owner_key: 'owner-a', source_key: 'slot-a', visibility: 'public', start: ts(from), end: ts(to),
    ended_by: 'interrupted', already_grouped: false, ...extra,
});

async function run(t, parts, args = []) {
    const dir = await mkdtemp(path.join(tmpdir(), 'broadcast-dry-run-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'export.json');
    const original = JSON.stringify({ version: 1, as_of: asOf, parts });
    await writeFile(file, original);
    const result = spawnSync(process.execPath, [cli, file, ...args], { env: {}, encoding: 'utf8', timeout: 3000 });
    assert.equal(await readFile(file, 'utf8'), original);
    return result;
}

test('CLI proposes an ordered three-part broadcast and preserves the export', async t => {
    const result = await run(t, [part('vod-3', 48, 50, { ended_by: 'creator_end' }), part('vod-1', 0, 10), part('vod-2', 11, 19)]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.proposed_broadcasts, 1);
    assert.equal(report.proposed_parts, 3);
    assert.equal(report.fewer_vod_cards_if_approved, 2);
    assert.deepEqual(report.examples[0].vod_ids, ['vod-1', 'vod-2', 'vod-3']);
    assert.deepEqual(report.examples[0].gaps_ms, [60000, 1740000]);
    assert.ok(!result.stdout.includes('owner-a'));
});

test('CLI keeps creator End, unknown End, exact grace, scopes and audience boundaries separate', async t => {
    const result = await run(t, [
        part('one', 0, 1, { ended_by: 'creator_end' }), part('two', 2, 3, { ended_by: 'unknown' }),
        part('three', 4, 5), part('four', 35, 36), part('five', 37, 38, { visibility: 'private' }),
        part('six', 39, 40, { visibility: 'private', owner_key: 'other-owner' }),
        part('seven', 41, 42, { visibility: 'private', source_key: 'other-slot' }),
    ]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.proposed_broadcasts, 0);
    for (const reason of ['creator_end', 'unknown_end', 'past_grace', 'visibility_changed']) {
        assert.equal(report.excluded_rows_or_boundaries[reason], 1);
    }
});

test('CLI does not jump over overlaps or an existing group; old rows are excluded', async t => {
    const result = await run(t, [
        part('old', 0, 1, { start: '2026-11-16T10:00:00Z', end: '2026-11-16T10:01:00Z' }),
        part('one', 0, 2), part('two', 3, 6), part('three', 5, 9), part('four', 10, 11),
        part('five', 12, 13, { already_grouped: true }), part('six', 14, 15), part('seven', 16, 17),
    ], ['--examples', '0']);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.window_vods, 7);
    assert.equal(report.proposed_parts, 2);
    assert.equal(report.excluded_rows_or_boundaries.overlapping, 2);
    assert.equal(report.excluded_rows_or_boundaries.existing_group, 1);
    assert.equal(report.excluded_rows_or_boundaries.outside_window, 1);
    assert.deepEqual(report.examples, []);
});

test('CLI refuses ambiguous duplicate ids, impossible dates and every write option', async t => {
    for (const [parts, args, error] of [
        [[part('same', 0, 1), part('same', 2, 3)], [], /duplicate VOD id/],
        [[part('bad-date', 0, 1, { start: '2026-11-31T00:00:00Z' })], [], /valid UTC ISO timestamp/],
        [[], ['--apply'], /no apply mode/],
    ]) {
        const result = await run(t, parts, args);
        assert.equal(result.status, 2);
        assert.equal(result.stdout, '');
        assert.match(result.stderr, error);
    }
});
