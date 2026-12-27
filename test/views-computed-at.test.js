'use strict';
// The views aggregate says when it was computed (plan card 56, W3-USAGE-01): `computed_at` is the one clock the
// window's days, the 48 hours and the watching-now window come from, so Report can show how old the numbers are
// (even a copy a shared cache kept) and one answer never mixes two days.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-views-at-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    process.env.VOD_PATH = dir('vods');
    process.env.CLIPS_PATH = dir('clips');
    process.env.FILES_PATH = dir('files');
    process.env.OBJECTS_PATH = dir('objects');
    process.env.THUMBNAILS_PATH = dir('thumbnails');
    process.env.MEDIA_PUBLIC_URL = 'https://media.test';
    delete process.env.EVENTS_URL;

    const db = require('../server/db/database');
    await db.initDb();
    const views = require('../server/views/unified');
    const auth = require('../server/auth');
    const SERVICE = 'svc_token_for_computed_at_01';
    auth.verifyServiceTokenResult = async (t) => (t === SERVICE
        ? { ok: true, claims: { actor_type: 'service', sub: 'svc:report' } } : { ok: false, code: 'token.invalid_claims' });
    auth.viewerOf = async () => null;

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/v1/views', require('../server/views/api'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}/api/v1/views`;
    const get = async (q, token = null) => {
        const res = await fetch(`${base}${q}`, token ? { headers: { authorization: `Bearer ${token}` } } : {});
        return { status: res.status, headers: res.headers, json: await res.json().catch(() => null) };
    };
    const recordAt = (id, how, seconds, session, now, ip) => views.record(
        [{ ref: { service: 'test', kind: 'stream', id, creator: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ' }, how, seconds, session, start: true }],
        { req: { ip, get: () => 'Mozilla/5.0 Test' }, now });

    let failures = 0;
    const check = async (name, fn) => {
        try { await fn(); console.log(`  ok - ${name}`); } catch (e) { failures++; console.log(`  FAIL - ${name}: ${e.message}`); }
    };

    await check('every aggregate answer, public or real, says when Media computed it', async () => {
        for (const [q, token] of [
            ['/aggregate?scope=site&days=7', null],
            ['/aggregate?scope=item&service=test&kind=stream&id=s1&days=7', null],
            ['/aggregate?scope=creator&id=usr_01JAB2C3D4E5F6G7H8J9K0MNPQ&days=7&real=1&by_hour=1&now=1', SERVICE],
        ]) {
            const before = Date.now();
            const r = await get(q, token);
            const after = Date.now();
            assert.strictEqual(r.status, 200, q);
            assert.strictEqual(typeof r.json.computed_at, 'string', `${q}: computed_at`);
            assert.strictEqual(new Date(r.json.computed_at).toISOString(), r.json.computed_at, `${q}: an ISO time`);
            const at = Date.parse(r.json.computed_at);
            assert.ok(at >= before && at <= after, `${q}: computed while answering`);
            assert.strictEqual(r.json.to, r.json.computed_at.slice(0, 10), `${q}: the window ends on the computed day`);
        }
    });

    // A clock moved on: one millisecond either side of midnight UTC.
    const T = Date.parse('2026-01-01T23:59:59.999Z');
    await recordAt('s1', 'live', 5, 'computed_at_live_a', T, '10.9.7.1');

    await check('the window, the hours and watching now all come from computed_at', async () => {
        const q = { scope: 'item', service: 'test', kind: 'stream', id: 's1', days: 1, real: true, by_hour: true, live_now: true };
        const late = await views.aggregate({ ...q, now: T });
        assert.strictEqual(late.computed_at, '2026-01-01T23:59:59.999Z');
        assert.deepStrictEqual([late.from, late.to], ['2026-01-01', '2026-01-01']);
        assert.strictEqual(late.totals.views, 1, 'the view of that day');
        assert.strictEqual(late.hours.at(-1).hour, '2026-01-01T23');
        assert.strictEqual(late.hours.at(-1).views, 1);
        assert.strictEqual(late.totals.live_now, 1, 'watching at that moment');

        const next = await views.aggregate({ ...q, now: T + 1 });
        assert.strictEqual(next.computed_at, '2026-01-02T00:00:00.000Z');
        assert.deepStrictEqual([next.from, next.to], ['2026-01-02', '2026-01-02']);
        assert.strictEqual(next.totals.views, 0, 'a new day has none yet');
        assert.strictEqual(next.hours.at(-1).hour, '2026-01-02T00');
        assert.strictEqual(next.hours.at(-2).views, 1, 'the hour before still has it');

        const gone = await views.aggregate({ ...q, now: T + 91_000 });
        assert.strictEqual(gone.totals.live_now, 0, 'a heartbeat older than 90 s by the same clock is not watching now');
    });

    await check('an unusable clock falls back to now, never to 1970', async () => {
        for (const now of [0, -5, NaN, '2026-01-01', 1.5]) {
            const before = Date.now();
            const out = await views.aggregate({ scope: 'site', days: 1, now });
            assert.ok(Date.parse(out.computed_at) >= before, `now=${String(now)}`);
        }
    });

    server.close();
    await db.close();
    if (failures) { console.error(`${failures} computed_at check(s) failed`); process.exit(1); }
    console.log('views computed_at: ok');
})().catch((error) => { console.error(error); process.exit(1); });
