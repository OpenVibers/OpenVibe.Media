'use strict';
// Conditional writes on Media's S3 surface: PutObject, CompleteMultipartUpload and the CopyObject target honour
// If-None-Match: * (only a new key) and If-Match (only over the named ETag). The condition is read under the tenant's
// quota lock in the one commit path, so of two writers racing on one ETag exactly one commits and the other is 412.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-s3w-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    process.env.VOD_PATH = dir('vods');
    process.env.FILES_PATH = dir('files');
    process.env.OBJECTS_PATH = dir('objects');
    process.env.THUMBNAILS_PATH = dir('thumbnails');
    process.env.OV_NETWORK_URL = 'https://openvibe.network';
    process.env.MEDIA_PUBLIC_URL = 'https://media.test';
    process.env.MEDIA_SIGNING_SECRET = 'test-signing-secret';
    process.env.MEDIA_S3_KEY_SECRET = 'k'.repeat(40);           // a test value: 32+ characters
    process.env.MEDIA_S3_HOSTS = '127.0.0.1';

    const db = require('../server/db/database');
    const auth = require('../server/auth');
    const usage = require('../server/s3/usage');
    const { serviceAuth, zones: zoneContracts, ids } = require('openvibe-contracts');
    const express = require('express');
    const S3 = require('@aws-sdk/client-s3');

    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    auth._setNetworkPublicKeyForTests(keys.publicKey);
    const now = Math.floor(Date.now() / 1000);
    const svc = (sub, cap) => serviceAuth.signServiceToken({ iss: 'https://openvibe.network', sub, actor_type: 'service', aud: ['openvibe.media'], cap, iat: now, exp: now + 600, jti: `tok_${crypto.randomBytes(6).toString('hex')}` }, keys.privateKey);
    const ZONE_TOKEN = svc('svc:zone', ['media.zone.provision']);
    const SERVICES_TOKEN = svc('svc:services', ['media.access_key.manage']);
    const ADMIN = `usr_${ids.ulid()}`;
    const PRJ = `prj_${ids.ulid()}`;

    const s3router = require('../server/s3/routes');
    const admin = require('../server/s3/admin-routes');
    const app = express();
    app.use((req, res, next) => (s3router.isS3Host(req) ? s3router(req, res, next) : next()));
    app.use('/internal/zones', admin.internalRouter());
    app.use('/api/v1/projects/:project/access-keys', admin.keysRouter({ projects: { isAdmin: async (p, s) => s === ADMIN && p === PRJ } }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const internal = async (method, p, { token, body } = {}) => {
        const res = await fetch(`http://localhost:${port}${p}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        return { status: res.status, body: await res.json().catch(() => null) };
    };
    const zoneRecord = (env, name, over = {}) => {
        const z = { id: `zon_${ids.ulid()}`, project_id: PRJ, env, name, default: name === 'default', access: name === 'default' ? 'per-object' : 'private', state: 'active',
            quota_bytes: null, revision: 1, created_at: new Date().toISOString(), ...over };
        return Object.assign(z, zoneContracts.identity(z));
    };
    const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
    const md5 = (b) => crypto.createHash('md5').update(b).digest('hex');

    try {
        const assets = zoneRecord('production', 'assets');
        for (const z of [zoneRecord('production', 'default'), assets]) {
            assert.strictEqual((await internal('PUT', `/internal/zones/${z.id}`, { token: ZONE_TOKEN, body: z })).status, 200);
        }
        const full = (await internal('POST', `/api/v1/projects/${PRJ}/access-keys`, { token: SERVICES_TOKEN, body: { on_behalf_of: ADMIN, env: 'production', name: 'full' } })).body;
        const s3 = new S3.S3Client({ endpoint: `http://127.0.0.1:${port}`, region: 'us-east-1', forcePathStyle: true, maxAttempts: 1, credentials: { accessKeyId: full.key.id, secretAccessKey: full.secret } });
        // maxAttempts 1: the SDK's retry of a 500 would hide a writer that failed the race the wrong way.
        const read = async (Key) => Buffer.from(await (await s3.send(new S3.GetObjectCommand({ Bucket: 'assets', Key }))).Body.transformToByteArray());
        const rows = async (key) => (await db.all('SELECT lifecycle_status FROM media_objects WHERE zone_id = ? AND object_key = ?', [assets.id, key]))
            .map((r) => r.lifecycle_status).sort();
        const code = (err) => err && (err.name || err.Code);
        const status = (err) => err && err.$metadata && err.$metadata.httpStatusCode;

        // ── PutObject: If-None-Match: * writes only a new key ──
        const first = await s3.send(new S3.PutObjectCommand({ Bucket: 'assets', Key: 'lock.json', Body: 'one', IfNoneMatch: '*' }));
        assert.strictEqual(first.ETag, `"${md5('one')}"`);
        let err = await s3.send(new S3.PutObjectCommand({ Bucket: 'assets', Key: 'lock.json', Body: 'two', IfNoneMatch: '*' })).catch((e) => e);
        assert.deepStrictEqual([code(err), status(err)], ['PreconditionFailed', 412], 'a second If-None-Match: * write is refused');
        assert.strictEqual(String(await read('lock.json')), 'one', 'and the first object stays');
        assert.deepStrictEqual(await rows('lock.json'), ['ready'], 'nothing was tombstoned');
        err = await s3.send(new S3.PutObjectCommand({ Bucket: 'assets', Key: 'lock.json', Body: 'two', IfNoneMatch: first.ETag })).catch((e) => e);
        assert.deepStrictEqual([code(err), status(err)], ['NotImplemented', 501], 'If-None-Match on a write takes only *');
        console.log('✅ PutObject If-None-Match: * creates once, then 412');

        // ── PutObject: If-Match replaces only the object named ──
        err = await s3.send(new S3.PutObjectCommand({ Bucket: 'assets', Key: 'lock.json', Body: 'two', IfMatch: '"00000000000000000000000000000000"' })).catch((e) => e);
        assert.deepStrictEqual([code(err), status(err)], ['PreconditionFailed', 412], 'a stale ETag is refused');
        err = await s3.send(new S3.PutObjectCommand({ Bucket: 'assets', Key: 'missing.json', Body: 'x', IfMatch: first.ETag })).catch((e) => e);
        assert.deepStrictEqual([code(err), status(err)], ['NoSuchKey', 404], 'If-Match on a missing key is NoSuchKey');
        assert.deepStrictEqual(await rows('missing.json'), [], 'and nothing is written');
        const second = await s3.send(new S3.PutObjectCommand({ Bucket: 'assets', Key: 'lock.json', Body: 'two', IfMatch: first.ETag }));
        assert.strictEqual(String(await read('lock.json')), 'two', 'the current ETag replaces');
        console.log('✅ PutObject If-Match: the current ETag replaces, a stale one is 412, a missing key 404');

        // ── Two writers race on one ETag: exactly one commits ──
        for (let round = 0; round < 3; round++) {
            const { ETag } = await s3.send(new S3.HeadObjectCommand({ Bucket: 'assets', Key: 'lock.json' }));
            const bodies = [`a${round}-${'x'.repeat(2000)}`, `b${round}-${'y'.repeat(2000)}`];
            const results = await Promise.allSettled(bodies.map((Body) => s3.send(new S3.PutObjectCommand({ Bucket: 'assets', Key: 'lock.json', Body, IfMatch: ETag }))));
            const won = results.filter((r) => r.status === 'fulfilled');
            const lost = results.filter((r) => r.status === 'rejected');
            assert.strictEqual(won.length, 1, `round ${round}: one writer commits (${results.map((r) => r.status === 'rejected' ? code(r.reason) : 'ok')})`);
            assert.deepStrictEqual([code(lost[0].reason), status(lost[0].reason)], ['PreconditionFailed', 412], 'the other is 412');
            const winner = bodies[results.indexOf(won[0])];
            assert.strictEqual(String(await read('lock.json')), winner, 'the stored bytes are the winner\'s');
            assert.strictEqual((await rows('lock.json')).filter((s) => s === 'ready').length, 1, 'one ready object under the key');
        }
        // On PostgreSQL the two commits really overlap: the test holds the tenant's quota lock until both writers wait on
        // it, so each has read nothing yet (a commit that read the key's object before the lock would act on a stale one).
        // PGlite runs one transaction at a time, so there the round above is the race.
        if (process.env.MEDIA_TEST_STORE === 'pg') {
            const { ETag } = await s3.send(new S3.HeadObjectCommand({ Bucket: 'assets', Key: 'lock.json' }));
            const tenant = (await db.get('SELECT app_id FROM media_objects WHERE zone_id = ? LIMIT 1', [assets.id])).app_id;
            let racing;
            await db.getDb().tx(async () => {
                await db.get('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked', [`media.quota:${tenant}`]);
                racing = ['held-a', 'held-b'].map((Body) => s3.send(new S3.PutObjectCommand({ Bucket: 'assets', Key: 'lock.json', Body, IfMatch: ETag })));
                racing.forEach((p) => p.catch(() => {}));
                let waiting = 0;
                for (let i = 0; i < 200 && waiting < 2; i++) {
                    await new Promise((r) => setTimeout(r, 50));
                    waiting = (await db.get(`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
                        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
                        AND objid = (hashtext(?)::bigint & 4294967295)::oid`, [`media.quota:${tenant}`])).n;
                }
                assert.strictEqual(waiting, 2, 'both writers wait on the quota lock');
            });
            const results = await Promise.allSettled(racing);
            assert.deepStrictEqual(results.map((r) => (r.status === 'fulfilled' ? 'ok' : code(r.reason))).sort(), ['PreconditionFailed', 'ok'], 'held race: one commits, one is 412');
            assert.strictEqual((await rows('lock.json')).filter((s) => s === 'ready').length, 1);
            console.log('✅ PostgreSQL: two writers held at the quota lock on one ETag, one 200, one 412');
        }
        const fresh = await Promise.allSettled(['p', 'q'].map((Body) => s3.send(new S3.PutObjectCommand({ Bucket: 'assets', Key: 'race-new.json', Body, IfNoneMatch: '*' }))));
        assert.deepStrictEqual(fresh.map((r) => r.status).sort(), ['fulfilled', 'rejected'], 'two If-None-Match: * writers on a new key: one creates');
        assert.deepStrictEqual(await rows('race-new.json'), ['ready'], 'and the loser leaves no row');
        console.log('✅ two writers racing on one ETag (and on a new key): one 200, one 412');

        // ── A delete lands between the commit's read of the key and its write ──
        // DeleteObject (and the native API's delete) tombstone through model.softDelete without the quota lock, so the
        // object an If-Match write read under that lock can be gone by the time it replaces it. The write must then
        // answer as for a missing key, not put a new object where the client's compare-and-swap named a deleted one.
        {
            const model = require('../server/objects/model');
            const raced = await s3.send(new S3.PutObjectCommand({ Bucket: 'assets', Key: 'cas.json', Body: 'v1' }));
            const realHeld = model.isHeld;
            let deleted = 0;
            model.isHeld = async (id) => {
                const row = await db.get(`SELECT * FROM media_objects WHERE id = ? AND object_key = 'cas.json' AND lifecycle_status = 'ready'`, [id]);
                if (row && !deleted++) await model.softDelete(row, { by: 'racing delete' });   // the delete commits here
                return await realHeld(id);
            };
            try {
                err = await s3.send(new S3.PutObjectCommand({ Bucket: 'assets', Key: 'cas.json', Body: 'v2', IfMatch: raced.ETag })).catch((e) => e);
            } finally { model.isHeld = realHeld; }
            assert.strictEqual(deleted, 1, 'the racing delete ran between the read and the write');
            assert.deepStrictEqual([code(err), status(err)], ['NoSuchKey', 404], 'If-Match over an object deleted while the write waited is NoSuchKey');
            assert.deepStrictEqual(await rows('cas.json'), ['deleted'], 'and nothing new is under the key');
            // Without a condition the write still replaces: a key deleted meanwhile is simply written.
            const again = await s3.send(new S3.PutObjectCommand({ Bucket: 'assets', Key: 'cas.json', Body: 'v1' }));
            deleted = 0;
            model.isHeld = async (id) => {
                const row = await db.get(`SELECT * FROM media_objects WHERE id = ? AND object_key = 'cas.json' AND lifecycle_status = 'ready'`, [id]);
                if (row && !deleted++) await model.softDelete(row, { by: 'racing delete' });
                return await realHeld(id);
            };
            try {
                await s3.send(new S3.PutObjectCommand({ Bucket: 'assets', Key: 'cas.json', Body: 'v3' }));
            } finally { model.isHeld = realHeld; }
            assert.ok(again.ETag && deleted === 1);
            assert.strictEqual(String(await read('cas.json')), 'v3', 'a write without conditions over a key deleted meanwhile still writes');
            console.log('✅ If-Match over an object deleted while the write waited: 404, nothing written');
        }

        // ── CompleteMultipartUpload ──
        const complete = async (Key, cond) => {
            const { UploadId } = await s3.send(new S3.CreateMultipartUploadCommand({ Bucket: 'assets', Key }));
            const part = await s3.send(new S3.UploadPartCommand({ Bucket: 'assets', Key, UploadId, PartNumber: 1, Body: `multi-${Key}` }));
            const send = (c) => s3.send(new S3.CompleteMultipartUploadCommand({ Bucket: 'assets', Key, UploadId, MultipartUpload: { Parts: [{ PartNumber: 1, ETag: part.ETag }] }, ...c }));
            return { send, result: await send(cond).catch((e) => e) };
        };
        let mp = await complete('lock.json', { IfNoneMatch: '*' });
        assert.deepStrictEqual([code(mp.result), status(mp.result)], ['PreconditionFailed', 412], 'Complete with If-None-Match: * over an object is 412');
        assert.notStrictEqual(String(await read('lock.json')), 'multi-lock.json');
        mp = await complete('lock.json', { IfMatch: '"ffffffffffffffffffffffffffffffff"' });
        assert.strictEqual(code(mp.result), 'PreconditionFailed', 'Complete with a stale If-Match is 412');
        const { ETag: now } = await s3.send(new S3.HeadObjectCommand({ Bucket: 'assets', Key: 'lock.json' }));
        const ok = await mp.send({ IfMatch: now });
        assert.ok(/-1"$/.test(ok.ETag), 'the same upload completes with the current ETag: its parts were kept');
        assert.strictEqual(String(await read('lock.json')), 'multi-lock.json');
        mp = await complete('mp-new.json', { IfNoneMatch: '*' });
        assert.ok(mp.result.ETag && String(await read('mp-new.json')) === 'multi-mp-new.json', 'Complete with If-None-Match: * on a new key');
        mp = await complete('mp-new.json', { IfMatch: mp.result.ETag.replace(/"/g, '') });
        assert.ok(mp.result.ETag, 'If-Match takes a multipart ETag, quoted or not');
        console.log('✅ CompleteMultipartUpload honours If-None-Match: * and If-Match');

        // ── The CopyObject target ──
        await s3.send(new S3.PutObjectCommand({ Bucket: 'assets', Key: 'src.txt', Body: 'source' }));
        err = await s3.send(new S3.CopyObjectCommand({ Bucket: 'assets', Key: 'lock.json', CopySource: 'assets/src.txt', IfNoneMatch: '*' })).catch((e) => e);
        assert.deepStrictEqual([code(err), status(err)], ['PreconditionFailed', 412], 'a copy onto an existing key with If-None-Match: * is 412');
        err = await s3.send(new S3.CopyObjectCommand({ Bucket: 'assets', Key: 'lock.json', CopySource: 'assets/src.txt', IfMatch: second.ETag })).catch((e) => e);
        assert.strictEqual(code(err), 'PreconditionFailed', 'a copy over a replaced ETag is 412');
        err = await s3.send(new S3.CopyObjectCommand({ Bucket: 'assets', Key: 'nowhere.txt', CopySource: 'assets/src.txt', IfMatch: second.ETag })).catch((e) => e);
        assert.strictEqual(code(err), 'NoSuchKey', 'a copy with If-Match onto a missing key is NoSuchKey');
        assert.notStrictEqual(String(await read('lock.json')), 'source');
        const { ETag: cur } = await s3.send(new S3.HeadObjectCommand({ Bucket: 'assets', Key: 'lock.json' }));
        await s3.send(new S3.CopyObjectCommand({ Bucket: 'assets', Key: 'lock.json', CopySource: 'assets/src.txt', IfMatch: cur }));
        assert.strictEqual(String(await read('lock.json')), 'source', 'a copy over the current ETag replaces');
        await s3.send(new S3.CopyObjectCommand({ Bucket: 'assets', Key: 'copy-new.txt', CopySource: 'assets/src.txt', IfNoneMatch: '*' }));
        assert.strictEqual(String(await read('copy-new.txt')), 'source', 'a copy with If-None-Match: * onto a new key');
        console.log('✅ the CopyObject target honours If-None-Match: * and If-Match');

        // ── Writes without conditions still replace ──
        await s3.send(new S3.PutObjectCommand({ Bucket: 'assets', Key: 'lock.json', Body: 'plain' }));
        assert.strictEqual(String(await read('lock.json')), 'plain');
        console.log('✅ a write without conditions replaces as before');
    } finally {
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    console.log('s3 conditional writes: all checks passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
