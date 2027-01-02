'use strict';
// POST /internal/objects/lookup (server/objects/lookup.js): whether a photo or clip is a named person's own and open
// to anyone with its link, for OpenVibe.Tours' trip diary. Loopback and a service token with media.object.lookup; a
// usable item answers found true with type, the named subject and public|link; everything else answers exactly
// { kind, id, found: false }. The photo answer follows GET /o/:id's own rule (public/read-rules.js objectGate).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-object-lookup-'));
    process.env.OBJECTS_PATH = path.join(tmp, 'objects');
    fs.mkdirSync(process.env.OBJECTS_PATH, { recursive: true });
    process.env.OV_NETWORK_URL = 'https://openvibe.network';
    process.env.MEDIA_PUBLIC_URL = 'https://media.test';

    const express = require('express');
    const contracts = require('openvibe-contracts');
    const { serviceAuth, ids } = contracts;
    const db = require('../server/db/database');
    const auth = require('../server/auth');
    const lookup = require('../server/objects/lookup');
    const objectRoutes = require('../server/objects/routes');
    const { guard } = require('../server/service-guard');

    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    auth._setNetworkPublicKeyForTests(keys.publicKey);
    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });

    const now = Math.floor(Date.now() / 1000);
    const tok = (cap = [lookup.CAPABILITY]) => serviceAuth.signServiceToken({
        iss: 'https://openvibe.network', sub: 'svc:tours', actor_type: 'service', aud: ['openvibe.media'], cap,
        iat: now, exp: now + 300, jti: `tok_${crypto.randomBytes(6).toString('hex')}`,
    }, keys.privateKey);

    const app = express();
    app.use(express.json());
    app.post(lookup.PATH, guard(lookup.CAPABILITY), lookup.lookup);
    app.use('/o', objectRoutes.publicRouter);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (refs, { bearer = tok(), headers = {}, body } = {}) => {
        const res = await fetch(`${base}${lookup.PATH}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...headers },
            body: JSON.stringify(body !== undefined ? body : { refs }),
        });
        const text = await res.text();
        let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
        return { status: res.status, body: json, cache: res.headers.get('cache-control') };
    };
    const one = async (ref) => {
        const r = await call([ref]);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.ok(contracts.validate('media.object-lookup-result@1', r.body).valid, JSON.stringify(r.body));
        return r.body.items[0];
    };
    const no = (kind, id) => ({ kind, id, found: false });

    const me = ids.newId('user');
    const other = ids.newId('user');
    const photo = async ({ owner = me, visibility = 'public', lifecycle = 'ready', mime = 'image/jpeg', kind = 'file', review = null } = {}) => {
        const id = ids.newId('media');
        await db.run('INSERT INTO media_objects (id, app_id, namespace, kind, owner_subject, visibility, lifecycle_status, mime_type, review_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [id, 'live', 'live', kind, owner, visibility, lifecycle, mime, review]);
        return id;
    };
    const clip = async ({ owner = me, visibility = 'public', status = 'ready' } = {}) => {
        const row = await db.get("INSERT INTO clips (app_id, title, file_path, visibility, is_public, status) VALUES ('live', 'Harbour at dusk', ?, ?, ?, ?) RETURNING id",
            [path.join(tmp, 'clip.mp4'), visibility, visibility === 'private' ? 0 : 1, status]);
        const objectId = ids.newId('media');
        await db.run("INSERT INTO media_objects (id, app_id, namespace, kind, owner_subject, visibility, lifecycle_status, mime_type, legacy_ref) VALUES (?, 'live', 'live', 'clip', ?, ?, 'ready', 'video/mp4', ?)",
            [objectId, owner, visibility, `legacy:live:clip:${row.id}`]);
        await db.run('UPDATE clips SET object_id = ? WHERE id = ?', [objectId, row.id]);
        return { id: String(row.id), objectId };
    };

    try {
        // ── Own public and own unlisted: usable, and the answer names only what was asked ──
        const pub = await photo();
        assert.deepStrictEqual(await one({ kind: 'photo', id: pub, subject: me }),
            { kind: 'photo', id: pub, found: true, type: 'photo', owner_subject: me, audience: 'public' });
        const unlisted = await photo({ visibility: 'unlisted' });
        assert.deepStrictEqual(await one({ kind: 'photo', id: unlisted, subject: me }),
            { kind: 'photo', id: unlisted, found: true, type: 'photo', owner_subject: me, audience: 'link' });
        const c = await clip();
        assert.deepStrictEqual(await one({ kind: 'clip', id: c.id, subject: me }),
            { kind: 'clip', id: c.id, found: true, type: 'clip', owner_subject: me, audience: 'public' });
        const cl = await clip({ visibility: 'unlisted' });
        assert.strictEqual((await one({ kind: 'clip', id: cl.id, subject: me })).audience, 'link');
        console.log('✅ own public and own unlisted photos and clips are usable (public / link)');

        // ── Everything else is exactly found:false, whatever the reason ──
        const priv = await photo({ visibility: 'private' });
        assert.deepStrictEqual(await one({ kind: 'photo', id: priv, subject: me }), no('photo', priv), 'own private photo');
        assert.strictEqual((await fetch(`${base}/o/${priv}`)).status, 404, 'the same rule: /o/:id hides it too');
        const cp = await clip({ visibility: 'private' });
        assert.deepStrictEqual(await one({ kind: 'clip', id: cp.id, subject: me }), no('clip', cp.id), 'own private clip');
        assert.deepStrictEqual(await one({ kind: 'photo', id: pub, subject: other }), no('photo', pub), 'someone else\'s photo');
        assert.deepStrictEqual(await one({ kind: 'clip', id: c.id, subject: other }), no('clip', c.id), 'someone else\'s clip');
        const theirs = await photo({ owner: other });
        assert.deepStrictEqual(await one({ kind: 'photo', id: theirs, subject: me }), no('photo', theirs), 'another owner is never named');
        const removed = await photo({ lifecycle: 'deleted' });
        assert.deepStrictEqual(await one({ kind: 'photo', id: removed, subject: me }), no('photo', removed), 'removed photo');
        // GET /o/:id reads the same gate: a removed public object is its 410, a removed private one the 404 of a missing id.
        assert.strictEqual((await fetch(`${base}/o/${removed}`)).status, 410, 'the same rule: /o/:id says Gone');
        const removedPrivate = await photo({ lifecycle: 'deleted', visibility: 'private' });
        assert.strictEqual((await fetch(`${base}/o/${removedPrivate}`)).status, 404, 'a removed private object looks missing');
        assert.deepStrictEqual(await one({ kind: 'photo', id: removedPrivate, subject: me }), no('photo', removedPrivate));
        const rc = await clip();
        await db.run('DELETE FROM clips WHERE id = ?', [Number(rc.id)]);
        assert.deepStrictEqual(await one({ kind: 'clip', id: rc.id, subject: me }), no('clip', rc.id), 'removed clip');
        const unknown = ids.newId('media');
        assert.deepStrictEqual(await one({ kind: 'photo', id: unknown, subject: me }), no('photo', unknown), 'unknown photo');
        assert.deepStrictEqual(await one({ kind: 'clip', id: '999999999', subject: me }), no('clip', '999999999'), 'unknown clip');
        const held = await photo();
        await db.run("INSERT INTO media_holds (object_id, kind, reason) VALUES (?, 'moderation', 'test')", [held]);
        assert.deepStrictEqual(await one({ kind: 'photo', id: held, subject: me }), no('photo', held), 'held photo');
        const reviewing = await photo({ review: 'pending' });
        assert.deepStrictEqual(await one({ kind: 'photo', id: reviewing, subject: me }), no('photo', reviewing), 'a photo waiting for review');
        const cutting = await clip({ status: 'processing' });
        assert.deepStrictEqual(await one({ kind: 'clip', id: cutting.id, subject: me }), no('clip', cutting.id), 'a clip still being cut');
        console.log('✅ private, someone else\'s, removed, unknown, held and unreviewed items answer only found:false');

        // ── Wrong type: a clip asked as a photo, a photo asked as a clip, a video or SVG object as a photo ──
        assert.deepStrictEqual(await one({ kind: 'photo', id: c.objectId, subject: me }), no('photo', c.objectId), 'a clip\'s object is not a photo');
        assert.deepStrictEqual(await one({ kind: 'photo', id: c.id, subject: me }), no('photo', c.id), 'a clip id is not a photo');
        assert.deepStrictEqual(await one({ kind: 'clip', id: pub, subject: me }), no('clip', pub), 'a photo is not a clip');
        const video = await photo({ mime: 'video/mp4' });
        assert.deepStrictEqual(await one({ kind: 'photo', id: video, subject: me }), no('photo', video), 'a video file is not a photo');
        const svg = await photo({ mime: 'image/svg+xml' });
        assert.deepStrictEqual(await one({ kind: 'photo', id: svg, subject: me }), no('photo', svg), 'an SVG is not a photo');
        const avatar = await photo({ kind: 'avatar' });
        assert.deepStrictEqual(await one({ kind: 'photo', id: avatar, subject: me }), no('photo', avatar), 'an avatar is not an uploaded photo');
        console.log('✅ the wrong type answers found:false');

        // ── A batch answers every ref in order; the share row is the clip's audience; an unreadable one is a 503 ──
        let r = await call([{ kind: 'photo', id: priv, subject: me }, { kind: 'photo', id: pub, subject: me }, { kind: 'photo', id: pub, subject: other }]);
        assert.deepStrictEqual(r.body.items.map((i) => i.found), [false, true, false], 'one answer per ref, in order');
        assert.strictEqual(r.cache, 'no-store');
        app.locals.sharing = {
            shareOf: async (kind, id) => {
                if (String(id) === cl.id) throw new Error('share store down');
                return String(id) === c.id ? { audience: 'people' } : null;
            },
            canView: async () => { throw new Error('the lookup never asks for a viewer'); },
        };
        try {
            assert.deepStrictEqual(await one({ kind: 'clip', id: c.id, subject: me }), no('clip', c.id), 'shared with specific people is not open to the link');
            r = await call([{ kind: 'clip', id: cl.id, subject: me }]);
            assert.strictEqual(r.status, 503, 'an unreadable audience is not a no');
            assert.ok(!('items' in r.body), 'no partial answer');
        } finally { delete app.locals.sharing; }
        console.log('✅ batches keep their order; a people share is closed; an unreadable share is a 503');

        // ── Refused requests: too many refs, no subject, a bad kind ──
        const many = Array.from({ length: lookup.MAX_REFS + 1 }, () => ({ kind: 'photo', id: pub, subject: me }));
        assert.strictEqual((await call(many)).status, 400, 'more than the batch limit');
        assert.strictEqual((await call(many.slice(0, lookup.MAX_REFS))).status, 200, 'the batch limit itself');
        assert.strictEqual((await call([])).status, 400, 'no refs');
        r = await call([{ kind: 'photo', id: pub }]);
        assert.deepStrictEqual([r.status, r.body.code], [400, 'media.lookup.bad_request'], 'a ref must name its person');
        assert.strictEqual((await call([{ kind: 'video', id: pub, subject: me }])).status, 400, 'an unknown kind');
        assert.strictEqual((await call([{ kind: 'photo', id: '../x', subject: me }])).status, 400, 'an id outside the pattern');
        console.log('✅ over the batch limit, a ref without its person and a bad kind are 400');

        // ── No grant, no token, and a request from outside ──
        r = await call([{ kind: 'photo', id: pub, subject: me }], { bearer: tok(['media.object.read']) });
        assert.strictEqual(r.status, 403, 'media.object.read is not this grant');
        assert.ok(!r.body.items);
        r = await call([{ kind: 'photo', id: pub, subject: me }], { bearer: null });
        assert.strictEqual(r.status, 401, 'no token');
        for (const h of ['x-forwarded-for', 'x-real-ip', 'cf-connecting-ip']) {
            r = await call([{ kind: 'photo', id: pub, subject: me }], { headers: { [h]: '203.0.113.9' } });
            assert.strictEqual(r.status, 404, `a request through the proxy (${h}) finds nothing`);
            assert.ok(!r.body.items);
        }
        console.log('✅ no grant is 403, no token 401, and a request from outside is 404');
    } finally {
        server.close();
        await db.close?.();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    console.log('object-lookup: a photo or clip answers usable only as its named person\'s own, open to the link');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
