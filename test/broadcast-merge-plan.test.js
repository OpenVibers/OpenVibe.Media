'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { planMergeDryRun, parseTimestamp } = require('../server/broadcasts/merge-dry-run');
const { reportCountsLines } = require('../scripts/broadcast-merge-dry-run');

const origin = Date.parse('2026-12-01T10:00:00Z');
const now = origin + 20 * 24 * 60 * 60 * 1000;
const iso = (offset) => new Date(origin + offset).toISOString();

function row(id, start, {
    duration = 1000, end = start + 1000, seal = end, reason = 'grace_expired',
    creatorEnd = false, anchor = true, scale = 1000, first = 0, elapsed = 0, offset = 0,
    state = 'ended', created = start, owner = 'fixture-owner',
} = {}) {
    const ticks = duration * scale / 1000;
    return {
        object_id: id, owner_subject: owner, source_key: 'fixture-source', state, end_reason: reason,
        creator_end_receipt: creatorEnd, visibility: 'public', object_created_at: iso(created),
        ended_at: state === 'ended' ? iso(end) : null,
        part_id: 'fixture-part-' + id, generation: 1, part_state: 'sealed', from_ms: elapsed, to_ms: elapsed + duration,
        sealed_at: iso(seal), dedicated_source_id: null, legacy_vod_id: 1, legacy_source_id: 'fixture-legacy-' + id,
        first_tick: first, next_tick: first + ticks, timescale: scale,
        capture_epochs: anchor ? [{
            vod_id: 1, source_id: 'fixture-legacy-' + id, first_tick: first, timescale: scale,
            anchor_utc_ms: origin + start + offset, anchor_tick: first + offset * scale / 1000,
        }] : [],
    };
}

async function report(rows, opts = {}) {
    let reads = 0;
    const result = await planMergeDryRun({ now, ...opts, database: {
        all: async () => { reads++; return rows; },
    } });
    assert.equal(reads, 1);
    assert.equal(result.writes, 0);
    return result;
}
const ids = (plan) => plan.groups.map((group) => group.object_ids);

for (const creatorEnd of [false, true]) {
    test(`refuse skipping a captured neighbour whose completion landed earlier (explicit End=${creatorEnd})`, async () => {
        const a = row('a', 0, { end: 65000 });
        const b = row('b', 10000, { end: 62000, creatorEnd });
        const c = row('c', 20000, { end: 70000 });
        assert.deepEqual(ids(await report([a, b, c])), []);
        // The same capture sequence can group in lifecycle order, but an explicit End is still a boundary.
        const ordered = await report([a, { ...b, ended_at: iso(66000) }, c]);
        assert.deepEqual(ids(ordered), creatorEnd ? [['a', 'b']] : [['a', 'b', 'c']]);
    });
}

test('a known overlapping capture is not an invisible neighbour; nonoverlapping control still joins', async () => {
    const a = row('a', 1000, { end: 10000 });
    const b = row('b', 4000, { end: 11000 });
    const c = row('c', 0, { duration: 5000, end: 6000 });
    assert.deepEqual(ids(await report([a, b, c])), []);
    assert.deepEqual(ids(await report([a, b])), [['a', 'b']]);
});

test('unknown-clock and late-lifecycle incomplete broadcast rows retain their barrier behavior', async () => {
    const a = row('a', 0, { end: 10000 });
    const b = row('b', 3000, { end: 20000 });
    const unknown = row('unknown', 1800, { end: 15000, anchor: false });
    const lateSeal = row('incomplete', 1800, { state: 'live', created: 9000, seal: 21000 });
    assert.deepEqual(ids(await report([a, b, unknown])), []);
    assert.deepEqual(ids(await report([a, b, lateSeal])), []);
    assert.deepEqual(ids(await report([a, b])), [['a', 'b']]);
});

for (const [gap, joins] of [[-1, false], [0, true], [1799000, true], [1800000, false], [1800001, false]]) {
    test(`verified capture gap boundary ${gap}ms`, async () => {
        const a = row('a', 0, { end: 65000, scale: 90000, first: 9000, elapsed: 7000, offset: 200 });
        const b = row('b', 1000 + gap, { end: 1900000, scale: 48000, first: 4800, elapsed: 23000, offset: 250 });
        const plan = await report([a, b]);
        assert.deepEqual(ids(plan), joins ? [['a', 'b']] : []);
        if (joins) assert.equal(plan.groups[0].joins[0].gap_ms, gap);
    });
}

test('UTC offset spellings do not change chronology', () => {
    assert.equal(parseTimestamp('2026-12-01T05:00:00-05:00'), origin);
    assert.equal(parseTimestamp('2026-12-01T11:00:00+01:00'), origin);
});

for (const size of [0, 1, 499, 500, 501]) {
    test(`report counts distinguish all ${size} from the capped returned groups`, async () => {
        const rows = [];
        for (let i = 0; i < size; i++) {
            const id = String(i).padStart(4, '0');
            const from = (i + 1) * 40 * 60000;
            rows.push(row(id + 'a', from), row(id + 'b', from + 5000, { reason: 'creator_end' }));
        }
        const plan = await report(rows);
        const returned = Math.min(size, 500);
        assert.equal(plan.counts.scanned_broadcasts, size * 2);
        assert.equal(plan.counts.groups, size);
        assert.equal(plan.counts.broadcasts_in_groups, size * 2);
        assert.equal(plan.groups.length, returned);
        assert.equal(plan.limits.groups_returned, returned);
        assert.equal(plan.limits.broadcasts_returned, returned * 2);
        assert.equal(plan.truncated, size > 500);
        const summary = reportCountsLines(plan);
        assert.match(summary[0], new RegExp(`${size} candidate group\\(s\\), ${size * 2} broadcast\\(s\\)`));
        if (size > 500) {
            assert.equal(summary[1], 'Showing 500 of 501 groups and 1000 of 1002 grouped broadcasts (truncated).');
        } else assert.equal(summary.length, 1);
        if (returned) assert.deepEqual(plan.groups.at(-1).object_ids,
            [String(returned - 1).padStart(4, '0') + 'a', String(returned - 1).padStart(4, '0') + 'b']);
    });
}
