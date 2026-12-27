'use strict';
// B2 crawler allowances survive a process reset and leave other stores open.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

(async () => {
    const share = require('../server/placement/crawler-share');
    for (const [ua, name] of [
        ['Mozilla/5.0 (compatible; ClaudeBot/1.0)', 'claudebot'],
        ['Mozilla/5.0 (compatible; meta-externalagent/1.1)', 'meta-externalagent'],
        ['Amazonbot-Video/0.1', 'amazonbot-video'], ['Mozilla/5.0 Chrome/159.0', null],
        ['OpenVibe.AI/0.1', null], ['', null],
    ]) assert.strictEqual(share.crawlerOf(ua), name, ua);
    const req = (ua, range, method = 'GET') => ({ method, headers: { 'user-agent': ua, ...(range ? { range } : {}) } });
    assert.deepStrictEqual([share.askedBytes(req('x'), 1000), share.askedBytes(req('x', 'bytes=0-99'), 1000),
        share.askedBytes(req('x', 'bytes=900-'), 1000), share.askedBytes(req('x', 'bytes=-50'), 1000),
        share.askedBytes(req('x', null, 'HEAD'), 1000)], [1000, 100, 100, 50, 0]);

    if (!globalThis.__ovMediaTestDb) process.env.MEDIA_PGLITE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-crawler-share-'));
    const db = require('../server/db/database');
    const storage = require('../server/vod/vod-storage');
    await db.initDb();
    await storage.tierConfig.init(storage.DEFAULTS);
    const noon = Date.parse('2026-12-23T12:00:00Z');
    await db.run('DELETE FROM media_crawler_b2_read_days WHERE day IN (?, ?)', ['2026-12-23', '2026-12-24']);
    const take = (ua, extra = {}) => share.take(req(ua), { provider: 'b2', size: 2e9, now: noon, ...extra });
    assert.strictEqual((await take('ABot')).ok, true);
    share._reset();
    assert.strictEqual((await take('ABot')).ok, false, 'restart must not reset a 3 GB allowance');
    assert.deepStrictEqual(await take('ABot', { size: 2e9 }), { ok: false, crawler: 'abot', retryAfter: 12 * 3600 });
    assert.strictEqual((await take('ABot', { provider: 'r2' })).ok, true, 'R2 is not byte limited');
    assert.strictEqual((await take('ABot', { provider: 'local' })).ok, true, 'local disk is not byte limited');
    assert.strictEqual((await take('Mozilla/5.0 Safari')).ok, true, 'people have no crawler share');
    assert.strictEqual((await take('BBot', { count: false })).ok, true, 'an edge hop is not counted');
    assert.strictEqual((await take('BBot')).ok, true);
    assert.strictEqual((await take('CBot')).ok, true);
    assert.strictEqual((await take('DBot')).ok, true);
    assert.strictEqual((await take('EBot', { size: 3e9 })).ok, false, '10 GB daily total is shared');
    assert.deepStrictEqual(await share.snapshot(noon), { day: '2026-12-23', total_gb: 8,
        crawlers: { abot: 2, bbot: 2, cbot: 2, dbot: 2 } });
    assert.strictEqual((await take('FBot', { size: 0 })).ok, false, 'an unknown file size cannot bypass the quota');
    const reads = require('../server/placement/b2-reads');
    reads.add('b2', 'verify', 112e9, { now: noon });
    assert.strictEqual((await take('FBot', { size: 1e9 })).ok, false, 'recorded B2 use at 60% closes crawler reads');
    reads._reset();
    const response = { headers: {}, set(v) { Object.assign(this.headers, v); return this; },
        status(v) { this.code = v; return this; }, type(v) { this.mime = v; return this; }, send(v) { this.body = v; return this; } };
    share.refuse(response, { retryAfter: 60 }, '/v/42/transcript.json');
    assert.strictEqual(response.code, 429);
    assert.strictEqual(response.headers['Retry-After'], '60');
    assert.match(response.body, /light version is at \/v\/42\/transcript\.json\./);
    assert.strictEqual(response.body.trim().split('\n').length, 1, 'the refusal is one line');
    assert.strictEqual((await take('ABot', { now: noon + 86400e3 })).ok, true, 'allowance resets on next UTC day');

    // clip-refusal-preserves-source: /c/:id and /v/:id share one refusal. A refused clip's light version is the
    // transcript of the VOD it was cut from (clip 17 of VOD 92, never the unrelated VOD 17), and no link at all when
    // that transcript is not open to everyone (a clips-only, private or unlisted source, or a source shared with
    // specific people), so a refusal never names another item or a 404.
    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });
    const vod = (id, visibility, extra = '') => db.run(`INSERT INTO vods (id, app_id, user_id, title, file_path, is_public, visibility, is_recording, storage_provider, storage_key, file_size${extra ? ', clips_only' : ''})
        OVERRIDING SYSTEM VALUE VALUES (?, 'live', 5, 'V', ?, ?, ?, 0, 'b2', ?, 5000000000${extra ? ', 1' : ''})`, [id, `vod-live-${id}.mp4`, visibility === 'private' ? 0 : 1, visibility, `vods/vod-live-${id}.mp4`]);
    for (const [id, visibility, clipsOnly] of [[92, 'public'], [17, 'public'], [93, 'public', true], [94, 'private'], [95, 'unlisted'], [96, 'public']]) await vod(id, visibility, clipsOnly);
    for (const [id, source] of [[17, 92], [23, 93], [24, 94], [25, 95], [26, 96], [27, null]]) {
        await db.run(`INSERT INTO clips (id, app_id, user_id, vod_id, title, status, visibility, is_public, file_path, storage_provider, storage_key)
            OVERRIDING SYSTEM VALUE VALUES (?, 'live', 5, ?, 'C', 'ready', 'public', 1, ?, 'b2', ?)`, [id, source, `/nowhere/clip-${id}.mp4`, `clips/clip-${id}.mp4`]);
    }
    let r2 = new Set();
    storage.isRemote = () => true;
    storage.resolvePlayback = async (record, opts = {}) => ((opts.exclude || []).includes('b2')
        ? (r2.has(record.id) ? { kind: 'redirect', provider: 'r2', url: `https://r2.test/${record.id}` } : null)
        : { kind: 'redirect', provider: 'b2', url: `https://b2.test/${record.id}` });
    const http = require('http');
    const express = require('express');
    const app = express();
    app.locals.sharing = { shareOf: async (kind, id) => (kind === 'vod' && id === 96 ? { audience: 'people' } : null), canView: async () => true };
    app.use('/', require('../server/public/routes'));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const bot = { accept: 'video/*', 'user-agent': 'Mozilla/5.0 (compatible; ExampleBot/1.0)' };
        const get = async (p) => { const res = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { headers: bot, redirect: 'manual' });
            return { status: res.status, location: res.headers.get('location'), body: await res.text() }; };
        // A clip row has no file_size: an unknown size is refused for a crawler on B2 (take() above).
        const clip17 = await get('/c/17');
        assert.strictEqual(clip17.status, 429);
        assert.match(clip17.body, /light version is at \/v\/92\/transcript\.json\.$/m, 'a clip links its own source VOD');
        assert.ok(!clip17.body.includes('/v/17/'), 'a clip id is not a VOD id');
        const vod92 = await get('/v/92');
        assert.strictEqual(vod92.status, 429);
        assert.match(vod92.body, /light version is at \/v\/92\/transcript\.json\.$/m, 'a VOD links its own transcript');
        for (const id of [23, 24, 25, 26, 27]) {
            const res = await get(`/c/${id}`);
            assert.strictEqual(res.status, 429, `clip ${id}`);
            assert.ok(!res.body.includes('/transcript.json') && !res.body.includes('light version'), `clip ${id} names no light version: ${res.body}`);
            assert.strictEqual(res.body.trim().split('\n').length, 1);
        }
        assert.strictEqual(await share.lightUrl('clip', { vod_id: 92 }, { sharing: { shareOf: async () => { throw new Error('down'); } } }), null, 'a failed share read names no link');
        r2 = new Set([17]);
        assert.deepStrictEqual([(await get('/c/17')).status, (await get('/c/17')).location], [302, 'https://r2.test/17'], 'another copy serves the refused read');
    } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }
    console.log('crawler share: all checks passed');
})().catch((err) => { console.error(err); process.exitCode = 1; });
