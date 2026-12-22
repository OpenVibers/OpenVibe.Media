'use strict';

// GET /v1/timelines/:objectId/at (plan-dvr-1217 section 3): the wall-clock locator behind
// sdk.timeline(stream).at(time). Two anchored groups with a wall-clock gap between them:
// group 1 covers elapsed 0..9000 at wall T0..T0+9000, group 2 covers elapsed 9000..12000 at
// wall T0+20000..T0+23000. The locator must be start-inclusive/end-exclusive, must call the
// covered-span hole a gap and the outside of the span not a gap, must refuse static
// (anchor-less) objects as unavailable instead of guessing, and must keep the snapshot
// route's access policy (anonymous only on public objects).
const assert = require('node:assert/strict');
const { createServer } = require('node:http');

process.env.NO_PROXY = '127.0.0.1,localhost';
process.env.no_proxy = '127.0.0.1,localhost';

const ID = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const PRIVATE_ID = 'med_01ARZ3NDEKTSV4RRFFQ69G5FBV';
const EPOCH = 'e' + 'a'.repeat(32);
const T0 = Date.parse('2026-12-17T09:09:00.000Z');
const ISO = (ms) => new Date(ms).toISOString();
const ANON = { type: 'anonymous' };

function part(name, from_ms, to_ms, start_tick, end_tick, independent, anchor_utc_ms, source_id = ID) {
    return { name, epoch_id: EPOCH, source_id, vod_visibility: 'public', from_ms, to_ms,
        start_tick, end_tick, independent, anchor_tick: 0, anchor_utc_ms, timescale: 1000, sha256: 'a'.repeat(64) };
}
const anchoredRows = [
    { name: 'init.mp4', epoch_id: EPOCH, source_id: ID, vod_visibility: 'public', from_ms: 0, to_ms: 0,
        start_tick: 0, end_tick: 0, independent: false, anchor_tick: 0, anchor_utc_ms: T0, timescale: 1000, sha256: 'b'.repeat(64) },
    part('part-1.m4s', 0, 4000, 0, 4000, true, T0),
    part('part-2.m4s', 4000, 9000, 4000, 9000, false, T0),
    part('part-3.m4s', 9000, 12000, 0, 3000, true, T0 + 20000),
];
const anchorlessRows = anchoredRows.map((r) => ({ ...r, anchor_tick: null, anchor_utc_ms: null }));

(async () => {
    const db = require('../server/db/database');
    const { createTimelineService } = require('../server/timelines/service');
    const { createRoutes } = require('../server/timelines/routes');
    await db.upsertApp({ app_id: 'live', api_key: 'fixture-only' });
    const seed = (id, visibility) => db.run(
        `INSERT INTO media_objects (id, app_id, namespace, kind, owner_subject, visibility, lifecycle_status)
         VALUES (?, 'live', 'live', 'vod', 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV', ?, 'ready')`, [id, visibility]);
    await seed(ID, 'public');
    await seed(PRIVATE_ID, 'private');

    const rowsById = new Map([[ID, anchoredRows], [PRIVATE_ID, anchoredRows.map((r) => ({ ...r, source_id: PRIVATE_ID }))]]);
    const store = { load: async (id) => ({ head: { revision: 3, snapshot_at: ISO(T0 + 23000), state: 'closed' }, rows: rowsById.get(id) || [] }) };
    const publisher = { tiers: async () => ['disk'] };
    const config = { enabled: true, publicUrl: 'https://media.fixture.test' };
    const service = createTimelineService({ store, publisher, config });

    // In range: mid-part, part boundary inside a group, second group start and end-1.
    assert.deepStrictEqual(await service.at(ID, T0 + 2500, ANON), {
        object_id: ID, at: ISO(T0 + 2500), elapsed_ms: 2500, in_gap: false,
        range: { from_ms: 0, to_ms: 9000, from: ISO(T0), to: ISO(T0 + 9000) }, revision: 3,
    });
    assert.equal((await service.at(ID, T0 + 4000, ANON)).elapsed_ms, 4000, 'part boundary inside a group stays continuous');
    assert.deepStrictEqual(await service.at(ID, T0 + 20000, ANON), {
        object_id: ID, at: ISO(T0 + 20000), elapsed_ms: 9000, in_gap: false,
        range: { from_ms: 9000, to_ms: 12000, from: ISO(T0 + 20000), to: ISO(T0 + 23000) }, revision: 3,
    }, 'group start is inclusive');
    assert.equal((await service.at(ID, T0 + 22999, ANON)).elapsed_ms, 11999);

    // The hole between groups is a gap; outside the anchored span is not.
    for (const [wall, inGap] of [[T0 + 9000, true], [T0 + 15000, true], [T0 + 19999, true],
            [T0 - 1, false], [T0 + 23000, false], [T0 + 99999, false]]) {
        const out = await service.at(ID, wall, ANON);
        assert.equal(out.elapsed_ms, null, `wall ${ISO(wall)} must not locate`);
        assert.equal(out.range, null);
        assert.equal(out.in_gap, inGap, `wall ${ISO(wall)} in_gap`);
    }

    // Anchor-less rows (static uploads): no wall axis to answer from — unavailable, never a guess.
    const anchorless = createTimelineService({
        store: { load: async () => ({ head: { revision: 1, snapshot_at: ISO(T0), state: 'closed' }, rows: anchorlessRows }) },
        publisher, config,
    });
    await assert.rejects(anchorless.at(ID, T0 + 1000, ANON), (err) => err.status === 503);

    // Access mirrors the snapshot route: anonymous on a private object answers not-found.
    await assert.rejects(service.at(PRIVATE_ID, T0 + 1000, ANON), (err) => err.status === 404);
    await assert.rejects(service.at('med_01ARZ3NDEKTSV4RRFFQ69G5FCV', T0 + 1000, ANON), (err) => err.status === 404);

    // HTTP surface: epoch-ms and RFC 3339 forms, strict rejection, problem shapes, preflight.
    const app = require('express')();
    app.use(require('express').json());
    app.use(createRoutes({ service }));
    const http = createServer(app);
    await new Promise((r) => http.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${http.address().port}`;
    try {
        let res = await fetch(`${base}/v1/timelines/${ID}/at?at=${T0 + 2500}`);
        assert.equal(res.status, 200);
        assert.equal((await res.json()).elapsed_ms, 2500);
        res = await fetch(`${base}/v1/timelines/${ID}/at?at=2026-12-17T09:09:02.500Z`);
        assert.equal(res.status, 200);
        assert.equal((await res.json()).elapsed_ms, 2500);
        res = await fetch(`${base}/v1/timelines/${ID}/at?at=${encodeURIComponent('2026-12-17T11:09:02.500+02:00')}`);
        assert.equal(res.status, 200, 'explicit offset form locates the same instant');
        assert.equal((await res.json()).elapsed_ms, 2500);
        for (const q of ['', '?at=', '?at=banana', '?at=-5', '?at=1.5', '?at=2026-02-30T00:00:00Z', '?at=2026-12-17T25:00:00Z']) {
            res = await fetch(`${base}/v1/timelines/${ID}/at${q}`);
            assert.equal(res.status, 400, `query ${q || '(missing)'} must be refused`);
            assert.match(await res.text(), /timeline\.invalid_at/);
        }
        res = await fetch(`${base}/v1/timelines/med_01ARZ3NDEKTSV4RRFFQ69G5FCV/at?at=${T0}`);
        assert.equal(res.status, 404);
        res = await fetch(`${base}/v1/timelines/${ID}/at?at=${T0 + 15000}`);
        assert.equal(res.status, 200);
        assert.deepStrictEqual((await res.json()).in_gap, true);
        res = await fetch(`${base}/v1/timelines/${ID}/at`, {
            method: 'OPTIONS',
            headers: { Origin: 'https://player.example', 'Access-Control-Request-Method': 'GET' },
        });
        assert.equal(res.status, 204, 'the at leaf is preflight-registered like its siblings');
        assert.match(res.headers.get('allow') || '', /GET/);
    } finally {
        await new Promise((r) => http.close(r));
    }

    await db.close();
    console.log('timeline at: in-range/gap/outside locator, anchorless unavailable, access parity, HTTP forms and preflight pass');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
