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
    console.log('crawler share: all checks passed');
})().catch((err) => { console.error(err); process.exitCode = 1; });
