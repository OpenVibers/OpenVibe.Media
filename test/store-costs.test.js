'use strict';
// What each store costs a month (server/placement/store-costs.js): the price table with its day and page,
// each store's bill for the copies it holds, every item in one store, an unknown size never counted as $0,
// the tenant scope, a price revision made before the price pages were recorded, /me/ops and the admin /tiers.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-store-costs-'));
    for (const k of ['VOD_PATH', 'CLIPS_PATH', 'PASTES_PATH', 'THUMBNAILS_PATH', 'FILES_PATH', 'OBJECTS_PATH', 'ASSETS_PATH']) {
        process.env[k] = path.join(tmp, k); fs.mkdirSync(process.env[k], { recursive: true });
    }
    for (const k of Object.keys(process.env)) if (/^MEDIA_(B2|R2)_/.test(k)) delete process.env[k];
    process.env.MEDIA_PGLITE_DIR = path.join(tmp, 'pglite');   // run alone too, like placement-cost-tiers
    process.env.DATABASE_URL = '';
    const db = require('../server/db/database');
    await db.initDb();
    const model = require('../server/objects/model');
    const storage = require('../server/vod/vod-storage');
    await storage.tierConfig.init(storage.DEFAULTS);
    await require('../server/objects/tier-policy').init();
    await require('../server/placement/storage-policy').init();
    const costTiers = require('../server/placement/cost-tiers');
    await costTiers.init({ log: { info() {}, warn() {}, error() {} } });
    const storeCosts = require('../server/placement/store-costs');
    const near = (a, b, what) => assert.ok(a !== null && Math.abs(a - b) < 1e-9, `${what}: ${a} != ${b}`);

    // ── Prices: one table, each paid store with the day its page was read and the page ──
    const p = Object.fromEntries(storeCosts.prices().map(x => [x.store, x]));
    assert.deepStrictEqual(Object.keys(p), ['local', 'r2', 'b2']);
    assert.strictEqual(p.r2.usd_per_gb_month, 0.015);
    assert.strictEqual(p.b2.usd_per_gb_month, 0.00695);
    assert.strictEqual(p.local.usd_per_gb_month, 0);
    for (const s of ['r2', 'b2']) {
        assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(p[s].checked_on), `${s} has the day its price was read`);
        assert.ok(/^https:\/\//.test(p[s].source_url), `${s} links its price page`);
    }
    console.log('✅ prices: one table with day and page');

    // ── The bills: free GB off first, decimal GB; every item once in one store ──
    let m = storeCosts.monthly({ local: 100e9, r2: 30e9, b2: 200e9, all: 250e9 });
    const by = (list) => Object.fromEntries(list.map(x => [x.store, x.usd]));
    near(by(m.stores).local, 0, 'our disk');
    near(by(m.stores).r2, 20 * 0.015, 'R2: 30 GB less 10 free');
    near(by(m.stores).b2, 190 * 0.00695, 'B2: 200 GB less 10 free');
    near(m.total_usd, 0.3 + 1.3205, 'total');
    near(by(m.if_all_in).r2, 240 * 0.015, 'everything in R2');
    near(by(m.if_all_in).b2, 240 * 0.00695, 'everything in B2');
    near(by(m.if_all_in).local, 0, 'everything on our disk');
    m = storeCosts.monthly({ local: 0, r2: 5e9, b2: 0, all: 5e9 });
    near(m.total_usd, 0, 'under the free 10 GB');
    console.log('✅ bills per store and every item in one store');

    // ── An unknown size is unknown, never $0 ──
    m = storeCosts.monthly({ local: 1e9, r2: null, b2: 50e9, all: 51e9 });
    assert.strictEqual(by(m.stores).r2, null, 'a failed count is not free');
    assert.strictEqual(m.total_usd, null, 'and the total cannot be known');
    near(by(m.stores).b2, 40 * 0.00695, 'the known store still has its bill');
    m = storeCosts.monthly({ local: 1, r2: 2, b2: 3 });
    assert.deepStrictEqual(m.if_all_in.map(x => x.usd), [null, null, null], 'no item count, no what-if');
    m = storeCosts.monthly(undefined);
    assert.ok(m.total_usd === null && m.stores.every(x => x.usd === null && x.bytes === null));
    console.log('✅ an unknown size costs null');

    // ── From the copies the database records, per tenant ──
    await db.upsertApp({ app_id: 'live', name: 'OpenVibe.Live', api_key: 'live-key-costs' });
    await db.upsertApp({ app_id: 'tools', name: 'OpenVibe.Tools', api_key: 'tools-key-costs' });
    const make = async (app, bytes, copies) => {
        const id = await model.createObject({ app_id: app, kind: 'vod', visibility: 'public', lifecycle_status: 'ready', mime_type: 'video/mp4', size_bytes: bytes });
        for (const [provider, state] of copies) await model.upsertLocation(id, { provider, key: `k/${id}/${provider}`, bucket: provider === 'local' ? null : 'b', state, size_bytes: bytes });
        return id;
    };
    await make('live', 40e9, [['local', 'present'], ['b2', 'present']]);   // on our disk with its archive copy
    await make('live', 20e9, [['r2', 'present'], ['b2', 'present']]);
    await make('live', 7e9, [['b2', 'missing']]);                           // recorded missing: holds nothing
    await make('tools', 3e9, [['local', 'pending']]);
    let rec = await storeCosts.recorded('live');
    assert.deepStrictEqual(rec, { local: 40e9, r2: 20e9, b2: 60e9, all: 60e9, unsized: { local: 0, r2: 0, b2: 0, all: 0 } }, 'live: two copies of one item count once in all');
    rec = await storeCosts.recorded('tools');
    assert.deepStrictEqual(rec, { local: 3e9, r2: 0, b2: 0, all: 3e9, unsized: { local: 0, r2: 0, b2: 0, all: 0 } }, 'tools sees only its own');
    rec = await storeCosts.recorded(null);
    assert.deepStrictEqual(rec, { local: 43e9, r2: 20e9, b2: 60e9, all: 63e9, unsized: { local: 0, r2: 0, b2: 0, all: 0 } }, 'every tenant');
    console.log('✅ recorded copies, per tenant, missing copies left out');

    // ── A copy sized apart from its item, measured later (the review on c0278003) ──
    // A clip whose file is only in B2 is born as an object of size 0 with a pending B2 copy of no size
    // (model.clipProjection): that zero is a placeholder, not a size. Until verification measures the copy, the
    // store and every item in one store are unknown, never 0 bytes and $0; a failed verification changes nothing;
    // once measured, the copy's size counts for the store and for the item.
    await db.upsertApp({ app_id: 'wiki', name: 'OpenVibe.Wiki', api_key: 'wiki-key-costs' });
    const clipId = Number((await db.run(`INSERT INTO clips (app_id, user_id, title, file_path, storage_provider, storage_key, status, is_public, visibility)
        VALUES ('wiki', 5, 'remote clip', ?, 'b2', 'clips/remote-clip.mp4', 'ready', 1, 'public') RETURNING id`, [path.join(tmp, 'gone', 'remote-clip.mp4')])).lastInsertRowid);
    await model.syncClip(clipId);
    const clipObj = await db.get("SELECT o.id, o.size_bytes FROM media_objects o JOIN clips c ON c.object_id = o.id WHERE c.id = ?", [clipId]);
    assert.strictEqual(Number(clipObj.size_bytes), 0, 'the clip is born with the placeholder size 0');
    const clipLocs = await model.listLocations(clipObj.id);
    assert.deepStrictEqual(clipLocs.map(l => [l.provider, l.state, l.size_bytes]), [['b2', 'pending', null]], 'and one pending B2 copy of no size');
    const wikiCosts = async () => storeCosts.monthly(await storeCosts.recorded('wiki'));
    const unknownWiki = async (what) => {
        for (let i = 0; i < 2; i++) {                                          // read twice: still unknown
            const w = await wikiCosts();
            const b2 = w.stores.find(x => x.store === 'b2');
            assert.ok(b2.bytes === null && b2.usd === null && b2.unsized_copies === 1, `${what}: B2 is unknown, not 0 bytes`);
            assert.strictEqual(w.total_usd, null, `${what}: the total is unknown`);
            assert.ok(w.all_bytes === null && w.unsized_items === 1, `${what}: all items are unknown`);
            assert.deepStrictEqual(w.if_all_in.map(x => x.usd), [null, null, null], `${what}: no store's what-if is $0`);
            const r = await ops.report({ appId: 'wiki' });                     // the page reads the same, scoped to wiki
            assert.deepStrictEqual(r.tiering.store_costs, w, `${what}: /me/ops carries it`);
            const h = pages.renderOps({ person: { subject: 'usr_x', username: 'staff' }, report: r, canRecompute: false });
            assert.ok(h.includes('1 copy not measured yet') && h.includes('1 item is not measured yet'), `${what}: the page says why`);
        }
    };
    const ops = require('../server/me/ops');
    const pages = require('../server/me/pages');
    const reconcile = require('../server/objects/reconcile');
    await unknownWiki('before verification');
    await reconcile.reconcile({ verify: true, appId: 'wiki', head: async () => { throw new Error('B2 timed out'); } });
    await unknownWiki('after a failed verification');
    await reconcile.reconcile({ verify: true, appId: 'wiki', head: async () => ({ size: 30e9 }) });
    rec = await storeCosts.recorded('wiki');
    assert.deepStrictEqual(rec, { local: 0, r2: 0, b2: 30e9, all: 30e9, unsized: { local: 0, r2: 0, b2: 0, all: 0 } }, 'the measured copy is the store and the item');
    const w = await wikiCosts();
    near(w.stores.find(x => x.store === 'b2').usd, 20 * 0.00695, 'B2 bills the measured 30 GB');
    near(w.if_all_in.find(x => x.store === 'r2').usd, 20 * 0.015, 'every item in R2: 30 GB, not $0');
    near(w.if_all_in.find(x => x.store === 'b2').usd, 20 * 0.00695, 'every item in B2: 30 GB, not $0');
    // A known item size still counts once, and a copy measured apart from it (a short copy) bills what it holds.
    const sized = await model.createObject({ app_id: 'wiki', kind: 'file', visibility: 'public', lifecycle_status: 'ready', mime_type: 'image/png', size_bytes: 12e9 });
    await model.upsertLocation(sized, { provider: 'local', key: `k/${sized}/local`, state: 'present', size_bytes: 12e9 });
    await model.upsertLocation(sized, { provider: 'r2', key: `k/${sized}/r2`, bucket: 'b', state: 'corrupt', size_bytes: 11e9 });
    rec = await storeCosts.recorded('wiki');
    assert.deepStrictEqual(rec, { local: 12e9, r2: 11e9, b2: 30e9, all: 42e9, unsized: { local: 0, r2: 0, b2: 0, all: 0 } }, 'each copy its own size, each item once');
    console.log('✅ a placeholder size is unknown until measured; the measured copy counts');

    // ── /me/ops shows it, scoped like the page ──
    const rep = await ops.report({ appId: 'live' });
    near(rep.tiering.store_costs.stores.find(x => x.store === 'r2').usd, 10 * 0.015, 'the report bills live\'s R2 copies');
    near(rep.tiering.store_costs.if_all_in.find(x => x.store === 'b2').usd, 50 * 0.00695, 'and live\'s items all in B2');
    const html = pages.renderOps({ person: { subject: 'usr_x', username: 'staff' }, report: rep, canRecompute: false });
    for (const want of ['Cost a month by store', 'If every item stood in one store', 'Storage prices', '$0.15', '$0.35', 'already paid',
        'href="https://developers.cloudflare.com/r2/pricing/"', 'href="https://www.backblaze.com/cloud-storage/pricing"', p.r2.checked_on]) {
        assert.ok(html.includes(want), `/me/ops shows ${want}`);
    }
    console.log('✅ /me/ops shows the bills and the prices');

    // ── The admin /tiers answer (what Live's storage page reads) carries the same, service-wide ──
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/admin/storage', require('../server/admin/routes'));
    const server = await new Promise((ok) => { const x = app.listen(0, '127.0.0.1', () => ok(x)); });
    const get = (u) => new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${server.address().port}${u}`, { headers: { Authorization: 'Bearer tools-key-costs' } }, (res) => {
            const b = []; res.on('data', (c) => b.push(c)); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(b).toString() || '{}') }));
        }).on('error', reject);
    });
    const t = await get('/api/v1/tools/admin/storage/tiers');
    assert.strictEqual(t.status, 200, JSON.stringify(t.json));
    assert.strictEqual(t.json.storeCosts.all_bytes, 63e9 + 42e9, 'service-wide, like the bill');
    near(t.json.storeCosts.total_usd, (31 - 10) * 0.015 + (90 - 10) * 0.00695, 'total of every store');
    assert.ok(t.json.storeCosts.prices.find(x => x.store === 'b2').source_url);
    console.log('✅ admin /tiers carries the bills');

    // ── /buckets: a bucket scan that failed makes the month unknown, never the other bucket's bill alone ──
    const realUsage = storage.getBucketUsage, realStatus = storage.bucketStatus;
    storage.bucketStatus = async () => ({});
    storage.getBucketUsage = async () => ({ b2: { configured: true, bucket: 'b', error: 'ListObjectsV2 timed out' }, r2: { configured: true, bucket: 'r', objects: 3, bytes: 40e9, prefixes: {} } });
    let bk = await get('/api/v1/tools/admin/storage/buckets');
    assert.strictEqual(bk.status, 200, JSON.stringify(bk.json));
    assert.strictEqual(bk.json.costs.b2, null, 'the failed bucket has no bill');
    near(bk.json.costs.r2.storageMonthly, 30 * 0.015, 'the scanned bucket keeps its own');
    assert.strictEqual(bk.json.costs.totalStorageMonthly, null, 'the month is unknown, not R2 alone');
    assert.deepStrictEqual(bk.json.costs.unknown, ['b2'], 'and it names the bucket');
    storage.getBucketUsage = async () => ({ b2: { configured: false }, r2: { configured: true, bucket: 'r', objects: 3, bytes: 40e9, prefixes: {} } });
    bk = await get('/api/v1/tools/admin/storage/buckets');
    near(bk.json.costs.totalStorageMonthly, 30 * 0.015, 'a bucket that is not configured costs nothing');
    assert.deepStrictEqual(bk.json.costs.unknown, []);
    storage.getBucketUsage = async () => ({ r2: { configured: true, bucket: 'r', objects: 3, bytes: 40e9, prefixes: {} } });
    bk = await get('/api/v1/tools/admin/storage/buckets');
    assert.strictEqual(bk.json.costs.totalStorageMonthly, null, 'a bucket with no usage at all is not free');
    storage.getBucketUsage = realUsage; storage.bucketStatus = realStatus;
    server.close();
    console.log('✅ /buckets: a failed scan leaves the month unknown');

    // ── A revision made before the price pages were recorded still reads with them ──
    const old = JSON.parse(JSON.stringify(costTiers.DEFAULTS));
    delete old.sources;
    old.b2.storagePerGbMonth = 0.006;
    await costTiers.get().apply(old, { actor: { type: 'service', id: 'media-test' }, reason: 'a revision without sources' });
    const after = Object.fromEntries(storeCosts.prices().map(x => [x.store, x]));
    assert.strictEqual(after.b2.usd_per_gb_month, 0.006, 'the revised price');
    assert.ok(after.b2.source_url && after.r2.checked_on, 'the page and day are still shown');
    // A source that is not https is refused.
    const bad = JSON.parse(JSON.stringify(costTiers.DEFAULTS));
    bad.sources.r2.url = 'javascript:alert(1)';
    await assert.rejects(() => costTiers.get().apply(bad, { actor: { type: 'service', id: 'media-test' }, reason: 'bad link' }));
    console.log('✅ older revisions keep the table; only https pages');

    costTiers._reset();
    console.log('store-costs: all checks passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
