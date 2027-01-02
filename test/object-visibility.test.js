'use strict';
// PUT /api/v2/:app/objects/:id/visibility (2027-01-02, Blog's files): the service an object belongs to opens or closes
// it. Another service with a grant into the namespace cannot; the same visibility again changes nothing and sends no
// event; a closed object is 404 at /o/:id at once and its public answers are purged from Cloudflare's cache; each real
// change is one media.object.visibility_changed; a picture opened is reviewed first and a review's closing stands.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-visibility-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), FILES_PATH: dir('files'), OBJECTS_PATH: dir('objects'), THUMBNAILS_PATH: dir('thumbnails'),
        OV_NETWORK_URL: 'https://openvibe.network', MEDIA_PUBLIC_URL: 'https://media.test', MEDIA_SIGNING_SECRET: 'test-signing-secret',
        MEDIA_CLOUDFLARE_PURGE_TOKEN: 'cf-test-token', MEDIA_CLOUDFLARE_ZONE_ID: 'zone-test',
    });

    // Cloudflare is a stub that keeps every purge body; everything else is the real fetch.
    const realFetch = globalThis.fetch;
    const purges = [];
    globalThis.fetch = async (url, opts) => {
        if (String(url).startsWith('https://api.cloudflare.com/')) {
            purges.push(JSON.parse(opts.body));
            return new Response(JSON.stringify({ success: true }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return realFetch(url, opts);
    };
    // Events is down: the envelopes stay in the outbox for the test to read.
    const eventsStub = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.statusCode = 503; res.end('{}'); }); });

    const db = require('../server/db/database');
    const auth = require('../server/auth');
    const events = require('../server/events');
    const review = require('../server/objects/review');
    const objectRoutes = require('../server/objects/routes');
    const { serviceAuth } = require('openvibe-contracts');
    const express = require('express');

    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    auth._setNetworkPublicKeyForTests(keys.publicKey);
    await auth.ensureTokenOnlyApps();
    const now = Math.floor(Date.now() / 1000);
    const tok = (sub) => serviceAuth.signServiceToken({ iss: 'https://openvibe.network', sub, actor_type: 'service', aud: ['openvibe.media'],
        cap: ['media.object.upload', 'media.object.read'], ns: ['blog'], iat: now, exp: now + 300, jti: `tok_${crypto.randomBytes(6).toString('hex')}` }, keys.privateKey);
    const BLOG = tok('svc:blog');
    const OTHER = tok('svc:community');

    const app = express();
    app.put('/api/v2/:app/objects/:id/content', ...objectRoutes.contentHandlers);
    app.use(express.json());
    app.use('/api/v2/:app/objects', objectRoutes);
    app.use('/o', objectRoutes.publicRouter);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    await new Promise((r) => eventsStub.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const stub = `http://127.0.0.1:${eventsStub.address().port}`;
    assert.ok(events.init({ eventsUrl: stub, clientSecret: 's', networkUrl: stub, intervalMs: 3600000 }));
    const raw = db.getDb();
    const changes = async (id) => (await raw.prepare('SELECT envelope FROM event_outbox ORDER BY id').all())
        .map((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope))
        .filter((e) => e.event_type === 'media.object.visibility_changed' && e.payload.object_id === id)
        .map((e) => `${e.payload.previous_visibility}>${e.payload.visibility}`);

    const call = async (method, p, { bearer = BLOG, body, raw: bytes, headers = {} } = {}) => {
        const h = { ...headers };
        if (bearer) h.authorization = `Bearer ${bearer}`;
        let payload = bytes;
        if (body !== undefined) { h['content-type'] = 'application/json'; payload = JSON.stringify(body); }
        const res = await realFetch(p.startsWith('http') ? p : base + p, { method, headers: h, body: payload, redirect: 'manual' });
        const text = await res.text();
        let json = null; try { json = JSON.parse(text); } catch { /* bytes */ }
        return { status: res.status, body: json, text };
    };
    const O = '/api/v2/blog/objects';
    const put = async (bytes, mime, filename) => {
        let r = await call('POST', O, { body: { kind: 'file', visibility: 'private', mime_type: mime, size_bytes: bytes.length, filename } });
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        const id = r.body.id;
        r = await call('PUT', base + String(r.body.upload.url).replace('https://media.test', ''), { bearer: null, raw: bytes });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        r = await call('POST', `${O}/${id}/complete`);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        return id;
    };
    const set = (id, visibility, bearer = BLOG) => call('PUT', `${O}/${id}/visibility`, { bearer, body: { visibility } });

    try {
        const bytes = Buffer.from('{"errors":[3,1,4]}');
        const id = await put(bytes, 'application/json', 'stats.json');
        assert.strictEqual((await call('GET', `/o/${id}`, { bearer: null })).status, 404, 'a draft\'s file is closed');

        let r = await set(id, 'public', OTHER);
        assert.deepStrictEqual([r.status, r.body && r.body.code], [403, 'media.object.forbidden'], 'another service with a grant into blog cannot open it');
        r = await set(id, 'everyone');
        assert.deepStrictEqual([r.status, r.body.code], [400, 'media.object.invalid']);
        assert.deepStrictEqual(await changes(id), [], 'a refused change is no change');
        console.log('✅ only the service the object belongs to, and only a known visibility');

        r = await set(id, 'public');
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.deepStrictEqual([r.body.visibility, r.body.public_url], ['public', `https://media.test/o/${id}`]);
        r = await call('GET', `/o/${id}`, { bearer: null });
        assert.deepStrictEqual([r.status, r.text], [200, bytes.toString()], 'opened: everyone can read it');
        r = await set(id, 'public');
        assert.deepStrictEqual([r.status, r.body.visibility], [200, 'public'], 'the same again is answered as it is');
        assert.deepStrictEqual(await changes(id), ['private>public'], 'one event, none for the repeat');
        console.log('✅ opened: served at /o/:id, one media.object.visibility_changed, a repeat changes nothing');

        purges.length = 0;
        r = await set(id, 'private');
        assert.deepStrictEqual([r.status, r.body.visibility, r.body.public_url], [200, 'private', null]);
        assert.strictEqual((await call('GET', `/o/${id}`, { bearer: null })).status, 404, 'closed again at once');
        assert.ok(purges.some((p) => (p.files || []).includes(`https://media.test/o/${id}`)), 'its public answer leaves the edge');
        assert.ok(purges.some((p) => (p.prefixes || []).includes(`media.test/o/${id}`)), 'with its sizes, by prefix');
        assert.deepStrictEqual(await changes(id), ['private>public', 'public>private']);
        console.log('✅ closed: 404 at /o/:id, purged from Cloudflare, one event');

        // A picture opened is reviewed first; what the review closes stays closed.
        let asked = 0;
        review.setReviewClient({ review: async () => { asked++; return { category: 'sex_acts' }; } });
        const png = await require('sharp')({ create: { width: 8, height: 8, channels: 3, background: '#3366cc' } }).png().toBuffer();
        const pic = await put(png, 'image/png', 'shot.png');
        r = await set(pic, 'public');
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.deepStrictEqual([asked, r.body.visibility, r.body.review.status, r.body.public_url], [1, 'private', 'hidden', null], 'reviewed before it is served');
        r = await set(pic, 'unlisted');
        assert.deepStrictEqual([r.status, r.body.code], [409, 'media.object.review_closed'], 'the owner cannot open what the review closed');
        console.log('✅ a picture opened is reviewed first, and a review\'s closing stands');

        r = await call('DELETE', `${O}/${id}`);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        r = await set(id, 'public');
        assert.deepStrictEqual([r.status, r.body.code], [410, 'media.object.deleted'], 'a deleted object is not opened');
        console.log('✅ a deleted object stays closed');
    } finally {
        review.setReviewClient(null);
        server.close();
        eventsStub.close();
        globalThis.fetch = realFetch;
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
