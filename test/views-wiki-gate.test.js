'use strict';
/**
 * Wiki view ownership gate (paired with OpenVibe.Wiki #509): Media never stores browser-supplied creator attribution
 * for `wiki` refs, and direct real Wiki reads (counts, batch counts, retention, aggregate) are restricted to the
 * trusted `svc:wiki` service token (or an admin), never a person token or another service.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-wiki-gate-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    process.env.VOD_PATH = dir('vods'); process.env.CLIPS_PATH = dir('clips'); process.env.FILES_PATH = dir('files');
    process.env.OBJECTS_PATH = dir('objects'); process.env.THUMBNAILS_PATH = dir('thumbnails');
    process.env.MEDIA_PUBLIC_URL = 'https://media.test';
    delete process.env.EVENTS_URL;

    const db = require('../server/db/database');
    await db.initDb();
    const views = require('../server/views/unified');
    const auth = require('../server/auth');
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/v1/views', require('../server/views/api'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}/api/v1/views`;

    const WIKI = 'wiki_service_token_0001', OTHER_SERVICE = 'other_service_token_0001', APP = 'app_service_token_00001';
    const CREATOR = 'creator_person_token_0001', OTHER = 'other_person_token_00001', ADMIN = 'admin_person_token_00001';
    const CREATOR_SUB = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
    auth.verifyServiceToken = async (t) => (
        t === WIKI ? { sub: 'svc:wiki' }
            : t === OTHER_SERVICE ? { sub: 'service:live' }
                : t === APP ? { sub: 'app:prj_01JAB2C3D4E5F6G7H8J9K0MNPQ', actor_type: 'app' }
                    : null);
    auth.viewerOf = async (t) => ({
        [CREATOR]: { subject: CREATOR_SUB, admin: false },
        [OTHER]: { subject: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR', admin: false },
        [ADMIN]: { subject: 'usr_admin', admin: true },
    })[t] || null;

    const post = async (body, token) => {
        const headers = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) };
        const res = await fetch(base, { method: 'POST', headers, body: JSON.stringify(body) });
        return { status: res.status, json: await res.json().catch(() => null) };
    };
    const get = async (q, token) => {
        const res = await fetch(base + q, { headers: token ? { authorization: `Bearer ${token}` } : {} });
        return { status: res.status, headers: res.headers, json: await res.json().catch(() => null) };
    };

    try {
        const event = {
            ref: { service: 'wiki', kind: 'page', id: 'pg_01JAB2C3D4E5F6G7H8J9K0MNPQ', site: 'wiki', creator: CREATOR_SUB },
            how: 'watch', start: true, seconds: 5, session: 'anon_wiki_session_1',
        };
        let r = await post({ events: [event] });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual([r.json.results[0].accepted, r.json.results[0].public, r.json.results[0].counted], [true, true, true]);
        assert.strictEqual(await views.creatorOfStored(event.ref), null, 'browser-supplied creator is not stored for wiki refs');

        const refQ = '/counts?service=wiki&kind=page&id=' + encodeURIComponent(event.ref.id) + '&real=1';
        const pub = await get('/counts?service=wiki&kind=page&id=' + encodeURIComponent(event.ref.id));
        assert.strictEqual(pub.json.counts.views, 1);
        assert.strictEqual(pub.json.counts.real, undefined);
        for (const [name, token] of [['creator person', CREATOR], ['other person', OTHER], ['another service', OTHER_SERVICE], ['app token', APP]]) {
            const c = await get(refQ, token);
            assert.strictEqual(c.status, 200);
            assert.strictEqual(c.json.counts.real, undefined, `${name} cannot read real Wiki numbers`);
        }
        const wiki = await get(refQ, WIKI);
        assert.strictEqual(wiki.json.counts.real.watched, 1, 'svc:wiki reads real Wiki numbers');
        assert.ok((await get(refQ, ADMIN)).json.counts.real, 'an admin reads real Wiki numbers');

        const batch = `/counts?refs=${encodeURIComponent(JSON.stringify([{ service: 'wiki', kind: 'page', id: event.ref.id }]))}&real=1`;
        assert.strictEqual((await get(batch, OTHER_SERVICE)).json.counts['wiki:page:' + event.ref.id].real, undefined, 'batch counts enforce the Wiki gate');
        assert.strictEqual((await get(batch, WIKI)).json.counts['wiki:page:' + event.ref.id].real.watched, 1);
        assert.strictEqual((await get('/retention?service=wiki&kind=page&id=' + encodeURIComponent(event.ref.id), OTHER_SERVICE)).status, 403, 'retention enforces the Wiki gate');
        assert.strictEqual((await get('/retention?service=wiki&kind=page&id=' + encodeURIComponent(event.ref.id), WIKI)).status, 200);

        const agg = `/aggregate?scope=item&service=wiki&kind=page&id=${encodeURIComponent(event.ref.id)}&days=7&real=1`;
        const otherAgg = await get(agg, OTHER_SERVICE);
        assert.strictEqual(otherAgg.status, 200);
        assert.strictEqual(otherAgg.json.rows[0].watched, undefined, 'another service gets no real Wiki aggregate fields');
        const wikiAgg = await get(agg, WIKI);
        assert.strictEqual(wikiAgg.json.rows[0].watched, 1, 'svc:wiki reads real Wiki aggregate fields');

        // Non-Wiki refs keep their existing creator/service behavior.
        await post({ events: [{ ref: { service: 'network', kind: 'feed', id: 'p:wiki-gate', creator: CREATOR_SUB }, how: 'preview', seconds: 12, session: 'anon_feed_gate' }] });
        assert.strictEqual((await get('/counts?service=network&kind=feed&id=p:wiki-gate&real=1', CREATOR)).json.counts.real.watched, 1);
        assert.strictEqual((await get('/counts?service=network&kind=feed&id=p:wiki-gate&real=1', OTHER_SERVICE)).json.counts.real.watched, 1);

        console.log('views wiki gate: creator attribution ignored and real reads limited to svc:wiki/admin');
    } finally {
        await new Promise((resolve) => server.close(resolve));
        await db.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exit(1); });
