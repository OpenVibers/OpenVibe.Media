'use strict';
// Readiness levels (server/objects/readiness.js): metadata, bytes_verified and playable, computed from
// the object row and its copies' recorded checks, never assumed. An unverified copy (a B2 copy still
// `pending`, a missing or corrupt one, a checksum that contradicts the content hash) is not verified; a
// recording, a clip still being cut, a failed or deleted object and a non-playback kind are not
// playable. The same rule as SQL (the sitemap) agrees with compute(). The v1 VOD/clip JSON and the v2
// object JSON carry `readiness`; the public watch page offers a player only when it is playable and
// otherwise says why, while the bytes route keeps serving what is on disk (Live's DVR).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-readiness-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        OBJECTS_PATH: dir('objects'), THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'),
        MEDIA_PUBLIC_URL: 'https://media.test', OV_NETWORK_URL: 'https://openvibe.network',
    });
    for (const k of Object.keys(process.env)) if (/^MEDIA_(B2|R2)_/.test(k)) delete process.env[k];

    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const readiness = require('../server/objects/readiness');
    const verifyJob = require('../server/objects/verify-job');
    const express = require('express');

    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });
    await db.upsertApp({ app_id: 'games', api_key: 'games-key' });
    const raw = db.getDb();
    const vodFile = (n, bytes = 64) => { const p = path.join(process.env.VOD_PATH, n); fs.writeFileSync(p, Buffer.alloc(bytes, 1)); return p; };
    const clipFile = (n) => { const p = path.join(process.env.CLIPS_PATH, n); fs.writeFileSync(p, Buffer.alloc(32, 2)); return p; };
    const insVod = raw.prepare(`INSERT INTO vods (id, app_id, title, file_path, file_size, is_public, visibility, duration_seconds, is_recording, storage_provider, health_status) OVERRIDING SYSTEM VALUE
                                VALUES (?, ?, ?, ?, ?, 1, 'public', ?, ?, ?, ?) RETURNING id`);
    const insClip = raw.prepare(`INSERT INTO clips (id, app_id, vod_id, title, file_path, is_public, visibility, status, duration_seconds) OVERRIDING SYSTEM VALUE
                                 VALUES (?, 'games', 1, ?, ?, 1, 'public', ?, 5) RETURNING id`);

    await insVod.run(1, 'games', 'Local and finished', vodFile('vod-games-1.webm'), 64, 60, 0, 'local', 'ok');
    await insVod.run(2, 'games', 'Offloaded, never checked', '/old/vod-games-2.webm', 64, 60, 0, 'b2', 'ok');
    await insVod.run(3, 'games', 'Still recording', vodFile('vod-games-3.webm'), 0, 0, 1, 'local', 'unknown');
    await insVod.run(4, 'games', 'Broken', vodFile('vod-games-4.webm'), 64, 60, 0, 'local', 'corrupt');
    await insVod.run(5, 'games', 'File gone', '/nowhere/vod-games-5.webm', 64, 60, 0, 'local', 'ok');
    await insClip.run(11, 'Cut', clipFile('clip-11.webm'), 'ready');
    await insClip.run(12, 'Being cut', '', 'processing');
    await insClip.run(13, 'Cut failed', '', 'failed');
    for (const id of [1, 2, 3, 4, 5]) await model.sync('vod', id);
    for (const id of [11, 12, 13]) await model.sync('clip', id);
    const vod = async (id) => await db.get('SELECT * FROM vods WHERE id = ?', [id]);
    const clip = async (id) => await db.get('SELECT * FROM clips WHERE id = ?', [id]);
    const r = async (row) => await readiness.forRow(row);

    // ── compute(): from the object and its copies ──
    assert.deepStrictEqual(await readiness.forRow({ id: 99 }), { metadata: false, bytes_verified: false, playable: false, hash_verified: false, verified_copies: [], reason: 'no_object' });
    assert.deepStrictEqual(await r(await vod(1)), { metadata: true, bytes_verified: true, playable: true, hash_verified: false, verified_copies: ['local'], reason: null },
        'a finished VOD whose local file was checked is playable');
    assert.deepStrictEqual([(await r(await vod(2))).bytes_verified, (await r(await vod(2))).playable, (await r(await vod(2))).reason], [false, false, 'verification_pending'],
        'a B2 copy nobody has checked yet is not verified bytes');
    assert.deepStrictEqual([(await r(await vod(3))).playable, (await r(await vod(3))).reason], [false, 'recording'], 'a recording in progress is not complete');
    assert.strictEqual((await r(await vod(3))).bytes_verified, true, 'its bytes on disk are verified all the same');
    assert.deepStrictEqual([(await r(await vod(4))).playable, (await r(await vod(4))).reason], [false, 'failed']);
    assert.deepStrictEqual([(await r(await vod(5))).bytes_verified, (await r(await vod(5))).reason], [false, 'no_verified_copy'], 'a missing local file is no copy at all');
    assert.deepStrictEqual([(await r(await clip(11))).playable, (await r(await clip(12))).reason, (await r(await clip(13))).reason], [true, 'processing', 'failed']);
    console.log('✅ readiness: playable only for a finished vod/clip with a verified copy; the reason otherwise');

    // Hashes: a checksum that contradicts content_hash is not a verified copy; a matching one is hash-verified.
    const o1 = (await vod(1)).object_id;
    const loc1 = await db.get("SELECT * FROM media_locations WHERE object_id = ? AND provider = 'local'", [o1]);
    await raw.prepare('UPDATE media_objects SET content_hash = ? WHERE id = ?').run('a'.repeat(64), o1);
    await raw.prepare('UPDATE media_locations SET checksum = ? WHERE id = ?').run('b'.repeat(64), loc1.id);
    assert.deepStrictEqual([(await r(await vod(1))).bytes_verified, (await r(await vod(1))).playable, (await r(await vod(1))).reason], [false, false, 'no_verified_copy'], 'a copy whose sha256 disagrees is not verified');
    await raw.prepare('UPDATE media_locations SET checksum = ? WHERE id = ?').run('a'.repeat(64), loc1.id);
    assert.deepStrictEqual([(await r(await vod(1))).playable, (await r(await vod(1))).hash_verified], [true, true]);
    await raw.prepare("UPDATE media_locations SET state = 'corrupt' WHERE id = ?").run(loc1.id);
    assert.strictEqual((await r(await vod(1))).playable, false, 'a copy the verification found corrupt is not verified');
    // Back to the truth: the file's real sha256 on the object and its copy (what the object.hash job records).
    const realHash = require('crypto').createHash('sha256').update(fs.readFileSync(loc1.key)).digest('hex');
    await raw.prepare("UPDATE media_objects SET content_hash = ? WHERE id = ?").run(realHash, o1);
    await raw.prepare("UPDATE media_locations SET state = 'present', checksum = ? WHERE id = ?").run(realHash, loc1.id);

    // Deleted, and kinds that do not play.
    const fileId = await model.createObject({ app_id: 'games', kind: 'file', lifecycle_status: 'ready', visibility: 'public', size_bytes: 3 });
    const fp = model.objectFilePath(await model.getObject(fileId));
    fs.mkdirSync(path.dirname(fp), { recursive: true }); fs.writeFileSync(fp, 'abc');
    await model.upsertLocation(fileId, { provider: 'local', key: fp, state: 'present', size_bytes: 3, verified: true });
    assert.deepStrictEqual([(await readiness.compute(await model.getObject(fileId))).bytes_verified, (await readiness.compute(await model.getObject(fileId))).reason], [true, 'not_playback_kind']);
    const gone = await model.createObject({ app_id: 'games', kind: 'vod', lifecycle_status: 'deleted', visibility: 'public', size_bytes: 3 });
    assert.strictEqual((await readiness.compute(await model.getObject(gone))).reason, 'deleted');

    // The SQL form (sitemap) agrees with compute() on every object.
    for (const o of await db.all('SELECT * FROM media_objects')) {
        const sql = !!(await db.get(`SELECT ${readiness.playableSql('?')} AS p`, [o.id])).p;
        assert.strictEqual(sql, (await readiness.compute(o)).playable, `playableSql agrees for ${o.legacy_ref || o.id}`);
    }
    console.log('✅ readiness: hash contradictions, corrupt copies, deletion and non-playback kinds; playableSql() agrees');

    (async () => {
        // ── The scheduled verification is what makes an offloaded VOD playable ──
        const o2 = (await vod(2)).object_id;
        // A copy offloaded before upload receipts has no store SHA-256: a HEAD with the right size alone proves
        // nothing of its bytes, so it stays unverified …
        await verifyJob.runOnce({ batch: 50, head: async (provider) => (provider === 'b2' ? { size: 64 } : null), upload: async () => undefined });
        assert.deepStrictEqual([(await r(await vod(2))).bytes_verified, (await r(await vod(2))).playable], [false, false],
            'a size-only HEAD does not verify a legacy B2 copy');
        // … until the one-time audit has read it whole (within its reservation) and kept its revision.
        const legacyBytes = Buffer.alloc(64, 1);
        const reads = [];
        await verifyJob.runOnce({ batch: 50, upload: async () => undefined,
            head: async (provider) => (provider === 'b2' ? { size: 64, etag: '"legacy-2"' } : null),
            read: async (provider, key, opts) => { reads.push([provider, opts.maxBytes]); return { sha256: require('crypto').createHash('sha256').update(legacyBytes).digest('hex'), size: 64 }; } });
        assert.deepStrictEqual(reads, [['b2', 64]], 'one bounded read of the legacy copy');
        assert.deepStrictEqual([(await r(await vod(2))).bytes_verified, (await r(await vod(2))).playable, (await r(await vod(2))).verified_copies], [true, true, ['b2']],
            'a HEAD with the right size and the one-time read verify the B2 copy');
        await raw.prepare("UPDATE media_locations SET state = 'pending', verified_at = NULL WHERE object_id = ?").run(o2);
        console.log('✅ readiness: an offloaded VOD becomes playable once its copy is verified');

        // ── HTTP: v1 JSON, v2 JSON, watch pages ──
        const app = express();
        app.use(express.json());
        app.use('/api/v1/:app/vods', require('../server/vod/routes'));
        app.use('/api/v1/:app/clips', require('../server/vod/clips-routes'));
        app.use('/api/v2/:app/objects', require('../server/objects/routes'));
        app.use('/', require('../server/public/routes'));
        const server = await new Promise((res) => { const s = app.listen(0, '127.0.0.1', () => res(s)); });
        const get = (p, headers = {}) => new Promise((resolve, reject) => {
            http.get({ host: '127.0.0.1', port: server.address().port, path: p, headers }, (res) => {
                let body = ''; res.setEncoding('utf8'); res.on('data', c => { body += c; });
                res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body, json: () => JSON.parse(body) }));
            }).on('error', reject);
        });
        const key = { authorization: 'Bearer games-key' };
        const nav = { accept: 'text/html,*/*;q=0.8', 'sec-fetch-dest': 'document' };

        let res = await get('/api/v1/games/vods/1', key);
        assert.strictEqual(res.status, 200);
        assert.deepStrictEqual([res.json().status, res.json().readiness.playable], ['ready', true], 'GET /vods/:id carries readiness');
        res = await get('/api/v1/games/vods/2', key);
        assert.deepStrictEqual([res.json().status, res.json().readiness.playable, res.json().readiness.reason], ['ready', false, 'verification_pending'],
            'status stays as it was; readiness says the bytes are not verified');
        assert.ok(res.json().playback_url, 'existing fields are unchanged');
        res = await get('/api/v1/games/vods?include_recording=1', key);
        assert.ok(res.json().vods.every(v => v.readiness && typeof v.readiness.playable === 'boolean'), 'lists carry it too');
        res = await get('/api/v1/games/clips/12', key);
        assert.deepStrictEqual([res.json().status, res.json().readiness.reason], ['processing', 'processing']);
        res = await get(`/api/v2/games/objects/${(await vod(1)).object_id}`, key);
        assert.deepStrictEqual(res.json().readiness, { metadata: true, bytes_verified: true, playable: true, hash_verified: true, verified_copies: ['local'], reason: null });
        res = await get('/api/v2/games/objects?kind=vod', key);
        const vod2 = await vod(2);
        assert.ok(res.json().objects.find(o => o.id === vod2.object_id).readiness.reason === 'verification_pending', 'the v2 list carries it');
        res = await get('/api/v1/games/vods/1', key);
        const rev1 = res.json().content_revision;
        assert.match(rev1, /^[0-9a-f]{64}$/, 'GET /vods/:id issues a content_revision (#692 contract)');
        res = await get('/api/v1/games/vods/1', key);
        assert.strictEqual(res.json().content_revision, rev1, 'the same canonical object keeps its revision across reads');
        const origHash = (await db.get('SELECT content_hash FROM media_objects WHERE id = ?', [(await vod(1)).object_id])).content_hash;
        await db.run('UPDATE media_objects SET content_hash = ? WHERE id = ?', ['f'.repeat(64), (await vod(1)).object_id]);
        res = await get('/api/v1/games/vods/1', key);
        assert.strictEqual(res.json().content_revision, null, 'a content_hash the served copy no longer proves (copy checksum unchanged) issues no revision');
        await db.run('UPDATE media_objects SET content_hash = ? WHERE id = ?', [origHash, (await vod(1)).object_id]);
        const oid1 = (await vod(1)).object_id;
        res = await get('/api/v1/games/vods?limit=5', key);
        assert.ok(res.json().vods.every((v) => v.content_revision === undefined), 'list reads carry no content_revision (detail-only issuance)');
        const origLoc = await db.get('SELECT canonical_provider, canonical_key FROM media_objects WHERE id = ?', [oid1]);
        await db.run("UPDATE media_objects SET canonical_provider = 'b2', canonical_key = 'moved/copy.mp4' WHERE id = ?", [oid1]);
        await db.run("UPDATE media_locations SET provider = 'b2', key = 'moved/copy.mp4' WHERE object_id = ? AND provider = 'local'", [oid1]);
        // A completed move takes the local file with it: serving no longer picks from disk.
        const vod1Path = (await db.get('SELECT file_path FROM vods WHERE id = 1')).file_path;
        fs.unlinkSync(vod1Path);
        res = await get('/api/v1/games/vods/1', key);
        assert.strictEqual(res.json().content_revision, rev1, 'identical bytes moving to another copy keep the revision');
        fs.writeFileSync(vod1Path, Buffer.alloc(64, 1));
        await db.run('UPDATE media_objects SET content_hash = NULL WHERE id = ?', [oid1]);
        res = await get('/api/v1/games/vods/1', key);
        assert.strictEqual(res.json().content_revision, null, 'a hashless object issues no revision: unverified bytes prove nothing');
        await db.run('UPDATE media_objects SET content_hash = ?, canonical_provider = ?, canonical_key = ? WHERE id = ?', [origHash, origLoc.canonical_provider, origLoc.canonical_key, oid1]);
        await db.run("UPDATE media_locations SET provider = 'local', key = ? WHERE object_id = ? AND provider = 'b2'", [origLoc.canonical_key, oid1]);
        // A same-key, <secret:8> replacement recorded with a new checksum but no new hash yet:
        // project() invalidates the carried hash, and no revision is issued until re-verification.
        const curObj = await model.getObject(oid1);
        const curLocs = await model.listLocations(oid1);
        const newHash = 'e'.repeat(64);
        const replacedLocs = curLocs.map(l => ({ provider: l.provider, bucket: l.bucket, key: l.key, state: l.state, size_bytes: l.size_bytes, verified: l.state === 'present', checksum: l.provider === curObj.canonical_provider ? newHash : l.checksum }));
        const projBase = { legacy_ref: curObj.legacy_ref, existingId: oid1, app_id: curObj.app_id, kind: curObj.kind, owner_app: curObj.owner_app, owner_user_id: curObj.owner_user_id, visibility: curObj.visibility, lifecycle_status: curObj.lifecycle_status, mime_type: curObj.mime_type, size_bytes: curObj.size_bytes, canonical: curObj.canonical_provider, metadata: {} };
        await model.project({ ...projBase, locations: replacedLocs });
        assert.strictEqual((await db.get('SELECT content_hash FROM media_objects WHERE id = ?', [oid1])).content_hash, null, 'a replaced served copy invalidates the carried hash');
        res = await get('/api/v1/games/vods/1', key);
        assert.strictEqual(res.json().content_revision, null, 'no revision until the replacement is verified');
        await model.project({ ...projBase, content_hash: newHash, locations: replacedLocs });
        res = await get('/api/v1/games/vods/1', key);
        assert.match(res.json().content_revision, /^[0-9a-f]{64}$/, 'the verified replacement issues a revision');
        assert.notStrictEqual(res.json().content_revision, rev1, 'the replacement bytes carry a new revision, not the old one');
        const revReplaced = res.json().content_revision;
        // Both copies (13:40): proof must come from the served copy itself. A second, verified
        // b2 copy with a DIFFERENT checksum becomes canonical: the local copy still matches
        // content_hash, but the bytes actually served are unverified, so nothing is issued.
        await model.upsertLocation(oid1, { provider: 'b2', bucket: 'bucket', key: 'vod1-copy.mp4', state: 'present', size_bytes: curObj.size_bytes, checksum: 'f'.repeat(64), verified: true });
        await db.run("UPDATE media_objects SET canonical_provider = 'b2', canonical_key = 'vod1-copy.mp4' WHERE id = ?", [oid1]);
        res = await get('/api/v1/games/vods/1', key);
        assert.strictEqual(res.json().content_revision, null, 'a matching checksum on the other copy proves nothing for the served copy');
        await model.upsertLocation(oid1, { provider: 'b2', bucket: 'bucket', key: 'vod1-copy.mp4', state: 'present', size_bytes: curObj.size_bytes, checksum: newHash, verified: true });
        res = await get('/api/v1/games/vods/1', key);
        assert.strictEqual(res.json().content_revision, revReplaced, 'the served copy with its own matching verified checksum issues the revision');
        // All eligible copies must agree (13:50): canonical (local) matches, but a second
        // present+verified copy with a different checksum withholds the revision -- readers
        // may be served from that fallback copy.
        await db.run("UPDATE media_objects SET canonical_provider = 'local', canonical_key = ? WHERE id = ?", [origLoc.canonical_key, oid1]);
        await model.upsertLocation(oid1, { provider: 'b2', bucket: 'bucket', key: 'vod1-copy.mp4', state: 'present', size_bytes: curObj.size_bytes, checksum: 'f'.repeat(64), verified: true });
        res = await get('/api/v1/games/vods/1', key);
        assert.strictEqual(res.json().content_revision, null, 'eligible copies that disagree withhold the revision');
        await model.upsertLocation(oid1, { provider: 'b2', bucket: 'bucket', key: 'vod1-copy.mp4', state: 'present', size_bytes: curObj.size_bytes, checksum: newHash, verified: true });
        res = await get('/api/v1/games/vods/1', key);
        assert.strictEqual(res.json().content_revision, revReplaced, 'all eligible copies agreeing issues the revision again');
        // A changed checksum at the same key invalidates the prior verification proof.
        const localLoc = (await model.listLocations(oid1)).find(l => l.provider === 'local');
        await model.upsertLocation(oid1, { provider: 'local', bucket: localLoc.bucket, key: origLoc.canonical_key, state: 'present', size_bytes: curObj.size_bytes, checksum: 'd'.repeat(64) });
        assert.strictEqual((await db.get("SELECT verified_at FROM media_locations WHERE object_id = ? AND provider = 'local'", [oid1])).verified_at, null, 'a same-key checksum change clears verified_at until re-verification');
        res = await get('/api/v1/games/vods/1', key);
        assert.strictEqual(res.json().content_revision, null, 'no revision from a copy whose proof was invalidated');
        // Serving picks the on-disk local copy whenever it exists (14:01): an UNVERIFIED
        // present local copy withholds the stamp even though the canonical b2 copy proves.
        await db.run("UPDATE media_locations SET checksum = ?, verified_at = NULL WHERE object_id = ? AND provider = 'local'", [newHash, oid1]);
        await db.run("UPDATE media_objects SET canonical_provider = 'b2', canonical_key = 'vod1-copy.mp4' WHERE id = ?", [oid1]);
        res = await get('/api/v1/games/vods/1', key);
        assert.strictEqual(res.json().content_revision, null, 'a present but unverified local copy can be the bytes served: no stamp');
        await db.run("UPDATE media_locations SET verified_at = '2026-01-01 00:00:00' WHERE object_id = ? AND provider = 'local'", [oid1]);
        res = await get('/api/v1/games/vods/1', key);
        assert.strictEqual(res.json().content_revision, revReplaced, 'every present copy verified against the hash issues again');
        // A same-key, same-size replacement (new mtime) invalidates the basis hash and
        // clears the local proof; the same mtime keeps both.
        const mdNow = JSON.parse((await db.get('SELECT metadata FROM media_objects WHERE id = ?', [oid1])).metadata || '{}');
        await db.run('UPDATE media_objects SET metadata = ? WHERE id = ?', [JSON.stringify({ ...mdNow, hash_basis: { key: origLoc.canonical_key, size: curObj.size_bytes, mtime_ms: 111 } }), oid1]);
        const mtimeLocs = (await model.listLocations(oid1)).map(l => ({ provider: l.provider, bucket: l.bucket, key: l.key, state: l.state, size_bytes: l.size_bytes, checksum: l.checksum, verified: l.state === 'present', mtime_ms: l.provider === 'local' ? 222 : undefined }));
        await model.project({ ...projBase, canonical: 'local', locations: mtimeLocs });
        assert.strictEqual((await db.get('SELECT content_hash FROM media_objects WHERE id = ?', [oid1])).content_hash, null, 'a replaced local file (new mtime) invalidates the basis hash');
        const locAfter = await db.get("SELECT verified_at, checksum FROM media_locations WHERE object_id = ? AND provider = 'local'", [oid1]);
        assert.strictEqual(locAfter.verified_at, null, 'the stale local proof is cleared, not refreshed by stat');
        assert.strictEqual(locAfter.checksum, null, 'the stale local checksum is cleared with it');
        // Read-time basis + selectable-candidate proof (14:06). Restore a proven pair first.
        await db.run('UPDATE media_objects SET content_hash = ? WHERE id = ?', [newHash, oid1]);
        await model.upsertLocation(oid1, { provider: 'local', bucket: localLoc.bucket, key: origLoc.canonical_key, state: 'present', size_bytes: curObj.size_bytes, checksum: newHash, verified: true });
        const setBasis = async (basis) => {
            const md = JSON.parse((await db.get('SELECT metadata FROM media_objects WHERE id = ?', [oid1])).metadata || '{}');
            if (basis) md.hash_basis = basis; else delete md.hash_basis;
            await db.run('UPDATE media_objects SET metadata = ? WHERE id = ?', [JSON.stringify(md), oid1]);
        };
        await setBasis({ key: origLoc.canonical_key, size: curObj.size_bytes });
        res = await get('/api/v1/games/vods/1', key);
        assert.strictEqual(res.json().content_revision, null, 'a legacy basis (path/size only, no mtime) withholds at read time');
        await setBasis(null);
        res = await get('/api/v1/games/vods/1', key);
        assert.strictEqual(res.json().content_revision, revReplaced, 'without a basis the proven copies issue again');
        await db.run("UPDATE media_objects SET canonical_provider = 'b2', canonical_key = 'vod1-copy.mp4' WHERE id = ?", [oid1]);
        await db.run("UPDATE media_locations SET state = 'pending' WHERE object_id = ? AND provider = 'b2'", [oid1]);
        res = await get('/api/v1/games/vods/1', key);
        assert.strictEqual(res.json().content_revision, null, 'a pending canonical remote can be presigned and served: no stamp');
        await db.run("UPDATE media_locations SET state = 'present' WHERE object_id = ? AND provider = 'b2'", [oid1]);
        res = await get('/api/v1/games/vods/1', key);
        assert.strictEqual(res.json().content_revision, revReplaced, 'the canonical copy present and proven issues again');
        // A basis whose file changed since the hash was taken withholds at read time.
        const tmpFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ov-basis-')), 'vod.mp4');
        fs.writeFileSync(tmpFile, 'basis-bytes');
        const tmpStat = fs.statSync(tmpFile);
        await setBasis({ key: tmpFile, size: tmpStat.size, mtime_ms: tmpStat.mtimeMs });
        res = await get('/api/v1/games/vods/1', key);
        assert.strictEqual(res.json().content_revision, revReplaced, 'a basis matching the current file issues');
        const later = new Date(tmpStat.mtimeMs + 5000);
        fs.utimesSync(tmpFile, later, later);
        res = await get('/api/v1/games/vods/1', key);
        assert.strictEqual(res.json().content_revision, null, 'the basis file changed after hashing: withhold until re-verified');
        fs.unlinkSync(tmpFile);
        // The row's legacy copy (14:20): verified canonical, but the resolver can
        // synthesize the row's storage copy as present with no proving location.
        await setBasis(null);
        await db.run("UPDATE vods SET storage_provider = 'r2', storage_key = 'legacy/vod1.mp4' WHERE id = 1");
        res = await get('/api/v1/games/vods/1', key);
        assert.strictEqual(res.json().content_revision, null, 'an unproven legacy row copy can be selected: no stamp');
        await model.upsertLocation(oid1, { provider: 'r2', bucket: 'bucket', key: 'legacy/vod1.mp4', state: 'present', size_bytes: curObj.size_bytes, checksum: newHash, verified: true });
        res = await get('/api/v1/games/vods/1', key);
        assert.strictEqual(res.json().content_revision, revReplaced, 'the legacy copy proven issues again');
        await db.run("UPDATE vods SET storage_provider = NULL, storage_key = NULL WHERE id = 1");
        console.log('✅ v1 VOD/clip JSON and v2 object JSON carry readiness (existing fields unchanged)');

        const hasPlayer = (html) => /<video[\s>]/.test(html);
        res = await get('/v/1', nav);
        assert.ok(hasPlayer(res.body) && res.body.includes('<meta property="og:video"'), 'a playable VOD gets its player');
        // The network's player (openvibe-shared player.js/css): the video is marked and both files load.
        assert.ok(res.body.includes('<video data-ov-player controls playsinline'), 'the video takes the network player');
        assert.ok(/<link rel="stylesheet" href="\/shared\/player\.css\?v=[0-9a-f]+">/.test(res.body) && /<script src="\/shared\/player\.js\?v=[0-9a-f]+" defer><\/script>/.test(res.body));
        res = await get('/v/2', nav);
        assert.strictEqual(res.status, 200);
        assert.ok(!hasPlayer(res.body), 'no player for bytes nobody verified');
        assert.ok(res.body.includes('Still processing') && res.body.includes('data-readiness="verification_pending"'));
        assert.ok(!res.body.includes('/shared/player.js'), 'no player files where nothing plays');
        assert.ok(res.body.includes('content="noindex, follow"') && !res.body.includes('og:video') && !res.body.includes('application/ld+json') && !res.body.includes(' download>'),
            'no index, no video metadata, no structured data, no download');
        res = await get('/v/3', nav);
        assert.ok(!hasPlayer(res.body) && res.body.includes('Still being recorded'));
        res = await get('/v/3?raw=1', {});
        assert.strictEqual(res.status, 200, 'the bytes of a recording still serve (Live\'s DVR reads them)');
        res = await get('/v/4', nav);
        assert.ok(!hasPlayer(res.body) && res.body.includes('could not be processed'));
        res = await get('/v/5', nav);
        assert.ok(!hasPlayer(res.body) && res.body.includes('No verified copy'));
        res = await get('/c/11', nav);
        assert.ok(hasPlayer(res.body), 'a cut clip plays');
        res = await get('/c/12', nav);
        assert.deepStrictEqual([res.status, hasPlayer(res.body), res.body.includes('still being cut')], [200, false, true], 'a clip being cut says so');
        res = await get('/c/12', { accept: 'video/webm,*/*;q=0.5', 'sec-fetch-dest': 'video' });
        assert.deepStrictEqual([res.status, res.json().error], [404, 'Not found'], 'its bytes are still a plain 404');
        res = await get('/c/13', nav);
        assert.ok(!hasPlayer(res.body) && res.body.includes('could not be cut'));
        console.log('✅ watch pages offer a player only when playable, and say why otherwise; the bytes route is unchanged');

        server.close();
        await db.close();
        fs.rmSync(tmp, { recursive: true, force: true });
        console.log('readiness: all checks passed');
        process.exit(0);
    })().catch((err) => { console.error(err); process.exit(1); });
})().catch((err) => { console.error(err); process.exit(1); });
