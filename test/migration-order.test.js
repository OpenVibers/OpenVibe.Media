'use strict';
// A database migrated to main's last migration must boot on this release. openvibe-sdk/db refuses a migration whose
// number is older than one the database already applied ("0061 is older than applied migration 0062"), so a migration
// numbered into a gap below main's newest stops production at boot. A fresh database (CI) would not notice: there,
// every file runs in order. This test builds the database production has, every migration except the one this
// release adds, then migrates it with this checkout as a deploy does: it must apply the new one and nothing else.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDb } = require('openvibe-sdk/db');

const ROOT = path.join(__dirname, '..');
const MIGRATIONS = path.join(ROOT, 'migrations');
// The migration this release adds (the vod row's "bytes being replaced" mark the health repair sets).
const ADDED = /_vod_bytes_replacing\.sql$/;
const quiet = { log() {}, info() {}, warn() {}, error() {}, debug() {} };

(async () => {
    const files = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
    const added = files.filter((f) => ADDED.test(f));
    assert.strictEqual(added.length, 1, `one migration adds vods.bytes_replacing_since (found ${added.join(', ') || 'none'})`);

    const ids = files.map((f) => (/^(\d{4,})_/.exec(f) || [])[1]).filter(Boolean);
    assert.deepStrictEqual(ids.filter((id, i) => ids.indexOf(id) !== i), [], 'no two migrations share a number');

    // The database as main left it: every migration but the added one, applied.
    const before = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-migration-order-'));
    for (const f of files) if (!added.includes(f)) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(before, f));
    const db = createDb({ pglite: true, service: 'media-migration-order-test', log: quiet });
    try {
        await db.migrate({ dir: before, log: quiet });
        const newest = (await db.many('SELECT max(id) AS id FROM ov_migrations'))[0].id;

        // The deploy: this checkout's migrations on that database.
        const out = await db.migrate({ dir: MIGRATIONS, log: quiet });
        assert.deepStrictEqual(out.applied.map((m) => m.id), [added[0].slice(0, 4)],
            `the deploy applies only ${added[0]}`);
        assert.ok(added[0].slice(0, 4) > newest, `${added[0]} is numbered after main's newest migration ${newest}`);
        const col = await db.many(`SELECT 1 FROM information_schema.columns
            WHERE table_schema = current_schema() AND table_name = 'vods' AND column_name = 'bytes_replacing_since'`);
        assert.strictEqual(col.length, 1, 'vods.bytes_replacing_since exists after the deploy');
        console.log(`migration order: a database at ${newest} migrates onto ${added[0]}`);
    } finally {
        await db.close().catch(() => {});
        fs.rmSync(before, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
