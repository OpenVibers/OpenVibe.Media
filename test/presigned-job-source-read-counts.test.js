'use strict';
// The source-size estimate is booking metadata, not a measured transfer. Exercise the real resolver functions
// with local stand-ins for their selected source metadata. No provider, signing, ffmpeg, database or network.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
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
        throw Error('unexpected dependency');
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
})().catch(err => { console.error(err); process.exit(1); });
