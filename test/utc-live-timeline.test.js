'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFileSync, spawnSync } = require('node:child_process');
const { createServer } = require('node:http');

async function main() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'media-timeline-fixture-'));
    const vodRoot = path.join(root, 'vods');
    const ramRoot = path.join(root, 'ram');
    await Promise.all([fs.mkdir(vodRoot), fs.mkdir(ramRoot)]);
    process.env.VOD_PATH = vodRoot;
    process.env.OBJECTS_PATH = path.join(root, 'objects');
    process.env.MEDIA_HLS_ENABLED = '1';
    process.env.MEDIA_TIMELINE_ENABLED = '1';
    process.env.MEDIA_PUBLIC_URL = 'https://media.fixture.test';
    process.env.OV_NETWORK_URL = 'https://network.fixture.test';
    const db = require('../server/db/database');
    const auth = require('../server/auth');
    const recordings = require('../server/vod/recordings');
    const contracts = require('openvibe-contracts');
    const index = require('../server/vod/fmp4-index');
    const { wantsTimeline, fmp4MuxArgs } = require('../server/vod/recorder-mux');
    const { Ring } = require('../server/timelines/ring');
    const { createStore } = require('../server/timelines/store');
    const { Publisher } = require('../server/timelines/publisher');
    const { createTimelineService } = require('../server/timelines/service');
    const { createRoutes } = require('../server/timelines/routes');
    const { createDefaultUtcClipService } = require('../server/clip/utc-routes');
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
        publicKeyEncoding: { format: 'pem', type: 'spki' }, privateKeyEncoding: { format: 'pem', type: 'pkcs8' } });
    auth._setNetworkPublicKeyForTests(keys.publicKey);
    const token = (ns, cap, owner = 71) => {
        const now = Math.floor(Date.now() / 1000);
        return { Authorization: 'Bearer ' + contracts.serviceAuth.signServiceToken({ iss: 'https://network.fixture.test',
            sub: 'svc:live', actor_type: 'service', aud: ['openvibe.media'], cap, ns, iat: now, exp: now + 60,
            jti: 'tok_timeline_fixture_' + crypto.randomUUID() }, keys.privateKey), 'X-OV-User-Id': String(owner) };
    };
    const cap = ['media.object.read', 'media.object.upload', 'media.timeline.read', 'media.timeline.clip.create'];
    const owner = token(['live'], cap);
    const wrongNamespace = token(['other'], cap);
    const badOwner = token(['live'], cap, 72);
    const noRead = token(['live'], ['media.object.read']);

    const config = { enabled: true, vodRoot, publicUrl: process.env.MEDIA_PUBLIC_URL };
    const file = path.join(vodRoot, 'capture.mp4');
    const input = path.join(root, 'input.mp4');
    const source = (args) => execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', ...args], { timeout: 15_000 });
    let http;
    try {
        const mux = fmp4MuxArgs(true);
        assert.deepEqual(mux, ['-movflags', '+frag_keyframe+empty_moov+default_base_moof+cmaf',
            '-frag_duration', '1000000', '-flush_packets', '1', '-f', 'mp4']);
        const encoders = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8', timeout: 5000 });
        if (encoders.error && encoders.error.code !== 'ENOENT') throw encoders.error;
        if (!encoders.error) assert.equal(encoders.status, 0, 'FFmpeg capability probe failed');
        if (encoders.status === 0 && /\blibx264\b/.test(encoders.stdout)) {
            source(['-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=24', '-t', '9', '-c:v', 'libx264', '-threads:v', '1',
                '-preset', 'ultrafast', '-tune', 'zerolatency', '-g', '96', '-keyint_min', '96', '-sc_threshold', '0', input]);
            source(['-i', input, '-map', '0:v:0', '-c', 'copy', ...mux, file]);
            console.log('timeline test source: native FFmpeg/libx264');
        } else {
            // The shared runner has no FFmpeg. Use real encoded media, not
            // fake boxes, and still run every authority and publication check.
            await fs.copyFile(path.join(__dirname, 'fixtures/live-timeline/synthetic-cmaf.mp4'), file);
            console.log('timeline test source: checked-in H.264 CMAF');
        }
        const [a, b] = await Promise.all([index.refresh(file), index.refresh(file)]);
        assert.equal(a.fragments.length, 9);
        assert.deepEqual(a.fragments, b.fragments);
        assert.deepEqual(a.fragments.map((f, i) => f.verified.independent ? i : null).filter(x => x != null), [0, 4, 8]);
        const original = await fs.readFile(file);
        const partial = path.join(vodRoot, 'partial.mp4');
        const cut = a.fragments[4].offset + 20;
        await fs.writeFile(partial, original.subarray(0, cut));
        assert.equal((await index.refresh(partial)).fragments.length, 4);
        await fs.appendFile(partial, original.subarray(cut));
        assert.equal((await index.refresh(partial)).fragments.length, 9);
        await fs.rename(file, partial); // replace the path with another inode below
        await fs.writeFile(file, original);
        assert.notEqual((await index.refresh(file)).fileKey, a.fileKey);
        await assert.rejects(index.readSlice(file, a.fileKey, 0, a.initEnd), /changed/);

        await db.upsertApp({ app_id: 'live', api_key: 'fixture-only' });
        const added = await db.createVod({ app_id: 'live', stream_id: 42, user_id: 71, title: 'Synthetic capture',
            file_path: file, visibility: 'public', meta: { timeline_v1_requested: true } });
        const vod = await db.getVodById(added.lastInsertRowid, 'live');
        assert.ok(wantsTimeline(vod));
        assert.equal(wantsTimeline(vod, {}), false);
        const rec = { appId: 'live', filePath: file, startTime: Date.parse('2026-12-17T09:09:00Z') };
        const recorder = { activeRecordings: new Map([[vod.id, rec]]) };
        const store = createStore();
        const ring = new Ring({ root: ramRoot, cap: 40_000_000, measure: async () => ({ block: 4096, free: 100_000_000,
            hostFree: 100_000_000, cgroupFree: 100_000_000, inodes: 1000 }) });
        await ring.ready();
        const publisher = new Publisher({ store, config, recorder, ring });
        const service = createTimelineService({ store, config, publisher });
        const clip = createDefaultUtcClipService(service);
        require('../server/jobs/queue').register('clip.utc', clip.jobSpec);
        const app = require('express')();
        app.use(require('express').json());
        app.use(createRoutes({ service, clip }));
        http = createServer(app);
        await new Promise(r => http.listen(0, '127.0.0.1', r));
        const base = 'http://127.0.0.1:' + http.address().port;
        assert.equal(await recordings.byKey('live', 'stream:42'), null);
        await publisher.scan(vod.id, rec);
        const binding = await recordings.byKey('live', 'stream:42');
        assert.match(binding.id, /^med_/);
        assert.equal((await recordings.setParts('live', 'stream:42', [])).id, binding.id, 'older grouping cannot destroy the canonical parent');
        const read = '/v1/timelines/' + binding.id;
        const get = (suffix = '', headers = {}) => fetch(base + read + suffix, { headers });
        const makeEdgeCache = () => {
            const entries = new Map();
            const fetchCached = async (suffix, headers = {}) => {
                const key = suffix + '|' + JSON.stringify(headers);
                const hit = entries.get(key);
                if (hit) return new Response(hit.body, { status: hit.status, headers: hit.headers });
                const res = await fetch(base + read + suffix, { headers });
                const cc = res.headers.get('cache-control') || '';
                const body = Buffer.from(await res.arrayBuffer());
                const responseHeaders = Object.fromEntries(res.headers.entries());
                if (res.ok && /(?:^|,\s*)public\b/.test(cc) && /\bimmutable\b/.test(cc)) {
                    entries.set(key, { status: res.status, headers: responseHeaders, body });
                }
                return new Response(body, { status: res.status, headers: responseHeaders });
            };
            fetchCached.has = (suffix, headers = {}) => entries.has(suffix + '|' + JSON.stringify(headers));
            return fetchCached;
        };
        const raw = await get();
        assert.equal(raw.status, 200, await raw.clone().text());
        const snap = await raw.json();
        assert.equal(contracts.validate('media.timeline@1', snap).valid, true);
        assert.equal(raw.headers.get('cache-control'), 'private, no-store');
        assert.equal(snap.hls.url, 'https://media.fixture.test' + read + '/hls.m3u8');
        assert.equal(snap.live_edge_ms, 9000);
        assert.equal(snap.live_edge_at, null, 'neither recorder start time nor mtime is capture UTC');
        assert.equal(snap.started_at, null);
        // A Live stream id resolves to its recording object through the Live recording group key (and no prefix/prefix forms).
        for (const streamRef of ['42', 'stream:42', 'live:42']) {
            const viaStream = await fetch(base + '/v1/timelines/' + streamRef);
            assert.equal(viaStream.status, 200, streamRef + ' resolves like the canonical object id');
            assert.deepStrictEqual(await viaStream.json(), snap, streamRef + ' returns the canonical snapshot');
        }
        assert.equal((await fetch(base + '/v1/timelines/999999')).status, 404, 'an unknown Live stream id is not found');
        let pl, markerReads = 0;
        const origAll = db.all;
        db.all = async (sql, ...args) => { if (/media_timeline_markers/.test(String(sql))) markerReads++; return await origAll(sql, ...args); };
        try { pl = await get('/hls.m3u8'); } finally { db.all = origAll; }
        assert.equal(pl.status, 200);
        assert.equal(pl.headers.get('access-control-allow-origin'), '*');
        assert.equal(pl.headers.get('cache-control'), 'private, no-store', 'the playlist is always live');
        assert.equal(markerReads, 0, 'HLS playlist polls do not read stored markers');
        const manifest = await pl.text();
        assert.match(manifest, /#EXTINF:4\.000/);
        assert.match(manifest, /#EXT-X-PART:.*INDEPENDENT=YES/);
        assert.doesNotMatch(manifest, /PROGRAM-DATE-TIME|PRELOAD|CAN-SKIP|CAN-BLOCK/);
        const segment = manifest.split('\n').find(l => /^asset\/e.*\/seg-/.test(l));
        const range = await get('/' + segment, { Range: 'bytes=0-7' });
        assert.equal(range.status, 206);
        assert.equal(range.headers.get('cache-control'), 'private, no-store', 'assembled seg keys have no immutability revision');
        assert.equal(range.headers.get('access-control-allow-origin'), '*');
        assert.equal(Buffer.from(await range.arrayBuffer()).length, 8);
        const first = (await store.load(binding.id)).rows.find(r => r.name !== 'init.mp4');
        const part = '/' + ['asset', first.epoch_id, first.name].join('/');
        const hotRes = await get(part);
        assert.equal(hotRes.headers.get('cache-control'), 'private, no-store', 'a public recording is still revocable and never publicly cached');
        const hot = Buffer.from(await hotRes.arrayBuffer());
        const ownerPart = await get(part, owner);
        assert.equal(ownerPart.status, 200);
        assert.equal(ownerPart.headers.get('cache-control'), 'private, no-store', 'an authenticated read is never edge-cached');
        const badRange = await get(part, { Range: 'bytes=99999999-' });
        assert.equal(badRange.status, 416);
        assert.equal(badRange.headers.get('cache-control'), 'private, no-store', 'a failed range is never cacheable');
        // Warm the same cache while the recording is public; it must not retain bytes after revocation.
        const warm = makeEdgeCache();
        const warmedPublic = await warm(part);
        assert.equal(warmedPublic.status, 200);
        assert.equal(warmedPublic.headers.get('cache-control'), 'private, no-store', 'revocable public leaves are never cacheable');
        assert.equal(warm.has(part), false, 'a cache warmed while public kept no entry');
        assert.deepEqual(Buffer.from(await warmedPublic.arrayBuffer()), hot);
        assert.equal((await warm('/' + segment, { Range: 'bytes=0-7' })).status, 206);
        assert.equal(warm.has('/' + segment, { Range: 'bytes=0-7' }), false, 'fallback seg bytes do not warm the cache');
        await fs.unlink(ring.pathOf(first.epoch_id, first.name));
        const disk = Buffer.from(await (await get(part)).arrayBuffer());
        assert.deepEqual(disk, hot, 'RAM loss serves identical verified disk bytes');
        const utcAtMs = Date.parse('2026-12-17T09:12:00Z');
        const witness = { objectId: binding.id, sourceObjectId: vod.object_id, epochId: first.epoch_id,
            sample: Number(first.start_tick), timescale: Number(first.timescale), fileKey: first.file_key, utcAtMs };
        assert.equal(await store.calibrate({ ...witness, uncertaintyMs: 251 }), false);
        assert.equal(await store.calibrate({ ...witness, sample: witness.sample + 1, uncertaintyMs: 5 }), false);
        assert.equal(await store.calibrate({ ...witness, uncertaintyMs: 5 }), true);
        assert.equal(await store.calibrate({ ...witness, utcAtMs: utcAtMs + 4000, uncertaintyMs: 5 }), false);
        const calibrated = await (await get()).json();
        assert.ok(calibrated.revision > snap.revision);
        assert.equal(calibrated.started_at, '2026-12-17T09:12:00.000Z');
        assert.equal(calibrated.live_edge_at, '2026-12-17T09:12:09.000Z');
        assert.match(await (await get('/hls.m3u8')).text(), /#EXT-X-PROGRAM-DATE-TIME:2026-12-17T09:12:00.000Z/);
        const putMarker = (markerId, body, headers = owner) => fetch(base + read + '/markers/' + markerId, {
            method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const deleteMarker = (markerId, headers = owner) => fetch(base + read + '/markers/' + markerId, { method: 'DELETE', headers });
        let markerRes = await putMarker('topic_1', { at_ms: 4200, kind: 'chapter' });
        assert.equal(markerRes.status, 201, await markerRes.clone().text());
        const createdMarker = await markerRes.json();
        assert.deepEqual(createdMarker.marker, { id: 'topic_1', at_ms: 4200, kind: 'chapter' });
        assert.ok(createdMarker.created && createdMarker.revision > calibrated.revision);
        let marked = await (await get()).json();
        assert.equal(contracts.validate('media.timeline@1', marked).valid, true);
        assert.deepEqual(marked.markers.map((m) => [m.id, m.at_ms, m.kind]), [['topic_1', 4200, 'chapter']], 'stored markers merge into the snapshot');
        assert.equal(marked.revision, createdMarker.revision, 'the next snapshot keeps the marker write receipt revision (no extra bump)');
        markerRes = await putMarker('topic_1', { at_ms: 5000, kind: 'highlight' });
        assert.equal(markerRes.status, 200);
        const updatedMarker = await markerRes.json();
        assert.equal(updatedMarker.created, false);
        marked = await (await get()).json();
        assert.equal(marked.revision, updatedMarker.revision, 'an update receipt matches the next snapshot');
        assert.deepEqual(marked.markers.map((m) => [m.id, m.at_ms, m.kind]), [['topic_1', 5000, 'highlight']]);
        markerRes = await putMarker('peak_2', { at_ms: 1000, kind: 'highlight' });
        assert.equal(markerRes.status, 201);
        const peakMarker = await markerRes.json();
        marked = await (await get()).json();
        assert.equal(marked.revision, peakMarker.revision, 'a create receipt matches the next snapshot');
        assert.deepEqual(marked.markers.map((m) => [m.id, m.at_ms]), [['peak_2', 1000], ['topic_1', 5000]], 'markers are updated in place and ordered by time');
        assert.equal((await putMarker('bad', { at_ms: 1000, kind: 'other' })).status, 400);
        assert.equal((await putMarker('bad', { at_ms: -1, kind: 'highlight' })).status, 400);
        assert.equal((await putMarker('bad', { at_ms: 1000, kind: 'highlight', extra: 1 })).status, 400);
        assert.equal((await putMarker('topic_1', { at_ms: 1000, kind: 'highlight' }, wrongNamespace)).status, 404);
        assert.equal((await putMarker('topic_1', { at_ms: 1000, kind: 'highlight' }, noRead)).status, 404);
        assert.equal((await putMarker('topic_1', { at_ms: 1000, kind: 'highlight' }, {})).status, 401);
        markerRes = await deleteMarker('topic_1');
        assert.equal(markerRes.status, 200);
        const deletedMarker = await markerRes.json();
        assert.equal(deletedMarker.removed, true);
        assert.ok(deletedMarker.revision > marked.revision);
        marked = await (await get()).json();
        assert.equal(marked.revision, deletedMarker.revision, 'a delete receipt matches the next snapshot');
        assert.deepEqual(marked.markers.map((m) => [m.id, m.at_ms]), [['peak_2', 1000]], 'deleting a stored marker removes it from the snapshot');
        assert.equal((await deleteMarker('topic_1')).status, 200);
        const secondDelete = await (await deleteMarker('peak_2')).json();
        assert.equal(secondDelete.removed, true);
        marked = await (await get()).json();
        assert.equal(marked.revision, secondDelete.revision);
        assert.deepEqual(marked.markers, [], 'no stored markers remain before restart markers exist');

        // A delayed snapshot that has begun loading its view must not publish an older marker list under a newer
        // revision: markers and the revision fingerprint are read in one transaction lock shared with marker writes.
        {
            const baseFingerprint = store.fingerprint.bind(store);
            let reached, releaseFp;
            const reachedP = new Promise((r) => { reached = r; });
            const gateP = new Promise((r) => { releaseFp = r; });
            const delayedStore = Object.create(store);
            delayedStore.fingerprint = async (...args) => { reached(); await gateP; return await baseFingerprint(...args); };
            const delayedService = createTimelineService({ store: delayedStore, config, publisher });
            const pending = delayedService.snapshot(binding.id, { type: 'anonymous' });
            await reachedP;
            const writeRace = await putMarker('delayed_marker', { at_ms: 2500, kind: 'highlight' });
            const raceReceipt = await writeRace.json();
            releaseFp();
            const delayedSnap = await pending;
            assert.ok(delayedSnap.markers.some((m) => m.id === 'delayed_marker' && m.at_ms === 2500), 'the delayed snapshot reads the marker written before its commit');
            assert.equal(delayedSnap.revision, raceReceipt.revision, 'and publishes it under the marker write receipt revision');
            const cleanup = await deleteMarker('delayed_marker');
            assert.equal(cleanup.status, 200);
        }
        assert.equal((await get('', wrongNamespace)).status, 404);
        assert.equal((await get('', noRead)).status, 404);
        assert.equal((await get('', { Authorization: 'Bearer invalid' })).status, 401);

        await db.run("UPDATE vods SET visibility = 'private', is_public = 0 WHERE id = ?", [vod.id]);
        assert.equal((await warm(part)).status, 404, 'the same cache warmed while public cannot serve revoked bytes');
        assert.equal(warm.has(part), false);
        assert.equal((await get()).status, 404);
        assert.equal((await get(part, badOwner)).status, 404);
        assert.equal((await (await get('', owner)).json()).hls, null);
        assert.equal((await get('/hls.m3u8')).status, 404);
        const post = (body, key) => fetch(base + '/v1/clips', { method: 'POST',
            headers: { ...owner, 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify({ object_id: binding.id, ...body }) });
        assert.equal((await post({ from_ms: 250, to_ms: 4000 }, 'fixture-misaligned-1')).status, 422);
        const cutClip = await post({ from: '2026-12-17T09:12:00Z', to: '2026-12-17T09:12:04Z' }, 'fixture-contiguous-1');
        assert.equal(cutClip.status, 202, await cutClip.clone().text());
        const accepted = await cutClip.json();
        assert.equal(contracts.validate('media.timeline-clip-result@1', accepted).valid, true);
        assert.equal((await (await post({ from: '2026-12-17T09:12:00Z', to: '2026-12-17T09:12:04Z' }, 'fixture-contiguous-1')).json()).clip_object_id, accepted.clip_object_id);
        assert.equal((await post({ from_ms: 0, to_ms: 4000 }, 'fixture-contiguous-1')).status, 409);
        const job = await db.get('SELECT job_id FROM media_utc_clips WHERE clip_object_id = ?', [accepted.clip_object_id]);
        const executed = await require('../server/jobs/worker').runNow(job.job_id);
        assert.equal(executed.status, 'succeeded', executed.error);
        const ready = await (await fetch(base + cutClip.headers.get('location'), { headers: owner })).json();
        assert.equal(ready.clip.status, 'ready');
        assert.deepEqual(ready.actual, { from: '2026-12-17T09:12:00.000Z', to: '2026-12-17T09:12:04.000Z' });
        // A second verified epoch after the first VOD becomes ready used to
        // trigger an unnecessary legacy object.cmaf job from its discovery DTO.
        // Keep global legacy HLS enabled while proving the new route is read-only.
        const duplicateJobs = async () => Number((await db.get("SELECT count(*) AS n FROM media_jobs WHERE job_type = 'object.cmaf' AND created_by = 'system:timeline-backfill'")).n);
        const beforeJobs = await duplicateJobs();
        await db.withObject('vod', vod.id, () => db.run("UPDATE vods SET visibility = 'public', is_public = 1, is_recording = 0, file_size = ?, duration_seconds = 9 WHERE id = ?", [original.length, vod.id]));
        const otherFile = path.join(vodRoot, 'later.mp4');
        await fs.writeFile(otherFile, original);
        const next = await db.createVod({ app_id: 'live', stream_id: 42, user_id: 71, title: 'Synthetic reconnect',
            file_path: otherFile, visibility: 'public', meta: { timeline_v1_requested: true } });
        const retry = await db.getVodById(next.lastInsertRowid, 'live');
        // An older view that finishes late must reload under the newer revision instead of publishing its stale edge.
        {
            const baseFingerprint = store.fingerprint.bind(store);
            let reached, releaseFp;
            const reachedP = new Promise((r) => { reached = r; });
            const gateP = new Promise((r) => { releaseFp = r; });
            const delayedStore = Object.create(store);
            delayedStore.fingerprint = async (...args) => { reached(); await gateP; return await baseFingerprint(...args); };
            const delayedService = createTimelineService({ store: delayedStore, config, publisher });
            const older = delayedService.snapshot(binding.id, { type: 'anonymous' });
            await reachedP;
            await publisher.scan(retry.id, { ...rec, filePath: otherFile, startTime: rec.startTime + 9000 });
            const fresh = await (await get()).json();
            releaseFp();
            const late = await older;
            assert.equal(late.live_edge_ms, 18000, 'a late older view reloads the verified edge');
            assert.equal(late.revision, fresh.revision, 'and returns under the newer revision');
        }
        assert.equal((await recordings.byKey('live', 'stream:42')).id, binding.id);
        const restarted = await (await get()).json();
        assert.equal(restarted.live_edge_ms, 18000);
        // A live append racing every attempt must still serve a stable verified view, never exhaust retries as a 503.
        {
            const baseFp = store.fingerprint.bind(store);
            let bumped = 0;
            const busyStore = Object.create(store);
            busyStore.fingerprint = async (...args) => {
                bumped++;
                await db.run('UPDATE media_utc_timelines SET revision = revision + 1 WHERE object_id = ?', [binding.id]);
                return await baseFp(...args);
            };
            const busyService = createTimelineService({ store: busyStore, config, publisher });
            const settled = await busyService.snapshot(binding.id, { type: 'anonymous' });
            assert.equal(bumped, 4, 'event retries are bounded');
            assert.equal(settled.live_edge_ms, 18000, 'the stable verified view is served instead of 503');
            assert.ok(settled.revision >= 1);
        }
        // Markers added while a busy read is retrying stay out of the stale fallback: revision and markers are one snapshot.
        {
            const baseFp = store.fingerprint.bind(store);
            let markerSeq = 0;
            const busyMarkers = createTimelineService({ store: Object.assign(Object.create(store), {
                fingerprint: async (...args) => {
                    markerSeq++;
                    await store.upsertMarker(binding.id, 'busy_' + markerSeq, { at_ms: 1000 + markerSeq, kind: 'highlight' });
                    return await baseFp(...args);
                },
            }), config, publisher });
            const staleSnap = await busyMarkers.snapshot(binding.id, { type: 'anonymous' });
            const latest = await store.load(binding.id);
            assert.equal(staleSnap.revision, Number(latest.head.revision) - 1, 'the fallback keeps its own observed revision');
            const shown = staleSnap.markers.filter((m) => /^busy_/.test(m.id)).map((m) => m.id);
            assert.deepEqual(shown, ['busy_1', 'busy_2', 'busy_3'], 'markers written after the observed revision are not mixed into it');
            assert.equal(latest.markers.length, 4, 'the fourth marker came after the observed revision');
        }
        assert.equal(restarted.markers.at(-1).kind, 'restart');
        const stitched = await get('/hls.m3u8');
        assert.equal(stitched.status, 200);
        const playlist = await stitched.text();
        const periods = playlist.split('\n#EXT-X-DISCONTINUITY\n');
        assert.equal(periods.length, 2, 'one playback manifest crosses the recorder restart');
        const init = (period) => /#EXT-X-MAP:URI="([^"]+)"/.exec(period)?.[1];
        assert.ok(periods.every((period) => init(period) && period.includes('#EXTINF:')));
        assert.notEqual(init(periods[0]), init(periods[1]), 'the restarted recorder uses its own initialization segment');
        assert.equal(await duplicateJobs(), beforeJobs, 'timeline bind and discovery never queue a second ingest pipeline');
        // HLS publication off still mounts clip GET status: an accepted clip's receipt remains readable while new clips
        // are refused by the same runtime that created the clip service.
        {
            const configModule = require('../server/config');
            const hlsWas = configModule.hls.enabled;
            configModule.hls.enabled = false;
            let offHttp;
            try {
                const runtime = require('../server/timelines/runtime').createRuntime({
                    config: { publicUrl: process.env.MEDIA_PUBLIC_URL, vod: { path: vodRoot }, hls: { enabled: false } },
                    recorder: {}, enabled: true,
                });
                assert.ok(runtime.clip, 'runtime keeps the clip service mounted so GET status survives HLS-off');
                const offApp = require('express')();
                offApp.use(runtime.routes);
                offHttp = createServer(offApp);
                await new Promise((resolve) => offHttp.listen(0, '127.0.0.1', resolve));
                const offBase = 'http://127.0.0.1:' + offHttp.address().port;
                const statusRes = await fetch(offBase + '/v1/clips/' + accepted.clip_object_id, { headers: owner });
                assert.equal(statusRes.status, 200, await statusRes.clone().text());
                const receipt = await statusRes.json();
                assert.equal(receipt.clip.status, 'ready');
                assert.deepStrictEqual(receipt.actual, { from: '2026-12-17T09:12:00.000Z', to: '2026-12-17T09:12:04.000Z' });
            } finally {
                configModule.hls.enabled = hlsWas;
                if (offHttp) await new Promise((resolve) => { offHttp.close(resolve); offHttp.closeAllConnections?.(); });
            }
        }
        await db.run("UPDATE media_objects SET review_status = 'pending' WHERE id = ?", [vod.object_id]);
        assert.equal((await get('', owner)).status, 404);
        console.log('utc-live-timeline: verified CMAF clocks, one stable recording, authorized HLS, RAM eviction, calibrated exact clip');
    } finally {
        if (http) await new Promise(r => { http.close(r); http.closeAllConnections(); });
        await fs.rm(root, { recursive: true, force: true });
        await globalThis.__ovMediaTestDbClose?.();
    }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
