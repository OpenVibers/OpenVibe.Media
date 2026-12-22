'use strict';
// Watch-time curve (Task 10, 12-16): content_view_retention counts real viewers in 20 buckets by the furthest 5 % of
// the item's length (of_seconds) they reached: a person moves from the old bucket to the new one when they go
// further, is never counted twice, and only watch events with of_seconds count (never live). The curve is for the
// item's creator, an admin or a service only (same rule as real=1).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-retention-'));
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
    const auth = require('../server/auth');
    const SERVICE = 'svc_token_for_tests_0001', CREATOR = 'creator_token_for_tests_01', ADMIN = 'admin_token_for_tests_0001', OTHER = 'other_token_for_tests_0001';
    const CREATOR_SUBJECT = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
    auth.verifyServiceTokenResult = async (t) => (t === SERVICE
        ? { ok: true, claims: { actor_type: 'service', sub: 'svc:live' } } : { ok: false });
    auth.viewerOf = async (t) => ({
        [CREATOR]: { subject: CREATOR_SUBJECT, admin: false },
        [ADMIN]: { subject: 'usr_admin', admin: true },
        [OTHER]: { subject: 'usr_someone_else', admin: false },
    })[t] || null;

    const express = require('express');
    const app = express();
    app.set('trust proxy', 'loopback');
    app.use(express.json());
    app.use('/api/v1/views', require('../server/views/api'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}/api/v1/views`;
    const raw = db.getDb();

    let ipN = 0;
    const watch = async (id, session, extra = {}) => {
        const ev = { ref: { service: 'media', kind: 'clip', id: String(id), creator: CREATOR_SUBJECT }, how: extra.how || 'watch', seconds: extra.seconds, session };
        if (extra.start !== false) ev.start = true;
        if (extra.of_seconds != null) ev.of_seconds = extra.of_seconds;
        const res = await fetch(base, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-forwarded-for': extra.ip || `198.51.100.${++ipN}` },
            body: JSON.stringify({ events: [ev] }),
        });
        return { status: res.status, json: await res.json().catch(() => null) };
    };
    const curveOf = async (id, token = SERVICE) => {
        const res = await fetch(`${base}/retention?service=media&kind=clip&id=${encodeURIComponent(id)}`, {
            headers: token ? { authorization: `Bearer ${token}` } : {},
        });
        return { status: res.status, headers: res.headers, json: await res.json().catch(() => null) };
    };
    const sum = (buckets) => buckets.reduce((a, b) => a + b, 0);
    const zeros = () => new Array(20).fill(0);

    let failures = 0;
    const check = async (name, fn) => {
        try { await fn(); console.log(`  ok - ${name}`); }
        catch (e) { failures++; console.log(`  FAIL - ${name}: ${e.message}`); }
    };

    await check('a viewer moves up the curve from bucket to bucket, never counted twice', async () => {
        let r = await watch('ret1', 'anon_retention_a1', { seconds: 3, of_seconds: 100 });
        assert.strictEqual(r.json.results[0].counted, true, '3 s of 100 is a real view in bucket 0');
        let c = (await curveOf('ret1')).json.buckets;
        assert.strictEqual(c.length, 20);
        assert.deepStrictEqual(c, [1, ...zeros().slice(1)]);
        assert.strictEqual(sum(c), 1);

        await watch('ret1', 'anon_retention_a1', { seconds: 30, of_seconds: 100, start: false, ip: '198.51.100.1' });
        c = (await curveOf('ret1')).json.buckets;
        assert.strictEqual(c[0], 0, 'moved out of bucket 0');
        assert.strictEqual(c[6], 1, '30 % is bucket 6');
        assert.strictEqual(sum(c), 1, 'still one person');

        await watch('ret1', 'anon_retention_a1', { seconds: 90, of_seconds: 100, start: false, ip: '198.51.100.1' });
        c = (await curveOf('ret1')).json.buckets;
        assert.deepStrictEqual([c[6], c[18], sum(c)], [0, 1, 1], '90 % is bucket 18');

        await watch('ret1', 'anon_retention_a1', { seconds: 150, of_seconds: 100, start: false, ip: '198.51.100.1' });
        c = (await curveOf('ret1')).json.buckets;
        assert.deepStrictEqual([c[18], c[19], sum(c)], [0, 1, 1], 'past the end clamps to bucket 19');

        await watch('ret1', 'anon_retention_a1', { seconds: 10, of_seconds: 100, start: false, ip: '198.51.100.1' });
        c = (await curveOf('ret1')).json.buckets;
        assert.deepStrictEqual([c[19], sum(c)], [1, 1], 'a shorter event never moves them back or counts again');
        const actor = await raw.prepare('SELECT furthest_bucket FROM content_view_actors WHERE service = ? AND kind = ? AND item_id = ? LIMIT 1').get('media', 'clip', 'ret1');
        assert.strictEqual(Number(actor.furthest_bucket), 19, 'the actor remembers the furthest bucket');

        // Three more people at different points: each one counts once in their furthest bucket.
        await watch('ret1', 'anon_retention_b1', { seconds: 10, of_seconds: 100, ip: '198.51.100.2' });
        await watch('ret1', 'anon_retention_c1', { seconds: 50, of_seconds: 100, ip: '198.51.100.3' });
        await watch('ret1', 'anon_retention_d1', { seconds: 3, of_seconds: 5, ip: '198.51.100.4' });
        c = (await curveOf('ret1')).json.buckets;
        assert.deepStrictEqual([c[2], c[10], c[12], c[19], sum(c)], [1, 1, 1, 1, 4]);
    });

    await check('only a real viewer counts: 2 s of a 100 s item is not bucketed, 3 s is', async () => {
        await watch('ret2', 'anon_retention_e1', { seconds: 2, of_seconds: 100 });
        let c = (await curveOf('ret2')).json.buckets;
        assert.deepStrictEqual(c, zeros(), 'not a real view yet');
        await watch('ret2', 'anon_retention_e1', { seconds: 3, of_seconds: 100, start: false, ip: '198.51.100.5' });
        c = (await curveOf('ret2')).json.buckets;
        assert.deepStrictEqual([c[0], sum(c)], [1, 1], 'the real view lands in bucket 0');
    });

    await check('only watch events with of_seconds count; previews, events without a length and live never do', async () => {
        await watch('ret3', 'anon_retention_p1', { how: 'preview', seconds: 10, of_seconds: 100 });
        await watch('ret4', 'anon_retention_n1', { seconds: 5 });
        await watch('ret5', 'anon_retention_l1', { how: 'live', seconds: 70, of_seconds: 60 });
        for (const id of ['ret3', 'ret4', 'ret5']) {
            const c = (await curveOf(id)).json.buckets;
            assert.deepStrictEqual(c, zeros(), `${id}: nothing bucketed`);
        }
    });

    await check('the curve is for the creator, an admin or a service only', async () => {
        const anon = await curveOf('ret1', null);
        assert.strictEqual(anon.status, 403);
        assert.strictEqual(anon.json.code, 'views.retention');
        const other = await curveOf('ret1', OTHER);
        assert.strictEqual(other.status, 403, 'another person');
        const creator = await curveOf('ret1', CREATOR);
        assert.strictEqual(creator.status, 200, 'the creator');
        assert.match(creator.headers.get('cache-control'), /private, no-store/);
        assert.match(creator.headers.get('vary'), /Authorization/);
        assert.strictEqual(creator.json.buckets[19], 1);
        assert.strictEqual((await curveOf('ret1', ADMIN)).status, 200, 'an admin');
        assert.strictEqual((await curveOf('ret1', SERVICE)).status, 200, 'a service');
        assert.strictEqual((await curveOf('unknown', CREATOR)).status, 403, 'nobody is the creator of an unknown item');
        assert.deepStrictEqual((await curveOf('unknown', SERVICE)).json.buckets, zeros(), 'a service reads an empty curve');
        assert.deepStrictEqual((await curveOf('unknown', ADMIN)).json.buckets, zeros(), 'an admin still reads an empty curve');
        const bad = await fetch(`${base}/retention?service=media&kind=clip`);
        assert.strictEqual(bad.status, 400);
    });

    server.close();
    await db.close();
    if (failures) { console.error(`${failures} retention check(s) failed`); process.exit(1); }
    console.log('views retention: ok');
})().catch((err) => { console.error(err); process.exit(1); });
