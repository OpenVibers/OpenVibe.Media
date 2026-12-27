'use strict';
// Filled isolated migrated fixture; no actual storage or production database.
// Compare the same grouped anti-join before and after the proposed indexes.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const db = require('../server/db/database');
const copyReport = require('../server/objects/copy-report');

(async () => {
    const handle = db.getDb();
    const owner = globalThis.__ovMediaTestDbAsOwner;
    const migration = fs.readFileSync(path.join(__dirname, '../migrations/0062_no_good_copy_indexes.sql'), 'utf8');
    // Explicitly drop only the new indexes on the temporary test schema.
    await owner('DROP INDEX idx_media_objects_no_good_copy, idx_media_locations_good_copy');
    await handle.query(`INSERT INTO media_objects(id, app_id, namespace, kind, lifecycle_status, metadata, content_hash)
        SELECT 'fixture-' || i, 'tenant-' || (i % 5), 'fixture', 'asset',
            CASE WHEN i % 10 = 0 THEN 'uploading' ELSE 'ready' END,
            CASE WHEN i % 11 = 0 THEN jsonb_build_object('virtual', true, 'fixture', repeat(md5(i::text), 26))::text
                 WHEN i % 13 = 0 THEN 'invalid-json'
                 ELSE jsonb_build_object('fixture', repeat(md5(i::text), 26))::text END,
            CASE WHEN i % 17 = 0 THEN NULL ELSE md5(i::text) END
        FROM generate_series(1, 30000) AS i`);
    await handle.query(`INSERT INTO media_locations(object_id, provider, key, state, checksum)
        SELECT 'fixture-' || i, 'local', 'fixture', CASE WHEN i % 7 = 0 THEN 'missing' WHEN i % 9 = 0 THEN 'pending' ELSE 'present' END,
            CASE WHEN i % 19 = 0 THEN NULL WHEN i % 8 = 0 THEN 'stale' ELSE md5(i::text) END
        FROM generate_series(1, 30000) AS i WHERE i % 31 <> 0`);
    await handle.query(`INSERT INTO media_locations(object_id, provider, key, state, checksum)
        SELECT 'fixture-' || i, 'b2', 'fixture', 'present', md5(i::text) FROM generate_series(1, 30000) AS i WHERE i % 23 = 0`);
    await owner('VACUUM ANALYZE media_objects, media_locations');
    const query = copyReport.NO_GOOD_COPY_GROUPED_SQL;
    const explain = async () => {
        const row = await handle.prepare('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + query).get();
        const raw = row['QUERY PLAN'];
        return (typeof raw === 'string' ? JSON.parse(raw) : raw)[0];
    };
    const beforeRows = await handle.prepare(query).all();
    const before = await explain();
    await owner(migration);
    await owner('VACUUM ANALYZE media_objects, media_locations');
    const after = await explain();
    const afterRows = await handle.prepare(query).all();
    assert.deepStrictEqual(afterRows, beforeRows, 'indexes do not change scoped counts');
    const total = beforeRows.reduce((sum, r) => sum + Number(r.n), 0);
    assert.strictEqual(await copyReport.countNoGoodCopy(db), total, 'grouped counter matches exact original predicate');
    for (const r of beforeRows) assert.strictEqual(await copyReport.countNoGoodCopy(db, { appId: r.app_id }), Number(r.n));
    const nodes = (plan) => [{ node: plan['Node Type'], index: plan['Index Name'], rows: plan['Actual Rows'], heap: plan['Heap Fetches'], hits: plan['Shared Hit Blocks'], reads: plan['Shared Read Blocks'] }, ...(plan.Plans || []).flatMap(nodes)];
    console.log('EXPLAIN (ANALYZE, BUFFERS) before: ' + JSON.stringify({ ms: before['Execution Time'], nodes: nodes(before.Plan) }));
    console.log('EXPLAIN (ANALYZE, BUFFERS) after: ' + JSON.stringify({ ms: after['Execution Time'], nodes: nodes(after.Plan) }));
    console.log('same exact total ' + total + ' across ' + beforeRows.length + ' synthetic tenants');
})().catch((err) => { console.error(err); process.exit(1); });
