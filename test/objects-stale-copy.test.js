'use strict';
// A stale copy is not a good copy. A picture turn (or any replacement) changes the object's sha256 and its local
// copy, while a B2/R2 copy still records the old checksum. The size is the same, so a HEAD cannot tell. Reconcile
// reports it as stale_copy and counts it as no copy; the scheduled verify job does not count it good or re-upload
// from it; the no-good-copy count agrees. Nothing is rewritten or deleted. Rows from before (no checksum) are not
// stale, and a local copy this run hashed to the object's sha256 is proven, whatever its row recorded.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-stale-copy-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    const env = {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'), THUMBNAILS_PATH: dir('thumbnails'),
        PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'), ASSETS_PATH: dir('assets'),
        MEDIA_PUBLIC_URL: 'https://media.test', OV_NETWORK_URL: 'http://127.0.0.1:9',
    };
    for (const k of ['MEDIA_B2_ENDPOINT', 'MEDIA_B2_BUCKET', 'MEDIA_R2_ENDPOINT', 'MEDIA_R2_BUCKET', 'EVENTS_URL', 'MEDIA_VERIFY_ENABLED', 'MEDIA_VERIFY_REPAIR_CORRUPT']) process.env[k] = '';
    Object.assign(process.env, env);

    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const readiness = require('../server/objects/readiness');
    const { reconcile } = require('../server/objects/reconcile');
    const verify = require('../server/objects/verify-job');
    const copyReport = require('../server/objects/copy-report');
    const retire = require('../server/objects/retire');
    const h15 = require('../server/objects/h15-repair');

    const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
    const OLD = Buffer.from('picture-before-turn'), NEW = Buffer.from('picture-after--turn');
    assert.strictEqual(OLD.length, NEW.length, 'a same-size replacement: size checks cannot see it');
    const put = (name, content) => { const p = path.join(env.OBJECTS_PATH, 'live', name); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content); return p; };
    async function obj(name, { canonical, locs, status = 'ready', hash = sha(NEW) }) {
        const id = await model.createObject({ app_id: 'live', kind: 'file', lifecycle_status: status, visibility: 'private', size_bytes: NEW.length, content_hash: hash,
            canonical_provider: canonical, mime_type: 'image/png', metadata: { filename: name } });
        for (const l of locs) await model.upsertLocation(id, { size_bytes: NEW.length, verified: true, ...l });
        return id;
    }

    const ids = {
        // Turned picture: canonical B2 still holds the old bytes, the local copy has the new ones.
        turned: await obj('turned', { canonical: 'b2', locs: [
            { provider: 'local', key: put('turned', NEW), state: 'present', checksum: sha(NEW) },
            { provider: 'b2', key: 'objs/turned', state: 'present', checksum: sha(OLD) }] }),
        // Its only copy, an R2 one, is stale.
        onlyStale: await obj('only', { canonical: 'r2', locs: [{ provider: 'r2', key: 'objs/only', state: 'present', checksum: sha(OLD) }] }),
        // Made before checksums were recorded: unknown is not stale.
        bornBefore: await obj('before', { canonical: 'b2', locs: [{ provider: 'b2', key: 'objs/before', state: 'present' }] }),
        // The row records an old checksum but the file holds the object's bytes: a hashing run proves it.
        provenLocal: await obj('proven', { canonical: 'local', locs: [{ provider: 'local', key: put('proven', NEW), state: 'present', checksum: sha(OLD) }] }),
        // A missing B2 copy that still records the old checksum, restored from a good local copy.
        restore: await obj('restore', { canonical: 'local', locs: [
            { provider: 'local', key: put('restore', NEW), state: 'present', checksum: sha(NEW) },
            { provider: 'b2', key: 'objs/restore', state: 'present', checksum: sha(OLD) }] }),
        // Deleted objects are not checked for staleness.
        deleted: await obj('deleted', { canonical: 'b2', status: 'deleted', locs: [{ provider: 'b2', key: 'objs/deleted', state: 'present', checksum: sha(OLD) }] }),
    };

    const bucket = { b2: { 'objs/turned': OLD.length, 'objs/before': NEW.length, 'objs/deleted': OLD.length }, r2: { 'objs/only': OLD.length } };
    // The copy made before checksums has an object revision (ETag) for its one-time audit read; the others answer size only.
    const head = async (provider, key) => { const s = bucket[provider][key]; return s === undefined ? null : { size: s, ...(key === 'objs/before' ? { etag: '"before"' } : {}) }; };
    const auditReads = [];
    const read = async (provider, key, { maxBytes } = {}) => { auditReads.push([provider, key, maxBytes]); return key === 'objs/before' ? { sha256: sha(NEW), size: NEW.length } : null; };
    const uploads = [];
    // Like the storage engine's uploadFile: the size and SHA-256 of the bytes sent, and the store's receipt for them.
    const upload = async (provider, key, file) => {
        uploads.push(`${provider}:${key}`); const body = fs.readFileSync(file); bucket[provider][key] = body.length;
        return { size: body.length, sha256: sha(body), providerChecksum: provider === 'b2' ? sha(body) : crypto.createHash('sha256').update(body).digest('base64') };
    };
    const items = (rep, k) => rep.issues[k].items.map(i => `${i.object_id}:${i.provider || i.canonical}`).sort();
    const snapshot = async () => JSON.stringify(await db.all('SELECT * FROM media_locations ORDER BY id'));

    // ── Reconcile, read-only: the database alone shows the contradiction ──
    const before = await snapshot();
    const ro = await reconcile({ head });
    assert.strictEqual(await snapshot(), before, 'the default reconcile writes nothing');
    assert.deepStrictEqual(items(ro, 'stale_copy'), [`${ids.onlyStale}:r2`, `${ids.provenLocal}:local`, `${ids.restore}:b2`, `${ids.turned}:b2`].sort());
    assert.strictEqual(ro.issues.stale_copy.items.find(i => i.object_id === ids.turned).canonical, true, 'the stale copy is the canonical one');
    assert.deepStrictEqual(items(ro, 'canonical_missing_replica_present'), [`${ids.turned}:b2`], 'the canonical copy is stale while the local one is good');
    assert.deepStrictEqual(ro.issues.no_present_copy.items.map(i => i.object_id).sort(), [ids.onlyStale, ids.provenLocal].sort());
    console.log('✅ reconcile: stale copies reported and counted as no copy; nothing written');

    // ── With hashing, a local file that holds the object's bytes is proven, whatever its row says ──
    const hashed = await reconcile({ head, hash: true });
    assert.ok(!items(hashed, 'stale_copy').includes(`${ids.provenLocal}:local`));
    assert.ok(!hashed.issues.no_present_copy.items.some(i => i.object_id === ids.provenLocal));
    assert.ok(items(hashed, 'stale_copy').includes(`${ids.turned}:b2`), 'a remote copy cannot be hashed here, so it stays stale');
    console.log('✅ reconcile --hash: a local copy hashed to the object sha256 is not stale');

    // ── The no-good-copy count agrees: an object whose only copy is stale has no good copy ──
    const noGood = (await copyReport.listNoGoodCopy(db)).map(o => o.id).sort();
    assert.deepStrictEqual(noGood, [ids.onlyStale, ids.provenLocal].sort());
    assert.strictEqual(await copyReport.countNoGoodCopy(db), 2);
    // …but the operator retire path keeps refusing it: the stale copy may be the item's last bytes.
    const plan = await retire.assess(ids.onlyStale);
    assert.deepStrictEqual([plan.ok, plan.reason], [false, 'its r2 copy is stale but still holds older bytes']);
    console.log('✅ no-good-copy count: stale copies do not count; retire refuses an object that still has them');

    // ── The scheduled verify job, twice (a retry must say the same and upload nothing more) ──
    const opts = () => ({ head, upload, read, hashMaxBytes: 1 << 20, repairCorrupt: false, budget: { left: 10 } });
    const load = async (id) => await model.getObject(id);
    for (const round of [1, 2]) {
        const only = await verify.verifyObject(await load(ids.onlyStale), opts());
        assert.strictEqual(only.status, 'no_good_copy', `round ${round}: a stale copy only is no good copy`);
        assert.strictEqual(only.locations[0].stale, true);
        const turned = await verify.verifyObject(await load(ids.turned), opts());
        assert.deepStrictEqual([turned.status, turned.good_providers], ['good', ['local']], `round ${round}: the stale B2 copy is not good`);
        assert.strictEqual(turned.reuploads.length, 0, 'a stale copy is never overwritten here');
        const before2 = await verify.verifyObject(await load(ids.bornBefore), opts());
        assert.deepStrictEqual([before2.status, before2.good_providers], ['good', ['b2']], 'a copy with no checksum is not stale');
        const proven = await verify.verifyObject(await load(ids.provenLocal), opts());
        assert.deepStrictEqual([proven.status, proven.good_providers], ['good', ['local']], 'the hashed local copy is good');
    }
    assert.deepStrictEqual(uploads, []);
    assert.deepStrictEqual(auditReads, [['b2', 'objs/before', NEW.length]], 'the copy with no checksum is read once, within its size; later rounds check its revision by HEAD');
    console.log('✅ verify job: stale copies are not good and not overwritten; a second run says the same');

    // ── Stale is what the row records: a provider that answers 5xx, times out or is not configured here changes nothing ──
    for (const [why, failing] of [['5xx', async () => { throw new Error('503 Service Unavailable'); }], ['not configured', async () => undefined]]) {
        const r = await verify.verifyObject(await load(ids.onlyStale), { ...opts(), head: failing });
        assert.deepStrictEqual([r.status, r.good_providers, r.locations[0].stale], ['no_good_copy', [], true], `HEAD ${why}: a stale copy is still no good copy`);
    }
    console.log('✅ verify job: a stale copy whose provider fails is still no good copy');

    // ── A local copy the job hashed to the object's sha256 records it: the no-good-copy count and readiness agree ──
    const provenRow = async () => await db.get("SELECT * FROM media_locations WHERE object_id = ? AND provider = 'local'", [ids.provenLocal]);
    assert.strictEqual((await provenRow()).checksum, sha(NEW));
    assert.ok(readiness.isVerifiedCopy(await load(ids.provenLocal), await provenRow()), 'readiness: the proven copy is verified');
    assert.deepStrictEqual((await copyReport.listNoGoodCopy(db)).map(o => o.id), [ids.onlyStale], 'the proven copy is a good copy for the count too');
    // …but only while the object still has those bytes: a turn committed while the job hashed wins.
    const turning = await obj('turning', { canonical: 'local', locs: [{ provider: 'local', key: put('turning', NEW), state: 'present', checksum: sha(OLD) }] });
    const seen = await load(turning);
    await model.updateObject(turning, { content_hash: sha(Buffer.from('a third picture')) });
    await verify.verifyObject(seen, opts());
    assert.strictEqual((await db.get('SELECT checksum FROM media_locations WHERE object_id = ?', [turning])).checksum, sha(OLD), 'nothing recorded over a newer turn');
    console.log('✅ verify job: a hashed local copy records the object sha256, unless the object changed meanwhile');

    // ── A re-upload from a good local copy records the new bytes' checksum, not the old one ──
    const restored = await verify.verifyObject(await load(ids.restore), opts());
    assert.strictEqual(restored.locations.find(l => l.provider === 'b2').stale, undefined, 'missing, so not stale');
    assert.deepStrictEqual(uploads, ['b2:objs/restore']);
    const b2Row = await db.get("SELECT checksum, state FROM media_locations WHERE object_id = ? AND provider = 'b2'", [ids.restore]);
    assert.deepStrictEqual([b2Row.state, b2Row.checksum], ['present', sha(NEW)]);
    const after = await reconcile({ head, hash: true });
    assert.ok(!after.issues.stale_copy.items.some(i => i.object_id === ids.restore), 'the restored copy is not reported stale');
    assert.ok(readiness.isVerifiedCopy(await load(ids.restore), await db.get("SELECT * FROM media_locations WHERE object_id = ? AND provider = 'b2'", [ids.restore])));
    console.log('✅ verify job: a restored copy carries the checksum of the bytes it got');

    // ── The twin path: reconcile --verify --hash records a proven local copy's sha256 too ──
    const byReconcile = await obj('by-reconcile', { canonical: 'local', locs: [{ provider: 'local', key: put('by-reconcile', NEW), state: 'present', checksum: sha(OLD) }] });
    const rv = await reconcile({ head, hash: true, verify: true });
    assert.ok(!rv.issues.stale_copy.items.some(i => i.object_id === byReconcile));
    assert.strictEqual((await db.get('SELECT checksum FROM media_locations WHERE object_id = ?', [byReconcile])).checksum, sha(NEW));
    assert.ok(!(await copyReport.listNoGoodCopy(db)).some(o => o.id === byReconcile));
    console.log('✅ reconcile --verify --hash: a proven local copy records the object sha256');

    // ── h15-repair regenerates a lost screenshot: its copy records the new frame's sha256, so it has a good copy ──
    const shotFile = path.join(env.OBJECTS_PATH, 'live', 'ai-moment-vod7-30.jpg');
    const shot = await model.createObject({ app_id: 'live', kind: 'screenshot', lifecycle_status: 'ready', visibility: 'private', size_bytes: OLD.length, content_hash: sha(OLD),
        canonical_provider: 'local', mime_type: 'image/jpeg', metadata: {} });
    await model.upsertLocation(shot, { provider: 'local', key: shotFile, state: 'missing', checksum: sha(OLD), size_bytes: OLD.length, verified: true });
    const reportItem = async () => (await copyReport.buildReport(db, {})).objects.find(o => o.object_id === shot);
    const step = h15.plan(await reportItem());
    assert.strictEqual(step.action, 'regenerate');
    fs.writeFileSync(shotFile, NEW);
    assert.ok(!(await h15.apply(db.getDb(), step, { size: NEW.length, sha256: sha(NEW) })).skipped);
    assert.strictEqual(await reportItem(), undefined, 'the regenerated screenshot has a good copy: no second h15 run calls it lost');
    console.log('✅ h15-repair: a regenerated copy records the sha256 of its bytes');

    // ── Nothing was deleted ──
    assert.strictEqual((await db.get('SELECT COUNT(*) AS n FROM media_locations')).n, 11);
    assert.ok(fs.existsSync(path.join(env.OBJECTS_PATH, 'live', 'turned')));

    await db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('objects-stale-copy: all checks passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
