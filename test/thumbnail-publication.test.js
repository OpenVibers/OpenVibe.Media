'use strict';
// Exercise caller ordering and immutable publication without replacing FFmpeg, Sharp, the HTTP routes or DB.
// The signer is an inert completion gate, not a substitute for the dedicated C2PA integration suite.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { execFileSync, spawnSync } = require('node:child_process');

const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
};

async function main() {
    if (spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status !== 0) {
        assert.notEqual(process.env.C2PA_TEST_REQUIRED, '1', 'FFmpeg must be present in dedicated CI');
        console.log('thumbnail publication: skipped (ffmpeg not found)');
        return;
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-thumb-publication-'));
    const thumbDir = path.join(tmp, 'thumbnails');
    Object.assign(process.env, {
        THUMBNAILS_PATH: thumbDir, VOD_PATH: tmp, CLIPS_PATH: tmp, PUBLIC_URL: 'http://media.invalid',
        FILES_PATH: tmp, OBJECTS_PATH: tmp, PASTES_PATH: tmp, MEDIA_INVARIANT_SCAN_HOURS: '0',
    });
    const video = path.join(tmp, 'red.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=160x90:d=3', '-threads', '1', '-pix_fmt', 'yuv420p', video]);
    const image = await require('sharp')({ create: { width: 32, height: 18, channels: 3, background: '#4a9d50' } }).jpeg().toBuffer();
    const gates = new Map();
    const newGate = (key, marker) => {
        const gate = { reached: deferred(), release: deferred(), marker };
        gates.set(key, gate);
        return gate;
    };
    require('../server/c2pa/sign').signJpegFile = async (file, opts = {}) => {
        const key = opts.action ? 'video' : opts.title ? 'audio' : 'custom';
        const gate = gates.get(key);
        if (!gate) return { signed: false };
        gates.delete(key);
        gate.reached.resolve(file);
        if (!await gate.release.promise) return { signed: false };
        fs.appendFileSync(file, gate.marker);
        return { signed: true };
    };

    const db = require('../server/db/database');
    const thumbs = require('../server/thumbnails/thumbnail-service');
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/thumbnails', require('../server/thumbnails/routes'));
    app.use(require('../server/public/routes'));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    await db.upsertApp({ app_id: 'live', api_key: 'fixture-thumbnail-publication' });

    const ins = async (kind, label) => {
        const result = kind === 'vod'
            ? await db.run(`INSERT INTO vods (app_id, title, file_path, file_size, duration_seconds, visibility, is_public, health_status)
                             VALUES ('live', ?, ?, ?, 3, 'public', 1, 'ok') RETURNING id`, [label, video, fs.statSync(video).size])
            : await db.run(`INSERT INTO clips (app_id, title, file_path, start_time, end_time, duration_seconds, visibility, is_public, status)
                             VALUES ('live', ?, ?, 0, 3, 3, 'public', 1, 'ready') RETURNING id`, [label, video]);
        return Number(result.lastInsertRowid);
    };
    const current = (kind, id) => db.get('SELECT thumbnail_url, audio_only FROM ' + (kind === 'vod' ? 'vods' : 'clips') + ' WHERE id = ?', [id]);
    const filesFor = (kind, id) => fs.readdirSync(thumbDir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.startsWith(kind + '-' + id + '-')).map((e) => e.name);
    const start = (mode, kind, id) => {
        if (mode === 'custom') {
            return fetch(origin + '/api/v1/live/thumbnails/' + kind + '/' + id, {
                method: 'POST', headers: { Authorization: 'Bearer fixture-thumbnail-publication', 'Content-Type': 'application/json' },
                body: JSON.stringify({ image: image.toString('base64') }),
            }).then(async (r) => {
                assert.equal(r.status, 200);
                return (await r.json()).url;
            });
        }
        const make = kind === 'vod' ? thumbs.generateVodThumbnail : thumbs.generateClipThumbnail;
        return make(id, video, { audioOnly: mode === 'audio' });
    };
    const expectImage = async (url, marker) => {
        const r = await fetch(origin + url, { redirect: 'manual' });
        assert.equal(r.status, 200);
        assert.match(r.headers.get('content-type'), /^image\/jpeg/);
        assert.match(r.headers.get('cache-control'), /immutable/);
        const bytes = Buffer.from(await r.arrayBuffer());
        assert.deepEqual([...bytes.subarray(0, 2)], [255, 216]);
        if (marker) assert.ok(bytes.toString().endsWith(marker), 'published bytes contain exactly the winning revision marker');
        return bytes;
    };
    // No sleeps: pause the older generated call before its first input read. The newer call reaches the
    // signer first, then each completion order is exercised. This catches allocation after async setup.
    let count = 0;
    const failures = [];
    try {
        for (const kind of ['vod', 'clip']) {
            for (const [older, newer] of [['video', 'custom'], ['audio', 'custom'], ['custom', 'video'], ['custom', 'audio'], ['audio', 'video'], ['video', 'audio']]) {
                for (const winnerFinishesFirst of [false, true]) {
                    const label = [kind, older, newer, winnerFinishesFirst ? 'new-first' : 'old-first'].join('/');
                    const id = await ins(kind, label);
                    const early = newGate(older, 'old-fixture-' + id);
                    const late = newGate(newer, 'new-fixture-' + id);
                    // Hold a generated operation's initial real row result, not its awaited signer.
                    const realGet = db.get;
                    const readReached = deferred(), readRelease = deferred();
                    if (older !== 'custom') {
                        db.get = async (...args) => {
                            const row = await realGet(...args);
                            if (Number(args[1]?.[0]) === id && /^SELECT (?:is_recording, )?audio_only, thumbnail_url, title/.test(args[0])) {
                                db.get = realGet;
                                readReached.resolve();
                                await readRelease.promise;
                            }
                            return row;
                        };
                    }
                    try {
                        const first = start(older, kind, id);
                        await (older === 'custom' ? early.reached.promise : readReached.promise);
                        const second = start(newer, kind, id);
                        const secondStage = await late.reached.promise;
                        readRelease.resolve();
                        const firstStage = await early.reached.promise;
                        // Remember a possible old-head defect, but still release both gates to prove ordering.
                        for (const [mode, stage] of [[older, firstStage], [newer, secondStage]]) {
                            if (!path.relative(thumbDir, stage).startsWith('.thumb-')) failures.push(label + ': ' + mode + ' wrote directly under gallery root while signing');
                        }
                        const interimFiles = filesFor(kind, id);
                        if (interimFiles.length) failures.push(label + ': uncommitted file present in gallery: ' + interimFiles.join(', '));
                        if (winnerFinishesFirst) {
                            late.release.resolve(true);
                            const secondUrl = await second;
                            const bytes = await expectImage(secondUrl, late.marker);
                            early.release.resolve(true);
                            const oldResult = await first;
                            if (oldResult !== secondUrl) failures.push(label + ': stale completion did not return the committed winner');
                            const row = await current(kind, id);
                            if (row.thumbnail_url !== secondUrl) failures.push(label + ': older write replaced newer row');
                            else assert.deepEqual(await expectImage(secondUrl, late.marker), bytes, 'an already-issued immutable URL never changes bytes');
                            if (older === 'audio' && newer === 'video' && row.audio_only) failures.push(label + ': stale audio write changed the current video metadata');
                        } else {
                            early.release.resolve(true);
                            const firstUrl = await first;
                            await expectImage(firstUrl, early.marker);
                            late.release.resolve(true);
                            const secondUrl = await second;
                            if (newer === 'video') {
                                // A frame made from the video is written only while the row still names the picture read
                                // when its making began (main #864, compare and set): the picture committed meanwhile wins.
                                if ((await current(kind, id)).thumbnail_url !== firstUrl || secondUrl !== firstUrl) failures.push(label + ': a frame overwrote the picture committed while it was made');
                                else await expectImage(firstUrl, early.marker);
                            } else if ((await current(kind, id)).thumbnail_url !== secondUrl || firstUrl === secondUrl) failures.push(label + ': later start did not publish its own final URL');
                            else await expectImage(secondUrl, late.marker);
                        }
                        if (filesFor(kind, id).length !== 1) failures.push(label + ': losing revision still present in the gallery');
                        count++;
                    } finally {
                        db.get = realGet;
                        readRelease.resolve();
                        early.release.resolve(false);
                        late.release.resolve(false);
                    }
                }
            }
        }
        // Exercise the actual job's source lookup and the mounted uploader's item lookup, not
        // only the rendering helpers. Both should reserve before those lookups can pause.
        for (const kind of ['vod', 'clip']) {
            for (const jobFirst of [false, true]) {
                const id = await ins(kind, 'pre-render input ordering');
                const firstMode = jobFirst ? 'video' : 'custom';
                const secondMode = jobFirst ? 'custom' : 'video';
                const firstGate = newGate(firstMode, 'job-old-' + id);
                const secondGate = newGate(secondMode, 'job-new-' + id);
                const readReached = deferred(), readRelease = deferred();
                const method = kind === 'vod' ? 'getVodById' : 'getClipById';
                const original = db[method];
                db[method] = async (...args) => {
                    const row = await original(...args);
                    if (Number(args[0]) === id) {
                        db[method] = original;
                        readReached.resolve();
                        await readRelease.promise;
                    }
                    return row;
                };
                const run = (mode) => mode === 'custom' ? start(mode, kind, id)
                    : require('../server/jobs/thumbnail').spec.run({ app_id: 'live', params: { kind, id } }).then((r) => r.url);
                try {
                    const first = run(firstMode);
                    await readReached.promise;
                    const second = run(secondMode);
                    await secondGate.reached.promise;
                    readRelease.resolve();
                    await firstGate.reached.promise;
                    secondGate.release.resolve(true);
                    const winningUrl = await second;
                    firstGate.release.resolve(true);
                    if (await first !== winningUrl || (await current(kind, id)).thumbnail_url !== winningUrl) {
                        failures.push(kind + '/' + firstMode + '-before-source-lookup: latest operation lost its committed picture');
                    } else await expectImage(winningUrl, secondGate.marker);
                } finally {
                    db[method] = original;
                    readRelease.resolve();
                    firstGate.release.resolve(false);
                    secondGate.release.resolve(false);
                }
            }
        }
        // Deletion between rendering and commit must not install a file or recreate the row.
        for (const kind of ['vod', 'clip']) {
            const id = await ins(kind, 'removed while rendering');
            const gate = newGate('audio', 'unused');
            const pending = start('audio', kind, id);
            await gate.reached.promise;
            await db.run('DELETE FROM ' + (kind === 'vod' ? 'vods' : 'clips') + ' WHERE id = ?', [id]);
            gate.release.resolve(true);
            if (await pending !== null || filesFor(kind, id).length) failures.push(kind + ': deleted row left a rendered JPEG');
        }

        // An ordinary failed row write must not install the completed candidate. A video caller
        // still sees the database failure rather than a false success or a render/no-frame error.
        for (const mode of ['video', 'audio']) {
            const id = await ins('vod', 'Database write refused');
            const gate = newGate(mode, 'unused');
            const pending = start(mode, 'vod', id);
            await gate.reached.promise;
            const original = db.run;
            db.run = (...args) => /^UPDATE vods SET thumbnail_url/.test(args[0])
                ? Promise.reject(new Error('fixture database write refused'))
                : original(...args);
            try {
                gate.release.resolve(true);
                await assert.rejects(pending, /fixture database write refused/);
                assert.equal((await current('vod', id)).thumbnail_url, null);
                assert.deepEqual(filesFor('vod', id), []);
            } finally { db.run = original; }
        }

        // Signing unavailable is a normal supported mode: clean unsigned bytes publish once under
        // the final URL, then the same JPEG and immutable cache policy are visible to the gallery.
        const id = await ins('vod', 'Unsigned audio thumbnail');
        const unsigned = newGate('audio', '');
        const pending = start('audio', 'vod', id);
        await unsigned.reached.promise;
        assert.equal((await current('vod', id)).thumbnail_url, null);
        const whileSigning = await fetch(origin + '/?tab=thumbnails');
        assert.equal(whileSigning.status, 200);
        if ((await whileSigning.text()).includes('/t/vod-' + id + '-')) failures.push('gallery linked unsigned staging output before completion');
        unsigned.release.resolve(false);
        const url = await pending;
        assert.deepEqual(await expectImage(url), fs.readFileSync(path.join(thumbDir, path.basename(url))));
        assert.equal((await current('vod', id)).audio_only, true);
        // The gallery's one-minute listing cache is deliberately unchanged by this patch.
        const now = Date.now;
        Date.now = () => now() + 61_000;
        try {
            const gallery = await fetch(origin + '/?tab=thumbnails');
            assert.equal(gallery.status, 200);
            assert.ok((await gallery.text()).includes(url), 'gallery links the complete final JPEG');
        } finally { Date.now = now; }
        assert.ok(!fs.readdirSync(thumbDir).some((name) => name.startsWith('.thumb-')), 'discarded private staging directories cleaned');
        assert.equal(count, 24);
        assert.deepEqual(failures, [], 'thumbnail publication violated whole ordering/staging matrix');
        console.log('✅ thumbnail publication: ' + count + ' cross-render cells, 4 caller-order cells, 2 deletions, 2 rejected writes, immutable gallery fallback');
    } finally {
        server.closeAllConnections();
        await new Promise((done) => server.close(done));
        await db.close();
        await globalThis.__ovMediaTestDbClose?.();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}
const deadline = setTimeout(() => { console.error('thumbnail publication fixture timed out'); process.exit(1); }, 85_000);
main().catch((err) => { console.error(err); process.exitCode = 1; }).finally(() => {
    clearTimeout(deadline);
    process.exit(process.exitCode || 0);
});
