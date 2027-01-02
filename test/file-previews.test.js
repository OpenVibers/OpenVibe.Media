'use strict';
// Previews of files (file-view@1, server/previews/): GET /api/v1/previews/:id and POST /api/v1/previews {ids} for med_…
// objects and att_… attachments. Who sees what is Media's rule for the bytes; findings only for the owner; a public
// answer has an ETag and CORS for everyone, every other one is private, no-store; one reading at a time per object,
// kept by reader number and renewed in the background when the reader is newer.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const { ids, serviceAuth } = require('openvibe-contracts');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-previews-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, { OBJECTS_PATH: dir('objects'), ATTACHMENTS_PATH: dir('attachments'), MEDIA_PUBLIC_URL: 'https://media.test' });
    const db = require('../server/db/database');
    const auth = require('../server/auth');
    const model = require('../server/objects/model');
    const service = require('../server/previews/service');
    await db.initDb();

    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    auth._setNetworkPublicKeyForTests(publicKey.export({ type: 'spki', format: 'pem' }));
    const now = Math.floor(Date.now() / 1000);
    const OWNER = ids.newId('user');
    const OTHER = ids.newId('user');
    const token = (subject) => jwt.sign({ iss: 'https://openvibe.network', sub: 42, subject_id: subject, aud: ['openvibe.media'], iat: now, exp: now + 600 },
        privateKey.export({ type: 'pkcs8', format: 'pem' }), { algorithm: 'RS256' });

    const app = express();
    app.use(express.json());
    app.use('/api/v1/previews', require('../server/previews/routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}/api/v1/previews`;
    const get = async (id, { as, headers = {} } = {}) => {
        const r = await fetch(`${base}/${id}`, { headers: { ...(as ? { Authorization: `Bearer ${token(as)}` } : {}), ...headers } });
        return { status: r.status, headers: r.headers, body: r.status === 200 ? await r.json() : null };
    };

    const csv = Buffer.from('name,mail,amount\nAda,ada@example.com,12\nBo,bo@example.org,7\n');
    const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
    async function object(visibility, bytes = csv, filename = 'people.csv') {
        const id = await model.createObject({ app_id: 'blog', namespace: 'blog', kind: 'file', owner_subject: OWNER, visibility,
            lifecycle_status: 'ready', mime_type: 'text/csv', size_bytes: bytes.length, content_hash: sha(bytes), metadata: { filename } });
        const key = path.join(process.env.OBJECTS_PATH, id);
        fs.writeFileSync(key, bytes);
        await model.upsertLocation(id, { provider: 'local', key, state: 'present', size_bytes: bytes.length, verified: true });
        return id;
    }
    const pub = await object('public');
    const priv = await object('private');
    const att = `att_${ids.ulid()}`;
    fs.mkdirSync(path.join(process.env.ATTACHMENTS_PATH, att));
    fs.writeFileSync(path.join(process.env.ATTACHMENTS_PATH, att, 'list.csv'), csv);
    await db.run(`INSERT INTO media_attachments (id, subject, principal, name, stored_name, kind, mime, size_bytes, sha256, expires_at)
        VALUES (?, ?, ?, 'list.csv', 'list.csv', 'file', 'text/csv', ?, ?, ?)`, [att, OWNER, OWNER, csv.length, sha(csv), new Date(Date.now() + 3600e3).toISOString()]);

    try {
        // ── A public object: for an anon, read through readSafe, without findings, with an ETag and CORS for everyone ──
        let r = await get(pub, { headers: { Origin: 'https://elsewhere.example' } });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.v, 1);
        assert.strictEqual(r.body.kind, 'table', JSON.stringify(r.body));
        assert.strictEqual(r.body.id, pub);
        assert.strictEqual(r.body.name, 'people.csv');
        assert.strictEqual(r.body.table.sheets[0].total, 2);
        assert.ok(!('findings' in r.body), 'an anon never sees findings');
        assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
        assert.match(r.headers.get('cache-control'), /^public/);
        const etag = r.headers.get('etag');
        assert.match(etag || '', /^"fv\d+-/);
        r = await get(pub, { headers: { 'If-None-Match': etag } });
        assert.strictEqual(r.status, 304, 'the same ETag is not sent again');

        // ── The owner sees the findings (counts and where, never a value), in an answer nobody else may keep ──
        r = await get(pub, { as: OWNER });
        assert.strictEqual(r.status, 200);
        const mail = (r.body.findings || []).find((f) => f.what === 'email');
        assert.ok(mail && mail.count === 2, JSON.stringify(r.body.findings));
        assert.ok(!JSON.stringify(r.body.findings).includes('ada@'), 'a finding carries no value');
        assert.strictEqual(r.headers.get('cache-control'), 'private, no-store');
        assert.strictEqual(r.headers.get('etag'), null);
        r = await get(pub, { as: OTHER });
        assert.ok(r.status === 200 && !('findings' in r.body), 'another person sees the public preview without findings');

        // ── A private object: its owner only; everyone else gets the answer of a missing id ──
        assert.strictEqual((await get(priv)).status, 404);
        assert.strictEqual((await get(priv, { as: OTHER })).status, 404);
        r = await get(priv, { as: OWNER, headers: { Origin: 'https://elsewhere.example' } });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.headers.get('cache-control'), 'private, no-store');
        assert.strictEqual(r.headers.get('access-control-allow-origin'), null, 'a private answer is never offered to a foreign origin');
        assert.ok(Array.isArray(r.body.findings));
        assert.strictEqual((await get(`med_${ids.ulid()}`)).status, 404);
        assert.strictEqual((await get('not-an-id')).status, 404);
        assert.strictEqual((await get(pub, { headers: { Authorization: 'Bearer nonsense' } })).status, 401);

        // ── A service token naming a person: the owner only in a namespace it was granted, else an anon ──
        const svc = (sub, ns, cap = ['media.object.read']) => serviceAuth.signServiceToken({ iss: 'https://openvibe.network', sub, actor_type: 'service',
            aud: ['openvibe.media'], cap, ns, iat: now, exp: now + 300, jti: `tok_${crypto.randomBytes(6).toString('hex')}` }, privateKey.export({ type: 'pkcs8', format: 'pem' }));
        const asSvc = (tok, subject) => ({ headers: { Authorization: `Bearer ${tok}`, ...(subject ? { 'X-OV-Subject': subject } : {}) } });
        const foreign = svc('svc:community', ['community']);
        assert.strictEqual((await get(priv, asSvc(foreign, OWNER))).status, 404, 'another tenant\'s service may not name the owner of a private object');
        r = await get(pub, asSvc(foreign, OWNER));
        assert.ok(r.status === 200 && !('findings' in r.body), 'nor see the findings of a public one');
        assert.match(r.headers.get('cache-control'), /^public/, 'it reads as an anon');
        r = await get(att, asSvc(foreign, OWNER));
        assert.ok(r.status === 200 && !('findings' in r.body), 'nor the findings of an attachment it did not bring in');
        assert.strictEqual((await get(priv, asSvc(svc('svc:community', ['community'], []), OWNER))).status, 403, 'media.object.read is required');
        const own = svc('svc:blog', ['blog']);
        r = await get(priv, asSvc(own, OWNER));
        assert.ok(r.status === 200 && Array.isArray(r.body.findings), 'the object\'s own namespace grant names its owner');
        assert.strictEqual(r.headers.get('cache-control'), 'private, no-store');
        assert.strictEqual((await get(priv, asSvc(own, OTHER))).status, 404, 'and only its owner');
        const broughtIn = `att_${ids.ulid()}`;
        fs.mkdirSync(path.join(process.env.ATTACHMENTS_PATH, broughtIn));
        fs.writeFileSync(path.join(process.env.ATTACHMENTS_PATH, broughtIn, 'list.csv'), csv);
        await db.run(`INSERT INTO media_attachments (id, subject, principal, name, stored_name, kind, mime, size_bytes, sha256, expires_at)
            VALUES (?, ?, 'svc:community', 'list.csv', 'list.csv', 'file', 'text/csv', ?, ?, ?)`, [broughtIn, OWNER, csv.length, sha(csv), new Date(Date.now() + 3600e3).toISOString()]);
        r = await get(broughtIn, asSvc(foreign, OWNER));
        assert.ok(r.status === 200 && Array.isArray(r.body.findings), 'a service sees the findings of an attachment it brought in');
        r = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${foreign}`, 'X-OV-Subject': OWNER }, body: JSON.stringify({ ids: [att, priv, pub] }) });
        const viaSvc = (await r.json()).previews;
        assert.deepStrictEqual(viaSvc.map((p) => p.id), [att, pub], 'POST leaves the private object out for a foreign service');
        assert.ok(viaSvc.every((p) => !('findings' in p)));

        // ── POST {ids}: only what this reader may open, in the order asked, findings for the owner only ──
        const batch = async (list, as) => {
            const res = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(as ? { Authorization: `Bearer ${token(as)}` } : {}) }, body: JSON.stringify({ ids: list }) });
            return { status: res.status, headers: res.headers, body: await res.json() };
        };
        r = await batch([att, priv, `med_${ids.ulid()}`, pub]);
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body.previews.map((p) => p.id), [att, pub]);
        assert.ok(r.body.previews.every((p) => !('findings' in p)));
        assert.strictEqual(r.headers.get('cache-control'), 'private, no-store');
        r = await batch([att, priv], OWNER);
        assert.deepStrictEqual(r.body.previews.map((p) => p.id), [att, priv]);
        assert.ok(r.body.previews.every((p) => Array.isArray(p.findings)));
        assert.strictEqual((await batch(Array.from({ length: 51 }, () => `med_${ids.ulid()}`))).status, 400);

        // ── Kept by (object, reader): the next answer reads nothing ──
        let reads = 0;
        service._setReader(async (bytes, opts) => { reads++; return require('openvibe-shared/files').readSafe(bytes, opts); });
        await get(pub);
        assert.strictEqual(reads, 0, 'a kept model is answered without reading the file again');
        const kept = await db.all('SELECT reader FROM media_file_previews WHERE object_id = ?', [pub]);
        assert.deepStrictEqual(kept.map((k) => Number(k.reader)), [service.READER]);

        // ── A newer reader: the old model is answered at once, the file is read again in the background ──
        await db.run("UPDATE media_file_previews SET reader = reader - 1, model = replace(model, '\"people.csv\"', '\"old.csv\"') WHERE object_id = ?", [pub]);
        r = await get(pub);
        assert.strictEqual(r.body.name, 'old.csv', 'the old preview is shown meanwhile');
        await service._settled();
        assert.strictEqual(reads, 1);
        r = await get(pub);
        assert.strictEqual(r.body.name, 'people.csv', 'the renewed preview replaces it');
        const after = await db.all('SELECT reader FROM media_file_previews WHERE object_id = ?', [pub]);
        assert.deepStrictEqual(after.map((k) => Number(k.reader)), [service.READER], 'the old reader\'s row is gone');

        // ── One reading at a time per object: three askers at once, one reading (the fake reader is slow) ──
        reads = 0;
        service._setReader(async (bytes, opts) => { reads++; await new Promise((res) => setTimeout(res, 150)); return require('openvibe-shared/files').readSafe(bytes, opts); });
        const fresh = await object('public', Buffer.from('{"a":[1,2,3]}'), 'a.json');
        const three = await Promise.all([get(fresh), get(fresh), get(fresh)]);
        assert.deepStrictEqual(three.map((x) => x.status), [200, 200, 200]);
        assert.strictEqual(reads, 1, 'one object is read once, however many ask at once');
        assert.strictEqual(three[0].body.kind, 'tree');

        // ── New bytes while the old ones are read: the new asker reads after it, and the newest bytes are kept ──
        reads = 0;
        let release;
        const gate = new Promise((res) => { release = res; });
        let started;
        const firstStarted = new Promise((res) => { started = res; });
        service._setReader(async (bytes, opts) => { reads++; started(); await gate; return require('openvibe-shared/files').readSafe(bytes, opts); });
        const changing = await object('public', Buffer.from('a,b\n1,2\n'), 'v.csv');
        const first = get(changing);
        await firstStarted;   // the old bytes are in hand and being read
        const newer = Buffer.from('# Notes\n\nSome words here.\n');
        fs.writeFileSync(path.join(process.env.OBJECTS_PATH, changing), newer);
        await model.updateObject(changing, { content_hash: sha(newer), size_bytes: newer.length, mime_type: 'text/markdown', metadata: { filename: 'v.md' } });
        const second = get(changing);
        await new Promise((res) => setTimeout(res, 50));   // the second asker is waiting its turn
        assert.strictEqual(reads, 1, 'the newer bytes are not read beside the older ones');
        release();
        const [a, b] = await Promise.all([first, second]);
        assert.strictEqual(reads, 2, 'the newer bytes are read once more, after the first reading');
        assert.strictEqual(b.body.kind, 'markdown', JSON.stringify(b.body));
        assert.strictEqual(a.status, 200);
        const row = await db.get('SELECT source FROM media_file_previews WHERE object_id = ?', [changing]);
        assert.strictEqual(row.source, sha(newer), 'the older reading did not overwrite the newer one');

        // ── A hostile or broken reading answers a model with plain words, never an error page ──
        service._setReader(async (bytes, opts) => require('openvibe-shared/files').readSafe(bytes, { ...opts, stopAfterMs: 1 }));
        const slow = await object('public', Buffer.from('x,y\n1,2\n'), 'slow.csv');
        r = await get(slow);
        assert.strictEqual(r.status, 200);
        assert.ok(typeof r.body.problem === 'string' && r.body.problem.length > 0, JSON.stringify(r.body));

        // ── Many at once: two in hand at a time; an asker who waits too long hears "being read", uncached, and it is there later ──
        let inHand = 0, most = 0, open;
        const held = new Promise((res) => { open = res; });
        service._setReader(async (bytes, opts) => { inHand++; most = Math.max(most, inHand); await held; inHand--; return require('openvibe-shared/files').readSafe(bytes, opts); });
        service._wait(300);
        const many = [];
        for (const n of ['a', 'b', 'c', 'd', 'e', 'f']) many.push(await object('public', Buffer.from(`x,y\n${n},2\n`), `${n}.csv`));
        r = await get(many[0]);
        assert.deepStrictEqual([r.status, r.body.pending, r.headers.get('cache-control')], [200, true, 'private, no-store'], 'it is being read: said, and kept by nobody');
        const list = (await batch(many)).body.previews;
        assert.deepStrictEqual([list.length, list.every((m) => m.pending), most], [6, true, 2], 'six asked for, two in hand');
        open(); service._wait(9000); await service._settled();
        r = await get(many[5]);
        assert.deepStrictEqual([r.body.kind, r.body.pending, most], ['table', undefined, 2], 'the reading went on without its asker');

        // ── A model that could not read its file is tried again after a while, not kept for good ──
        reads = 0;
        service._setReader(async (bytes, opts) => { reads++; return require('openvibe-shared/files').readSafe(bytes, opts); });
        r = await get(slow);
        assert.ok(r.body.problem && reads === 0, 'a fresh "could not read" is answered from what is kept');
        service._retry(0);
        r = await get(slow);
        assert.ok(r.body.problem, 'an old "could not read" is still answered meanwhile');
        await service._settled();
        r = await get(slow);
        assert.deepStrictEqual([r.body.kind, r.body.problem, reads], ['table', null, 1], 'and the file, read again, is shown');
        service._retry(10 * 60 * 1000);

        // ── A preview goes with its file: delete, purge, expiry, account deletion, and a reading that ends after it ──
        const keptOf = async (id) => Number((await db.get('SELECT COUNT(*) AS n FROM media_file_previews WHERE object_id = ?', [id])).n);
        const gone = await object('private');
        await get(gone, { as: OWNER });
        assert.strictEqual(await keptOf(gone), 1);
        await model.softDelete(await model.getObject(gone));
        assert.strictEqual(await keptOf(gone), 0, 'a deleted object keeps no preview');

        const purged = await object('private');
        await get(purged, { as: OWNER });
        await db.run("UPDATE media_objects SET lifecycle_status = 'deleted', deleted_at = ov_now() WHERE id = ?", [purged]);   // deleted without softDelete
        assert.strictEqual(await keptOf(purged), 1);
        assert.strictEqual(await model.purgeOne(await model.getObject(purged)), true);
        assert.strictEqual(await keptOf(purged), 0, 'a purged object keeps no preview');

        let letGo;
        const gate2 = new Promise((res) => { letGo = res; });
        let inRead;
        const reading2 = new Promise((res) => { inRead = res; });
        service._setReader(async (bytes, opts) => { inRead(); await gate2; return require('openvibe-shared/files').readSafe(bytes, opts); });
        const late = await object('private');
        const asked = get(late, { as: OWNER });
        await reading2;
        await model.softDelete(await model.getObject(late));
        letGo();
        await asked;
        await service._settled();
        assert.strictEqual(await keptOf(late), 0, 'a reading that ends after the delete writes nothing');
        service._setReader(null);

        const expiring = `att_${ids.ulid()}`;
        fs.mkdirSync(path.join(process.env.ATTACHMENTS_PATH, expiring));
        fs.writeFileSync(path.join(process.env.ATTACHMENTS_PATH, expiring, 'list.csv'), csv);
        await db.run(`INSERT INTO media_attachments (id, subject, principal, name, stored_name, kind, mime, size_bytes, sha256, expires_at)
            VALUES (?, ?, ?, 'list.csv', 'list.csv', 'file', 'text/csv', ?, ?, ?)`, [expiring, OTHER, OTHER, csv.length, sha(csv), new Date(Date.now() + 3600e3).toISOString()]);
        await get(expiring);
        assert.strictEqual(await keptOf(expiring), 1);
        await db.run('UPDATE media_attachments SET expires_at = ? WHERE id = ?', [new Date(Date.now() - 1000).toISOString(), expiring]);
        await require('../server/attachments/routes').cleanupExpired();
        assert.strictEqual(await keptOf(expiring), 0, 'an expired attachment keeps no preview');

        await get(att);
        const mine = await object('public');
        await get(mine);
        assert.ok(await keptOf(att) === 1 && await keptOf(mine) === 1);
        await require('../server/account-data').erase(db.getDb(), [OWNER]);
        assert.deepStrictEqual([await keptOf(att), await keptOf(mine), await keptOf(pub)], [0, 0, 0], 'an erased account keeps no preview of its files');

        console.log('file-previews: ok');
    } finally {
        service._setReader(null);
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
