'use strict';
// GET /api/ready takes its `db` check from the store the app was given: the database module (its
// process-wide handle, as server/index.js passes it) or an openvibe-sdk/db handle itself, PGlite or
// PostgreSQL (MEDIA_TEST_STORE=pg). A working store is never reported failed or degraded; a broken
// one still fails, by name.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-ready-store-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    for (const k of ['MEDIA_B2_ENDPOINT', 'MEDIA_B2_BUCKET', 'MEDIA_R2_ENDPOINT', 'MEDIA_R2_BUCKET', 'EVENTS_URL', 'VALKEY_URL']) process.env[k] = '';
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), PASTES_PATH: dir('pastes'), THUMBNAILS_PATH: dir('thumbnails'),
        FILES_PATH: dir('files'), OBJECTS_PATH: dir('objects'), ASSETS_PATH: dir('assets'),
        MEDIA_PUBLIC_URL: 'https://media.test', OV_NETWORK_URL: 'http://127.0.0.1:9',
    });

    const db = require('../server/db/database');
    const config = require('../server/config');
    const observability = require('../server/observability');
    const handle = db.getDb();
    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });
    const store = process.env.MEDIA_TEST_STORE === 'pg' ? 'postgresql' : 'pglite';
    assert.strictEqual(handle.store, store, 'the test fixture is the store this run names');

    const readiness = (supplied) => observability.createMediaReadiness({
        release: 'x', db: supplied, config,
        auth: { jwksLoaded: () => true }, recorder: { activeCount: () => 0 },
        events: { status: () => ({ enabled: false }) }, remote: { configured: () => false },
    });
    const healthy = (body, label) => {
        assert.strictEqual(body.checks.db.status, 'ok', `${label}: ${JSON.stringify(body.checks.db)}`);
        assert.deepStrictEqual([body.checks.db.detail.store, body.checks.db.detail.apps], [store, 1], label);
        assert.strictEqual(body.ready, true, label);
        assert.strictEqual(body.status, 'ready', `${label}: a working ${store} store is not degraded (${body.degraded})`);
        assert.ok(!body.failed.includes('db') && !body.degraded.includes('db'), label);
        assert.strictEqual(body.recordings_untracked_in_progress, 0, `${label}: the protected-session count reads the same store`);
    };

    // The database module, as server/index.js passes it.
    healthy(await readiness(db).run(), 'database module');

    // The openvibe-sdk/db handle the app serves from, supplied directly.
    healthy(await readiness(handle).run(), `${store} handle`);

    // A handle without ready() of its own: a real round trip on it, still named.
    const bare = { store: handle.store, prepare: (sql) => handle.prepare(sql) };
    healthy(await readiness(bare).run(), `${store} handle without ready()`);

    // The gauges read the supplied store too.
    const gauges = new Map();
    const registry = { gauge: (spec) => { gauges.set(spec.name, spec.collect); }, counter: () => ({ inc: () => {} }), histogram: () => ({ observe: () => {} }) };
    observability.domainMetrics(registry, { db: handle, recorder: { activeCount: () => 0 }, events: { status: () => ({ enabled: false }) } });
    assert.strictEqual(Number(await gauges.get('media_uploads_open')()), 0);
    assert.strictEqual(await gauges.get('media_objects_no_good_copy')(), 0);
    assert.ok(Number.isFinite(await gauges.get('media_objects_no_good_copy_as_of_timestamp_seconds')()));

    // A healthy store whose first expensive count is still in flight must
    // distinguish unknown from zero (the check is optional, not a hard failure).
    const copyReport = require('../server/objects/copy-report');
    let finish;
    const waiting = new Promise((resolve) => { finish = resolve; });
    const cold = { store: handle.store, prepare: (sql) => sql === copyReport.NO_GOOD_COPY_GROUPED_SQL
        ? { all: () => waiting } : handle.prepare(sql) };
    copyReport.noGoodCopyReader(cold, { keepMs: 300_000, now: () => 1000, log: { warn() {} } });
    const coldReady = readiness(cold);
    const pending = await coldReady.run();
    assert.strictEqual(pending.ready, true);
    assert.ok(pending.degraded.includes('object_copies'));
    assert.deepStrictEqual([pending.checks.object_copies.detail.no_good_copy, pending.checks.object_copies.detail.as_of], [null, null]);
    finish([]);
    await new Promise(setImmediate);
    const known = await coldReady.run();
    assert.strictEqual(known.checks.object_copies.status, 'ok');
    assert.deepStrictEqual([known.checks.object_copies.detail.no_good_copy, known.checks.object_copies.detail.as_of], [0, new Date(1000).toISOString()]);

    // A store that cannot answer is still not ready, named, with the reason.
    const broken = { store: handle.store, prepare: () => ({ get: async () => { throw new Error('connection refused'); }, all: async () => { throw new Error('connection refused'); } }) };
    let body = await readiness(broken).run();
    assert.strictEqual(body.ready, false);
    assert.deepStrictEqual(body.failed, ['db']);
    assert.strictEqual(body.checks.db.error, `${store}: connection refused`);
    body = await readiness({ ...handle, ready: async () => ({ ok: false, error: `${store}: timeout` }) }).run();
    assert.deepStrictEqual([body.ready, body.checks.db.error], [false, `${store}: timeout`]);

    // Anything else is a wiring mistake, refused at once rather than reported as a database outage.
    assert.throws(() => readiness({}), /database module or an openvibe-sdk\/db handle/);

    fs.rmSync(tmp, { recursive: true, force: true });
    console.log(`✅ /api/ready asks the supplied ${store} store: module or handle, ready() or a round trip; a working store is ready, a broken one fails by name`);
})().catch((err) => { console.error(err); process.exit(1); });
