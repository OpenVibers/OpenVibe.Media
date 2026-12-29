'use strict';
// (1) An audio-only proof is bound to the stored revision FFprobe read: a same-key storage repair that replaces the
//     bytes and the ETag with video, before or after the thumbnail job commits, leaves neither the VOD nor its clip
//     audio-only, and the newer custom cover stays the picture in both orders.
// (2) A cover POST whose transaction fails after the file was linked leaves no file behind, the row's committed picture
//     stays, a commit whose acknowledgement was lost keeps its winner, and the gallery lists only committed revisions.
// (3) replacement-success-status-unavailable-or-partial: the repaired bytes land but the database is unavailable, or
//     partly so, for the fact's update after them: no row keeps an audio-only proof of the replaced bytes, the mark
//     is retried durably, a proof of the new revision wins, and no bytes move while the fact cannot be set aside.
// Real FFprobe/FFmpeg, PGlite, routes and health repair; the stored copy is a local HTTP server with an ETag per revision.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');
const { execFileSync, spawnSync } = require('node:child_process');

async function main() {
    if (spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status !== 0 ||
        spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status !== 0) {
        assert.notEqual(process.env.C2PA_TEST_REQUIRED, '1', 'FFmpeg and FFprobe must be present in dedicated CI');
        console.log('thumbnail commit proof: skipped (FFmpeg/FFprobe not found)');
        return;
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-thumb-commit-proof-'));
    const thumbDir = path.join(tmp, 'thumb');
    const vodDir = path.join(tmp, 'vods');
    fs.mkdirSync(vodDir, { recursive: true });
    Object.assign(process.env, {
        THUMBNAILS_PATH: thumbDir, VOD_PATH: vodDir, CLIPS_PATH: tmp, FILES_PATH: tmp, OBJECTS_PATH: tmp,
        PASTES_PATH: tmp, PUBLIC_URL: 'http://media.invalid', MEDIA_INVARIANT_SCAN_HOURS: '0',
    });
    const audio = path.join(tmp, 'audio.mp4');
    const video = path.join(tmp, 'video.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:a', 'aac', audio]);
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=160x90:d=3', '-threads', '1', '-pix_fmt', 'yuv420p', video]);
    const cover = await require('sharp')({ create: { width: 64, height: 36, channels: 3, background: '#3fa159' } }).jpeg().toBuffer();

    // The stored copy: one object per key, its ETag changing with every upload (as S3/B2/R2 do).
    const stored = new Map();
    let etags = 0;
    const put = (key, bytes) => stored.set(key, { bytes, etag: `"rev-${++etags}"` });
    const remote = http.createServer((req, res) => {
        const obj = stored.get(decodeURIComponent(req.url.slice(1)));
        if (!obj) { res.writeHead(404); return res.end(); }
        const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
        if (range) {
            const start = Number(range[1]);
            const end = range[2] ? Math.min(Number(range[2]), obj.bytes.length - 1) : obj.bytes.length - 1;
            res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${obj.bytes.length}`, 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', ETag: obj.etag });
            return res.end(req.method === 'HEAD' ? undefined : obj.bytes.subarray(start, end + 1));
        }
        res.writeHead(200, { 'Content-Length': obj.bytes.length, 'Accept-Ranges': 'bytes', ETag: obj.etag });
        res.end(req.method === 'HEAD' ? undefined : obj.bytes);
    });
    remote.listen(0, '127.0.0.1');
    await once(remote, 'listening');
    const remoteOrigin = 'http://127.0.0.1:' + remote.address().port;
    const storage = require('../server/vod/vod-storage');
    Object.assign(storage, {
        providerConfigured: (p) => p === 'r2',
        resolveMediaSource: async (v) => (v.storage_provider === 'r2' && stored.has(v.storage_key)
            ? { kind: 'url', value: `${remoteOrigin}/${encodeURIComponent(v.storage_key)}`, provider: 'r2', key: v.storage_key } : null),
        headObject: async (_p, key) => { const o = stored.get(key); return o ? { size: o.bytes.length, etag: o.etag } : null; },
        uploadFile: async (_p, key, file) => { put(key, fs.readFileSync(file)); },
    });

    let gate = null;
    require('../server/c2pa/sign').signJpegFile = async (_file, opts = {}) => {
        if (opts.title && gate) {
            const g = gate;
            gate = null;
            g.reached.resolve();
            await g.release.promise;
        }
        return { signed: false };
    };

    const db = require('../server/db/database');
    const job = require('../server/jobs/thumbnail');
    const health = require('../server/vod/health-job');
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/thumbnails', require('../server/thumbnails/routes'));
    app.use('/api/v1/:app/vods', require('../server/vod/routes'));
    app.use('/api/v1/:app/clips', require('../server/vod/clips-routes'));
    app.use(require('../server/public/routes'));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    const auth = { Authorization: 'Bearer fixture-commit-proof' };
    await db.upsertApp({ app_id: 'live', api_key: 'fixture-commit-proof' });

    let seq = 0;
    const insertRemoteVod = async () => {
        const key = `vods/fixture-${++seq}.mp4`;
        put(key, fs.readFileSync(audio));
        return Number((await db.run(`INSERT INTO vods (app_id,title,file_path,file_size,duration_seconds,visibility,is_public,health_status,audio_only,storage_provider,storage_key)
            VALUES ('live','Synthetic audio',?,?,3,'public',1,'ok',FALSE,'r2',?) RETURNING id`, [path.join(vodDir, `fixture-${seq}.mp4`), 500000, key])).lastInsertRowid);
    };
    const insertVirtualClip = async (vodId) => Number((await db.run(`INSERT INTO clips (app_id,title,file_path,vod_id,start_time,end_time,duration_seconds,visibility,is_public,status,audio_only)
        VALUES ('live','Synthetic audio',NULL,?,0,3,3,'public',1,'ready',FALSE) RETURNING id`, [vodId])).lastInsertRowid);
    const postCover = async (kind, id) => fetch(`${origin}/api/v1/live/thumbnails/${kind}/${id}`, { method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ image: cover.toString('base64') }) });
    const custom = async (kind, id) => {
        const r = await postCover(kind, id);
        assert.equal(r.status, 200);
        return (await r.json()).url;
    };
    const reported = async (kind, id) => {
        const r = await fetch(`${origin}/api/v1/live/${kind === 'vod' ? 'vods' : 'clips'}/${id}`, { headers: auth });
        assert.equal(r.status, 200);
        return (await r.json()).audio_only;
    };
    // The repair the health job runs on a fragmented recording: the remuxed file here, put back over the same key.
    const repair = async (vodId) => {
        const vod = await db.get('SELECT * FROM vods WHERE id = ?', [vodId]);
        fs.copyFileSync(video, storage.localPathForVod(vod));
        const before = stored.get(vod.storage_key).etag;
        assert.equal(await health._publishRepaired(vodId, { offload: false }), 'published');
        assert.notEqual(stored.get(vod.storage_key).etag, before, 'the same key now holds another revision');
    };
    let galleryClock = 0;
    const gallery = async () => {
        const now = Date.now;
        galleryClock += 61_000;
        const shift = galleryClock;
        Date.now = () => now() + shift;   // past the gallery's one-minute listing cache
        try {
            const r = await fetch(origin + '/?tab=thumbnails');
            assert.equal(r.status, 200);
            return await r.text();
        } finally { Date.now = now; }
    };

    const errors = [];
    try {
        // ── (1) same-key storage repair, before and after the audio-only commit ──
        for (const kind of ['vod', 'clip']) {
            for (const order of ['repair-before-commit', 'repair-after-commit']) {
                const label = `${kind}/${order}`;
                const vodId = await insertRemoteVod();
                const id = kind === 'vod' ? vodId : await insertVirtualClip(vodId);
                gate = { reached: Promise.withResolvers(), release: Promise.withResolvers() };
                const g = gate;
                const running = job.spec.run({ app_id: 'live', params: { kind, id } }).then(result => ({ result }), error => ({ error }));
                try {
                    await Promise.race([g.reached.promise, running.then(r => { throw new Error(`${label}: the job ended before its audio card (${JSON.stringify(r.result || r.error?.code)})`); })]);
                    const url = await custom(kind, id);   // the newer cover, while the older audio card signs
                    if (order === 'repair-before-commit') {
                        await repair(vodId);
                        g.release.resolve();
                        const r = await running;
                        assert.equal(r.error?.code, 'storage_unavailable', `${label}: an audio proof of the replaced revision is not completion`);
                    } else {
                        g.release.resolve();
                        const r = await running;
                        assert.equal(r.result?.audio_only, true, `${label}: ${r.error?.message}`);
                        assert.equal(await reported(kind, id), true, `${label}: proved on the revision it read`);
                        await repair(vodId);
                    }
                    assert.equal(await reported(kind, id), false, `${label}: the ${kind} is not audio-only once its bytes are video`);
                    assert.equal(await reported('vod', vodId), false, `${label}: the VOD is not audio-only once its bytes are video`);
                    const row = await db.get(`SELECT thumbnail_url FROM ${kind === 'vod' ? 'vods' : 'clips'} WHERE id = ?`, [id]);
                    assert.equal(row.thumbnail_url, url, `${label}: the newer cover stays the picture`);
                    const img = await fetch(origin + url, { redirect: 'manual' });
                    assert.equal(img.status, 200);
                    assert.deepEqual(Buffer.from(await img.arrayBuffer()), cover);
                    console.log('PASS', label);
                } catch (err) {
                    errors.push(label);
                    console.error('FAIL', label, err);
                } finally {
                    g.release.resolve();
                    await running;
                    gate = null;
                }
            }
        }
        // An audio-only recording repaired into audio-only bytes keeps its proof.
        {
            const vodId = await insertRemoteVod();
            const r = await job.spec.run({ app_id: 'live', params: { kind: 'vod', id: vodId } });
            assert.equal(r.audio_only, true);
            const vod = await db.get('SELECT * FROM vods WHERE id = ?', [vodId]);
            fs.copyFileSync(audio, storage.localPathForVod(vod));
            fs.appendFileSync(storage.localPathForVod(vod), Buffer.alloc(16));
            assert.equal(await health._publishRepaired(vodId, { offload: false }), 'published');
            assert.equal(await reported('vod', vodId), true, 'still-audio bytes stay audio-only');
            console.log('PASS vod/repair-still-audio');
        }

        // ── replacement-success-status-unavailable-or-partial ──
        // The bytes are replaced, then the database is unavailable (every write) or partly so (the clip writes) for the
        // fact's update. Neither the VOD nor its clip may go on saying audio-only about video bytes; the mark that
        // stays is retried by the next pass; the newer cover stays the picture; a proof of the new revision then wins.
        const dbWithObject = db.withObject;
        const realUpload = storage.uploadFile;
        for (const mode of ['unavailable', 'partial']) {
            const label = `replacement-success-status-${mode}`;
            try {
                const vodId = await insertRemoteVod();
                const clipId = await insertVirtualClip(vodId);
                assert.equal((await job.spec.run({ app_id: 'live', params: { kind: 'vod', id: vodId } })).audio_only, true);
                assert.equal((await job.spec.run({ app_id: 'live', params: { kind: 'clip', id: clipId } })).audio_only, true);
                const url = await custom('vod', vodId);   // the winner: a newer cover
                const vod = await db.get('SELECT * FROM vods WHERE id = ?', [vodId]);
                fs.copyFileSync(video, storage.localPathForVod(vod));
                const before = stored.get(vod.storage_key).etag;
                storage.uploadFile = async (...args) => {
                    await realUpload(...args);   // the replacement bytes land; the status update after them fails
                    db.withObject = async (kind, ...rest) => {
                        if (mode === 'unavailable' || kind === 'clip') throw new Error(`fixture: database ${mode}`);
                        return dbWithObject(kind, ...rest);
                    };
                };
                try {
                    assert.equal(await health._publishRepaired(vodId, { offload: false }), 'published');
                } finally { db.withObject = dbWithObject; storage.uploadFile = realUpload; }
                assert.notEqual(stored.get(vod.storage_key).etag, before, `${label}: the replacement bytes landed`);
                assert.equal(await reported('vod', vodId), false, `${label}: the VOD is not audio-only once its bytes are video`);
                assert.equal(await reported('clip', clipId), false, `${label}: the clip is not audio-only once its bytes are video`);
                const mark = () => db.get('SELECT bytes_replacing_since AS m FROM vods WHERE id = ?', [vodId]).then((r) => r.m);
                if (mode === 'unavailable') {
                    assert.ok(await mark(), `${label}: the replacement mark stays for a durable retry`);
                    // While it stands, no audio proof commits (here of the replaced bytes, put back as audio).
                    put(vod.storage_key, fs.readFileSync(audio));
                    const refused = await job.spec.run({ app_id: 'live', params: { kind: 'clip', id: clipId } }).then(() => null, (e) => e);
                    assert.equal(refused?.code, 'storage_unavailable', `${label}: a proof is refused while the bytes are being replaced`);
                    assert.equal(await reported('clip', clipId), false);
                    assert.ok(await health._settleByteReplacements() >= 1, `${label}: the next pass clears the mark`);
                } else {
                    put(vod.storage_key, fs.readFileSync(audio));
                }
                assert.equal(await mark(), null, `${label}: no mark is left`);
                assert.equal(await reported('vod', vodId), false, `${label}: the fact stays unknown until proved again`);
                // A proof of the revision the key now holds wins, and the retry pass does not undo it.
                assert.equal((await job.spec.run({ app_id: 'live', params: { kind: 'clip', id: clipId } })).audio_only, true, `${label}: the current revision is proved`);
                await health._settleByteReplacements();
                assert.equal(await reported('clip', clipId), true, `${label}: the winner's proof stays`);
                assert.equal((await db.get('SELECT thumbnail_url FROM vods WHERE id = ?', [vodId])).thumbnail_url, url, `${label}: the newer cover stays the picture`);
                console.log('PASS', label);
            } catch (err) {
                errors.push(label);
                console.error('FAIL', label, err);
            } finally { db.withObject = dbWithObject; storage.uploadFile = realUpload; }
        }

        // The fact cannot be set aside before the replacement: the bytes are not replaced and the proof stays true.
        {
            const vodId = await insertRemoteVod();
            assert.equal((await job.spec.run({ app_id: 'live', params: { kind: 'vod', id: vodId } })).audio_only, true);
            const vod = await db.get('SELECT * FROM vods WHERE id = ?', [vodId]);
            fs.copyFileSync(video, storage.localPathForVod(vod));
            const before = stored.get(vod.storage_key).etag;
            db.withObject = async () => { throw new Error('fixture: database unavailable'); };
            try {
                assert.equal(await health._publishRepaired(vodId, { offload: false }), 'failed');
            } finally { db.withObject = dbWithObject; }
            assert.equal(stored.get(vod.storage_key).etag, before, 'the stored bytes are left as they were');
            assert.equal(await reported('vod', vodId), true, 'their proof still holds');
            console.log('PASS replacement-refused-when-status-unavailable');
        }

        // ── (2) a cover POST whose transaction fails after the link ──
        const vodId = await insertRemoteVod();
        const committed = await custom('vod', vodId);
        const committedName = path.basename(committed);
        const prefixFiles = () => fs.readdirSync(thumbDir).filter(n => n.startsWith(`vod-${vodId}-`)).sort();
        const realWithObject = db.withObject;
        try {
            // Rolled back: the projection fails inside the transaction, after the file was linked.
            db.withObject = async (kind, ids, write) => {
                db.withObject = realWithObject;
                return realWithObject(kind, ids, async () => { await write(); throw new Error('fixture: projection failed'); });
            };
            const rolledBack = await postCover('vod', vodId);
            assert.equal(rolledBack.status, 500);
            assert.equal((await db.get('SELECT thumbnail_url FROM vods WHERE id = ?', [vodId])).thumbnail_url, committed, 'the committed cover stays');
            assert.deepEqual(prefixFiles(), [committedName], 'the rolled-back cover left no file');
            let html = await gallery();
            assert.ok(html.includes(committedName), 'the committed cover is listed');
            for (const n of html.match(new RegExp(`vod-${vodId}-[0-9a-f-]+\\.jpg`, 'g')) || []) assert.equal(n, committedName, `the gallery lists only the committed revision, not ${n}`);
            console.log('PASS cover/rolled-back');

            // A file under the item's prefix that no row names (a write that never committed) is not listed.
            const stray = `vod-${vodId}-99999999999999.jpg`;
            fs.writeFileSync(path.join(thumbDir, stray), cover);
            html = await gallery();
            assert.ok(!html.includes(stray), 'an uncommitted revision is not listed');
            assert.ok(html.includes(committedName));
            fs.unlinkSync(path.join(thumbDir, stray));
            console.log('PASS gallery/committed-only');

            // Committed, acknowledgement lost: the winner the row names stays on disk and is served.
            db.withObject = async (...args) => {
                db.withObject = realWithObject;
                await realWithObject(...args);
                throw new Error('fixture: commit acknowledgement lost');
            };
            const uncertain = await postCover('vod', vodId);
            assert.equal(uncertain.status, 500);
            const winner = (await db.get('SELECT thumbnail_url FROM vods WHERE id = ?', [vodId])).thumbnail_url;
            assert.notEqual(winner, committed);
            assert.ok(fs.existsSync(path.join(thumbDir, path.basename(winner))), 'the committed winner keeps its file');
            const img = await fetch(origin + winner, { redirect: 'manual' });
            assert.equal(img.status, 200);
            assert.deepEqual(Buffer.from(await img.arrayBuffer()), cover);
            assert.ok((await gallery()).includes(path.basename(winner)), 'the committed winner is listed');
            console.log('PASS cover/acknowledgement-lost');
        } catch (err) {
            errors.push('cover');
            console.error('FAIL cover', err);
        } finally { db.withObject = realWithObject; }
        assert.deepEqual(errors, []);
    } finally {
        server.closeAllConnections();
        await new Promise(r => server.close(r));
        remote.closeAllConnections();
        await new Promise(r => remote.close(r));
        await db.close();
        await globalThis.__ovMediaTestDbClose?.();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
