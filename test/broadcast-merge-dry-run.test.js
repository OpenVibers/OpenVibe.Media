'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');

const db = require('../server/db/database');
const model = require('../server/objects/model');
const { planMergeDryRun, writeReport, MAX_SCAN_ROWS } = require('../server/broadcasts/merge-dry-run');
const { createReadService } = require('../server/broadcasts/read');
const { createRoutes } = require('../server/broadcasts/read-routes');

const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNA1';
const OTHER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNB2';
const NOW = Date.parse('2026-12-19T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const CLOCK_BASE = NOW - 40 * DAY;   // shared media-clock origin for the fixture (elapsed ms are relative to it)
const iso = (ms) => new Date(ms).toISOString();
const at = (hour, minute, second = 0) => Date.parse(`2026-12-19T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}Z`);
const endToElapsed = (ms) => ms - CLOCK_BASE;

(async () => {
    await db.upsertApp({ app_id: 'live', api_key: 'merge-dry-run-test' });
    let streamSeq = 90000, legacySeq = 80000, dedicatedSeq = 1;

    async function makeBroadcast({ owner, state = 'ended', endReason = 'grace_expired', endAt, durationMs = 60000,
        visibility = 'private', sourceKind = 'legacy', sourceKey = null, parts = null, changedAt = null, endedAt = null } = {}) {
        const id = await model.createObject({ app_id: 'live', owner_subject: owner, kind: 'asset',
            lifecycle_status: 'ready', mime_type: 'video/mp4', visibility });
        const key = sourceKey || ('source-' + owner);
        const list = parts === null ? [{ sealedAt: endAt, durationMs, sourceKind,
            fromMs: endAt - durationMs - CLOCK_BASE, toMs: endAt - CLOCK_BASE }] : parts;
        // A verified shared capture clock: the recorder path creates one Media UTC epoch per source VOD/part
        // (media_utc_epochs.vod_id matches the part's legacy_vod_id), calibrated here to the common capture base.
        await db.run('INSERT INTO media_utc_timelines (object_id, app_id) VALUES (?, ?)', [id, 'live']);
        for (const [index, part] of list.entries()) {
            const kind = part.sourceKind || sourceKind;
            const legacyVod = kind === 'dedicated' ? null : ++legacySeq;
            part._legacyVod = legacyVod;
            await db.run(`INSERT INTO media_utc_epochs (id, object_id, source_id, vod_id, file_key, capture_generation,
                first_tick, timescale, elapsed_ms, anchor_tick, anchor_utc_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
            ['cap_' + id + '_' + index, id, id, legacyVod ?? ++streamSeq, 'fixture-key', 'fixture-gen-' + index, 0, 1000, 0, 0, CLOCK_BASE]);
        }
        const committed = changedAt ?? (list.length ? Math.max(...list.map((part) => part.sealedAt)) : endAt);
        if (state === 'ended') {
            await db.run(`INSERT INTO media_broadcasts (object_id,owner_subject,source_key,revision,state,generation,changed_at,ended_at,end_reason)
                VALUES (?,?,?,1,?,1,?,?,?)`, [id, owner, key, state, iso(committed), iso(endedAt ?? endAt), endReason]);
        } else {
            await db.run(`INSERT INTO media_broadcasts (object_id,owner_subject,source_key,revision,state,generation,changed_at)
                VALUES (?,?,?,1,?,1,?)`, [id, owner, key, state, iso(committed)]);
        }
        for (const [index, part] of list.entries()) {
            const generation = part.generation ?? (index + 1);
            const liveStreamId = ++streamSeq;
            await db.run('INSERT INTO media_broadcast_live_aliases (live_stream_id,object_id) VALUES (?,?)', [liveStreamId, id]);
            const kind = part.sourceKind || sourceKind;
            const legacyVod = part._legacyVod;
            const dedicated = kind === 'dedicated' ? 'src_' + String(dedicatedSeq++).padStart(32, '0') : null;
            const fromMs = part.fromMs ?? 0;
            const toMs = part.toMs ?? part.durationMs ?? durationMs;
            await db.run(`INSERT INTO media_broadcast_parts (object_id,part_id,live_stream_id,legacy_vod_id,dedicated_source_id,generation,
                owner_fence_digest,journal_lineage,lease_until_at,state,from_ms,to_ms,sealed_at,gap_reason,first_tick,next_tick,timescale,sequence,manifest_digest)
                VALUES (?,?,?,?,?,?,?,?,?, 'sealed',?,?,?, 'unknown',0,2,1,1,?)`,
            [id, part.partId || ('part' + generation), liveStreamId, legacyVod, dedicated, generation, 'a'.repeat(64), 'fixture-lineage',
                iso(part.sealedAt), fromMs, toMs, iso(part.sealedAt), 'b'.repeat(64)]);
        }
        return id;
    }

    const a1 = await makeBroadcast({ owner: OWNER, endAt: at(10, 3) });          // media 10:02–10:03? see below: CLOCK_BASE base preserves gaps
    const a2 = await makeBroadcast({ owner: OWNER, endAt: at(10, 8) });
    const a3 = await makeBroadcast({ owner: OWNER, endAt: at(10, 15), endReason: 'creator_end' });
    const a4 = await makeBroadcast({ owner: OWNER, endAt: at(10, 23) });
    const a5 = await makeBroadcast({ owner: OWNER, endAt: at(10, 28) });
    const b1 = await makeBroadcast({ owner: OTHER, endAt: at(10, 0) });
    const b2 = await makeBroadcast({ owner: OTHER, endAt: at(10, 31) });
    const b3 = await makeBroadcast({ owner: OTHER, endAt: at(10, 35) });
    const c1 = await makeBroadcast({ owner: OWNER, endAt: at(8, 0) });
    const c2 = await makeBroadcast({ owner: OWNER, endAt: at(8, 1), sourceKind: 'dedicated' });
    const oldEnd = NOW - 30 * DAY - 60 * 60 * 1000;
    const d1 = await makeBroadcast({ owner: OWNER, endAt: oldEnd, changedAt: oldEnd, endedAt: oldEnd });
    const e1 = await makeBroadcast({ owner: OWNER, state: 'live', endAt: at(10, 0), parts: [{ sealedAt: at(10, 0), durationMs: 1000, fromMs: endToElapsed(at(10, 0)) - 1000, toMs: endToElapsed(at(10, 0)) }] });
    // (e1 moved off the candidate media clock is unnecessary: its barrier uses commit chronology.)
    const f1 = await makeBroadcast({ owner: OWNER, endAt: at(11, 0), parts: [] });
    // A filtered (hidden) broadcast must still be a barrier without leaking its details.
    const FILTERED_OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNC3';
    const fA = await makeBroadcast({ owner: FILTERED_OWNER, endAt: at(11, 10), sourceKey: 'filtered-source' });
    const fB = await makeBroadcast({ owner: FILTERED_OWNER, endAt: at(11, 15), sourceKey: 'filtered-source' });
    const fC = await makeBroadcast({ owner: FILTERED_OWNER, endAt: at(11, 20), sourceKey: 'filtered-source' });
    await db.run("UPDATE media_objects SET review_status = 'hidden' WHERE id = ?", [fB]);

    // The fixture's four adjacent candidates are 5 min apart in verified media clocks, not sealed commit times:
    // sealed_at is deliberately allowed to differ from the media-clock position (a1/a2/a3 use their own offsets).
    assert.ok(a1 && a2 && a3 && a4 && a5 && b1 && b2 && b3 && c1 && c2 && d1 && e1 && f1);

    const countsOf = async () => JSON.stringify(await Promise.all([
        db.get('SELECT COUNT(*) AS n FROM media_broadcasts'),
        db.get('SELECT COUNT(*) AS n FROM media_broadcast_parts'),
        db.get('SELECT COUNT(*) AS n FROM media_broadcast_operations'),
    ]));
    const beforeCounts = await countsOf();

    const report = await planMergeDryRun({ database: db, now: NOW });
    assert.strictEqual(report.kind, 'media.broadcast_merge_dry_run');
    assert.strictEqual(report.mode, 'dry-run');
    assert.strictEqual(report.writes, 0);
    assert.deepStrictEqual(report.window, { days: 30, gap_minutes: 30, since: iso(NOW - 30 * DAY), gap_ms: 1800000 });
    assert.strictEqual(report.counts.scanned_broadcasts, 16);
    assert.strictEqual(report.counts.eligible_broadcasts, 12);
    assert.strictEqual(report.counts.groups, 3);
    assert.strictEqual(report.counts.broadcasts_in_groups, 7);
    assert.deepStrictEqual(report.counts.skipped, { not_ended: 1, no_sealed_parts: 1, unsettled_parts: 0,
        mixed_source_kinds: 0, unusable_times: 0, outside_window: 1, filtered: 1, unresolved_clock: 0 });
    assert.strictEqual(report.truncated, false);
    assert.strictEqual(report.limits.max_scan_rows, MAX_SCAN_ROWS);
    assert.strictEqual(report.coverage.clock, 'verified_shared_capture_utc');
    assert.strictEqual(report.unresolved.clock, 0);
    assert.match(report.coverage.note, /legacy VODs without an authority row are outside/);
    const groupWith = (id) => report.groups.find((group) => group.object_ids.includes(id));
    assert.deepStrictEqual(groupWith(a1).object_ids, [a1, a2, a3]);
    assert.deepStrictEqual(groupWith(a1).joins.map((j) => j.gap_ms), [240000, 360000]);
    assert.deepStrictEqual(groupWith(a4).object_ids, [a4, a5]);
    assert.deepStrictEqual(groupWith(b2).object_ids, [b2, b3]);
    assert.strictEqual(groupWith(a1).from_at, iso(at(10, 2)), 'capture UTC comes from the verified shared clock');
    assert.strictEqual(groupWith(a1).to_at, iso(at(10, 15)));
    assert.strictEqual(groupWith(a1).broadcasts[0].source_kind, 'legacy');
    for (const id of [b1, c1, c2, d1, e1, f1]) assert.strictEqual(groupWith(id), undefined, id + ' is not in a merge group');
    assert.strictEqual(groupWith(fA), undefined, 'a hidden broadcast between two candidates is a barrier');
    assert.strictEqual(groupWith(fC), undefined);
    assert.ok(!JSON.stringify(report).includes(fB), 'the filtered barrier never exposes its private object id');

    // The read service uses the injected database handle rather than the process-global database module.
    let injectedCalls = 0;
    const injectedReads = createReadService({ db: { all: async (sql) => {
        injectedCalls++;
        assert.match(sql, /LIMIT/);
        return [];
    } }, now: () => NOW });
    const injected = await injectedReads.mergeDryRun(OWNER);
    assert.strictEqual(injectedCalls, 1);
    assert.strictEqual(injected.counts.scanned_broadcasts, 0);

    const reads = createReadService({ db, now: () => NOW });
    const own = await reads.mergeDryRun(OWNER);
    assert.strictEqual(own.counts.scanned_broadcasts, 10);
    assert.strictEqual(own.counts.groups, 2);
    assert.ok(own.groups.every((group) => group.owner_subject === OWNER));
    assert.ok(!JSON.stringify(own).includes(b1), 'another owner is never listed');
    await assert.rejects(() => reads.mergeDryRun('not-an-owner'), (err) => err.status === 401);
    await assert.rejects(() => reads.mergeDryRun(OWNER, { days: 0 }), (err) => err.status === 400);
    await assert.rejects(() => reads.mergeDryRun(OWNER, { gap_minutes: 121 }), (err) => err.status === 400);

    // Pure join-rule cases with a synthetic result set: overlap, mixed source kinds, visibility/source mismatch,
    // media duration vs elapsed gaps, incomplete parts, abandoned epochs toward 256, and barrier rows.
    const rid = (n) => 'med_' + String(n).padStart(26, '0');
    const row = (owner, id, sealedAt, extra = {}) => ({
        object_id: id, owner_subject: owner, source_key: extra.source_key ?? ('synthetic-' + owner),
        state: extra.state ?? 'ended', end_reason: extra.end_reason ?? 'grace_expired', visibility: extra.visibility ?? 'private',
        changed_at: extra.changed_at ?? sealedAt, ended_at: extra.ended_at ?? sealedAt,
        dedicated_revoked_at: extra.dedicated_revoked_at ?? null,
        object_app_id: extra.object_app_id ?? 'live', object_kind: extra.object_kind ?? 'asset',
        object_owner_subject: extra.object_owner_subject ?? owner, lifecycle_status: extra.lifecycle_status ?? 'ready',
        review_status: extra.review_status ?? null, review_category: extra.review_category ?? null,
        capture_epochs: 'capture_epochs' in extra ? extra.capture_epochs
            : [{ vod_id: 1, anchor_utc_ms: extra.origin_ms ?? 0, anchor_tick: 0, first_tick: 0, timescale: 1000, elapsed_ms: 0 }],
        part_id: 'part_id' in extra ? extra.part_id : 'part1', generation: extra.generation || 1, part_state: extra.part_state || 'sealed',
        from_ms: 'from_ms' in extra ? extra.from_ms : 0, to_ms: 'to_ms' in extra ? extra.to_ms : 1000, sealed_at: sealedAt,
        dedicated_source_id: extra.dedicated || null, legacy_vod_id: 'legacy_vod_id' in extra ? extra.legacy_vod_id : (extra.dedicated ? null : 1),
    });
    const synthetic = [];
    synthetic.push(row('usr_overlap', rid(1), '2026-12-19T10:00:00.000Z'));
    synthetic.push(row('usr_overlap', rid(2), '2026-12-19T10:00:00.000Z', { from_ms: 500, to_ms: 10000 }));
    synthetic.push(row('usr_mixed', rid(3), '2026-12-19T10:00:00.000Z'));
    synthetic.push(row('usr_mixed', rid(4), '2026-12-19T10:00:30.000Z', { from_ms: 30000, to_ms: 31000, dedicated: 'src_' + '1'.repeat(32) }));
    synthetic.push(row('usr_visibility', rid(9), '2026-12-19T10:00:00.000Z', { visibility: 'private' }));
    synthetic.push(row('usr_visibility', rid(10), '2026-12-19T10:01:00.000Z', { visibility: 'public', from_ms: 30000, to_ms: 31000 }));
    synthetic.push(row('usr_source', rid(11), '2026-12-19T10:00:00.000Z', { source_key: 'channel-a' }));
    synthetic.push(row('usr_source', rid(12), '2026-12-19T10:01:00.000Z', { source_key: 'channel-b', from_ms: 30000, to_ms: 31000 }));
    for (let i = 1; i <= 256; i++) synthetic.push(row('usr_limit', rid(5), '2026-12-19T10:00:00.000Z', { part_id: 'p' + i, generation: i, from_ms: (i - 1) * 1000, to_ms: i * 1000 }));
    synthetic.push(row('usr_limit', rid(6), '2026-12-19T10:00:30.000Z', { from_ms: 300000, to_ms: 301000 }));
    for (let i = 1; i <= 255; i++) synthetic.push(row('usr_exact', rid(7), '2026-12-19T10:00:00.000Z', { part_id: 'p' + i, generation: i, from_ms: (i - 1) * 1000, to_ms: i * 1000 }));
    synthetic.push(row('usr_exact', rid(8), '2026-12-19T10:00:30.000Z', { from_ms: 300000, to_ms: 301000 }));
    // 255 sealed + 1 abandoned = 256 epochs on one broadcast; adding a second broadcast exceeds 256.
    for (let i = 1; i <= 255; i++) synthetic.push(row('usr_abandoned', rid(13), '2026-12-19T10:00:00.000Z', { part_id: 'p' + i, generation: i, from_ms: (i - 1) * 1000, to_ms: i * 1000 }));
    synthetic.push(row('usr_abandoned', rid(13), '2026-12-19T10:00:00.000Z', { part_id: 'abandoned', generation: 256, part_state: 'abandoned', from_ms: null, to_ms: null }));
    synthetic.push(row('usr_abandoned', rid(14), '2026-12-19T10:00:30.000Z', { from_ms: 300000, to_ms: 301000 }));
    // Verified media clocks separate media duration (sum of sealed parts) from elapsed span and gaps.
    synthetic.push(row('usr_gap', rid(15), '2026-12-19T10:00:00.000Z', { part_id: 'a', generation: 1, from_ms: 0, to_ms: 1000 }));
    synthetic.push(row('usr_gap', rid(15), '2026-12-19T10:00:05.000Z', { part_id: 'b', generation: 2, from_ms: 5000, to_ms: 7000 }));
    synthetic.push(row('usr_gap', rid(16), '2026-12-19T10:00:10.000Z', { from_ms: 30000, to_ms: 31000 }));
    // An incomplete sealed part rejects its broadcast rather than silently dropping the part; a skipped unresolved row
    // and a creator_end row stay as barriers that prevent merging across them.
    synthetic.push(row('usr_incomplete', rid(17), '2026-12-19T10:00:00.000Z', { from_ms: null, to_ms: 1000 }));
    synthetic.push(row('usr_incomplete', rid(18), '2026-12-19T10:00:10.000Z', { from_ms: 30000, to_ms: 31000 }));
    synthetic.push(row('usr_barrier', rid(19), '2026-12-19T10:00:00.000Z'));
    synthetic.push(row('usr_barrier', rid(20), '2026-12-19T10:00:05.000Z', { state: 'live', from_ms: 30000, to_ms: 31000 }));
    synthetic.push(row('usr_barrier', rid(21), '2026-12-19T10:00:10.000Z', { from_ms: 60000, to_ms: 61000 }));
    synthetic.push(row('usr_endbarrier', rid(22), '2026-12-19T10:00:00.000Z'));
    synthetic.push(row('usr_endbarrier', rid(23), '2026-12-19T10:00:05.000Z', { end_reason: 'creator_end', from_ms: 30000, to_ms: 31000 }));
    synthetic.push(row('usr_endbarrier', rid(24), '2026-12-19T10:00:10.000Z', { from_ms: 60000, to_ms: 61000, end_reason: 'grace_expired' }));
    // Overlapping stored parts inside one broadcast are rejected, not summed into overstated media duration.
    synthetic.push(row('usr_overlap_parts', rid(40), '2026-12-19T10:00:00.000Z', { part_id: 'a', generation: 1, from_ms: 0, to_ms: 2000 }));
    synthetic.push(row('usr_overlap_parts', rid(40), '2026-12-19T10:00:00.000Z', { part_id: 'b', generation: 2, from_ms: 1000, to_ms: 3000 }));
    synthetic.push(row('usr_overlap_parts', rid(41), '2026-12-19T10:00:10.000Z', { from_ms: 30000, to_ms: 31000 }));
    // No verified shared capture clock => unresolved, never a guessed cross-broadcast join.
    synthetic.push(row('usr_no_clock', rid(42), '2026-12-19T10:00:00.000Z', { changed_at: '2026-12-19T10:00:00.000Z', capture_epochs: [] }));
    synthetic.push(row('usr_no_clock', rid(43), '2026-12-19T10:01:00.000Z', { changed_at: '2026-12-19T10:01:00.000Z', from_ms: 30000, to_ms: 31000, capture_epochs: [] }));
    // A partless broadcast between two otherwise joinable candidates is a barrier.
    synthetic.push(row('usr_partless', rid(44), '2026-12-19T10:00:00.000Z', { changed_at: '2026-12-19T10:00:00.000Z', from_ms: 0, to_ms: 1000 }));
    synthetic.push(row('usr_partless', rid(45), '2026-12-19T10:01:00.000Z', { changed_at: '2026-12-19T10:01:00.000Z', part_id: null }));
    synthetic.push(row('usr_partless', rid(46), '2026-12-19T10:02:00.000Z', { changed_at: '2026-12-19T10:02:00.000Z', from_ms: 30000, to_ms: 31000 }));
    // Per-broadcast elapsed clocks can overlap while verified shared capture origins prove the real gap.
    synthetic.push(row('usr_shared_clock', rid(47), '2026-12-19T10:00:00.000Z', { changed_at: '2026-12-19T10:00:00.000Z', origin_ms: 0, from_ms: 0, to_ms: 1000 }));
    synthetic.push(row('usr_shared_clock', rid(48), '2026-12-19T10:01:00.000Z', { changed_at: '2026-12-19T10:01:00.000Z', origin_ms: 60000, from_ms: 0, to_ms: 1000 }));
    // 30-day seal window: recent commit time does not rescue a part sealed more than 30 days ago.
    synthetic.push(row('usr_old_seal', rid(49), iso(NOW - 31 * DAY), { changed_at: iso(NOW - 60000), ended_at: iso(NOW - 60000) }));
    synthetic.push(row('usr_old_seal', rid(50), iso(NOW - 31 * DAY), { changed_at: iso(NOW - 60000), ended_at: iso(NOW - 60000), from_ms: 30000, to_ms: 31000 }));
    const syntheticReport = await planMergeDryRun({ database: { all: async () => synthetic }, now: NOW });
    const sgroup = (id) => syntheticReport.groups.find((group) => group.object_ids.includes(id));
    assert.deepStrictEqual(sgroup(rid(7)).object_ids, [rid(7), rid(8)]);
    assert.strictEqual(sgroup(rid(7)).part_count, 256);
    assert.strictEqual(sgroup(rid(5))?.object_ids.includes(rid(6)) ?? false, false, '256 sealed + 1 exceeds the epoch limit');
    assert.strictEqual(sgroup(rid(13))?.object_ids.includes(rid(14)) ?? false, false, 'abandoned epochs count toward 256');
    assert.strictEqual(sgroup(rid(9)), undefined, 'different visibility does not join');
    assert.strictEqual(sgroup(rid(11)), undefined, 'different logical source does not join');
    assert.strictEqual(sgroup(rid(17)), undefined, 'an incomplete sealed part rejects the broadcast');
    assert.strictEqual(sgroup(rid(18)), undefined, 'a rejected broadcast does not chain across the barrier');
    assert.strictEqual(sgroup(rid(19)), undefined, 'unresolved rows are barriers');
    assert.strictEqual(sgroup(rid(20)), undefined);
    assert.strictEqual(sgroup(rid(21)), undefined);
    assert.strictEqual(sgroup(rid(23))?.object_ids.includes(rid(24)) ?? false, false, 'creator_end breaks the chain after it');
    assert.deepStrictEqual(sgroup(rid(15)).object_ids, [rid(15), rid(16)]);
    assert.deepStrictEqual([sgroup(rid(15)).media_ms, sgroup(rid(15)).elapsed_ms, sgroup(rid(15)).gap_ms, sgroup(rid(15)).joins[0].gap_ms],
        [4000, 31000, 27000, 23000]);
    assert.deepStrictEqual(sgroup(rid(15)).broadcasts[0].media_ms, 3000);
    assert.deepStrictEqual([sgroup(rid(15)).broadcasts[0].elapsed_ms, sgroup(rid(15)).broadcasts[0].gap_ms], [7000, 4000]);
    assert.strictEqual(sgroup(rid(40)), undefined, 'overlapping stored parts reject the broadcast');
    assert.strictEqual(sgroup(rid(41)), undefined);
    assert.strictEqual(sgroup(rid(42)), undefined, 'no verified shared capture clock is unresolved, not guessed');
    assert.strictEqual(sgroup(rid(43)), undefined);
    assert.strictEqual(sgroup(rid(44)), undefined, 'a partless broadcast is a barrier between candidates');
    assert.strictEqual(sgroup(rid(46)), undefined);
    assert.deepStrictEqual(sgroup(rid(47)).object_ids, [rid(47), rid(48)], 'shared capture origins prove the cross-broadcast gap');
    assert.strictEqual(sgroup(rid(47)).joins[0].gap_ms, 59000);
    assert.strictEqual(sgroup(rid(49)), undefined, 'a part sealed before the 30-day window is outside_window');
    assert.strictEqual(sgroup(rid(50)), undefined);
    assert.strictEqual(syntheticReport.counts.skipped.unresolved_clock, 2);
    assert.strictEqual(syntheticReport.unresolved.clock, 2);
    assert.strictEqual(syntheticReport.counts.skipped.outside_window, 2);
    assert.ok(syntheticReport.counts.skipped.unusable_times >= 1, 'overlapping/incomplete parts counted unusable');

    // Verified per-part anchors: two calibrated parts after a real outage with different origins are both projected
    // from their own epoch; a broadcast whose later part epoch is uncalibrated is unresolved; captures after --now or
    // after their part's seal are refused.
    {
        const epoch = (vod, origin, anchor = true) => ({ id: 'e' + vod, vod_id: vod, source_id: 'src_fixture',
            anchor_utc_ms: anchor ? origin : null, anchor_tick: anchor ? 0 : null, first_tick: 0, timescale: 1000, elapsed_ms: 0 });
        const outage = at(9, 55), afterOutage = at(9, 56), later = at(9, 57);
        const outageRows = [
            row('usr_perpart', rid(60), iso(at(10, 0)), { changed_at: iso(at(10, 0)), ended_at: iso(at(10, 0)),
                legacy_vod_id: 101, part_id: 'p1', generation: 1, from_ms: 0, to_ms: 1000,
                capture_epochs: [epoch(101, outage), epoch(102, afterOutage), epoch(103, later)] }),
            row('usr_perpart', rid(60), iso(at(10, 0)), { changed_at: iso(at(10, 0)), ended_at: iso(at(10, 0)),
                legacy_vod_id: 102, part_id: 'p2', generation: 2, from_ms: 1000, to_ms: 2000 }),
            row('usr_perpart', rid(61), iso(at(10, 1)), { changed_at: iso(at(10, 1)), ended_at: iso(at(10, 1)),
                legacy_vod_id: 103, from_ms: 0, to_ms: 1000, capture_epochs: [epoch(103, later)] }),
            // Later part uncalibrated: must not be projected from the first part's anchor.
            row('usr_uncalibrated', rid(62), iso(at(10, 0)), { changed_at: iso(at(10, 0)), ended_at: iso(at(10, 0)),
                legacy_vod_id: 201, part_id: 'p1', generation: 1, from_ms: 0, to_ms: 1000,
                capture_epochs: [epoch(201, outage), epoch(202, afterOutage, false)] }),
            row('usr_uncalibrated', rid(62), iso(at(10, 0)), { changed_at: iso(at(10, 0)), ended_at: iso(at(10, 0)),
                legacy_vod_id: 202, part_id: 'p2', generation: 2, from_ms: 1000, to_ms: 2000 }),
            // Capture after --now; capture after its own seal (but before now).
            row('usr_capture_future', rid(63), iso(at(10, 0)), { changed_at: iso(at(10, 0)), ended_at: iso(at(10, 0)),
                from_ms: 0, to_ms: 1000, capture_epochs: [epoch(1, NOW + 1000)] }),
            row('usr_capture_seal', rid(64), iso(at(10, 0)), { changed_at: iso(at(10, 0)), ended_at: iso(at(10, 0)),
                from_ms: 0, to_ms: 1000, capture_epochs: [epoch(1, at(10, 5))] }),
        ];
        const r = await planMergeDryRun({ database: { all: async () => outageRows }, now: NOW });
        const group = r.groups.find((entry) => entry.object_ids.includes(rid(60)));
        assert.deepStrictEqual(group.object_ids, [rid(60), rid(61)], 'calibrated parts after an outage join from their own anchors');
        assert.strictEqual(group.joins[0].gap_ms, 58000);
        assert.strictEqual(group.broadcasts[0].media_ms, 2000, 'media duration is the sum of the parts, not the outage');
        assert.ok(group.broadcasts[0].elapsed_ms >= 60000, 'the outage is in the elapsed capture span');
        assert.ok(r.groups.every((entry) => !entry.object_ids.includes(rid(62))), 'an uncalibrated later part is unresolved');
        assert.strictEqual(r.counts.skipped.unresolved_clock, 1);
        assert.ok(r.groups.every((entry) => !entry.object_ids.includes(rid(63))), 'a capture after --now is outside_window');
        assert.ok(r.groups.every((entry) => !entry.object_ids.includes(rid(64))), 'a capture after its part seal is unusable');
        assert.ok(r.counts.skipped.outside_window >= 1 && r.counts.skipped.unusable_times >= 1);
    }

    // Explicit End ordering: an ended broadcast uses its immutable ended_at, not a later reconciliation changed_at;
    // the explicit End stays between the candidates even when its changed_at is after --now.
    {
        const rowsExplicit = [
            row('usr_explicit_end', rid(70), iso(at(10, 0)), { changed_at: iso(at(10, 0)), ended_at: iso(at(10, 0)),
                from_ms: 0, to_ms: 1000, origin_ms: at(9, 55) }),
            row('usr_explicit_end', rid(71), iso(at(10, 3)), { changed_at: iso(NOW + 3600000), ended_at: iso(at(10, 3)),
                end_reason: 'creator_end', from_ms: 0, to_ms: 1000, origin_ms: at(9, 57) }),
            row('usr_explicit_end', rid(72), iso(at(10, 6)), { changed_at: iso(at(10, 6)), ended_at: iso(at(10, 6)),
                from_ms: 0, to_ms: 1000, origin_ms: at(9, 59) }),
        ];
        const r = await planMergeDryRun({ database: { all: async () => rowsExplicit }, now: NOW });
        const first = r.groups.find((entry) => entry.object_ids.includes(rid(70)));
        assert.deepStrictEqual(first.object_ids, [rid(70), rid(71)], 'the explicit End is the chain tail where it ended');
        assert.ok(r.groups.every((entry) => !entry.object_ids.includes(rid(72))), 'no chain crosses the explicit End');
    }

    // Impossible dates are rejected, not normalised by Date.parse.
    {
        const badRows = [row('usr_bad_date', rid(73), '2026-02-30T10:00:00.000Z', { changed_at: '2026-02-30T10:00:00.000Z', ended_at: '2026-02-30T10:00:00.000Z' })];
        const r = await planMergeDryRun({ database: { all: async () => badRows }, now: NOW });
        assert.strictEqual(r.counts.eligible_broadcasts, 0);
        assert.ok(r.counts.skipped.unusable_times >= 1 || r.counts.skipped.outside_window >= 1);
    }

    // As-of upper bound and bounded scan/results.
    const futureReport = await planMergeDryRun({ database: { all: async () => [
        row('usr_future', rid(30), '2026-12-19T10:00:00.000Z', { changed_at: iso(NOW + 1000), ended_at: iso(NOW + 1000) }),
        row('usr_future', rid(31), '2026-12-19T10:01:00.000Z', { changed_at: iso(NOW + 2000), ended_at: iso(NOW + 2000), from_ms: 30000, to_ms: 31000 }),
    ] }, now: NOW });
    assert.strictEqual(futureReport.counts.groups, 0, 'rows after the as-of upper bound are not included');
    assert.strictEqual(futureReport.counts.skipped.outside_window, 2);
    const tooMany = Array.from({ length: MAX_SCAN_ROWS + 1 }, () => row('usr_big', rid(1), '2026-12-19T10:00:00.000Z'));
    await assert.rejects(() => planMergeDryRun({ database: { all: async () => tooMany }, now: NOW }), (err) => err.status === 503);

    // Private, non-overwriting report output.
    {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-merge-report-mode-'));
        const out = path.join(tmp, 'report.json');
        assert.strictEqual(writeReport(report, out), out);
        assert.strictEqual(fs.statSync(out).mode & 0o777, 0o600);
        fs.writeFileSync(out, 'keep');
        assert.throws(() => writeReport(report, out), (err) => err.code === 'EEXIST');
        assert.strictEqual(fs.readFileSync(out, 'utf8'), 'keep');
        const config = require('../server/config');
        const priorDataDir = config.dataDir;
        config.dataDir = tmp;
        const defaultOut = writeReport(report);
        assert.strictEqual(fs.statSync(defaultOut).mode & 0o777, 0o600);
        assert.strictEqual(fs.statSync(path.join(tmp, 'reports')).mode & 0o777, 0o700);
        config.dataDir = priorDataDir;
        fs.rmSync(tmp, { recursive: true, force: true });
    }

    const app = express();
    app.use(express.json());
    const tokens = {
        'owner-token': { sub: OWNER, subject_id: OWNER, aud: ['openvibe.media'] },
        'other-token': { sub: OTHER, subject_id: OTHER, aud: ['openvibe.media'] },
    };
    app.use(createRoutes({
        verify: async (token) => tokens[token] || null,
        delegatedVerify: async (token) => token === 'read-token'
            ? { typ: 'delegated', sub: OWNER, subject_id: OWNER, aud: ['openvibe.media'], svc: ['media'], scope: 'read', act: { sub: OWNER } } : null,
        origin: 'https://media.example', enabled: true, now: () => NOW,
    }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const get = (pathname, token) => fetch(base + pathname, {
        headers: token ? { Authorization: 'Bearer ' + token } : {},
    });
    const rpc = (body, token) => fetch(base + '/mcp/broadcasts', {
        method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }),
    });
    try {
        for (const pathname of ['/v1/broadcasts/merge-dry-run', '/api/v1/broadcasts/merge-dry-run?days=30&gap_minutes=30']) {
            const response = await get(pathname, 'owner-token');
            assert.strictEqual(response.status, 200, pathname);
            assert.strictEqual(response.headers.get('cache-control'), 'private, no-store');
            const body = await response.json();
            assert.strictEqual(body.mode, 'dry-run');
            assert.strictEqual(body.writes, 0);
            assert.ok(body.groups.every((group) => group.owner_subject === OWNER));
            assert.ok(body.groups.some((group) => group.object_ids.includes(a1)));
        }
        for (const query of ['?days=0', '?days=abc', '?gap_minutes=121', '?gap_minutes=0']) {
            const response = await get('/v1/broadcasts/merge-dry-run' + query, 'owner-token');
            assert.strictEqual(response.status, 400, query);
            assert.strictEqual((await response.json()).code, 'invalid.request');
        }
        assert.strictEqual((await get('/v1/broadcasts/merge-dry-run', null)).status, 401);
        const theirReport = await (await get('/v1/broadcasts/merge-dry-run', 'other-token')).json();
        assert.ok(theirReport.groups.every((group) => group.owner_subject === OTHER));
        assert.ok(theirReport.groups.some((group) => group.object_ids.includes(b2)));

        const listed = await (await rpc({ method: 'tools/list', params: {} })).json();
        const tool = listed.result.tools.find((entry) => entry.name === 'media.broadcast.merge_dry_run');
        assert.ok(tool && tool.annotations.readOnlyHint === true && tool.annotations.destructiveHint === false);
        for (const token of ['owner-token', 'read-token']) {
            const called = await (await rpc({ method: 'tools/call', params: { name: 'media.broadcast.merge_dry_run',
                arguments: { days: 30, gap_minutes: 30 } } }, token)).json();
            assert.strictEqual(called.result.isError, undefined, token + ' can call the read-only dry run');
            assert.strictEqual(called.result.structuredContent.writes, 0);
            assert.ok(called.result.structuredContent.groups.some((group) => group.object_ids.includes(a1)));
        }
        const badMcp = await (await rpc({ method: 'tools/call', params: { name: 'media.broadcast.merge_dry_run',
            arguments: { days: 0 } } }, 'owner-token')).json();
        assert.strictEqual(badMcp.result.isError, true);
        assert.strictEqual(badMcp.result.content[0].text, 'Invalid tool arguments');
        const extraArg = await rpc({ method: 'tools/call', params: { name: 'media.broadcast.merge_dry_run',
            arguments: { owner_subject: OWNER } } }, 'owner-token');
        assert.strictEqual(extraArg.status, 400);
        assert.strictEqual((await extraArg.json()).error.code, -32602);
    } finally { await new Promise((resolve) => server.close(resolve)); }

    assert.strictEqual(await countsOf(), beforeCounts, 'the dry run, REST route and MCP tool write nothing');

    const { runScript } = require('./helpers/run-script');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-merge-dry-run-'));
    const out = path.join(tmp, 'merge-report.json');
    const script = path.join(__dirname, '../scripts/broadcast-merge-dry-run.js');
    const run = await runScript(script, ['--now', '2026-12-19T12:00:00.000Z', '--out', out, '--json']);
    assert.strictEqual(run.code, 0, run.err);
    const printed = JSON.parse(run.out);
    assert.strictEqual(printed.report, out);
    assert.strictEqual(printed.writes, 0);
    assert.strictEqual(printed.counts.groups, 3);
    assert.strictEqual(fs.statSync(out).mode & 0o777, 0o600);
    const second = await runScript(script, ['--now', '2026-12-19T12:00:00.000Z', '--out', out, '--json']);
    assert.strictEqual(second.code, 1, 'an existing report is never overwritten');
    assert.strictEqual(fs.statSync(out).mode & 0o777, 0o600);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(out, 'utf8')).groups, printed.groups);
    const refused = await runScript(script, ['--apply']);
    assert.strictEqual(refused.code, 2);
    assert.match(refused.err, /dry run only/);
    const noZone = await runScript(script, ['--now', '2026-12-19T12:00:00', '--out', path.join(tmp, 'nozone.json')]);
    assert.strictEqual(noZone.code, 2, '--now requires a timezone-qualified RFC 3339 instant');
    assert.match(noZone.err, /timezone-qualified RFC 3339/);
    const impossibleNow = await runScript(script, ['--now', '2026-02-30T12:00:00Z', '--out', path.join(tmp, 'impossible.json')]);
    assert.strictEqual(impossibleNow.code, 2, '--now rejects an impossible calendar date');
    assert.match(impossibleNow.err, /timezone-qualified RFC 3339/);
    // A real DB ended row whose changed_at was moved after --now by a later reconciliation still scans as-of by
    // its immutable ended_at, and stays an explicit creator_end barrier.
    const EXPLICIT_OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MND4';
    const explicitReal = await makeBroadcast({ owner: EXPLICIT_OWNER, endReason: 'creator_end', endAt: at(10, 0),
        changedAt: iso(NOW + 3600000), endedAt: at(10, 0) });
    const explicitReport = await planMergeDryRun({ database: db, owner: EXPLICIT_OWNER, now: NOW });
    assert.strictEqual(explicitReport.counts.scanned_broadcasts, 1, 'an ended row with a later changed_at is still scanned');
    assert.strictEqual(explicitReport.counts.eligible_broadcasts, 1);
    assert.strictEqual(explicitReport.groups.length, 0, 'one broadcast forms no group');
    assert.ok(explicitReal);
    console.log('broadcast merge dry run: verified per-part capture anchors after outage, unresolved labelling, explicit End chronology, seal window, overlap rejection, epoch cap, gaps, bounds, timestamps, private report, injected DB, REST/MCP and read-only script pass');
})().catch((err) => { console.error(err.stack || err); process.exit(1); });
