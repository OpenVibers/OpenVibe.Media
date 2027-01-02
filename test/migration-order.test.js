'use strict';
// A database migrated to main's last migration must boot on this release. openvibe-sdk/db refuses a migration whose
// number is older than one the database already applied ("0061 is older than applied migration 0062"), so a migration
// numbered into a gap below main's newest stops production at boot. A fresh database (CI) would not notice: there,
// every file runs in order. Keep the previous 0077 upgrade fixture and then apply 0078 on that migrated database,
// with retained synthetic qualifications. Each step must apply only its new migration.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDb } = require('openvibe-sdk/db');

const ROOT = path.join(__dirname, '..');
const MIGRATIONS = path.join(ROOT, 'migrations');
// The migration this release adds (media_jobs.worked_at: when a machine last did a job's work, work-machine.js).
const ADDED = /_media_jobs_worked_at\.sql$/;
const LIFETIME = /_unified_view_lifetime_membership\.sql$/;
const quiet = { log() {}, info() {}, warn() {}, error() {}, debug() {} };

(async () => {
    const files = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
    const added = files.filter((f) => ADDED.test(f));
    const lifetime = files.filter((f) => LIFETIME.test(f));
    assert.strictEqual(lifetime.length, 1, 'one migration adds lifetime view membership');
    assert.strictEqual(added.length, 1, `one migration adds media_jobs.worked_at (found ${added.join(', ') || 'none'})`);

    const ids = files.map((f) => (/^(\d{4,})_/.exec(f) || [])[1]).filter(Boolean);
    assert.deepStrictEqual(ids.filter((id, i) => ids.indexOf(id) !== i), [], 'no two migrations share a number');

    // The database immediately before the previous 0077 migration, preserving its existing fixture.
    const before = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-migration-order-'));
    for (const f of files) if (!added.includes(f) && f < lifetime[0]) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(before, f));
    const db = createDb({ pglite: true, service: 'media-migration-order-test', log: quiet });
    try {
        await db.migrate({ dir: before, log: quiet });
        const newest = (await db.many('SELECT max(id) AS id FROM ov_migrations'))[0].id;
        // Jobs the running release left (born before the column): one a machine put back after an attempt, one recovery
        // put back from a dead lease, one finished. Only the first carries a machine's work in updated_at.
        const job = (id, status, startedAt, updatedAt, code) => db.many(`INSERT INTO media_jobs (id, app_id, job_type, status, params, started_at, updated_at, error_code)
            VALUES ($1, 'live', 'object.remux', $2, '{}', $3, $4, $5) RETURNING id`, [id, status, startedAt, updatedAt, code]);
        await job('mjob_retried', 'queued', '2026-12-30 13:00:00', '2026-12-30 13:20:00', 'busy');
        await job('mjob_recovered', 'queued', '2026-12-30 13:00:00', '2026-12-30 13:20:00', 'interrupted');
        await job('mjob_done', 'succeeded', '2026-12-30 13:00:00', '2026-12-30 13:20:00', null);

        // The deploy: this checkout's migrations on that database.
        fs.copyFileSync(path.join(MIGRATIONS, added[0]), path.join(before, added[0]));
        const out = await db.migrate({ dir: before, log: quiet });
        assert.deepStrictEqual(out.applied.map((m) => m.id), [added[0].slice(0, 4)],
            `the deploy applies only ${added[0]}`);
        assert.ok(added[0].slice(0, 4) > newest, `${added[0]} is numbered after main's newest migration ${newest}`);
        const col = await db.many(`SELECT 1 FROM information_schema.columns
            WHERE table_schema = current_schema() AND table_name = 'media_jobs' AND column_name = 'worked_at'`);
        assert.strictEqual(col.length, 1, 'media_jobs.worked_at exists after the deploy');
        const worked = await db.many('SELECT id, worked_at FROM media_jobs ORDER BY id');
        assert.deepStrictEqual(worked.map((r) => [r.id, r.worked_at]), [['mjob_done', null], ['mjob_recovered', null], ['mjob_retried', '2026-12-30 13:20:00']],
            'an attempt put back before the deploy keeps its time; a recovered lease and a finished job get none');
        console.log(`migration order: a database at ${newest} migrates onto ${added[0]}`);
        // Retained viewer flags from an entirely fictional pre-membership schema.
        const actor = 'p:' + '1'.repeat(32);
        for (const [id, people, engaged, completed] of [['earlier',1,1,1], ['another',1,null,null], ['unqualified',null,null,null]]) {
            await db.query(`INSERT INTO content_view_actors (service,kind,item_id,actor,first_ms,people_ms,engaged_ms,completed_ms)
                VALUES ('fixture','clip',$1,$2,1,$3,$4,$5)`, [id,actor,people,engaged,completed]);
        }
        const next = await db.migrate({ dir: MIGRATIONS, log: quiet });
        // Main: the membership migration, then the ones after it (0079 the kept file previews, server/previews/).
        const later = files.filter((f) => f >= lifetime[0]).map((f) => f.slice(0, 4));
        assert.deepEqual(next.applied.map(m => m.id), later, 'the membership migration and the ones after it are applied to main');
        assert.strictEqual((await db.many("SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'media_file_previews'")).length, 1);
        assert.ok(lifetime[0].slice(0,4) > added[0].slice(0,4));
        const membership = await db.many('SELECT item_id,member_key,people,engaged,completed FROM content_view_lifetime_membership ORDER BY item_id');
        assert.deepEqual(membership.map(m=>[m.item_id,m.people,m.engaged,m.completed]),
            [['another',true,false,false],['earlier',true,true,true]], 'only retained qualifications transfer');
        assert.notEqual(membership[0].member_key,membership[1].member_key,'same synthetic actor has distinct item digests');
        console.log(`migration order: ${added[0]} migrates onto ${lifetime[0]} and keeps retained view qualifications`);
    } finally {
        await db.close().catch(() => {});
        fs.rmSync(before, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
