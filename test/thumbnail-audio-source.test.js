'use strict';
// Real FFprobe, database and public/API routes with synthetic audio/video and an inert signer gate.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { execFileSync, spawnSync } = require('node:child_process');

async function main() {
    if (spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status !== 0 ||
        spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status !== 0) {
        assert.notEqual(process.env.C2PA_TEST_REQUIRED, '1', 'FFmpeg and FFprobe must be present in dedicated CI');
        console.log('thumbnail audio source: skipped (FFmpeg/FFprobe not found)');
        return;
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-thumb-audio-source-'));
    const dir = path.join(tmp, 'thumb');
    Object.assign(process.env, {
        THUMBNAILS_PATH: dir, VOD_PATH: tmp, CLIPS_PATH: tmp, FILES_PATH: tmp, OBJECTS_PATH: tmp,
        PASTES_PATH: tmp, PUBLIC_URL: 'http://media.invalid', MEDIA_INVARIANT_SCAN_HOURS: '0',
    });
    const audio = path.join(tmp, 'audio.webm');
    const video = path.join(tmp, 'video.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:a', 'libopus', audio]);
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=160x90:d=3', '-threads', '1', '-pix_fmt', 'yuv420p', video]);
    const image = await require('sharp')({ create: { width: 64, height: 36, channels: 3, background: '#3fa159' } }).jpeg().toBuffer();
    let gate;
    require('../server/c2pa/sign').signJpegFile = async (_file, opts = {}) => {
        if (opts.title && gate) {
            gate.reached.resolve();
            await gate.release.promise;
        }
        return { signed: false };
    };
    const db = require('../server/db/database');
    const job = require('../server/jobs/thumbnail');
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
    const auth = { Authorization: 'Bearer fixture-audio-source' };
    await db.upsertApp({ app_id: 'live', api_key: 'fixture-audio-source' });
    const insert = async (kind, file, parent = null) => Number((kind === 'vod' ?
        await db.run(`INSERT INTO vods (app_id,title,file_path,file_size,duration_seconds,visibility,is_public,health_status,audio_only)
            VALUES ('live','Synthetic audio',?,?,3,'public',1,'ok',FALSE) RETURNING id`, [file, fs.statSync(file).size]) :
        await db.run(`INSERT INTO clips (app_id,title,file_path,vod_id,start_time,end_time,duration_seconds,visibility,is_public,status,audio_only)
            VALUES ('live','Synthetic audio',?,?,0,3,3,'public',1,'ready',FALSE) RETURNING id`, [file, parent])).lastInsertRowid);
    const custom = async (kind, id) => {
        const r = await fetch(origin + '/api/v1/live/thumbnails/' + kind + '/' + id, { method: 'POST',
            headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ image: image.toString('base64') }) });
        assert.equal(r.status, 200);
        return (await r.json()).url;
    };
    const inspect = async (kind, id, url, expectedAudio) => {
        const r = await fetch(origin + '/api/v1/live/' + (kind === 'vod' ? 'vods/' : 'clips/') + id, { headers: auth });
        assert.equal(r.status, 200);
        const item = await r.json();
        assert.equal(item.audio_only, expectedAudio, 'API reflects current proof, independently of cover ordering');
        const stored = await db.get('SELECT audio_only,thumbnail_url FROM ' + (kind === 'vod' ? 'vods' : 'clips') + ' WHERE id=?', [id]);
        assert.equal(stored.audio_only, expectedAudio);
        assert.equal(stored.thumbnail_url, url);
        const r2 = await fetch(origin + url, { redirect: 'manual' });
        assert.equal(r2.status, 200);
        assert.deepEqual(Buffer.from(await r2.arrayBuffer()), image, 'the newer custom cover wins, byte for byte');
    };
    const errors = [];
    try {
        for (const [kind, sourceKind] of [['vod', 'direct'], ['clip', 'direct'], ['clip', 'virtual']]) {
            for (const order of ['probe-first', 'custom-first', 'source-replaced']) {
                const label = [kind, sourceKind, order].join('/');
                const source = path.join(tmp, label.replaceAll('/', '-') + '.webm');
                fs.copyFileSync(audio, source);
                const parent = sourceKind === 'virtual' ? await insert('vod', source) : null;
                const id = await insert(kind, parent == null ? source : null, parent);
                gate = { reached: Promise.withResolvers(), release: Promise.withResolvers() };
                const adding = job.spec.run({ app_id: 'live', params: { kind, id } }).then(result => ({ result }), error => ({ error }));
                try {
                    const timer = AbortSignal.timeout(9000);
                    await onceSignal(gate.reached.promise, timer, label);
                    if (order === 'probe-first') {
                        gate.release.resolve();
                        assert.equal((await adding).result?.audio_only, true);
                    }
                    const url = await custom(kind, id);
                    if (order === 'source-replaced') {
                        if (kind === 'vod') {
                            // Same pathname, genuinely replaced bytes: the row reference alone can't prove it.
                            fs.copyFileSync(video, source + '.new');
                            fs.renameSync(source + '.new', source);
                        } else {
                            // Materialized clip or replaced source VOD, edited through the normal row/projection boundary.
                            const editKind = parent == null ? 'clip' : 'vod';
                            const editId = parent ?? id;
                            await db.withObject(editKind, editId, () => db.run(`UPDATE ${editKind === 'vod' ? 'vods' : 'clips'} SET file_path=? WHERE id=?`, [video, editId]));
                        }
                    }
                    gate.release.resolve();
                    const result = await adding;
                    if (order === 'source-replaced') assert.equal(result.error?.code, 'storage_unavailable', 'the old probe is not completion for the new source');
                    else assert.equal(result.result?.audio_only, true);
                    await inspect(kind, id, url, order !== 'source-replaced');
                    console.log('PASS', label);
                } catch (err) {
                    errors.push(label);
                    console.error('FAIL', label, err);
                } finally {
                    gate.release.resolve();
                    await adding;
                    gate = null;
                }
            }
        }
        assert.deepEqual(errors, []);
    } finally {
        server.closeAllConnections();
        await new Promise(r => server.close(r));
        await db.close();
        await globalThis.__ovMediaTestDbClose?.();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}
async function onceSignal(promise, signal, label) {
    if (signal.aborted) throw new Error(label + ': audio signer not reached');
    let onAbort;
    try {
        return await Promise.race([promise, new Promise((_, reject) => {
            onAbort = () => reject(new Error(label + ': audio signer not reached'));
            signal.addEventListener('abort', onAbort, { once: true });
        })]);
    } finally {
        signal.removeEventListener('abort', onAbort);
    }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
