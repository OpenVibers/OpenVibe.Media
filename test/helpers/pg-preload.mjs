// Loaded with `node --import` into every test process (test/run.js): when needed, one migrated database for the process (ADR-035),
// PGlite by default or, with MEDIA_TEST_STORE=pg (npm run test:pg), the PostgreSQL + PgBouncer containers with roles
// and a schema of its own. server/db/database.js getDb() takes it on first use, so fixture users open no database
// themselves; the process ends with the test (a container schema is dropped by `scripts/test-services.sh down`).
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainThread } from 'node:worker_threads';

const require = createRequire(import.meta.url);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// These files either own another database or exercise rendering only. Keep them on the
// same runner and backend matrix without preparing a second, unused Media schema.
// h15-repair reuses the prepared PGlite fixture on the PGlite runner; under PostgreSQL it keeps its own
// PGlite because its temporary schema needs one session and PostgreSQL test connections rotate.
const independent = new Set([
    ...(process.env.MEDIA_TEST_STORE === 'pg' ? ['h15-repair.test.js'] : []),
    'indexnow.test.js',
    'migration-order.test.js',
    'n-1.test.js',
    'range-cap.test.js',
    'watch-timeline-chrome.test.js',
    'ops-names-chrome.test.js',
]);
const testFile = path.relative(path.join(root, 'test'), path.resolve(process.argv[1] || '.'));
// A worker thread (openvibe-shared/files readSafe reads a file in one) inherits --import but never opens the database.
if (isMainThread && !independent.has(testFile)) await prepareMediaDatabase();

async function prepareMediaDatabase() {
    const { createTestDb } = require('openvibe-sdk/testing');
    // openvibe-sdk >= 0.35.1 unrefs createTestDb's lease pg.Client (MEDIA_TEST_STORE=pg) and PGlite's alarm timers itself,
    // so a test file that ends without process.exit() exits.
    const t = await createTestDb({ migrations: path.join(root, 'migrations'), store: process.env.MEDIA_TEST_STORE || 'pglite', service: 'media', max: 4 });
    // Tests insert rows with small explicit ids. A PostgreSQL identity would continue after them, so generated ids
    // are set to start at 100000 here, clear of every id a test names.
    await t.db.prepare(`SELECT setval(seq::regclass, 100000) FROM (
                            SELECT pg_get_serial_sequence(quote_ident(table_name), column_name) AS seq
                            FROM information_schema.columns
                            WHERE table_schema = current_schema() AND is_identity = 'YES'
                         ) ids WHERE seq IS NOT NULL`).all();
    globalThis.__ovMediaTestDb = t.db;
    // Schema changes a test makes on purpose (a restore drill's copy from before a migration), as the schema's owner:
    // under PostgreSQL the test's own role is DML-only like production's service role ("must be owner of table"), so
    // they go over the owner's direct connection; PGlite has one role, the migrated handle.
    globalThis.__ovMediaTestDbAsOwner = t.store === 'postgresql' ? async (sql) => {
        const owner = require('openvibe-sdk/db').createDb({ url: t.directUrl, service: 'media-test-owner', max: 1, log: { info() {}, warn() {}, error() {}, debug() {} } });
        try { return await owner.query(sql); } finally { await owner.close(); }
    } : (sql) => t.db.query(sql);
    // The SDK leaves its PostgreSQL test lease and idle pool unref'd so tests do not linger.
    // Explicit teardown still waits for the lease socket's close event. Keep Node alive only for that
    // awaited cleanup, with a deadline so a stuck server fails the fixture instead of stalling the run.
    globalThis.__ovMediaTestDbClose = t.store === 'postgresql' ? async () => {
        let deadline;
        try {
            await Promise.race([
                new Promise((_, reject) => {
                    deadline = setTimeout(() => reject(new Error('Timed out closing the Media PostgreSQL test fixture')), 30_000);
                }),
                t.close(),
            ]);
        } finally {
            clearTimeout(deadline);
        }
    } : t.close;
}
