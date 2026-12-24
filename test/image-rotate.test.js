'use strict';
// POST /api/v2/:app/objects/:id/rotate: the owner of a stored picture turns it a quarter at a time; the stored
// bytes are turned, the uploader's file is kept beside them, and the turn is recorded in the object's metadata.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const sharp = require('sharp');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-rotate-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    process.env.VOD_PATH = dir('vods'); process.env.FILES_PATH = dir('files'); process.env.OBJECTS_PATH = dir('objects');
    process.env.THUMBNAILS_PATH = dir('thumbnails'); process.env.OV_NETWORK_URL = 'https://openvibe.network';
    process.env.MEDIA_PUBLIC_URL = 'https://media.test'; process.env.MEDIA_SIGNING_SECRET = 'test-signing-secret';
    process.env.MEDIA_OBJECT_MAX_MB = '1'; process.env.MEDIA_PUBLIC_OBJECT_MAX_MB = '2';
    process.env.MEDIA_ORIENTATION = 'off';

    const db = require('../server/db/database');
    const auth = require('../server/auth');
    const model = require('../server/objects/model');
    const objectRoutes = require('../server/objects/routes');

    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    auth._setNetworkPublicKeyForTests(keys.publicKey);
    await db.upsertApp({ app_id: 'media-hub', api_key: 'mh-key' });
    const SUBJECT = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
    const OTHER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPX';

    const app = express();
    app.put('/api/v2/:app/objects/:id/content', ...objectRoutes.contentHandlers);
    app.use(express.json());
    app.use('/api/v2/:app/objects', objectRoutes);
    app.use('/o', objectRoutes.publicRouter);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, p, { bearer = 'mh-key', body, headers = {}, raw } = {}) => {
        const h = { ...headers };
        if (bearer) h.authorization = `Bearer ${bearer}`;
        let payload;
        if (raw !== undefined) payload = raw;
        else if (body !== undefined) { h['content-type'] = 'application/json'; payload = JSON.stringify(body); }
        const res = await fetch(p.startsWith('http') ? p : base + p, { method, headers: h, body: payload, redirect: 'manual' });
        const text = await res.text();
        let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
        return { status: res.status, body: json, text };
    };
    const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
    const file = await sharp({ create: { width: 30, height: 20, channels: 3, background: '#c33' } }).jpeg().toBuffer();

    try {
        let r = await call('POST', '/api/v2/media-hub/objects', { headers: { 'X-OV-Subject': SUBJECT }, body: { kind: 'file', mime_type: 'image/jpeg', size_bytes: file.length, filename: 'p.jpg', visibility: 'private', content_hash: sha(file) } });
        assert.strictEqual(r.status, 201, r.text);
        const id = r.body.id;
        r = await call('PUT', `${base}/api/v2/media-hub/objects/${id}/content`, { bearer: 'mh-key', headers: { 'Content-Type': 'application/octet-stream' }, raw: file });
        assert.strictEqual(r.status, 200, r.text);
        r = await call('POST', `/api/v2/media-hub/objects/${id}/complete`, { headers: { 'X-OV-Subject': SUBJECT }, body: {} });
        assert.strictEqual(r.status, 200, r.text);

        // Only the person the picture belongs to may turn it.
        r = await call('POST', `/api/v2/media-hub/objects/${id}/rotate`, { headers: { 'X-OV-Subject': OTHER }, body: { degrees: 90 } });
        assert.deepStrictEqual([r.status, r.body.code], [403, 'media.rotate.forbidden']);
        r = await call('POST', `/api/v2/media-hub/objects/${id}/rotate`, { headers: { 'X-OV-Subject': SUBJECT }, body: { degrees: 45 } });
        assert.deepStrictEqual([r.status, r.body.code], [422, 'media.rotate.invalid']);

        r = await call('POST', `/api/v2/media-hub/objects/${id}/rotate`, { headers: { 'X-OV-Subject': SUBJECT }, body: { quarter_turns: 1 } });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.rotation, 90);
        assert.strictEqual(r.body.metadata.orientation_status, 'rotated by hand');
        assert.strictEqual(r.body.metadata.rotation_audit.length, 1);
        assert.strictEqual(r.body.metadata.rotation_audit[0].by, `user:${SUBJECT}`);
        assert.strictEqual(r.body.metadata.rotation_original_kept, true);

        const loc = (await model.listLocations(id)).find((l) => l.provider === 'local');
        const turned = await sharp(loc.key).metadata();
        assert.deepStrictEqual([turned.width, turned.height], [20, 30], 'the stored pixels are turned');
        assert.ok(fs.existsSync(`${loc.key}.original`), "the uploader's file is kept beside the stored copy");
        const original = await sharp(`${loc.key}.original`).metadata();
        assert.deepStrictEqual([original.width, original.height], [30, 20]);

        // A second quarter turn accumulates on a new committed generation, and the kept original is still the first one.
        r = await call('POST', `/api/v2/media-hub/objects/${id}/rotate`, { headers: { 'X-OV-Subject': SUBJECT, 'Idempotency-Key': 'rotate-op-1' }, body: { degrees: 90 } });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.rotation, 180);
        assert.strictEqual(r.body.metadata.rotation_audit.length, 2);
        const loc2 = (await model.listLocations(id)).find((l) => l.provider === 'local');
        assert.notStrictEqual(loc2.key, loc.key, 'a committed turn switches to a new immutable generation file');
        const twice = await sharp(loc2.key).metadata();
        assert.deepStrictEqual([twice.width, twice.height], [30, 20]);
        assert.strictEqual((await sharp(`${loc2.key}.original`).metadata()).width, 30);
        // Replaying with the same Idempotency-Key does not turn or audit the picture again.
        r = await call('POST', `/api/v2/media-hub/objects/${id}/rotate`, { headers: { 'X-OV-Subject': SUBJECT, 'Idempotency-Key': 'rotate-op-1' }, body: { degrees: 90 } });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.rotation, 180, 'idempotent replay changes nothing');
        assert.strictEqual(r.body.metadata.rotation_audit.length, 2);
        assert.strictEqual((await model.listLocations(id)).find((l) => l.provider === 'local').key, loc2.key);
        await model.updateObject(id, { visibility: 'public' });
        const publicPixels = async () => {
            const res = await fetch(`${base}/o/${id}`);
            assert.strictEqual(res.status, 200);
            const meta = await sharp(Buffer.from(await res.arrayBuffer())).metadata();
            return [meta.width, meta.height];
        };
        assert.deepStrictEqual(await publicPixels(), [30, 20], 'public read serves the committed generation');

        // Rolled-back and unknown outcomes: an uncommitted generation file is never served to the public.
        const failingUpsert = model.upsertLocation;
        const realPrepare = db.getDb().prepare;
        let verifyFails = false;
        db.getDb().prepare = (sql) => {
            if (verifyFails && /SELECT operation_id, object_id, content_hash, size_bytes, rotation\s+FROM media_image_turn_receipts/.test(String(sql))) {
                throw new Error('synthetic receipt verification outage');
            }
            return realPrepare(sql);
        };
        model.upsertLocation = async (oid, data) => {
            if (oid === id) throw new Error('synthetic location write failure');
            return failingUpsert(oid, data);
        };
        try {
            r = await call('POST', `/api/v2/media-hub/objects/${id}/rotate`, { headers: { 'X-OV-Subject': SUBJECT }, body: { degrees: 90 } });
            assert.strictEqual(r.status, 422, 'failed turn is refused');
            assert.deepStrictEqual(await publicPixels(), [30, 20], 'a rolled-back turn still serves the prior committed generation');
            assert.strictEqual((await model.listLocations(id)).find((l) => l.provider === 'local').key, loc2.key);
            let mdAfter = model.parseJson((await model.getObject(id)).metadata, {});
            assert.deepStrictEqual([mdAfter.rotation, mdAfter.rotation_audit.length], [180, 2]);
            // Commit confirmation unavailable: both files may remain, public reads still follow the committed location.
            verifyFails = true;
            r = await call('POST', `/api/v2/media-hub/objects/${id}/rotate`, { headers: { 'X-OV-Subject': SUBJECT }, body: { degrees: 90 } });
            assert.strictEqual(r.status, 422, 'unknown commit outcome reports failure for a retry');
            assert.deepStrictEqual(await publicPixels(), [30, 20], 'an unknown outcome serves only the committed generation');
            mdAfter = model.parseJson((await model.getObject(id)).metadata, {});
            assert.deepStrictEqual([mdAfter.rotation, mdAfter.rotation_audit.length], [180, 2]);
            assert.strictEqual((await model.listLocations(id)).find((l) => l.provider === 'local').key, loc2.key);
        } finally {
            model.upsertLocation = failingUpsert;
            db.getDb().prepare = realPrepare;
        }

        const picture = async () => {
            let res = await call('POST', '/api/v2/media-hub/objects', { headers: { 'X-OV-Subject': SUBJECT }, body: { kind: 'file', mime_type: 'image/jpeg', size_bytes: file.length, filename: 'p.jpg', visibility: 'public', content_hash: sha(file) } });
            assert.strictEqual(res.status, 201, res.text);
            const pid = res.body.id;
            res = await call('PUT', `${base}/api/v2/media-hub/objects/${pid}/content`, { bearer: 'mh-key', headers: { 'Content-Type': 'application/octet-stream' }, raw: file });
            assert.strictEqual(res.status, 200, res.text);
            res = await call('POST', `/api/v2/media-hub/objects/${pid}/complete`, { headers: { 'X-OV-Subject': SUBJECT }, body: {} });
            assert.strictEqual(res.status, 200, res.text);
            return pid;
        };
        const turn = (pid, headers = {}, body = { degrees: 90 }) => call('POST', `/api/v2/media-hub/objects/${pid}/rotate`, { headers: { 'X-OV-Subject': SUBJECT, ...headers }, body });
        const localKeyOf = async (pid) => (await model.listLocations(pid)).find((l) => l.provider === 'local').key;
        const rowOf = async (pid) => { const o = await model.getObject(pid); return { o, md: model.parseJson(o.metadata, {}) }; };
        const pixelsOf = async (pid) => {
            const res = await fetch(`${base}/o/${pid}`);
            assert.strictEqual(res.status, 200);
            const meta = await sharp(Buffer.from(await res.arrayBuffer())).metadata();
            return [meta.width, meta.height];
        };
        const raw = db.getDb();
        const { familyFiles, rootOf } = require('../server/images/generations');

        // Generation names stay one turn segment past the root: ordinary turns never run into the file name limit.
        {
            const pid = await picture();
            const lengths = new Set();
            for (let n = 1; n <= 8; n++) {
                const res = await turn(pid);
                assert.strictEqual(res.status, 200, `ordinary turn ${n}: ${res.text}`);
                assert.strictEqual(res.body.rotation, (n * 90) % 360);
                lengths.add(path.basename(await localKeyOf(pid)).length);
            }
            assert.strictEqual(lengths.size, 1, 'every generation name has the same length');
            assert.deepStrictEqual(await pixelsOf(pid), [30, 20], 'eight quarter turns are upright again');
            assert.strictEqual((await rowOf(pid)).md.rotation_audit.length, 8);
        }
        console.log('image rotate: generation names do not grow; eight ordinary turns succeed');

        // A client that names the picture its click was made on (If-Match / expected_content_hash) gets one turn per
        // click: a retry after a lost reply is answered from the receipt, a new click on the turned picture turns again,
        // and a click on a picture that has changed since is refused.
        {
            const pid = await picture();
            const h0 = (await rowOf(pid)).o.content_hash;
            let res = await turn(pid, { 'If-Match': `"${h0}"` });
            assert.strictEqual(res.status, 200, res.text);
            assert.strictEqual(res.body.rotation, 90);
            const h1 = res.body.content_hash;
            const keyAfterFirst = await localKeyOf(pid);
            res = await turn(pid, { 'If-Match': `"${h0}"` });
            assert.strictEqual(res.status, 200, 'a retry of the same click answers success');
            assert.strictEqual(res.body.rotation, 90, 'a retry does not turn the picture again');
            assert.strictEqual(res.body.metadata.rotation_audit.length, 1, 'a retry adds no audit entry');
            assert.strictEqual(await localKeyOf(pid), keyAfterFirst);
            res = await turn(pid, {}, { degrees: 90, expected_content_hash: h0 });
            assert.deepStrictEqual([res.status, res.body.rotation, res.body.metadata.rotation_audit.length], [200, 90, 1], 'the body form is the same click');
            res = await turn(pid, { 'If-Match': h1 });
            assert.strictEqual(res.status, 200, res.text);
            assert.deepStrictEqual([res.body.rotation, res.body.metadata.rotation_audit.length], [180, 2], 'a new click on the turned picture turns it');
            res = await turn(pid, { 'If-Match': h0 }, { degrees: 180 });
            assert.deepStrictEqual([res.status, res.body.code], [412, 'media.rotate.stale'], 'a click on an older picture is stale');
            res = await turn(pid, { 'If-Match': 'not-a-hash' });
            assert.deepStrictEqual([res.status, res.body.code], [400, 'media.rotate.invalid']);
            assert.deepStrictEqual([(await rowOf(pid)).md.rotation, (await rowOf(pid)).md.rotation_audit.length], [180, 2]);
        }
        console.log('image rotate: If-Match tells a retry from a new click');

        const pngOf = async (width, height, varied, seed = 0) => {
            const png = varied
                ? await sharp(Buffer.from(Array.from({ length: width * height * 3 }, (_, i) => (i * 37 + seed) % 251)), { raw: { width, height, channels: 3 } }).png().toBuffer()
                : await sharp({ create: { width, height, channels: 3, background: '#3a6' } }).png().toBuffer();
            let res = await call('POST', '/api/v2/media-hub/objects', { headers: { 'X-OV-Subject': SUBJECT }, body: { kind: 'file', mime_type: 'image/png', size_bytes: png.length, filename: 'p.png', visibility: 'public', content_hash: sha(png) } });
            assert.strictEqual(res.status, 201, res.text);
            const pid = res.body.id;
            res = await call('PUT', `${base}/api/v2/media-hub/objects/${pid}/content`, { headers: { 'Content-Type': 'application/octet-stream' }, raw: png });
            assert.strictEqual(res.status, 200, res.text);
            res = await call('POST', `/api/v2/media-hub/objects/${pid}/complete`, { headers: { 'X-OV-Subject': SUBJECT }, body: {} });
            assert.strictEqual(res.status, 200, res.text);
            return pid;
        };
        const tagOf = async (pid) => (await call('GET', `/api/v2/media-hub/objects/${pid}`)).body.turn_tag;
        const stateOf = async (pid) => { const { md } = await rowOf(pid); return [Number(md.rotation) || 0, (md.rotation_audit || []).length]; };

        // A PNG turned right and back left is the same bytes again. A click names the generation it was made on (the
        // object's turn_tag): the next right click is a new click and turns the picture, and its retry is answered
        // once, while a late retry of the first right click (made on the first generation) is answered from its
        // receipt and never undoes the left.
        {
            const pid = await pngOf(30, 20, true, 0);
            const t0 = await tagOf(pid);
            assert.match(String(t0), /^[0-9a-f]{64}\.[0-9a-f]{16}$/, 'a picture carries its turn tag');
            const h0 = t0.split('.')[0];
            assert.strictEqual(h0, (await rowOf(pid)).o.content_hash);
            let res = await turn(pid, { 'If-Match': `"${t0}"` }, { degrees: 90 });
            assert.deepStrictEqual([res.status, res.body.rotation], [200, 90], res.text);
            const t1 = res.body.turn_tag;
            res = await turn(pid, { 'If-Match': `"${t1}"` }, { degrees: 270 });
            assert.deepStrictEqual([res.status, res.body.rotation], [200, 0], res.text);
            const t2 = res.body.turn_tag;
            assert.strictEqual(t2.split('.')[0], h0, 'right then left is the same bytes again');
            assert.notStrictEqual(t2, t0, 'but another generation');

            // The late retry of the first right click: answered from its receipt, the left stays.
            res = await turn(pid, { 'If-Match': `"${t0}"` }, { degrees: 90 });
            assert.deepStrictEqual([res.status, res.body.rotation, res.body.metadata.rotation_audit.length], [200, 0, 2], `a late retry does not undo the left: ${res.text}`);
            assert.deepStrictEqual(await pixelsOf(pid), [30, 20]);

            // The new right click on the picture as it is now turns it, once.
            res = await turn(pid, { 'If-Match': `"${t2}"` }, { degrees: 90 });
            assert.deepStrictEqual([res.status, res.body.rotation, res.body.metadata.rotation_audit.length], [200, 90, 3], `a new click on bytes seen before turns the picture: ${res.text}`);
            assert.deepStrictEqual(await pixelsOf(pid), [20, 30], 'the stored pixels are turned');
            res = await turn(pid, { 'If-Match': `"${t2}"` }, { degrees: 90 });
            assert.deepStrictEqual([res.status, res.body.rotation, res.body.metadata.rotation_audit.length], [200, 90, 3], 'its retry is answered once');
            // A new click on an older generation with the same bytes is stale, not a turn.
            assert.strictEqual(res.body.turn_tag.split('.')[0], t1.split('.')[0]);
            res = await turn(pid, { 'If-Match': `"${t1}"` }, { degrees: 180 });
            assert.deepStrictEqual([res.status, res.body.code], [412, 'media.rotate.stale'], res.text);
            assert.deepStrictEqual(await stateOf(pid), [90, 3]);
        }
        console.log('image rotate: a turn tag tells a new right-left-right click from a late retry');

        // A client that names only the bytes: after right and left, the late retry of the first right click and a new
        // right click are the same request. It is refused, never guessed either way (a guess undoes the left, or
        // answers a new click as done with nothing turned).
        {
            const pid = await pngOf(30, 20, true, 1);
            const h0 = (await rowOf(pid)).o.content_hash;
            let res = await turn(pid, { 'If-Match': h0 }, { degrees: 90 });
            assert.deepStrictEqual([res.status, res.body.rotation], [200, 90], res.text);
            res = await turn(pid, { 'If-Match': res.body.content_hash }, { degrees: 270 });
            assert.deepStrictEqual([res.status, res.body.rotation, res.body.content_hash], [200, 0, h0], res.text);
            res = await turn(pid, { 'If-Match': h0 }, { degrees: 90 });
            assert.deepStrictEqual([res.status, res.body.code], [428, 'media.rotate.tag_required'], `the late retry does not undo the left: ${res.text}`);
            res = await turn(pid, {}, { degrees: 90, expected_content_hash: h0 });
            assert.deepStrictEqual([res.status, res.body.code], [428, 'media.rotate.tag_required'], res.text);
            assert.deepStrictEqual(await stateOf(pid), [0, 2]);
            assert.deepStrictEqual(await pixelsOf(pid), [30, 20]);
        }
        console.log('image rotate: the bytes alone never turn a right-left picture again');

        // A square of one colour is the same bytes after a turn. An immediate retry naming only the bytes, while the
        // generation that turn committed is still the stored one, is answered from its receipt (200, 90 degrees, one
        // audit entry) even with the file offline; a failed location lookup fails it rather than guessing; once
        // another turn has committed, the same bytes are 428 again.
        {
            // Its own size: an upload of the same bytes by the same owner is a duplicate of the square below.
            const square = await pngOf(18, 18, false);
            const s0 = (await rowOf(square)).o.content_hash;
            let res = await turn(square, { 'If-Match': s0 }, { degrees: 90 });
            assert.deepStrictEqual([res.status, res.body.rotation, res.body.content_hash], [200, 90, s0], res.text);
            const squareKey = await localKeyOf(square);
            fs.renameSync(squareKey, `${squareKey}.away`);
            try {
                res = await turn(square, { 'If-Match': s0 }, { degrees: 90 });
            } finally {
                fs.renameSync(`${squareKey}.away`, squareKey);
            }
            assert.deepStrictEqual([res.status, res.body.rotation, res.body.metadata && res.body.metadata.rotation_audit.length], [200, 90, 1], `an immediate bare-hash retry is answered once: ${res.text}`);
            res = await turn(square, {}, { degrees: 90, expected_content_hash: s0 });
            assert.deepStrictEqual([res.status, res.body.rotation, res.body.metadata && res.body.metadata.rotation_audit.length], [200, 90, 1], `the body form is the same retry: ${res.text}`);
            const realList = model.listLocations;
            let failOnce = true;
            model.listLocations = async (oid) => {
                if (oid === square && failOnce) { failOnce = false; throw new Error('synthetic location lookup failure'); }
                return realList(oid);
            };
            try {
                res = await turn(square, { 'If-Match': s0 }, { degrees: 90 });
            } finally {
                model.listLocations = realList;
            }
            assert.deepStrictEqual([res.status, res.body.code], [422, 'media.rotate.failed'], `a failed lookup is neither a replay nor a turn: ${res.text}`);
            assert.deepStrictEqual(await stateOf(square), [90, 1]);
            res = await turn(square, { 'If-Match': s0 }, { degrees: 270 });
            assert.deepStrictEqual([res.status, res.body.rotation], [200, 0], res.text);
            res = await turn(square, { 'If-Match': s0 }, { degrees: 90 });
            assert.deepStrictEqual([res.status, res.body.code], [428, 'media.rotate.tag_required'], `after another turn the bytes alone are not a retry: ${res.text}`);
            assert.deepStrictEqual(await stateOf(square), [0, 2]);
        }
        console.log('image rotate: an immediate bare-hash retry of a square is answered from its receipt');

        // A square of one colour is the same bytes after every turn. Right, left, right and an immediate retry
        // naming only the bytes once turned it four times (90, 0, 90, 180): now a click whose bytes have had a receipt
        // is refused until it names its generation, and with the tag the third click turns once.
        {
            const square = await pngOf(16, 16, false);
            const s0 = (await rowOf(square)).o.content_hash;
            let res = await turn(square, { 'If-Match': s0 }, { degrees: 90 });
            assert.deepStrictEqual([res.status, res.body.rotation, res.body.content_hash], [200, 90, s0], res.text);
            res = await turn(square, { 'If-Match': s0 }, { degrees: 270 });
            assert.deepStrictEqual([res.status, res.body.rotation], [200, 0], res.text);
            const seen = [];
            for (let n = 0; n < 2; n++) {
                res = await turn(square, { 'If-Match': s0 }, { degrees: 90 });
                seen.push(res.status === 200 ? res.body.rotation : res.body.code);
            }
            assert.deepStrictEqual(seen, ['media.rotate.tag_required', 'media.rotate.tag_required'], 'the bytes alone never turn it twice');
            assert.deepStrictEqual(await stateOf(square), [0, 2]);
            const tag = await tagOf(square);
            for (let n = 0; n < 2; n++) {
                res = await turn(square, { 'If-Match': `"${tag}"` }, { degrees: 90 });
                assert.strictEqual(res.status, 200, res.text);
                seen.push(res.body.rotation);
            }
            assert.deepStrictEqual(seen.slice(2), [90, 90], 'the third click turns once and its retry is answered');
            assert.deepStrictEqual(await stateOf(square), [90, 3]);
        }
        console.log('image rotate: a square turned right, left, right and retried turns three times');

        // Telling a new click from a retry never reads a failure as "a retry": a failed location lookup is a failed
        // turn, and a picture whose local copy is gone is refused like any other turn, never answered 200 with nothing
        // turned. A click whose receipt exists stays a retry, file or not.
        {
            const pid = await pngOf(30, 20, true, 2);
            const t0 = await tagOf(pid);
            const realList = model.listLocations;
            let failOnce = true;
            model.listLocations = async (oid) => {
                if (oid === pid && failOnce) { failOnce = false; throw new Error('synthetic location lookup failure'); }
                return realList(oid);
            };
            let res;
            try {
                res = await turn(pid, { 'If-Match': `"${t0}"` }, { degrees: 90 });
            } finally {
                model.listLocations = realList;
            }
            assert.deepStrictEqual([res.status, res.body.code], [422, 'media.rotate.failed'], `a failed lookup is not a done turn: ${res.text}`);
            assert.deepStrictEqual(await stateOf(pid), [0, 0]);

            const stored = await localKeyOf(pid);
            fs.renameSync(stored, `${stored}.away`);
            try {
                res = await turn(pid, { 'If-Match': `"${t0}"` }, { degrees: 90 });
            } finally {
                fs.renameSync(`${stored}.away`, stored);
            }
            assert.deepStrictEqual([res.status, res.body.code], [409, 'media.rotate.no_local_copy'], `a new click without a local copy is refused: ${res.text}`);
            assert.deepStrictEqual(await stateOf(pid), [0, 0]);

            res = await turn(pid, { 'If-Match': `"${t0}"` }, { degrees: 90 });
            assert.deepStrictEqual([res.status, res.body.rotation, res.body.metadata.rotation_audit.length], [200, 90, 1], res.text);
            const turnedKey = await localKeyOf(pid);
            fs.renameSync(turnedKey, `${turnedKey}.away`);
            try {
                res = await turn(pid, { 'If-Match': `"${t0}"` }, { degrees: 90 });
            } finally {
                fs.renameSync(`${turnedKey}.away`, turnedKey);
            }
            assert.deepStrictEqual([res.status, res.body.rotation, res.body.metadata.rotation_audit.length], [200, 90, 1], `a retry is answered once: ${res.text}`);
        }
        console.log('image rotate: a failure is never read as a retry of an earlier click');

        // An Idempotency-Key is the caller's own: someone else's picture turned with the same key earlier
        // ('rotate-op-1' above) neither blocks this owner's turn nor answers it.
        {
            let res = await call('POST', '/api/v2/media-hub/objects', { headers: { 'X-OV-Subject': OTHER }, body: { kind: 'file', mime_type: 'image/jpeg', size_bytes: file.length, filename: 'p.jpg', visibility: 'public', content_hash: sha(file) } });
            assert.strictEqual(res.status, 201, res.text);
            const pid = res.body.id;
            res = await call('PUT', `${base}/api/v2/media-hub/objects/${pid}/content`, { bearer: 'mh-key', headers: { 'Content-Type': 'application/octet-stream' }, raw: file });
            assert.strictEqual(res.status, 200, res.text);
            res = await call('POST', `/api/v2/media-hub/objects/${pid}/complete`, { headers: { 'X-OV-Subject': OTHER }, body: {} });
            assert.strictEqual(res.status, 200, res.text);
            const otherTurn = () => call('POST', `/api/v2/media-hub/objects/${pid}/rotate`, { headers: { 'X-OV-Subject': OTHER, 'Idempotency-Key': 'rotate-op-1' }, body: { degrees: 90 } });
            res = await otherTurn();
            assert.strictEqual(res.status, 200, `another person's key does not block this turn: ${res.text}`);
            assert.deepStrictEqual([res.body.rotation, res.body.metadata.rotation_audit.length], [90, 1]);
            res = await otherTurn();
            assert.deepStrictEqual([res.status, res.body.rotation, res.body.metadata.rotation_audit.length], [200, 90, 1], 'the same key from the same person is a retry');
        }
        console.log('image rotate: an Idempotency-Key is scoped to the tenant and the person');

        // Across a deploy: the previous release stored an Idempotency-Key as sent. A turn it committed whose reply was
        // lost (the restart) is retried on this release with the same key: it is answered from that receipt, not turned
        // again. Someone else's receipt under the same raw key still neither answers nor blocks this owner's turn.
        {
            const pid = await picture();
            let res = await turn(pid, { 'Idempotency-Key': 'n-1-turn' });
            assert.deepStrictEqual([res.status, res.body.rotation], [200, 90], res.text);
            // What the previous release wrote for that turn: the same receipt under the raw key.
            await raw.prepare(`UPDATE media_image_turn_receipts SET operation_id = ? WHERE object_id = ?`).run('n-1-turn', pid);
            const keyBefore = await localKeyOf(pid);
            res = await turn(pid, { 'Idempotency-Key': 'n-1-turn' });
            assert.deepStrictEqual([res.status, res.body.rotation, res.body.metadata.rotation_audit.length], [200, 90, 1],
                `a retry of a turn the previous release committed does not turn again: ${res.text}`);
            assert.strictEqual(await localKeyOf(pid), keyBefore);
            res = await turn(pid, { 'Idempotency-Key': 'n-1-turn' }, { degrees: 180 });
            assert.deepStrictEqual([res.status, res.body.code], [409, 'media.rotate.idempotency_conflict'], 'the same key for another turn is still refused');
            // The same caller's raw key used again for another picture is refused, as the previous release refused it,
            // so a late retry for the first picture is still answered from its receipt and never meets a 409.
            const other = await pngOf(30, 20, true, 3);
            res = await turn(other, { 'Idempotency-Key': 'n-1-turn' });
            assert.deepStrictEqual([res.status, res.body.code], [409, 'media.rotate.idempotency_conflict'], `the caller's own key on another picture: ${res.text}`);
            assert.deepStrictEqual(await stateOf(other), [0, 0]);
            res = await turn(pid, { 'Idempotency-Key': 'n-1-turn' });
            assert.deepStrictEqual([res.status, res.body.rotation, res.body.metadata.rotation_audit.length], [200, 90, 1], `the first picture's retry: ${res.text}`);

            // OTHER's picture, turned by OTHER under the raw key the previous release stored.
            const theirs = await call('POST', '/api/v2/media-hub/objects', { headers: { 'X-OV-Subject': OTHER }, body: { kind: 'file', mime_type: 'image/jpeg', size_bytes: file.length, filename: 'p.jpg', visibility: 'public', content_hash: sha(file) } });
            const tid = theirs.body.id;
            assert.strictEqual((await call('PUT', `${base}/api/v2/media-hub/objects/${tid}/content`, { headers: { 'Content-Type': 'application/octet-stream' }, raw: file })).status, 200);
            assert.strictEqual((await call('POST', `/api/v2/media-hub/objects/${tid}/complete`, { headers: { 'X-OV-Subject': OTHER }, body: {} })).status, 200);
            res = await call('POST', `/api/v2/media-hub/objects/${tid}/rotate`, { headers: { 'X-OV-Subject': OTHER, 'Idempotency-Key': 'n-1-shared' }, body: { degrees: 90 } });
            assert.strictEqual(res.status, 200, res.text);
            await raw.prepare(`UPDATE media_image_turn_receipts SET operation_id = ? WHERE object_id = ?`).run('n-1-shared', tid);
            const mine = await picture();
            res = await turn(mine, { 'Idempotency-Key': 'n-1-shared' });
            assert.deepStrictEqual([res.status, res.body.rotation, res.body.metadata.rotation_audit.length], [200, 90, 1],
                `another person's raw receipt neither answers nor blocks this turn: ${res.text}`);
        }
        console.log('image rotate: a retry of a turn the previous release committed under its raw key turns once');

        // An uncertain COMMIT (the connection drops while PostgreSQL is still committing): a read on another
        // connection would not see the commit yet, so the outcome is settled under the object's row lock before any
        // file is removed. The committed JPEG stays, the turn reports success, and later turns work.
        {
            const pid = await picture();
            const realTx = raw.tx;
            const realPrepare = raw.prepare;
            let openGate = null;
            let pending = null;
            let armed = true;
            let settleFails = false;
            raw.tx = (callback, opts) => {
                const outer = !raw.inTransaction();
                if (outer && armed) {
                    armed = false;
                    let workEnded;
                    const ended = new Promise((resolve, reject) => { workEnded = { resolve, reject }; });
                    const gate = new Promise((resolve) => { openGate = resolve; });
                    pending = realTx(async (t) => {
                        let out;
                        try { out = await callback(t); } catch (err) { workEnded.reject(err); throw err; }
                        workEnded.resolve();
                        await gate;
                        return out;
                    }, opts);
                    pending.catch(() => {});
                    return ended.then(() => { throw new Error('synthetic connection lost during COMMIT'); });
                }
                if (outer && openGate) {
                    if (settleFails) return Promise.reject(new Error('synthetic database unavailable'));
                    // The row lock waits for the in-flight commit to finish.
                    const open = openGate;
                    openGate = null;
                    open();
                    return pending.then(() => realTx(callback, opts));
                }
                return realTx(callback, opts);
            };
            raw.prepare = (sql) => {
                if (openGate && /SELECT operation_id, object_id, content_hash, size_bytes, rotation\s+FROM media_image_turn_receipts/.test(String(sql))) {
                    // A read on another connection before the in-flight COMMIT lands sees no receipt yet.
                    const open = openGate;
                    openGate = null;
                    return { get: async () => { open(); return undefined; }, all: async () => { open(); return []; }, run: async () => { open(); return {}; } };
                }
                return realPrepare(sql);
            };
            let res;
            try {
                res = await turn(pid);
                await pending;
            } finally {
                raw.tx = realTx;
                raw.prepare = realPrepare;
            }
            let { o, md } = await rowOf(pid);
            assert.strictEqual(md.rotation, 90, 'the turn committed');
            let key = await localKeyOf(pid);
            assert.ok(fs.existsSync(key), 'the committed generation file was not removed before its commit was settled');
            assert.strictEqual(sha(fs.readFileSync(key)), o.content_hash);
            assert.strictEqual(res.status, 200, `a settled commit reports success: ${res.text}`);
            assert.strictEqual(res.body.rotation, 90);
            assert.deepStrictEqual(await pixelsOf(pid), [20, 30]);
            // A later turn starts from that committed generation.
            res = await turn(pid);
            assert.strictEqual(res.status, 200, `a later turn works: ${res.text}`);
            assert.strictEqual(res.body.rotation, 180);

            // Settling unavailable: every file stays, whichever way the commit went, and later turns still work.
            armed = true;
            settleFails = true;
            raw.tx = (callback, opts) => {
                const outer = !raw.inTransaction();
                if (outer && armed) {
                    armed = false;
                    let workEnded;
                    const ended = new Promise((resolve, reject) => { workEnded = { resolve, reject }; });
                    const gate = new Promise((resolve) => { openGate = resolve; });
                    pending = realTx(async (t) => {
                        const out = await callback(t);
                        workEnded.resolve();
                        await gate;
                        return out;
                    }, opts);
                    pending.catch(() => {});
                    return ended.then(() => { throw new Error('synthetic connection lost during COMMIT'); });
                }
                if (outer && openGate) return Promise.reject(new Error('synthetic database unavailable'));
                return realTx(callback, opts);
            };
            raw.prepare = (sql) => {
                if (openGate && /SELECT operation_id, object_id, content_hash, size_bytes, rotation\s+FROM media_image_turn_receipts/.test(String(sql))) {
                    return { get: async () => { throw new Error('synthetic database unavailable'); } };
                }
                return realPrepare(sql);
            };
            try {
                res = await turn(pid);
                assert.deepStrictEqual([res.status, res.body.code], [422, 'media.rotate.failed'], 'an unsettled outcome is reported for a retry');
                const open = openGate;
                openGate = null;
                if (open) open();
                await pending;
            } finally {
                raw.tx = realTx;
                raw.prepare = realPrepare;
            }
            ({ o, md } = await rowOf(pid));
            assert.strictEqual(md.rotation, 270, 'the unsettled turn committed after all');
            key = await localKeyOf(pid);
            assert.ok(fs.existsSync(key), 'an unsettled outcome keeps the generation file');
            assert.strictEqual(sha(fs.readFileSync(key)), o.content_hash);
            res = await turn(pid);
            assert.deepStrictEqual([res.status, res.body.rotation], [200, 0], 'a later turn after an unsettled one works');
            assert.deepStrictEqual(await pixelsOf(pid), [30, 20]);
        }
        console.log('image rotate: an uncertain commit keeps its JPEG until it is settled');

        // Purge erases every generation of a turned picture: retired generations, original links, an interrupted
        // turn's staging and the subject-bearing receipts, but not a file another object still points at.
        {
            const pid = await picture();
            for (let n = 0; n < 3; n++) assert.strictEqual((await turn(pid)).status, 200);
            const current = await localKeyOf(pid);
            const rootKey = rootOf(current);
            const receipts = await raw.prepare('SELECT old_key, new_key FROM media_image_turn_receipts WHERE object_id = ? ORDER BY created_at').all(pid);
            assert.strictEqual(receipts.length, 3);
            // An interrupted turn whose outcome could not be settled left its generation and staging behind.
            const stray = rootKey + '.turn-00000000-0000-4000-8000-000000000000';
            fs.writeFileSync(stray, 'x');
            fs.writeFileSync(`${stray}.original`, 'x');
            fs.writeFileSync(path.join(path.dirname(stray), `.${path.basename(stray)}.tmp`), 'x');
            // Another object still points at one retired generation: that file is an active reference.
            const other = await picture();
            const shared = receipts[1].old_key;
            await raw.prepare("UPDATE media_locations SET key = ? WHERE object_id = ? AND provider = 'local'").run(shared, other);
            const before = familyFiles(rootKey);
            assert.ok(before.length >= 10, `generations, originals and staging are on disk (${before.length})`);
            await model.softDelete(await model.getObject(pid));
            assert.strictEqual(await model.purgeOne(await model.getObject(pid)), true, 'purge reports success');
            assert.deepStrictEqual(familyFiles(rootKey), [shared], 'every generation file is erased except the active reference');
            assert.ok(fs.existsSync(shared));
            const left = await raw.prepare('SELECT count(*)::int AS n FROM media_image_turn_receipts WHERE object_id = ?').get(pid);
            assert.strictEqual(left.n, 0, 'the subject-bearing receipts are erased');
            assert.strictEqual((await model.listLocations(pid)).length, 0);
            assert.ok(model.parseJson((await model.getObject(pid)).metadata, {}).purged_at);
        }
        console.log('image rotate: purge erases every retired generation and receipt, keeping active references');

        console.log('image rotate: owner term only, pixels turned, original kept, audit recorded, committed generations only');
    } finally {
        await new Promise((r) => server.close(r));
        await db.close().catch(() => {});
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
