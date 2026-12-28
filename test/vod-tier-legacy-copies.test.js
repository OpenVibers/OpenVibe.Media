'use strict';
// VODs stored before upload receipts: no B2 copy carries SHA-256 metadata and no R2 copy has a receipt recorded. They
// still move between the tiers by the size check from before receipts, and a receipt the stores give is recorded from
// then on: a cold VOD with no local file is promoted (copied from B2), an R2 VOD is demoted, a missing B2 copy is
// copied back before the R2 one goes, and a size that does not match keeps the R2 copy. The B2 store here is a plain
// S3 endpoint (no Backblaze native API), so B2 writes go through S3 and reach nothing outside this process.
// A fake S3 (B2 and R2 buckets) is spoken to by the real AWS SDK through the storage engine.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-legacy-tier-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    // bucket → key → { body, checksum }: an R2 copy with checksum true answers its SHA-256 as R2 does; a copy from
    // before receipts (and every B2 copy here) answers none.
    const buckets = { 'b2-bucket': new Map(), 'r2-bucket': new Map() };
    const calls = [];
    function decodeAwsChunked(buf) {
        const out = [];
        let i = 0;
        for (;;) {
            const nl = buf.indexOf('\r\n', i);
            const size = parseInt(buf.subarray(i, nl).toString().split(';')[0], 16);
            if (!size) break;
            out.push(buf.subarray(nl + 2, nl + 2 + size));
            i = nl + 2 + size + 2;
        }
        return Buffer.concat(out);
    }
    const sha = (b) => crypto.createHash('sha256').update(b);
    const s3 = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const u = new URL(req.url, 'http://x');
            const [, bucket, ...rest] = decodeURIComponent(u.pathname).split('/');
            const key = rest.join('/');
            const store = buckets[bucket];
            if (!store) { res.writeHead(404); return res.end(); }
            if (!key && req.method === 'HEAD') { res.writeHead(200); return res.end(); }
            calls.push(`${req.method} ${bucket}`);
            const obj = store.get(key);
            if (req.method === 'HEAD' || req.method === 'GET') {
                if (!obj) { res.writeHead(404, { 'Content-Type': 'application/xml' }); return res.end(req.method === 'GET' ? '<Error><Code>NoSuchKey</Code></Error>' : undefined); }
                res.writeHead(200, { 'Content-Length': obj.body.length, ETag: '"e"', 'Content-Type': 'video/webm',
                    ...(obj.checksum ? { 'x-amz-checksum-sha256': sha(obj.body).digest('base64') } : {}) });
                return res.end(req.method === 'GET' ? obj.body : undefined);
            }
            if (req.method === 'PUT') {
                let body = Buffer.concat(chunks);
                if (req.headers['x-amz-decoded-content-length'] || /aws-chunked/.test(req.headers['content-encoding'] || '')) body = decodeAwsChunked(body);
                const checksum = bucket === 'r2-bucket';
                store.set(key, { body, checksum });
                res.writeHead(200, { ETag: '"e"', ...(checksum ? { 'x-amz-checksum-sha256': sha(body).digest('base64') } : {}) });
                return res.end();
            }
            if (req.method === 'DELETE') { store.delete(key); res.writeHead(204); return res.end(); }
            res.writeHead(405); res.end();
        });
    });
    await new Promise((r) => s3.listen(0, '127.0.0.1', r));
    const endpoint = `http://127.0.0.1:${s3.address().port}`;
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'), ASSETS_PATH: dir('assets'),
        MEDIA_B2_ENDPOINT: endpoint, MEDIA_B2_BUCKET: 'b2-bucket', MEDIA_B2_KEY_ID: 'k', MEDIA_B2_APP_KEY: 's', MEDIA_B2_REGION: 'us-west-004',
        MEDIA_R2_ENDPOINT: endpoint, MEDIA_R2_BUCKET: 'r2-bucket', MEDIA_R2_ACCESS_KEY_ID: 'k', MEDIA_R2_SECRET_ACCESS_KEY: 's',
    });
    // Nothing may leave this process: a native B2 upload would call Backblaze's API.
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, ...args) => {
        if (!String(url).startsWith('http://127.0.0.1')) throw new Error(`unexpected request to ${url}`);
        return await realFetch(url, ...args);
    };
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const storage = require('../server/vod/vod-storage');
    await storage.tierConfig.init(storage.DEFAULTS);
    await require('../server/objects/tier-policy').init();
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-legacy-tier' });

    const addVod = async (id, provider, size) => {
        const name = `vod-live-${id}-1726900000000.webm`;
        const key = `vods/${name}`;
        await db.run(`INSERT INTO vods (id, app_id, title, file_path, file_size, is_public, visibility, duration_seconds, storage_provider, storage_key, view_count, created_at) OVERRIDING SYSTEM VALUE
                VALUES (?, 'live', 't', ?, ?, 1, 'public', 60, ?, ?, 0, datetime('now')) RETURNING id`,
        [id, path.join(process.env.VOD_PATH, name), size, provider, key]);
        await model.sync('vod', id);
        return key;
    };
    const rows = async (id) => (await db.all(`SELECT provider, provider_checksum, checksum FROM media_locations
            WHERE object_id = (SELECT object_id FROM vods WHERE id = ?) AND provider IN ('b2', 'r2') ORDER BY provider`, [id]))
        .map((r) => [r.provider, r.provider_checksum, r.checksum]);
    const providerOf = async (id) => (await db.get('SELECT storage_provider FROM vods WHERE id = ?', [id])).storage_provider;

    const failed = [];
    const check = async (name, fn) => {
        try { await fn(); console.log(`ok ${name}`); } catch (err) { failed.push(name); console.error(`not ok ${name}:`, err.message); }
    };

    // legacy-b2-promotes: a cold VOD whose only copy is in B2, stored before receipts (no SHA-256 metadata), no local
    // file. The promotion copies it to R2, checks R2's copy by size against B2's, and records the R2 receipt with the
    // SHA-256 of the bytes it sent; B2 records none (its HEAD names none).
    const body1 = crypto.randomBytes(4096);
    await check('legacy-b2-promotes', async () => {
        const key = await addVod(1, 'b2', body1.length);
        buckets['b2-bucket'].set(key, { body: body1, checksum: false });
        const res = await storage.promoteToR2(1, { trigger: 'admin', reason: 'test: a B2 copy from before receipts' });
        assert.strictEqual(res.ok, true, JSON.stringify(res));
        assert.strictEqual(await providerOf(1), 'r2', 'playback now comes from R2, not from B2');
        assert.ok(buckets['r2-bucket'].get(key)?.body.equals(body1), 'R2 holds the B2 bytes');
        assert.deepStrictEqual(await rows(1), [['b2', null, null], ['r2', sha(body1).digest('base64'), sha(body1).digest('hex')]],
            'the R2 receipt is recorded with the bytes it covers from now on');
    });

    // legacy-b2-new-r2-demotes: the VOD promoted above (B2 still without SHA-256, R2 with a receipt) goes idle: B2 has
    // nothing to compare with, so the size check decides, and the R2 copy is removed.
    await check('legacy-b2-new-r2-demotes', async () => {
        const key = 'vods/vod-live-1-1726900000000.webm';
        assert.strictEqual(await providerOf(1), 'r2', 'promoted by the case above');
        const res = await storage.demoteFromR2(1, { trigger: 'admin', reason: 'test: idle' });
        assert.strictEqual(res.ok, true, JSON.stringify(res));
        assert.ok(!buckets['r2-bucket'].has(key), 'the R2 copy is removed');
        assert.ok(buckets['b2-bucket'].has(key), 'the B2 copy stays');
        assert.strictEqual(await providerOf(1), 'b2');
    });

    // legacy-pair-demotes: an R2 VOD stored before receipts: neither copy names a SHA-256, neither row has a receipt,
    // both have the same size. It is demoted as before receipts, not refused on every sweep.
    await check('legacy-pair-demotes', async () => {
        const body = crypto.randomBytes(3000);
        const key = await addVod(2, 'r2', body.length);
        buckets['b2-bucket'].set(key, { body, checksum: false });
        buckets['r2-bucket'].set(key, { body, checksum: false });
        const res = await storage.demoteFromR2(2, { trigger: 'sweep', reason: 'test: idle' });
        assert.strictEqual(res.ok, true, JSON.stringify(res));
        assert.ok(!buckets['r2-bucket'].has(key));
        assert.strictEqual(await providerOf(2), 'b2');
    });

    // legacy-size-mismatch-keeps-r2: before receipts, too, a B2 copy of another size does not stand for the R2 copy.
    await check('legacy-size-mismatch-keeps-r2', async () => {
        const key = await addVod(3, 'r2', 3000);
        buckets['b2-bucket'].set(key, { body: crypto.randomBytes(2999), checksum: false });
        buckets['r2-bucket'].set(key, { body: crypto.randomBytes(3000), checksum: false });
        const res = await storage.demoteFromR2(3, { trigger: 'sweep', reason: 'test: idle' });
        assert.strictEqual(res.ok, false, JSON.stringify(res));
        assert.ok(buckets['r2-bucket'].has(key), 'the R2 copy stays');
        assert.strictEqual(await providerOf(3), 'r2');
    });

    // missing-b2-copied-back: an R2 VOD whose B2 copy is gone: the R2 bytes are copied back to B2 first, then the R2
    // copy goes (as before receipts), through S3 for a B2 store that is not Backblaze's.
    await check('missing-b2-copied-back', async () => {
        const body = crypto.randomBytes(2500);
        const key = await addVod(4, 'r2', body.length);
        buckets['r2-bucket'].set(key, { body, checksum: true });
        const res = await storage.demoteFromR2(4, { trigger: 'sweep', reason: 'test: idle' });
        assert.strictEqual(res.ok, true, JSON.stringify(res));
        assert.ok(buckets['b2-bucket'].get(key)?.body.equals(body), 'B2 holds the R2 bytes');
        assert.ok(!buckets['r2-bucket'].has(key));
        assert.strictEqual(await providerOf(4), 'b2');
    });

    // read-once-copies-move: an old copy that was read once (objects/legacy-audit.js keeps what it found with the revision it
    // read) has no upload receipt: its store still names no SHA-256. It moves both ways, and what the read found stays.
    const readOnce = async (id, provider, body, etag = '"e"') => await db.run(`UPDATE media_locations SET provider_checksum = ?, provider_etag = ?, checksum = ?
        WHERE object_id = (SELECT object_id FROM vods WHERE id = ?) AND provider = ?`, [sha(body).digest('hex'), etag, sha(body).digest('hex'), id, provider]);
    const etagOf = async (id, provider) => (await db.get('SELECT provider_etag FROM media_locations WHERE object_id = (SELECT object_id FROM vods WHERE id = ?) AND provider = ?', [id, provider])).provider_etag;
    await check('read-once-copies-move', async () => {
        const body = crypto.randomBytes(2700), key = await addVod(5, 'b2', body.length);
        buckets['b2-bucket'].set(key, { body, checksum: false }); await readOnce(5, 'b2', body);
        const up = await storage.promoteToR2(5, { trigger: 'admin', reason: 'test: popular again' });
        assert.strictEqual(up.ok, true, JSON.stringify(up)); assert.strictEqual(await providerOf(5), 'r2');
        assert.deepStrictEqual([(await rows(5))[0][1], await etagOf(5, 'b2')], [sha(body).digest('hex'), '"e"'], 'what the read found stays with the untouched copy');
        const down = await storage.demoteFromR2(5, { trigger: 'sweep', reason: 'test: idle' });
        assert.strictEqual(down.ok, true, JSON.stringify(down)); assert.ok(!buckets['r2-bucket'].has(key)); assert.strictEqual(await providerOf(5), 'b2');
    });
    // read-once-other-bytes-stay: same size, but the reads found different bytes, or the copy is another revision by now.
    await check('read-once-other-bytes-stay', async () => {
        const a = crypto.randomBytes(2600), b = crypto.randomBytes(2600);
        for (const [id, etag, r2Body] of [[6, '"e"', b], [7, '"older"', a]]) {
            const key = await addVod(id, 'r2', 2600);
            buckets['b2-bucket'].set(key, { body: a, checksum: false }); buckets['r2-bucket'].set(key, { body: r2Body, checksum: false });
            await readOnce(id, 'b2', a, etag); await readOnce(id, 'r2', r2Body);
            const res = await storage.demoteFromR2(id, { trigger: 'sweep', reason: 'test: idle' });
            assert.strictEqual(res.ok, false, JSON.stringify(res)); assert.ok(buckets['r2-bucket'].has(key), 'the R2 copy stays');
        }
        const key = await addVod(8, 'b2', 2600); buckets['b2-bucket'].set(key, { body: a, checksum: false }); await readOnce(8, 'b2', a, '"older"');
        const res = await storage.promoteToR2(8, { trigger: 'admin', reason: 'test: another revision' });
        assert.strictEqual(res.ok, false, 'bytes nobody checked are not copied over'); assert.ok(!buckets['r2-bucket'].has(key));
    });
    // damaged-b2-never-wins: the one read found that B2's old copy is not the recorded content. R2 holds the good one: it is neither
    // written over by a promotion nor removed by a demotion, also when the sizes are the same.
    await check('damaged-b2-never-wins', async () => {
        const good = crypto.randomBytes(2500), bad = crypto.randomBytes(2500);
        const damaged = async (id, provider) => {
            const key = await addVod(id, provider, 2500);
            buckets['b2-bucket'].set(key, { body: bad, checksum: false }); buckets['r2-bucket'].set(key, { body: good, checksum: false });
            await readOnce(id, 'b2', bad);
            await db.run(`UPDATE media_locations SET checksum = ?, state = 'corrupt' WHERE object_id = (SELECT object_id FROM vods WHERE id = ?) AND provider = 'b2'`, [sha(good).digest('hex'), id]);
            return key;
        };
        const up = await damaged(9, 'b2'), promoted = await storage.promoteToR2(9, { trigger: 'admin', reason: 'test: damaged B2' });
        assert.strictEqual(promoted.ok, false, JSON.stringify(promoted)); assert.ok(buckets['r2-bucket'].get(up).body.equals(good), 'the good copy is not written over');
        const down = await damaged(10, 'r2'), demoted = await storage.demoteFromR2(10, { trigger: 'sweep', reason: 'test: idle' });
        assert.strictEqual(demoted.ok, false, JSON.stringify(demoted)); assert.ok(buckets['r2-bucket'].get(down).body.equals(good), 'and it is not removed');
        assert.strictEqual(await providerOf(10), 'r2');
    });

    // The scheduled audit (verify job, real HEAD and bounded read against the store), then the promotion it informs. An old
    // B2-only VOD with a leftover R2 copy at its key, no local file; the VOD's current content hash is `good`.
    const job = require('../server/objects/verify-job');
    const reconcile = require('../server/objects/reconcile');
    const audited = async (id, { b2, r2, b2Hash, r2Hash, r2Native = false, readB2 = true }) => {
        const key = await addVod(id, 'b2', b2.length);
        const objectId = (await db.get('SELECT object_id FROM vods WHERE id = ?', [id])).object_id;
        await model.upsertLocation(objectId, { provider: 'r2', bucket: 'r2-bucket', key, state: 'pending', size_bytes: r2.length });
        buckets['b2-bucket'].set(key, { body: b2, checksum: false }); buckets['r2-bucket'].set(key, { body: r2, checksum: r2Native });
        await db.run('UPDATE media_objects SET content_hash = ? WHERE id = ?', [sha(r2).digest('hex'), objectId]);
        for (const [provider, hash] of [['b2', b2Hash], ['r2', r2Hash]]) {
            await db.run('UPDATE media_locations SET checksum = ? WHERE object_id = ? AND provider = ?', [hash, objectId, provider]);
        }
        const read = async (provider, ...rest) => {
            if (provider === 'b2' && !readB2) throw new Error('test: the B2 read fails');
            return await job.defaultRead(provider, ...rest);
        };
        await job.verifyObject(await model.getObject(objectId), { head: reconcile.defaultHead, read,
            upload: async () => { throw new Error('unexpected upload'); }, hashMaxBytes: 0, repairCorrupt: false, budget: { left: 0 } });
        return { key, states: Object.fromEntries((await db.all('SELECT provider, state FROM media_locations WHERE object_id = ? AND provider IN (\'b2\', \'r2\')', [objectId])).map((r) => [r.provider, r.state])) };
    };
    // stale-b2-hash-keeps-r2: both copies are read once. B2's row names the hash of the older bytes it holds, R2 holds the
    // VOD's content. Held to the VOD hash, B2 is the copy that is not the content, and the promotion keeps R2.
    await check('stale-b2-hash-keeps-r2', async () => {
        const good = crypto.randomBytes(2400), old = crypto.randomBytes(2400);
        const { key, states } = await audited(11, { b2: old, r2: good, b2Hash: sha(old).digest('hex'), r2Hash: null });
        assert.deepStrictEqual(states, { b2: 'corrupt', r2: 'present' }, 'each copy is held to the VOD hash, not to its row\'s own');
        const res = await storage.promoteToR2(11, { trigger: 'admin', reason: 'test: stale B2 hash' });
        assert.strictEqual(res.ok, false, JSON.stringify(res));
        assert.ok(buckets['r2-bucket'].get(key).body.equals(good), 'the only good copy is not written over');
        assert.strictEqual(await providerOf(11), 'b2');
    });
    // stale-r2-hash-keeps-r2: R2's row names an old hash, but R2's own SHA-256 is the VOD's. That is a good copy, not a
    // damaged one, and a B2 copy of other bytes that no read checked (the read failed) never replaces it.
    await check('stale-r2-hash-keeps-r2', async () => {
        const good = crypto.randomBytes(2300), bad = crypto.randomBytes(2300), older = sha(crypto.randomBytes(8)).digest('hex');
        const { key, states } = await audited(12, { b2: bad, r2: good, b2Hash: null, r2Hash: older, r2Native: true, readB2: false });
        assert.deepStrictEqual(states, { b2: 'pending', r2: 'present' }, 'R2\'s own SHA-256 is the VOD content; B2 is unchecked');
        await storage.promoteToR2(12, { trigger: 'admin', reason: 'test: stale R2 hash' });
        assert.ok(buckets['r2-bucket'].get(key).body.equals(good), 'the good R2 copy is not written over');
    });
    // unproven-b2-never-replaces-judged-r2: whatever the rows say of R2 (here: found damaged before), a promotion with no
    // local file copies B2 over it only when B2 is known to hold the VOD content: unchecked B2 is refused, B2 read once and
    // found to be the VOD content repairs R2.
    await check('unproven-b2-never-replaces-judged-r2', async () => {
        const good = crypto.randomBytes(2200), r2Bytes = crypto.randomBytes(2200);
        for (const [id, proven] of [[13, false], [14, true]]) {
            const key = await addVod(id, 'b2', good.length);
            const objectId = (await db.get('SELECT object_id FROM vods WHERE id = ?', [id])).object_id;
            await model.upsertLocation(objectId, { provider: 'r2', bucket: 'r2-bucket', key, state: 'corrupt', size_bytes: r2Bytes.length });
            await db.run('UPDATE media_objects SET content_hash = ? WHERE id = ?', [sha(good).digest('hex'), objectId]);
            buckets['b2-bucket'].set(key, { body: good, checksum: false }); buckets['r2-bucket'].set(key, { body: r2Bytes, checksum: false });
            if (proven) await readOnce(id, 'b2', good);
            const res = await storage.promoteToR2(id, { trigger: 'admin', reason: 'test: R2 judged' });
            assert.strictEqual(res.ok, proven, JSON.stringify(res));
            assert.ok(buckets['r2-bucket'].get(key).body.equals(proven ? good : r2Bytes), proven ? 'proven B2 bytes repair R2' : 'R2 is not written over from unchecked bytes');
        }
        const vod = sha(good).digest('hex'), head = { size: 1, etag: '"e"' };
        assert.strictEqual(storage.b2MayReplaceR2(null, head, { r2Corrupt: true, vodSha: vod }), true, 'no R2 copy, nothing to lose');
        assert.strictEqual(storage.b2MayReplaceR2(head, head, { r2Corrupt: true, vodSha: null }), false, 'no VOD hash, nothing to prove B2 by');
        assert.strictEqual(storage.b2MayReplaceR2(head, { ...head, metadataSha256: vod }, { r2Corrupt: true, vodSha: vod }), true);
        assert.strictEqual(storage.b2MayReplaceR2(head, head, {}), true, 'copies no audit judged move as before');
    });

    // stale-local-file-stays-out: B2 is missing, an old file lies on the disk, and R2 holds the recording (its one read says so).
    await check('stale-local-file-stays-out', async () => {
        const good = crypto.randomBytes(1900), old = crypto.randomBytes(1900), hex = (b) => sha(b).digest('hex');
        const key = await addVod(31, 'r2', 1900), file = (await db.get('SELECT file_path FROM vods WHERE id = 31')).file_path;
        buckets['r2-bucket'].set(key, { body: good, checksum: false }); await readOnce(31, 'r2', good);
        await db.run('UPDATE media_objects SET content_hash = ? WHERE id = (SELECT object_id FROM vods WHERE id = 31)', [hex(good)]);
        await db.run("UPDATE vods SET storage_provider = 'b2' WHERE id = 31");
        const local = storage.localPathForVod ? storage.localPathForVod({ file_path: file }) : file;
        fs.mkdirSync(path.dirname(local), { recursive: true }); fs.writeFileSync(local, old);
        const res = await storage.promoteToR2(31, { trigger: 'admin', reason: 'test: an old file on the disk' });
        assert.strictEqual(res.ok, false, JSON.stringify(res));
        assert.ok(buckets['r2-bucket'].get(key).body.equals(good), 'the recording stays'); assert.ok(!buckets['b2-bucket'].has(key), 'and the old file goes nowhere');
        // R2's copy is another revision than the one that was read: the old file is still not the recording.
        await db.run("UPDATE media_locations SET provider_etag = '\"older\"' WHERE provider = 'r2' AND object_id = (SELECT object_id FROM vods WHERE id = 31)");
        const moved = await storage.promoteToR2(31, { trigger: 'admin', reason: 'test: an old file, another revision on R2' });
        assert.strictEqual(moved.ok, false, JSON.stringify(moved)); assert.ok(buckets['r2-bucket'].get(key).body.equals(good)); assert.ok(!buckets['b2-bucket'].has(key));
        await readOnce(31, 'r2', good);
        // The same when no hash of the VOD is recorded: nobody knows the old file to be the newer one.
        await db.run('UPDATE media_objects SET content_hash = NULL WHERE id = (SELECT object_id FROM vods WHERE id = 31)');
        const unsaid = await storage.promoteToR2(31, { trigger: 'admin', reason: 'test: an old file, no recorded hash' });
        assert.strictEqual(unsaid.ok, false, JSON.stringify(unsaid)); assert.ok(buckets['r2-bucket'].get(key).body.equals(good)); assert.ok(!buckets['b2-bucket'].has(key));
        // The recording itself on the disk is a source as before.
        fs.writeFileSync(local, good);
        const ok = await storage.promoteToR2(31, { trigger: 'admin', reason: 'test: the recording on the disk' });
        assert.strictEqual(ok.ok, true, JSON.stringify(ok)); assert.ok(buckets['b2-bucket'].get(key).body.equals(good));
    });

    // changed-r2-etag-no-recorded-hash: no hash of the VOD is recorded, B2 is missing, and R2's ETag has moved on
    // since the audit read. The decision follows R2's current proof. An old file matching only the obsolete read is
    // not a source: the newer R2 recording (no native checksum) is neither written over nor is B2 rebuilt from it.
    // A file matching R2's current native SHA-256 is the recording and restores the missing B2 copy.
    await check('changed-r2-etag-no-recorded-hash', async () => {
        const diskFile = async (id, body) => {
            const file = (await db.get('SELECT file_path FROM vods WHERE id = ?', [id])).file_path;
            const local = storage.localPathForVod ? storage.localPathForVod({ file_path: file }) : file;
            fs.mkdirSync(path.dirname(local), { recursive: true }); fs.writeFileSync(local, body);
        };
        const obsoleteAudit = async (id, readBody) => {
            await readOnce(id, 'r2', readBody);
            await db.run("UPDATE media_locations SET provider_etag = '\"older\"' WHERE provider = 'r2' AND object_id = (SELECT object_id FROM vods WHERE id = ?)", [id]);
            await db.run('UPDATE media_objects SET content_hash = NULL WHERE id = (SELECT object_id FROM vods WHERE id = ?)', [id]);
            await db.run("UPDATE vods SET storage_provider = 'b2' WHERE id = ?", [id]);
        };
        const older = crypto.randomBytes(1900), newer = crypto.randomBytes(1900);
        const staleKey = await addVod(32, 'r2', 1900);
        buckets['r2-bucket'].set(staleKey, { body: newer, checksum: false });
        await obsoleteAudit(32, older);
        await diskFile(32, older);
        const stale = await storage.promoteToR2(32, { trigger: 'admin', reason: 'test: an old file, R2 moved on' });
        assert.strictEqual(stale.ok, false, JSON.stringify(stale));
        assert.ok(buckets['r2-bucket'].get(staleKey).body.equals(newer), 'the newer R2 recording is not written over');
        assert.ok(!buckets['b2-bucket'].has(staleKey), 'the old file goes nowhere');
        const good = crypto.randomBytes(1900), older2 = crypto.randomBytes(1900);
        const liveKey = await addVod(33, 'r2', 1900);
        buckets['r2-bucket'].set(liveKey, { body: good, checksum: true });
        await obsoleteAudit(33, older2);
        await diskFile(33, good);
        const live = await storage.promoteToR2(33, { trigger: 'admin', reason: 'test: the recording on disk, R2 moved on' });
        assert.strictEqual(live.ok, true, JSON.stringify(live));
        assert.ok(buckets['b2-bucket'].get(liveKey)?.body.equals(good), 'the missing B2 copy is restored from the recording');
        assert.ok(buckets['r2-bucket'].get(liveKey).body.equals(good), 'the R2 recording stays');
    });

    s3.close();
    globalThis.fetch = realFetch;
    assert.deepStrictEqual(failed, [], `failed: ${failed.join(', ')}`);
    console.log('vod-tier-legacy-copies: copies stored before receipts are promoted and demoted by size; receipts are recorded from then on');
})().catch((err) => { console.error(err); process.exitCode = 1; });
