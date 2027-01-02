'use strict';
// The source-size estimate is booking metadata, not a measured transfer. Exercise the real resolver functions
// with local stand-ins for their selected source metadata, then (remux-no-room) the real object.remux/object.split
// runs on the migrated PGlite: the real planner's job, the real router and disk check, the flush to the day's totals,
// with only B2's availability and presigned URL simulated (a refused loopback port: no provider traffic).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-job-reads-'));
for (const n of ['vods', 'clips', 'files', 'thumbnails', 'pastes', 'objects', 'assets']) fs.mkdirSync(path.join(tmp, n));
Object.assign(process.env, {
    VOD_PATH: path.join(tmp, 'vods'), CLIPS_PATH: path.join(tmp, 'clips'), FILES_PATH: path.join(tmp, 'files'),
    THUMBNAILS_PATH: path.join(tmp, 'thumbnails'), PASTES_PATH: path.join(tmp, 'pastes'), OBJECTS_PATH: path.join(tmp, 'objects'),
    ASSETS_PATH: path.join(tmp, 'assets'), MEDIA_JOBS_ENABLED: '0', MEDIA_INVARIANT_SCAN_HOURS: '0',
});
for (const k of ['MEDIA_B2_ENDPOINT', 'MEDIA_B2_BUCKET', 'MEDIA_R2_ENDPOINT', 'MEDIA_R2_BUCKET', 'EVENTS_URL']) process.env[k] = '';
const reads = require('../server/placement/b2-reads');

function extract(file, start, end, context) {
    const text = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    const a = text.indexOf(start), b = text.indexOf(end, a);
    assert.ok(a >= 0 && b > a, file + ': resolver found');
    return vm.runInNewContext(text.slice(a, b) + '\n' + start.split(' ')[2].split('(')[0], context);
}

let selected = 'b2';
const resolveMediaSource = extract('server/vod/vod-storage.js', 'async function resolveMediaSource(', '// ── Tier moves', {
    localPathForVod: () => 'local-placeholder',
    fs: { existsSync: () => selected === 'local' },
    isRemote: () => selected !== 'local',
    resolvePlayback: async () => selected === 'missing' ? null : { kind: 'redirect', url: 'selected-source', provider: selected, key: 'fixture' },
    providerOf: () => selected, keyForVod: () => 'fixture',
    require: name => { assert.equal(name, '../placement/b2-reads'); return reads; },
});
const derive = extract('server/jobs/derive.js', 'async function resolveSource(', '/**\n * Which file a clip object', {
    model: { parseLegacyRef: () => null, listLocations: async () => [{ provider: selected, key: 'fixture' }] },
    existing: () => selected === 'local',
    require: name => {
        if (name === '../vod/vod-storage') return { presignGet: async () => selected === 'missing' ? null : 'selected-source' };
        if (name === '../placement/router') return { route: async ({ locations }) => ({ candidates: locations }) };
        assert.equal(name, '../placement/b2-reads'); return reads;
    },
});
const projected = extract('server/jobs/derive.js', 'async function resolveSource(', '/**\n * Which file a clip object', {
    model: { parseLegacyRef: () => ({ kind: 'vod', id: '1' }) },
    db: { get: async () => ({ file_path: 'row', file_size: 5000 }) },
    existing: () => false,
    require: name => {
        if (name === '../vod/vod-storage') return { localPathForVod: () => 'local-placeholder', resolveMediaSource };
        if (name === '../placement/router') return {};
        assert.equal(name, '../placement/b2-reads'); return reads;
    },
});
const sums = () => Object.fromEntries(reads.held().map(x => [x.purpose, [x.reads, x.bytes]]));
(async () => {
    reads._reset();
    await resolveMediaSource({ file_size: '1200' }, { readPurpose: 'thumbnail' });
    await resolveMediaSource({ file_size: 2400 }, { readPurpose: 'preview' });
    await derive({ id: 'source', size_bytes: 3600 }, { readPurpose: 'rebuild' });
    assert.deepEqual(sums(), { thumbnail: [1, 1200], preview: [1, 2400], rebuild: [1, 3600] }, 'each selected source contributes its own known size');
    await derive({ id: 'source', size_bytes: 3600 }, { readPurpose: 'preview' });
    assert.deepEqual(sums().preview, [2, 6000], 'native previews have their own category');
    const legacy = await projected({ size_bytes: 8000 }, { readPurpose: 'rebuild' });
    assert.equal(legacy.readSize, 5000);
    assert.deepEqual(sums().rebuild, [2, 8600], 'projected source contributes its row size once, not the object size too');
    const before = sums();
    await resolveMediaSource({ file_size: 999 }); // lookup only
    const source = await derive({ id: 'source', size_bytes: 999 }); // lookup only
    assert.equal(source.provider, 'b2');
    assert.equal(source.readSize, 999);
    await resolveMediaSource({ file_size: null }, { readPurpose: 'preview' });
    await derive({ id: 'source', size_bytes: -1 }, { readPurpose: 'rebuild' });
    for (const kind of ['local', 'r2', 'missing']) {
        selected = kind;
        await resolveMediaSource({ file_size: 999 }, { readPurpose: 'thumbnail' });
        await derive({ id: 'source', size_bytes: 999 }, { readPurpose: 'rebuild' });
    }
    assert.deepEqual(sums(), before, 'non-B2, absent size, unresolved and ordinary lookups add nothing');
    const previews = fs.readFileSync(path.join(__dirname, '../server/jobs/previews.js'), 'utf8');
    const seek = previews.slice(previews.indexOf('async function runSeekSprite('), previews.indexOf('async function spriteDuration('));
    assert.ok(seek.indexOf('requireRoom') < seek.indexOf('estimateJobRead') && seek.indexOf('estimateJobRead') < seek.indexOf('const meta = await streamsOf'), 'existing allowance check precedes the estimate and probe');
    reads._reset();
    console.log('presigned job source read counts: categories, own sizes, and ordinary lookup/local/other/unknown controls');
    await remuxNoRoom();
})().catch(err => { console.error(err); process.exit(1); });

// remux-no-room: a 4 GiB VOD whose only copy is on B2 and whose length is unknown. The oversize planner asks for a
// remux; the disk has no room for it, so checkRoom refuses before ffmpeg and the worker retries in 30 minutes. Neither
// attempt read the source, so neither counts a B2 read. With room, the run reaches ffmpeg and counts one.
async function remuxNoRoom() {
    const config = require('../server/config');
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const derive = require('../server/jobs/derive');
    const vodStorage = require('../server/vod/vod-storage');
    const router = require('../server/placement/router');
    const providers = require('../server/placement/providers');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });
    await require('../server/vod/tier-config').init(vodStorage.DEFAULTS);
    await require('../server/objects/tier-policy').init();
    await require('../server/placement/cost-tiers').init({ log: { info() {}, warn() {}, error() {} } });
    // Simulated B2: configured and healthy, and its presigned URL is a closed loopback port.
    providers.isConfigured = (name) => name === 'local' || name === 'b2';
    let presigned = 0;
    vodStorage.presignGet = async (provider, key) => { presigned++; assert.equal(provider, 'b2'); return `http://127.0.0.1:9/${key}`; };
    router.reset();
    reads._reset();

    const GiB = 1024 ** 3, MB = 1024 * 1024;
    const mk = async (name, size, metadata = {}) => {
        const id = await model.createObject({ app_id: 'live', kind: 'vod', mime_type: 'video/mp4', lifecycle_status: 'ready', size_bytes: size, metadata: { title: name, ...metadata } });
        await model.upsertLocation(id, { provider: 'b2', key: `vods/${name}.mp4`, state: 'present', size_bytes: size, verified: true });
        return model.getObject(id);
    };
    const big = await mk('big', 4 * GiB);
    const plan = require('../server/jobs/oversize-scan').planFor(big, 1 * GiB);
    assert.equal(plan.type, 'object.remux', 'unknown length: the planner asks for a remux');
    const ctx = () => ({ checkpoint: null, signal: new AbortController().signal, saveCheckpoint: async () => {} });
    const job = (obj, params) => ({ id: `job-${obj.id}-${Math.random().toString(36).slice(2, 8)}`, app_id: 'live', object_id: obj.id, params });
    const refusal = async (spec, obj, params) => {
        const err = await spec.run(job(obj, params), ctx()).then(() => null, (e) => e);
        assert.ok(err, 'the run is refused');
        return err;
    };
    const stored = async () => {
        await reads.flush();
        const rows = await db.all("SELECT reads, bytes FROM media_b2_read_days WHERE purpose = 'rebuild'");
        return rows.reduce((a, r) => [a[0] + Number(r.reads), a[1] + Number(r.bytes)], [0, 0]);
    };

    // No room: the reserve alone is more than this disk has free (the real statfs check in checkRoom).
    const free = fs.statfsSync(config.objects.path);
    config.objects.uploadMinFreeMb = Math.ceil(Number(free.bavail) * Number(free.bsize) / MB);
    for (const attempt of [1, 2]) {       // the worker's retry after 1800 s, invoked directly
        const err = await refusal(derive.remux, big, plan.params);
        assert.equal(err.code, 'insufficient_disk', `attempt ${attempt}: ${err.message}`);
        assert.equal(err.retryAfterS, 1800);
        assert.deepEqual(await stored(), [0, 0], `remux attempt ${attempt} refused for room read nothing and counts nothing`);
    }
    assert.ok(presigned >= 2, 'the B2 copy was selected each time');
    // A split with a known length is refused the same way, before any read.
    const known = await mk('known', 4 * GiB, { duration_seconds: 3600 });
    const err = await refusal(derive.split, known, { parts: 4 });
    assert.equal(err.code, 'insufficient_disk');
    assert.deepEqual(await stored(), [0, 0], 'a split refused for room counts nothing');

    // Enough room: the run reaches ffmpeg (which cannot connect) and counts the selected source once.
    config.objects.uploadMinFreeMb = 0;
    const small = await mk('small', 4096);
    const ran = await refusal(derive.remux, small, {});
    assert.equal(ran.code, 'ffmpeg_failed', `the remux reached ffmpeg: ${ran.message}`);
    assert.deepEqual(await stored(), [1, 4096], 'a remux that reads counts its source once');
    const smallKnown = await mk('small-known', 4096, { duration_seconds: 10 });
    assert.equal((await refusal(derive.split, smallKnown, { parts: 2 })).code, 'ffmpeg_failed');
    assert.deepEqual(await stored(), [2, 8192], 'a split that reads counts its source once');
    // Unknown length: the probe is the first read, so it is counted before it (once, not again for the cut).
    assert.equal((await refusal(derive.split, small, { parts: 2 })).code, 'duration_unknown');
    assert.deepEqual(await stored(), [3, 12288], 'a split that probes counts its source once');
    reads._reset();
    console.log('presigned job source read counts: remux/split refused for room count nothing; a run that reads counts once');
}
