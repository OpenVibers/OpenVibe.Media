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
        // Seed a legacy recording's indexed independent bytes and an independently known UTC witness.
        // The dedicated ledger appends no UTC witness, so it must stay unresolved.
        await db.run('UPDATE media_objects SET created_at = ? WHERE id = ?', [iso(endAt - durationMs), id]);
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
            const legacyVod = kind === 'legacy' ? ++legacySeq : null;
            if (legacyVod != null) {
                await db.run(`INSERT INTO vods (id,app_id,stream_id,object_id) OVERRIDING SYSTEM VALUE VALUES (?,'live',?,?)`,
                    [legacyVod, liveStreamId, id]);
            }
            const dedicated = kind === 'dedicated' ? 'src_' + String(dedicatedSeq++).padStart(32, '0') : null;
            const fromMs = part.fromMs ?? 0;
            const toMs = part.toMs ?? part.durationMs ?? durationMs;
            const duration = toMs - fromMs;
            const firstTick = part.firstTick ?? 0;
            const partId = part.partId || ('part' + generation);
            await db.run(`INSERT INTO media_broadcast_parts (object_id,part_id,live_stream_id,legacy_vod_id,dedicated_source_id,generation,
                owner_fence_digest,journal_lineage,lease_until_at,state,from_ms,to_ms,sealed_at,gap_reason,first_tick,next_tick,timescale,sequence,manifest_digest)
                VALUES (?,?,?,?,?,?,?,?,?, 'sealed',?,?,?, 'unknown',?,?,1000,1,?)`,
            [id, partId, liveStreamId, legacyVod, dedicated, generation, 'a'.repeat(64), 'fixture-lineage',
                iso(part.sealedAt), fromMs, toMs, iso(part.sealedAt), firstTick, firstTick + duration, 'b'.repeat(64)]);
            if (legacyVod != null) {
                const epochId = 'cap_' + id + '_' + index;
                const recordingId = await model.createObject({ app_id: 'live', owner_subject: owner, kind: 'asset',
                    lifecycle_status: 'ready', mime_type: 'video/mp4', visibility });
                await db.run("INSERT INTO media_recordings (object_id, app_id, group_key) VALUES (?,'live',?)",
                    [recordingId, 'stream:' + liveStreamId]);
                await db.run("INSERT INTO media_recording_parts (recording_object_id,seq,vod_id) VALUES (?,1,?)",
                    [recordingId, legacyVod]);
                await db.run("INSERT INTO media_utc_timelines (object_id, app_id) VALUES (?,'live')", [recordingId]);
                const anchor = part.captureAt ?? CLOCK_BASE + fromMs;
                const digest = 'c'.repeat(64);
                await db.run(`INSERT INTO media_broadcast_fragments (object_id,part_id,sequence,from_tick,to_tick,length,timescale,digest)
                    VALUES (?,?,1,?,?,100,1000,?)`, [id, partId, firstTick, firstTick + duration, digest]);
                await db.run(`INSERT INTO media_utc_epochs (id,object_id,source_id,vod_id,file_key,capture_generation,
                    first_tick,timescale,elapsed_ms,anchor_tick,anchor_utc_ms) VALUES (?,?,?,?,?,?,?,1000,0,?,?)`,
                [epochId, recordingId, id, legacyVod, 'fixture-key', 'fixture-gen-' + index, firstTick, firstTick, anchor]);
                await db.run(`INSERT INTO media_utc_assets (epoch_id,name,file_offset,file_length,from_ms,to_ms,start_tick,end_tick,independent,sha256)
                    VALUES (?,'part-0.m4s',0,100,0,?,?,?,true,?)`, [epochId, duration, firstTick, firstTick + duration, digest]);
            }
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
    assert.strictEqual(report.counts.eligible_broadcasts, 11);
    assert.strictEqual(report.counts.groups, 3);
    assert.strictEqual(report.counts.broadcasts_in_groups, 7);
    assert.deepStrictEqual(report.counts.skipped, { not_ended: 1, no_sealed_parts: 1, unsettled_parts: 0,
        mixed_source_kinds: 0, unusable_times: 0, outside_window: 1, filtered: 1, unresolved_clock: 1 });
    assert.strictEqual(report.truncated, false);
    assert.strictEqual(report.limits.max_scan_rows, MAX_SCAN_ROWS);
    assert.strictEqual(report.coverage.clock, 'verified_shared_capture_utc');
    assert.strictEqual(report.unresolved.clock, 1);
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
    const row = (owner, id, sealedAt, extra = {}) => {
        const generation = extra.generation || 1;
        const vodId = 'legacy_vod_id' in extra ? extra.legacy_vod_id : (extra.dedicated ? null : generation);
        const from = extra.from_ms ?? 0;
        const to = extra.to_ms ?? 1000;
        return ({
        object_id: id, owner_subject: owner, source_key: extra.source_key ?? ('synthetic-' + owner),
        state: extra.state ?? 'ended', end_reason: extra.end_reason ?? 'grace_expired', visibility: extra.visibility ?? 'private',
        changed_at: extra.changed_at ?? sealedAt, ended_at: extra.ended_at ?? (extra.state === 'live' ? null : sealedAt),
        object_created_at: extra.object_created_at ?? sealedAt, creator_end_receipt: extra.creator_end_receipt ?? false,
        dedicated_revoked_at: extra.dedicated_revoked_at ?? null,
        object_app_id: extra.object_app_id ?? 'live', object_kind: extra.object_kind ?? 'asset',
        object_owner_subject: extra.object_owner_subject ?? owner, lifecycle_status: extra.lifecycle_status ?? 'ready',
        review_status: extra.review_status ?? null, review_category: extra.review_category ?? null,
        capture_epochs: 'capture_epochs' in extra ? extra.capture_epochs
            : [{ vod_id: vodId, source_id: id, anchor_utc_ms: (extra.origin_ms || at(8, 0)) + from,
                anchor_tick: 0, first_tick: 0, timescale: 1000 }],
        part_id: 'part_id' in extra ? extra.part_id : 'part1', generation: extra.generation || 1, part_state: extra.part_state || 'sealed',
        from_ms: 'from_ms' in extra ? extra.from_ms : 0, to_ms: 'to_ms' in extra ? extra.to_ms : 1000, sealed_at: sealedAt,
        dedicated_source_id: extra.dedicated || null, legacy_vod_id: vodId, legacy_source_id: extra.dedicated ? null : id,
        first_tick: extra.first_tick ?? 0, next_tick: extra.next_tick ?? to - from, timescale: 1000,
        });
    };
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
    synthetic.push(row('usr_shared_clock', rid(48), '2026-12-19T10:01:00.000Z', { changed_at: '2026-12-19T10:01:00.000Z', origin_ms: at(8, 1), from_ms: 0, to_ms: 1000 }));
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
    assert.strictEqual(syntheticReport.counts.skipped.unresolved_clock, 3);
    assert.strictEqual(syntheticReport.unresolved.clock, 3);
    assert.strictEqual(syntheticReport.counts.skipped.outside_window, 2);
    assert.ok(syntheticReport.counts.skipped.unusable_times >= 1, 'overlapping/incomplete parts counted unusable');

    // Verified per-part anchors: two calibrated parts after a real outage with different origins are both projected
    // from their own epoch; a broadcast whose later part epoch is uncalibrated is unresolved; captures after --now or
    // after their part's seal are refused.
    {
        const epoch = (id, vod, origin, anchor = true) => ({ id: 'e' + vod, vod_id: vod, source_id: rid(id),
            anchor_utc_ms: anchor ? origin : null, anchor_tick: anchor ? 0 : null, first_tick: 0, timescale: 1000, elapsed_ms: 0 });
        const outage = at(9, 55), afterOutage = at(9, 56), later = at(9, 57);
        const outageRows = [
            row('usr_perpart', rid(60), iso(at(10, 0)), { changed_at: iso(at(10, 0)), ended_at: iso(at(10, 0)),
                legacy_vod_id: 101, part_id: 'p1', generation: 1, from_ms: 0, to_ms: 1000,
                capture_epochs: [epoch(60, 101, outage)] }),
            row('usr_perpart', rid(60), iso(at(10, 0)), { changed_at: iso(at(10, 0)), ended_at: iso(at(10, 0)),
                legacy_vod_id: 102, part_id: 'p2', generation: 2, from_ms: 1000, to_ms: 2000, capture_epochs: [epoch(60, 102, afterOutage)] }),
            row('usr_perpart', rid(61), iso(at(10, 1)), { changed_at: iso(at(10, 1)), ended_at: iso(at(10, 1)),
                legacy_vod_id: 103, from_ms: 0, to_ms: 1000, capture_epochs: [epoch(61, 103, later)] }),
            // Later part uncalibrated: must not be projected from the first part's anchor.
            row('usr_uncalibrated', rid(62), iso(at(10, 0)), { changed_at: iso(at(10, 0)), ended_at: iso(at(10, 0)),
                legacy_vod_id: 201, part_id: 'p1', generation: 1, from_ms: 0, to_ms: 1000,
                capture_epochs: [epoch(62, 201, outage)] }),
            row('usr_uncalibrated', rid(62), iso(at(10, 0)), { changed_at: iso(at(10, 0)), ended_at: iso(at(10, 0)),
                legacy_vod_id: 202, part_id: 'p2', generation: 2, from_ms: 1000, to_ms: 2000, capture_epochs: [epoch(62, 202, afterOutage, false)] }),
            // Capture after --now; capture after its own seal (but before now).
            row('usr_capture_future', rid(63), iso(at(10, 0)), { changed_at: iso(at(10, 0)), ended_at: iso(at(10, 0)),
                from_ms: 0, to_ms: 1000, capture_epochs: [epoch(63, 1, NOW + 1000)] }),
            row('usr_capture_seal', rid(64), iso(at(10, 0)), { changed_at: iso(at(10, 0)), ended_at: iso(at(10, 0)),
                from_ms: 0, to_ms: 1000, capture_epochs: [epoch(64, 1, at(10, 5))] }),
        ];
        const r = await planMergeDryRun({ database: { all: async () => outageRows }, now: NOW });
        const group = r.groups.find((entry) => entry.object_ids.includes(rid(60)));
        assert.deepStrictEqual(group.object_ids, [rid(60), rid(61)], 'calibrated parts after an outage join from their own anchors');
        assert.strictEqual(group.joins[0].gap_ms, 59000);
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
                creator_end_receipt: true, from_ms: 0, to_ms: 1000, origin_ms: at(9, 57) }),
            row('usr_explicit_end', rid(72), iso(at(10, 6)), { changed_at: iso(at(10, 6)), ended_at: iso(at(10, 6)),
                from_ms: 0, to_ms: 1000, origin_ms: at(9, 59) }),
        ];
        const r = await planMergeDryRun({ database: { all: async () => rowsExplicit }, now: NOW });
        const first = r.groups.find((entry) => entry.object_ids.includes(rid(70)));
        assert.deepStrictEqual(first.object_ids, [rid(70), rid(71)], 'the explicit End is the chain tail where it ended');
        assert.strictEqual(first.broadcasts.at(-1).end_reason, 'creator_end', 'honor an older accepted End even when the row says grace expiry');
        assert.ok(r.groups.every((entry) => !entry.object_ids.includes(rid(72))), 'no chain crosses the explicit End');
    }

    // Reject a wrong-source witness and never allow authority-ordered parts to overlap or reverse on UTC.
    {
        const atPart = (id, vod, utc) => ({ vod_id: vod, source_id: rid(id), anchor_utc_ms: utc,
            anchor_tick: 0, first_tick: 0, timescale: 1000 });
        const seal = iso(at(10, 0));
        const rows = [
            row('usr_wrong_source', rid(80), seal, { capture_epochs: [atPart(81, 1, at(9, 50))] }),
            row('usr_wrong_vod', rid(81), seal, { capture_epochs: [atPart(81, 2, at(9, 50))] }),
            row('usr_conflicting_utc', rid(82), seal, { capture_epochs: [atPart(82, 1, at(9, 50)), atPart(82, 1, at(9, 51))] }),
            row('usr_overlap_utc', rid(83), seal, { from_ms: 0, to_ms: 1500, capture_epochs: [atPart(83, 1, at(9, 50))] }),
            row('usr_overlap_utc', rid(83), seal, { part_id: 'p2', generation: 2, from_ms: 1500, to_ms: 3000,
                capture_epochs: [atPart(83, 2, at(9, 50) + 1100)] }),
            row('usr_reversed_utc', rid(84), seal, { from_ms: 0, to_ms: 1000, capture_epochs: [atPart(84, 1, at(9, 51))] }),
            row('usr_reversed_utc', rid(84), seal, { part_id: 'p2', generation: 2, from_ms: 1000, to_ms: 2000,
                capture_epochs: [atPart(84, 2, at(9, 50))] }),
            row('usr_wrong_duration', rid(85), seal, { next_tick: 999, capture_epochs: [atPart(85, 1, at(9, 50))] }),
            row('usr_anchor_outside_part', rid(86), seal, { capture_epochs: [{ ...atPart(86, 1, at(9, 50)), anchor_tick: 1000 }] }),
            row('usr_wrong_timebase', rid(87), seal, { capture_epochs: [{ ...atPart(87, 1, at(9, 50)), timescale: 999 }] }),
        ];
        const r = await planMergeDryRun({ database: { all: async () => rows }, now: NOW });
        assert.strictEqual(r.counts.eligible_broadcasts, 0);
        assert.strictEqual(r.counts.skipped.unresolved_clock, 6);
        assert.strictEqual(r.counts.skipped.unusable_times, 2);
    }

    // A later anchor is in this part's ticks, not the owner's accumulated authority or recording-index clock.
    {
        const atZero = at(9, 50);
        const anchor = (id, vod, utc, tick = 0) => ({ vod_id: vod, source_id: rid(id),
            first_tick: 0, timescale: 1000, elapsed_ms: 9000, anchor_tick: tick, anchor_utc_ms: utc });
        const a = row('usr_500ms', rid(88), iso(at(10, 0)), { from_ms: 0, to_ms: 1000,
            capture_epochs: [anchor(88, 1, atZero)] });
        const resumed = row('usr_500ms', rid(88), iso(at(10, 0)), { part_id: 'p2', generation: 2, from_ms: 1000, to_ms: 2000,
            capture_epochs: [anchor(88, 2, atZero + 1750, 250)] });
        const next = row('usr_500ms', rid(89), iso(at(10, 1)), {
            capture_epochs: [anchor(89, 1, atZero + 3000)] });
        const r = await planMergeDryRun({ database: { all: async () => [a, resumed, next] }, now: NOW });
        assert.strictEqual(r.groups[0].broadcasts[0].gap_ms, 500);
        assert.strictEqual(r.groups[0].joins[0].gap_ms, 500);
    }

    // A live barrier remains between two broadcasts when its latest commit is reconciled after both.
    {
        const rows = [
            row('usr_reconciled_barrier', rid(90), iso(at(10, 0)), { origin_ms: at(9, 50) }),
            row('usr_reconciled_barrier', rid(91), iso(at(10, 1)), { state: 'live', changed_at: iso(at(11, 0)) }),
            row('usr_reconciled_barrier', rid(92), iso(at(10, 2)), { origin_ms: at(9, 51) }),
        ];
        const r = await planMergeDryRun({ database: { all: async () => rows }, now: NOW });
        assert.strictEqual(r.counts.eligible_broadcasts, 2);
        assert.strictEqual(r.counts.skipped.not_ended, 1);
        assert.strictEqual(r.counts.groups, 0);
        const delayedFirstSeal = { ...rows[1], sealed_at: iso(at(10, 4)) };
        const delayed = await planMergeDryRun({ database: { all: async () => [rows[0], delayedFirstSeal, rows[2]] }, now: NOW });
        assert.strictEqual(delayed.counts.groups, 0, 'a later first seal does not erase an intervening registered broadcast');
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

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-merge-dry-run-'));
    const out = path.join(tmp, 'merge-report.json');
    const script = path.join(__dirname, '../scripts/broadcast-merge-dry-run.js');
    const { run: runCli } = require(script);
    const runScript = async (args) => {
        const result = { out: '', err: '' };
        result.code = await runCli(args, {
            log: (line = '') => { result.out += line + '\n'; },
            error: (line) => { result.err += line + '\n'; },
        });
        return result;
    };
    const run = await runScript(['--now', '2026-12-19T12:00:00.000Z', '--out', out, '--json']);
    assert.strictEqual(run.code, 0, run.err);
    const printed = JSON.parse(run.out);
    assert.strictEqual(printed.report, out);
    assert.strictEqual(printed.writes, 0);
    assert.strictEqual(printed.counts.groups, 3);
    assert.strictEqual(fs.statSync(out).mode & 0o777, 0o600);
    const second = await runScript(['--now', '2026-12-19T12:00:00.000Z', '--out', out, '--json']);
    assert.strictEqual(second.code, 1, 'an existing report is never overwritten');
    assert.strictEqual(fs.statSync(out).mode & 0o777, 0o600);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(out, 'utf8')).groups, printed.groups);
    const refused = await runScript(['--apply']);
    assert.strictEqual(refused.code, 2);
    assert.match(refused.err, /dry run only/);
    const noZone = await runScript(['--now', '2026-12-19T12:00:00', '--out', path.join(tmp, 'nozone.json')]);
    assert.strictEqual(noZone.code, 2, '--now requires a timezone-qualified RFC 3339 instant');
    assert.match(noZone.err, /timezone-qualified RFC 3339/);
    const impossibleNow = await runScript(['--now', '2026-02-30T12:00:00Z', '--out', path.join(tmp, 'impossible.json')]);
    assert.strictEqual(impossibleNow.code, 2, '--now rejects an impossible calendar date');
    assert.match(impossibleNow.err, /timezone-qualified RFC 3339/);
    // A real subprocess with a delayed pipe reader must emit all bytes before a successful exit.
    const preload = path.join(tmp, 'large-report.cjs');
    const largeReportPath = path.join(tmp, 'large-report.json');
    fs.writeFileSync(preload, `
        const database = require(${JSON.stringify(require.resolve('../server/db/database'))});
        database.openReadOnly = async () => ({ read: async (fn) => await fn({}), close: async () => {} });
        require(${JSON.stringify(require.resolve('../server/broadcasts/merge-dry-run'))}).planMergeDryRun = async () => ({
            generated_at: '${iso(NOW)}', writes: 0, groups: Array.from({ length: 500 }, () => ({ proof: 'a'.repeat(3800) })),
        });
    `);
    const { spawn } = require('node:child_process');
    const cli = spawn(process.execPath, ['--require', preload, script, '--out', largeReportPath, '--json'],
        { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [], stderr = [];
    cli.stderr.on('data', (chunk) => stderr.push(chunk));
    const exited = new Promise((resolve, reject) => { cli.once('error', reject); cli.once('close', resolve); });
    try {
        await new Promise((resolve) => setTimeout(resolve, 100));
        cli.stdout.on('data', (chunk) => chunks.push(chunk));
        assert.strictEqual(await exited, 0, Buffer.concat(stderr).toString());
        const output = Buffer.concat(chunks);
        assert.ok(output.length > 1900000, 'entire large report reaches the pipe');
        const { report: savedPath, ...body } = JSON.parse(output);
        assert.strictEqual(savedPath, largeReportPath);
        assert.deepStrictEqual(body, JSON.parse(fs.readFileSync(largeReportPath)));
    } finally {
        cli.kill();
        fs.rmSync(tmp, { recursive: true, force: true });
    }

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
    const RECEIPT_OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNE5';
    const beforeEnd = await makeBroadcast({ owner: RECEIPT_OWNER, endAt: at(10, 0) });
    const recordedEnd = await makeBroadcast({ owner: RECEIPT_OWNER, endAt: at(10, 3) });
    const afterEnd = await makeBroadcast({ owner: RECEIPT_OWNER, endAt: at(10, 6) });
    await db.run(`INSERT INTO media_broadcast_operations (object_id,actor_digest,action,key_digest,fingerprint,result)
        VALUES (?,?,'end',?,?,'{}')`, [recordedEnd, 'fixture-actor', 'fixture-end-key', 'fixture-end']);
    const receiptReport = await planMergeDryRun({ database: db, owner: RECEIPT_OWNER, now: NOW });
    assert.deepStrictEqual(receiptReport.groups[0].object_ids, [beforeEnd, recordedEnd]);
    assert.strictEqual(receiptReport.groups[0].broadcasts.at(-1).end_reason, 'creator_end');
    assert.ok(receiptReport.groups.every((group) => !group.object_ids.includes(afterEnd)));

    await db.run("UPDATE media_utc_assets SET sha256 = ? WHERE epoch_id IN (SELECT id FROM media_utc_epochs WHERE source_id = ?)",
        ['d'.repeat(64), beforeEnd]);
    assert.strictEqual((await planMergeDryRun({ database: db, owner: RECEIPT_OWNER, now: NOW })).counts.skipped.unresolved_clock, 1,
        'a matching VOD and tick without matching indexed bytes is not an authority witness');
    console.log('broadcast merge dry run: verified per-part capture anchors after outage, unresolved labelling, explicit End chronology, seal window, overlap rejection, epoch cap, gaps, bounds, timestamps, private report, injected DB, REST/MCP and read-only script pass');
})().catch((err) => { console.error(err.stack || err); process.exit(1); });
