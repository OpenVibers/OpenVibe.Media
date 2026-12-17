'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

const { run } = require('../scripts/broadcast-merge-dry-run');
const cli = path.resolve(__dirname, '../scripts/broadcast-merge-dry-run.js');

test('CLI never connects without opt-in and two explicit read-only URLs', () => {
    for (const [args, error] of [
        [[], /Expected --read-only/], [['--apply'], /no apply mode/], [['--read-only'], /No connection attempted/],
    ]) {
        const result = spawnSync(process.execPath, [cli, ...args], { env: {}, encoding: 'utf8', timeout: 4000 });
        assert.equal(result.status, 2);
        assert.equal(result.stdout, '');
        assert.match(result.stderr, error);
    }
});

test('transaction protocol reports same-stream parts and separates weaker cross-stream evidence', async () => {
    const streams = [
        ['1','30','2026-12-16 22:00:00','2026-12-16 22:04:00','heartbeat_lost','webrtc'],
        ['2','30','2026-12-16 22:05:00','2026-12-16 22:06:00','streamer','rtmp'],
        ['3','30','2026-12-16 22:07:00','2026-12-16 22:08:00','ingest_ended','untrusted raw method'],
        ['4','30','2026-12-16 22:09:00','2026-12-16 22:10:00',null,'rtmp'],
        ['5','30','2026-12-16 22:11:00','2026-12-16 22:12:00',null,'rtmp'],
        ['6','30','2026-12-16T22:13:00.100Z','2026-12-16T22:14:00.100Z',null,'rtmp'],
        ['8','32','2026-11-17T16:00:00.000Z','2026-11-17 16:01:00',null,'webrtc'],
        ['10','34','2026-12-17T15:59:00.001Z','2026-12-17 15:59:59',null,'webrtc'],
    ];
    const parts = [
        ['1','1','101',0,55], ['2','1','102',60,119], ['3','1','103',120,239],
        ['4','2','104',0,59], ['5','3','105',0,59], ['6','4','106',0,59], ['7','5','107',0,null],
        ['8','6','108',0,59], ['10','8','109',0,30], ['11','10','110',0,10.5], ['12','10','111',11.75,20.2],
    ];
    const live = streams.flatMap(([id, channel_id, started_at, ended_at, end_reason, protocol]) => parts
        .filter(([, stream]) => stream === id).map(([part_id, , vod_id, at_sec, end_sec]) => ({
            id, channel_id, started_at, ended_at, end_reason, protocol, part_id, vod_id, at_sec, end_sec,
            user_id: '88', managed_stream_id: '99', is_live: '0',
        })));
    const media = parts.map(([, stream_id, id]) => ({
        id, stream_id, is_recording: '0', clips_only: '0', visibility: 'public', has_duration: true, already_grouped: id === '108',
    }));
    const sessions = [];
    const makeClient = service => {
        const queries = [];
        sessions.push({ service, queries });
        return {
            async connect() {},
            async query(sql, params) {
                queries.push(sql);
                if (sql.includes('WITH recent')) {
                    assert.equal(service, 'live');
                    assert.deepEqual(params, ['2026-11-17 16:00:00', '2026-12-17 16:00:00']);
                    return { rows: live };
                }
                if (sql.includes('FROM vods')) {
                    assert.equal(service, 'media');
                    assert.deepEqual(params, [streams.map(s => s[0])]);
                    return { rows: media };
                }
                return { rows: [] };
            },
            async end() { queries.push('closed'); },
        };
    };
    const snapshot = await run(makeClient, Date.parse('2026-12-17T16:00:00Z'), 5);
    assert.deepEqual(snapshot.counts, { live_streams: 8, media_vods: 11, proposed_broadcasts: 2, proposed_parts: 5,
        fewer_vod_cards_if_approved: 3, review_only_cross_stream_pairs: 1, unknown_cross_stream_ends: 1,
        deliberate_cross_stream_ends: 1, incomplete_streams: 1, already_grouped_streams: 1, excluded_windows: 0 });
    assert.deepEqual(snapshot.proposed_examples[0].parts.map(p => p.vod_id), ['101', '102', '103']);
    assert.deepEqual(snapshot.proposed_examples[1].parts.map(p => [p.from, p.to]), [
        ['2026-12-17T15:59:00.001Z', '2026-12-17T15:59:10.501Z'],
        ['2026-12-17T15:59:11.751Z', '2026-12-17T15:59:20.201Z'],
    ]);
    assert.deepEqual(snapshot.review_only_examples[0].parts.map(p => p.stream_id), ['1', '2']);
    const serialized = JSON.stringify(snapshot);
    for (const hidden of ['user_id', 'managed_stream_id', 'untrusted raw method', 'ingest_ended', 'private', 'postgres']) {
        assert.ok(!serialized.includes(hidden), hidden);
    }
    assert.deepEqual(sessions.map(s => s.service), ['live', 'media']);
    for (const { queries } of sessions) {
        assert.equal(queries[0], 'BEGIN READ ONLY');
        assert.ok(queries.some(q => q.includes('statement_timeout')));
        assert.deepEqual(queries.slice(-2), ['ROLLBACK', 'closed']);
    }
});
