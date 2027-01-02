'use strict';
// Exercise the production thumbnail response handler in a hermetic metadata-only fixture: invented rows and
// preference answers, no DB, HTTP listener, media files, external requests, or access-rule execution.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { noAi } = require('openvibe-shared/seo');
const src = fs.readFileSync(path.join(__dirname, '../server/public/routes.js'), 'utf8');
const start = src.indexOf("router.get('/t/:id'");
const end = src.indexOf('\n// ── Live frame API', start);
assert.ok(start >= 0 && end > start, 'the actual thumbnail handler');
const NOAI = 'noindex, noai, noimageai';
let handler, served, enabled = true, calls = [], fail = false;
const rows = { 'vod:1': { id: 1, syntheticOwner: false }, 'vod:2': { id: 2, syntheticOwner: true },
    'vod:3': { id: 3, syntheticOwner: null }, 'clip:4': { id: 4, syntheticOwner: false } };
const names = /^(vod|clip)-(\d{1,15})-\d{10,}\.(mp4|webm)$/;
const serve = (kind) => (_req, _res, opts = {}) => { served = { kind, robots: opts.robots || 'noindex', noStore: !!opts.noStore }; };
const db = { async get(sql, args) {
    calls.push(args[0]);
    if (fail) throw Error('fixture lookup unavailable');
    const kind = /\bFROM clips\b/i.test(sql) ? 'clip' : 'vod';
    return rows[`${kind}:${args[0]}`];
} };
const aiTraining = { enabled: () => enabled,
    ownersOfRecord: async (_kind, row) => [row.syntheticOwner],
    mayTrain: async (owners, opts) => { assert.equal(opts.wait, false, 'metadata uses the existing non-waiting choice'); return owners.every(o => o !== undefined && o !== false); },
    robots: (base, train) => train ? base : noAi(base) };
vm.runInNewContext(src.slice(start, end), {
    router: { get: (_route, ...handlers) => { handler = handlers.at(-1); } }, optionalIdentity: () => {}, sharingLib: { attachViewer: () => {} },
    path, db, aiTraining, drill: { refuseBytes: () => false }, console,
    require(name) {
        if (name.endsWith('/private-pictures')) return { gate: async () => ({ allowed: true, private: false }) };
        if (name.endsWith('/preview-service')) return { NAME_RE: names, servePreview: serve('preview') };
        if (name.endsWith('/thumbnail-service')) return { serveThumbnail: serve('thumbnail') };
        throw Error('unexpected module in isolated picture metadata fixture');
    },
});
const picture = async (id) => { served = null; await handler({ params: { id } }, { set() {} }); return served; };
(async () => {
    assert.deepEqual(await picture('vod-1-1700000000000.jpg'), { kind: 'thumbnail', robots: NOAI, noStore: false });
    for (const ext of ['mp4','webm']) assert.deepEqual(await picture(`vod-1-1700000000000.${ext}`), { kind: 'preview', robots: NOAI, noStore: false });
    assert.equal((await picture('clip-4-1700000000000.jpg')).robots, NOAI);
    assert.equal((await picture('clip-4-1700000000000.webm')).robots, NOAI);
    assert.equal((await picture('vod-2-1700000000000.jpg')).robots, 'noindex');
    assert.equal((await picture('vod-2-1700000000000.mp4')).robots, 'noindex');
    assert.equal((await picture('vod-3-1700000000000.jpg')).robots, 'noindex');
    assert.equal((await picture('vod-3-1700000000000.webm')).robots, 'noindex');
    assert.equal((await picture('vod-9-1700000000000.jpg')).robots, NOAI, 'unknown owner does not imply opt-in');
    fail = true;
    assert.equal((await picture('vod-1-1700000000000.mp4')).robots, NOAI, 'lookup refused: keep privacy signal');
    fail = false;
    const before = calls.length;
    assert.equal((await picture('stream-example.jpg')).robots, 'noindex', 'non-recording picture unchanged');
    enabled = false;
    assert.equal((await picture('vod-1-1700000000000.jpg')).robots, 'noindex', 'disabled means unchanged');
    assert.equal(calls.length, before, 'no owner lookup when not applicable or disabled');
    // Execute the actual header writers with only fabricated stat metadata. HEAD writes no bytes; the preview's
    // byte sink is a no-op. Both keep the original default and the new supplied signal.
    const thumbSource = fs.readFileSync(path.join(__dirname, '../server/thumbnails/thumbnail-service.js'), 'utf8');
    const thumbStart = thumbSource.indexOf('async function sendFile(');
    const thumbEnd = thumbSource.indexOf('\n// A recording', thumbStart);
    assert.ok(thumbStart >= 0 && thumbEnd > thumbStart);
    const sendFile = vm.runInNewContext(`(${thumbSource.slice(thumbStart, thumbEnd).trim()})`, {});
    const previewSource = fs.readFileSync(path.join(__dirname, '../server/thumbnails/preview-service.js'), 'utf8');
    const previewStart = previewSource.indexOf('async function servePreview(');
    const previewEnd = previewSource.indexOf('\nmodule.exports', previewStart);
    assert.ok(previewStart >= 0 && previewEnd > previewStart);
    const preview = vm.runInNewContext(`(${previewSource.slice(previewStart, previewEnd).trim()})`, {
        path, NAME_RE: names, PREVIEW_DIR: '/synthetic', CONTENT_TYPE: { mp4: 'video/mp4', webm: 'video/webm' },
        require: () => ({ refuseBytes: () => false }), fs: { statSync: () => ({ isFile: () => true, size: 10 }) },
        itemServable: async () => true, parseRange: () => null, pipeFile: () => {},
    });
    for (const tag of ['noindex', NOAI]) {
        let headers;
        await sendFile({ method: 'HEAD' }, { writeHead(_status, h) { headers = h; }, end() {} }, { stat: { size: 10 } }, 'image/jpeg', 'synthetic-cache', tag);
        assert.equal(headers['X-Robots-Tag'], tag);
        assert.equal(headers['Content-Length'], '10');
        assert.equal(headers['Cache-Control'], 'synthetic-cache');
        let previewHeaders = {};
        const res = { set(k, v) { if (typeof k === 'object') Object.assign(previewHeaders, k); else previewHeaders[k] = v; return this; }, status() { return this; } };
        await preview({ params: { id: 'vod-1-1700000000000.mp4' }, headers: {} }, res, { robots: tag });
        assert.equal(previewHeaders['X-Robots-Tag'], tag);
        assert.equal(previewHeaders['Content-Length'], '10');
        assert.equal(previewHeaders['Cache-Control'], 'public, max-age=604800, immutable');
    }
    console.log('thumbnail-training-signals: ok');
})().catch(e => { console.error(e); process.exitCode = 1; });
