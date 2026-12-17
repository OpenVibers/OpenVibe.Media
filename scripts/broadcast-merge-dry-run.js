#!/usr/bin/env node
'use strict';

const DAY_MS = 86_400_000;
const GRACE_MS = 30 * 60_000;
const ROW_CAP = 50_000;
const PROTOCOLS = new Set(['jsmpeg', 'webrtc', 'rtmp']);

// Live 0002/0014/0020. stream_history is the recording clock, not the VOD's row creation time.
// Include streams with no history so they cannot be skipped over when comparing successive streams.
const LIVE_SQL = `
WITH recent AS (
    SELECT id, channel_id, user_id, managed_stream_id, started_at, ended_at, is_live, end_reason, protocol
    FROM streams
    WHERE replace(left(started_at, 19), 'T', ' ') < $2
      AND (replace(left(started_at, 19), 'T', ' ') >= $1
           OR replace(left(ended_at, 19), 'T', ' ') >= $1 OR is_live = 1)
    ORDER BY started_at, id
    LIMIT 50001
)
SELECT r.*, h.id AS part_id, h.vod_id, h.at_sec, h.end_sec
FROM recent r
LEFT JOIN stream_history h ON h.stream_id = r.id AND h.kind = 'part'
ORDER BY r.started_at, r.id, h.at_sec, h.id
LIMIT 50001`;

// Media 0001/0015/0041. Read every VOD for these streams so missing history is visible.
const MEDIA_SQL = `
SELECT v.id, v.stream_id, v.is_recording, v.clips_only, v.visibility,
       COALESCE(v.duration_seconds, 0) > 0 AS has_duration,
       (mr.vod_id IS NOT NULL OR mb.legacy_vod_id IS NOT NULL
        OR ml.live_stream_id IS NOT NULL) AS already_grouped
FROM vods v
LEFT JOIN media_recording_parts mr ON mr.vod_id = v.id
LEFT JOIN media_broadcast_parts mb ON mb.legacy_vod_id = v.id
LEFT JOIN media_broadcast_live_aliases ml ON ml.live_stream_id = v.stream_id
WHERE v.app_id = 'live' AND v.stream_id = ANY($1::bigint[])
ORDER BY v.stream_id, v.id
LIMIT 50001`;

function sqlTime(t) {
    return new Date(t).toISOString().slice(0, 19).replace('T', ' ');
}
function epoch(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d{3})?Z?$/.test(value)) return null;
    const iso = value.replace(' ', 'T').replace(/Z?$/, 'Z').replace(/(\d\d:\d\d:\d\d)Z$/, '$1.000Z');
    const ms = Date.parse(iso);
    return Number.isFinite(ms) && new Date(ms).toISOString() === iso ? ms : null;
}
const id = (value) => /^[1-9][0-9]{0,18}$/.test(String(value ?? '')) ? String(value) : null;
const offset = (value) => value != null && value !== '' && Number.isFinite(Number(value)) && Number(value) >= 0 && Number(value) <= 31 * DAY_MS / 1000
    ? Math.round(Number(value) * 1000) : null;

function plan(liveRows, mediaRows, asOf, exampleLimit) {
    const since = asOf - 30 * DAY_MS;
    const streams = new Map(), vods = new Map(), owners = new Map(), scopes = new Map();
    const counts = { live_streams: 0, media_vods: mediaRows.length, proposed_broadcasts: 0, proposed_parts: 0,
        fewer_vod_cards_if_approved: 0, review_only_cross_stream_pairs: 0, unknown_cross_stream_ends: 0,
        deliberate_cross_stream_ends: 0, incomplete_streams: 0, already_grouped_streams: 0, excluded_windows: 0 };
    for (const row of mediaRows) {
        const key = id(row.stream_id), vod = id(row.id);
        if (!key || !vod || owners.has(vod)) throw new Error('invalid or duplicate Media VOD id');
        owners.set(vod, key);
        if (!vods.has(key)) vods.set(key, new Map());
        vods.get(key).set(vod, row);
    }
    const historyReferences = new Map();
    for (const row of liveRows) {
        const key = id(row.id);
        if (!key) throw new Error('invalid Live stream id');
        if (!streams.has(key)) streams.set(key, { row, history: [] });
        if (row.part_id != null) {
            streams.get(key).history.push(row);
            const vod = id(row.vod_id);
            if (vod) historyReferences.set(vod, (historyReferences.get(vod) || 0) + 1);
        }
    }
    counts.live_streams = streams.size;
    const proposals = [], reviewOnly = [];
    const present = (stream, part) => ({
        stream_id: id(stream.row.id), channel_id: id(stream.row.channel_id),
        method: PROTOCOLS.has(stream.row.protocol) ? stream.row.protocol : null,
        part_id: part.id, vod_id: part.vod, from: new Date(part.start).toISOString(), to: new Date(part.end).toISOString(),
    });
    for (const [key, stream] of streams) {
        const { row, history } = stream;
        const origin = epoch(row.started_at), end = epoch(row.ended_at);
        const scope = [id(row.user_id), id(row.channel_id), id(row.managed_stream_id)];
        if (scope.every(Boolean)) {
            const scoped = scope.join(':'); // owner/slot are used in-process only and never serialized.
            if (!scopes.has(scoped)) scopes.set(scoped, []);
            scopes.get(scoped).push(stream);
        }
        if (origin === null || end === null || origin < since || end > asOf || end <= origin || Number(row.is_live) !== 0) {
            counts.excluded_windows++;
            continue;
        }
        const media = vods.get(key) ?? new Map();
        if ([...media.values()].some(m => m.already_grouped === true)) {
            counts.already_grouped_streams++;
            continue;
        }
        const parts = [];
        let valid = history.length > 0 && history.length === media.size && Boolean(scope[0] && scope[1]);
        for (const item of history) {
            const vod = id(item.vod_id), partId = id(item.part_id), m = media.get(vod);
            const from = offset(item.at_sec), to = offset(item.end_sec);
            if (!partId || !m || historyReferences.get(vod) !== 1 || from === null || to === null || to <= from ||
                origin + to > asOf || Number(m.is_recording) !== 0 || Number(m.clips_only) !== 0 ||
                m.has_duration !== true || !['public', 'private', 'unlisted'].includes(m.visibility)) {
                valid = false;
                break;
            }
            parts.push({ id: partId, vod, start: origin + from, end: origin + to, visibility: m.visibility });
        }
        parts.sort((a, b) => a.start - b.start);
        if (!valid || parts.some((p, i) => i && p.start < parts[i - 1].end)) {
            counts.incomplete_streams++;
            continue;
        }
        stream.parts = parts;
        // An authoritative shared stream id cannot span two explicit End/start sessions.
        // Same-stream parts therefore need no inferred end reason, but still require complete time/visibility evidence.
        let chain = [];
        const flush = () => {
            if (chain.length > 1) {
                counts.proposed_broadcasts++;
                counts.proposed_parts += chain.length;
                if (proposals.length < exampleLimit) proposals.push({ basis: 'same_live_stream_history', part_count: chain.length, parts: chain.slice(0, 20).map(p => present(stream, p)) });
            }
            chain = [];
        };
        for (const p of parts) {
            const prev = chain.at(-1);
            if (prev && (p.visibility !== prev.visibility || p.start - prev.end >= GRACE_MS)) flush();
            chain.push(p);
        }
        flush();
    }
    counts.fewer_vod_cards_if_approved = counts.proposed_parts - counts.proposed_broadcasts;
    // Cross-stream adjacency is only review evidence: legacy Live stores the first end reason,
    // so even a transport signal cannot prove a creator did not also choose End.
    for (const group of scopes.values()) {
        group.sort((a, b) => (epoch(a.row.started_at) ?? 0) - (epoch(b.row.started_at) ?? 0));
        for (let i = 1; i < group.length; i++) {
            const prior = group[i - 1], next = group[i];
            const a = prior.parts?.at(-1), b = next.parts?.[0];
            const end = epoch(prior.row.ended_at), nextStart = epoch(next.row.started_at);
            if (!a || !b || a.visibility !== b.visibility || b.start < a.end || b.start - a.end >= GRACE_MS ||
                end === null || nextStart === null || nextStart < end || nextStart - end >= GRACE_MS) continue;
            const reason = prior.row.end_reason;
            if (reason === 'streamer' || reason === 'staff') counts.deliberate_cross_stream_ends++;
            else if (reason === 'heartbeat_lost') {
                counts.review_only_cross_stream_pairs++;
                if (reviewOnly.length < exampleLimit) reviewOnly.push({ basis: 'heartbeat_lost_review_only', parts: [present(prior, a), present(next, b)] });
            } else counts.unknown_cross_stream_ends++;
        }
    }
    return { mode: 'read-only', as_of: new Date(asOf).toISOString(), window_start: new Date(since).toISOString(),
        counts, proposed_examples: proposals, review_only_examples: reviewOnly };
}

async function querySnapshot(client, schema, sql, parameters) {
    await client.connect();
    try {
        await client.query('BEGIN READ ONLY');
        try {
            await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
            await client.query("SET LOCAL statement_timeout = '10s'");
            await client.query("SET LOCAL lock_timeout = '2s'");
            await client.query("SET LOCAL idle_in_transaction_session_timeout = '15s'");
            await client.query(`SET LOCAL search_path = pg_catalog, "${schema}"`);
            const { rows } = await client.query(sql, parameters);
            if (rows.length > ROW_CAP) throw new Error('snapshot exceeds safety limit; no partial report');
            return rows;
        } finally {
            await client.query('ROLLBACK');
        }
    } finally {
        await client.end();
    }
}

async function run(makeClient, asOf, exampleLimit) {
    const live = await querySnapshot(makeClient('live'), 'ov_live', LIVE_SQL, [sqlTime(asOf - 30 * DAY_MS), sqlTime(asOf)]);
    const ids = [...new Set(live.map(r => id(r.id)))];
    if (ids.includes(null)) throw new Error('invalid Live stream id');
    const media = ids.length ? await querySnapshot(makeClient('media'), 'ov_media', MEDIA_SQL, [ids]) : [];
    return plan(live, media, asOf, exampleLimit);
}

async function main(args) {
    if (args.length === 1 && args[0] === '--help') {
        console.log('Usage: node scripts/broadcast-merge-dry-run.js --read-only [--examples 0..100]\nRequires LIVE_READONLY_DATABASE_URL and MEDIA_READONLY_DATABASE_URL.');
        return;
    }
    if (args[0] !== '--read-only' || ![1, 3].includes(args.length) ||
        (args.length === 3 && (args[1] !== '--examples' || !/^(?:\d|[1-9]\d|100)$/.test(args[2])))) {
        console.error('Expected --read-only [--examples 0..100]; no apply mode.');
        process.exitCode = 2;
        return;
    }
    const urls = { live: process.env.LIVE_READONLY_DATABASE_URL, media: process.env.MEDIA_READONLY_DATABASE_URL };
    if (!Object.values(urls).every(u => /^postgres(?:ql)?:\/\//.test(u ?? ''))) {
        console.error('Both explicit read-only PostgreSQL URLs are required. No connection attempted.');
        process.exitCode = 2;
        return;
    }
    const { Client } = require('pg');
    try {
        const makeClient = service => {
            const client = new Client({ connectionString: urls[service],
                application_name: 'broadcast_merge_dry_run', connectionTimeoutMillis: 5000, query_timeout: 15000 });
            // A transport error while idle must not print driver diagnostics. Active queries still reject.
            client.on('error', () => {});
            return client;
        };
        const result = await run(makeClient, Math.floor(Date.now() / 1000) * 1000, args.length === 3 ? Number(args[2]) : 10);
        console.log(JSON.stringify(result, null, 2));
    } catch {
        // Driver errors can include data, hostnames or credentials; neither raw errors nor a partial report leave stdout.
        console.error('Broadcast dry run failed: check read-only role, schemas, timeout, and snapshot size on the operator host.');
        process.exitCode = 2;
    }
}
if (require.main === module) main(process.argv.slice(2));
module.exports = { plan, run };
