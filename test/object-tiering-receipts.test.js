'use strict';
// Tier decision receipts (plan new 118): media_object_tier_decisions read as receipts, so a held promotion and one
// waiting out a failed move's back-off show apart from other refusals, and a decision (dry run) apart from an applied
// move. Reporting only: no row's outcome changes, and no byte is copied (the gate goes on only in section 6, with R2 stubbed).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-receipts-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
        // A provider nobody answers on: with the gate off nothing is ever sent to it.
        MEDIA_R2_ENDPOINT: 'http://127.0.0.1:9', MEDIA_R2_BUCKET: 'r2-bucket', MEDIA_R2_ACCESS_KEY_ID: 'k', MEDIA_R2_SECRET_ACCESS_KEY: 's',
    });
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const storage = require('../server/vod/vod-storage');
    await storage.tierConfig.init(storage.DEFAULTS);
    await require('../server/objects/tier-policy').init();
    await require('../server/placement/storage-policy').init();
    const popularity = require('../server/objects/popularity');
    const policy = require('../server/objects/tier-policy');
    const tiering = require('../server/objects/tiering');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-receipts' });
    await db.upsertApp({ app_id: 'games', api_key: 'games-key-receipts' });
    await storage.setSettings({ hotDiskPressurePct: 100, criticalDiskPct: 100, minFreeGb: 0 }, { reason: 'test: no pressure drain' });
    await policy.set({ promoteMinSizeMb: 0.001, promoteMaxSizeMb: 1 }, { actor: { type: 'service', id: 'live' }, reason: 'test: small objects' });
    assert.strictEqual(policy.settings().active, false, 'the gate stays off');

    const today = popularity.dayOf(Date.now());
    const addObject = async (app = 'live') => {
        const bytes = crypto.randomBytes(4096);
        const sum = crypto.createHash('sha256').update(bytes).digest('hex');
        const id = await model.createObject({ app_id: app, namespace: app, kind: 'file', visibility: 'public', lifecycle_status: 'ready',
            mime_type: 'application/octet-stream', size_bytes: bytes.length, content_hash: sum, canonical_provider: 'local', metadata: { filename: 'x.bin' } });
        const file = path.join(process.env.OBJECTS_PATH, app, id);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, bytes);
        await model.updateObject(id, { canonical_key: file });
        await model.upsertLocation(id, { provider: 'local', key: file, state: 'present', size_bytes: bytes.length, checksum: sum, verified: true });
        await db.run('INSERT INTO media_object_views_daily (object_id, day, unique_viewers, last_viewed_at) VALUES (?, ?, ?, ?)', [id, today, 900, `${today}T12:00:00.000Z`]);
        return id;
    };
    const row = async (id, outcome, ago, error = null, app = 'live') => await db.run(`INSERT INTO media_object_tier_decisions
            (decided_at, object_id, app_id, action, from_provider, to_provider, outcome, trigger, reason, error)
            VALUES (ov_now_iso(?), ?, ?, 'promote', 'local', 'r2', ?, 'sweep', 'test', ?)`, [`-${ago} hours`, id, app, outcome, error]);

    // ── 1. The sweep (gate off): one held, one backing off, one proposed ──
    const held = await addObject();
    await model.placeHold({ object_id: held, kind: 'admin', reason: 'test' });
    const retrying = await addObject();
    await row(retrying, 'failed', 1, 'the R2 copy read back does not match');
    const proposed = await addObject();
    const s = await tiering.runSweep();
    assert.deepStrictEqual([s.gate, s.promoted, s.would_promote, s.refused, s.held, s.skipped_backoff], [false, 0, 1, 1, 1, 1], JSON.stringify(s));
    const d = await db.get("SELECT outcome, error FROM media_object_tier_decisions WHERE object_id = ? AND action = 'promote'", [held]);
    assert.deepStrictEqual([d.outcome, d.error], ['refused', 'held'], 'the row itself is unchanged: refused, error held');
    assert.ok(!await db.get("SELECT 1 AS x FROM media_locations WHERE provider = 'r2'"), 'no R2 copy was made');
    console.log('✅ sweep: a held refusal counts in held, a failed move in skipped_backoff, apart from the proposal');

    // ── 2. Receipts: decided apart from applied, held apart from refused, backoff now ──
    const applied = await addObject();
    await row(applied, 'done', 2);
    const other = await addObject();
    await row(other, 'refused', 3, 'the object is deleting');
    const settled = await addObject();
    await row(settled, 'failed', 8, 'old failure');                  // failed 8 h ago: past the 6 h back-off
    await row(await addObject('games'), 'failed', 1, 'another tenant', 'games');
    const r = await tiering.receipts24h({ appId: 'live' });
    assert.deepStrictEqual(r.promote, { decided: 1, applied: 1, already: 0, held: 1, refused: 1, failed: 2 }, JSON.stringify(r.promote));
    assert.deepStrictEqual(r.demote, { decided: 0, applied: 0, already: 0, held: 0, refused: 0, failed: 0 });
    assert.deepStrictEqual([r.backoff.hours, r.backoff.promote, r.backoff.demote, r.backoff.objects.map((o) => o.object_id)], [tiering.FAILED_BACKOFF_H, 1, 0, [retrying]], 'only the recent failure is in cooldown');
    const w = r.backoff.objects[0];
    assert.deepStrictEqual([w.app_id, w.action, w.error], ['live', 'promote', 'the R2 copy read back does not match']);
    const failedAt = Date.parse(/[zZ]$/.test(w.failed_at) ? w.failed_at : `${w.failed_at.replace(' ', 'T')}Z`);
    assert.strictEqual(Date.parse(w.retry_after) - failedAt, tiering.FAILED_BACKOFF_H * 36e5, 'retry_after is when the back-off ends');
    const c = await tiering.counts24h('live');
    assert.strictEqual(c.promote.refused, r.promote.held + r.promote.refused, 'counts by outcome stay as they were');
    const all = await tiering.receipts24h();
    assert.deepStrictEqual([all.promote.failed, all.backoff.promote], [3, 2], 'unscoped: every tenant');
    console.log('✅ receipts: decided 1, applied 1, held 1, other refused 1; one failed move in cooldown, with when it ends; tenant scoped');

    // ── 3. The operator views: JSON and the /me/ops page ──
    const rep = await tiering.report({ appId: 'live' });
    assert.deepStrictEqual(rep.receipts_24h.promote, r.promote);
    assert.deepStrictEqual([rep.sweep.last_result.held, rep.sweep.last_result.skipped_backoff], [1, 1]);
    const ops = await require('../server/me/ops').report({ appId: 'live' });
    const html = require('../server/me/pages').renderOps({ person: { subject: 'u1', display_name: 'Ops' }, report: ops, canRecompute: false });
    assert.ok(html.includes('Receipts, 24 h') && html.includes('1 decided (dry run) · 1 applied · 1 held · 1 refused · 2 failed'), 'the receipts line');
    assert.ok(html.includes('Recent failed moves in cooldown') && html.includes('Cooldown ends') && html.includes(retrying)
        && html.includes('1 promotions, 0 demotions failed within 6 h') && html.includes('the last sweep held back 1 it had selected'), 'the cooldown table and what the sweep held back');
    assert.ok(!/waiting to retry|Retry after/i.test(html), 'no failure is shown as a coming retry');
    console.log('✅ operator views: receipts_24h in the report, held and skipped_backoff in the last sweep, both on /me/ops');

    // ── 4. A hold placed after another refusal that day is logged as held, not lost in the once-a-day repeat ──
    const late = await addObject();
    await db.run(`INSERT INTO media_object_tier_decisions (decided_at, object_id, app_id, action, from_provider, to_provider, outcome, trigger, reason, error)
            VALUES (ov_now_iso('-2 hours'), ?, 'live', 'promote', 'local', 'r2', 'refused', 'sweep', 'test', 'R2 is not available')`, [late]);
    await model.placeHold({ object_id: late, kind: 'admin', reason: 'test' });
    await db.run('DELETE FROM media_object_views_daily WHERE object_id != ?', [late]);   // the only candidate: no budget spent ahead of it
    const before = (await tiering.receipts24h({ appId: 'live' })).promote;
    const s4 = await tiering.runSweep();
    assert.strictEqual(s4.held, 1, `the sweep counts the new hold: ${JSON.stringify(s4)}`);
    const after = (await tiering.receipts24h({ appId: 'live' })).promote;
    assert.deepStrictEqual([after.held - before.held, after.refused - before.refused], [1, 0], 'the receipts count it as held');
    const s5 = await tiering.runSweep();
    assert.deepStrictEqual([s5.held, (await tiering.receipts24h({ appId: 'live' })).promote.held], [0, after.held], 'a repeated held refusal is still logged once a day');
    console.log('✅ a hold placed after another refusal that day counts as held, once');

    // ── 5. Only a move still open waits to retry: not a deleted object's, nor one made since ──
    const gone = await addObject();
    await row(gone, 'failed', 1, 'failed, then the object was deleted');
    await model.softDelete(await model.getObject(gone), { allowInUse: true });
    const moved = await addObject();
    await row(moved, 'failed', 2, 'failed, then promoted by hand');
    await row(moved, 'done', 1);
    await model.upsertLocation(moved, { provider: 'r2', key: `objects/live/${moved}`, state: 'present', size_bytes: 4096, verified: true });
    const b = (await tiering.receipts24h({ appId: 'live' })).backoff;
    assert.deepStrictEqual([b.promote, b.objects.map((o) => o.object_id)], [1, [retrying]], 'only the open move is listed');
    console.log('✅ cooldown: a deleted object and a move made since are not listed');

    // ── 5b. A failed move whose demand has gone is a recent failure in cooldown, not a retry the sweep will make ──
    // Section 4 removed every view but late's: the sweep no longer selects `retrying`, so it holds nothing back for it.
    const s5b = await tiering.runSweep();
    assert.strictEqual(s5b.skipped_backoff, 0, `the sweep did not select the failed object: ${JSON.stringify(s5b)}`);
    const html5 = require('../server/me/pages').renderOps({ person: { subject: 'u1', display_name: 'Ops' },
        report: await require('../server/me/ops').report({ appId: 'live' }), canRecompute: false });
    assert.ok(html5.includes('Recent failed moves in cooldown') && html5.includes(retrying) && html5.includes('the last sweep held back 0 it had selected'),
        'listed as a recent failure, beside what the sweep held back (none)');
    assert.ok(!/waiting to retry|Retry after/i.test(html5), 'no retry time for a move the sweep will not select');
    console.log('✅ a failed move without demand: listed as a recent failure in cooldown, the sweep held back 0');

    // ── 6. A hold placed while the bytes are copied is a held refusal; a delete then is not ──
    // The gate goes on here only, with R2 stubbed in process: nothing is sent to the provider.
    await policy.set({ active: true }, { actor: { type: 'service', id: 'live' }, reason: 'test: the copy path' });
    let duringCopy = async () => {};
    const removed = [];
    let sum = null;
    // The storage engine's receipt for a validated R2 upload: the size and SHA-256 of the bytes sent, and R2's checksum.
    const receipt = () => ({ size: 4096, sha256: sum, providerChecksum: Buffer.from(sum, 'hex').toString('base64') });
    Object.assign(storage, {
        providerAvailable: () => true,
        uploadFile: async () => { await duringCopy(); return receipt(); },
        copyBetweenProviders: async () => { await duringCopy(); return receipt(); },
        headObject: async () => ({ size: 4096 }),
        sha256Object: async () => ({ sha256: sum }),
        deleteObject: async (p, key) => { removed.push(key); },
    });
    await db.run('DELETE FROM media_object_views_daily');
    const copying = await addObject();
    sum = (await model.getObject(copying)).content_hash;
    duringCopy = async () => { await model.placeHold({ object_id: copying, kind: 'admin', reason: 'test: during the copy' }); };
    const before6 = (await tiering.receipts24h({ appId: 'live' })).promote;
    const s6 = await tiering.runSweep();
    assert.deepStrictEqual([s6.promoted, s6.refused, s6.held], [0, 1, 1], `the late hold counts as held: ${JSON.stringify(s6)}`);
    const d6 = await db.all("SELECT outcome, error FROM media_object_tier_decisions WHERE object_id = ? AND action = 'promote'", [copying]);
    assert.deepStrictEqual(d6.map((x) => [x.outcome, x.error]), [['refused', 'held']], 'the row records error held');
    // A promotion never deletes bytes on its way out (a failed copy is never deleted): the copy is left for inspection.
    assert.ok(removed.length === 0 && !await db.get("SELECT 1 AS x FROM media_locations WHERE object_id = ? AND provider = 'r2'", [copying]), 'the copy is never recorded, and not deleted');
    const after6 = (await tiering.receipts24h({ appId: 'live' })).promote;
    assert.deepStrictEqual([after6.held - before6.held, after6.refused - before6.refused], [1, 0], 'the receipts count it as held');
    const s7 = await tiering.runSweep();
    assert.deepStrictEqual([s7.held, s7.repeats], [0, 1], 'the next sweep repeats the held refusal, not a new one');
    assert.strictEqual((await db.all('SELECT id FROM media_object_tier_decisions WHERE object_id = ?', [copying])).length, 1);
    await db.run('DELETE FROM media_object_views_daily');
    const deleting = await addObject();
    sum = (await model.getObject(deleting)).content_hash;
    duringCopy = async () => { await model.softDelete(await model.getObject(deleting), { allowInUse: true }); };
    const s8 = await tiering.runSweep();
    assert.deepStrictEqual([s8.refused, s8.held], [1, 0], `a delete during the copy is not a hold: ${JSON.stringify(s8)}`);
    assert.strictEqual((await db.get('SELECT error FROM media_object_tier_decisions WHERE object_id = ?', [deleting])).error, 'changed during the copy');
    console.log('✅ a hold placed during the copy: refused with error held, counted held once; a delete then stays "changed during the copy"');

    // ── 7. A hold placed while a demotion checks the canonical copy keeps the R2 copy (live and dry run) ──
    let duringCheck = async () => {};
    storage.headObject = async (p, key) => {
        if (p === 'b2') { await duringCheck(); return { size: 4096 }; }
        return removed.includes(key) ? null : { size: 4096 };
    };
    const inR2 = async () => {
        const bytes = crypto.randomBytes(4096);
        const hash = crypto.createHash('sha256').update(bytes).digest('hex');
        const id = await model.createObject({ app_id: 'live', namespace: 'live', kind: 'file', visibility: 'public', lifecycle_status: 'ready',
            mime_type: 'application/octet-stream', size_bytes: 4096, content_hash: hash, canonical_provider: 'b2', metadata: { filename: 'y.bin' } });
        await model.updateObject(id, { canonical_key: `objects/live/${id}` });
        await model.upsertLocation(id, { provider: 'b2', key: `objects/live/${id}`, state: 'present', size_bytes: 4096, checksum: hash, verified: true });
        await model.upsertLocation(id, { provider: 'r2', key: `r2/live/${id}`, storage_class: 'cache', state: 'present', size_bytes: 4096, checksum: hash, verified: true });
        return id;
    };
    const r2Row = async (id) => await db.get("SELECT 1 AS x FROM media_locations WHERE object_id = ? AND provider = 'r2'", [id]);
    const control = await inR2();
    const c7 = await tiering.demote(control, { trigger: 'manual', reason: 'test' });
    assert.ok(c7.outcome === 'done' && removed.includes(`r2/live/${control}`) && !await r2Row(control), `without a hold the demotion goes ahead: ${JSON.stringify(c7)}`);
    for (const active of [true, false]) {
        await policy.set({ active }, { actor: { type: 'service', id: 'live' }, reason: 'test: the demotion check' });
        const id = await inR2();
        duringCheck = async () => { await model.placeHold({ object_id: id, kind: 'admin', reason: 'test: during the canonical check' }); };
        const r7 = await tiering.demote(id, { trigger: 'manual', reason: 'test' });
        duringCheck = async () => {};
        assert.deepStrictEqual([r7.outcome, r7.error, r7.held], ['refused', 'held', true], `gate ${active}: a hold during the check refuses: ${JSON.stringify(r7)}`);
        assert.ok(!removed.includes(`r2/live/${id}`) && await r2Row(id), `gate ${active}: the R2 copy is neither deleted nor dropped from the record`);
        const d7 = await db.all("SELECT outcome, error FROM media_object_tier_decisions WHERE object_id = ? AND action = 'demote'", [id]);
        assert.deepStrictEqual(d7.map((x) => [x.outcome, x.error]), [['refused', 'held']], `gate ${active}: logged as held`);
    }
    console.log('✅ a hold placed during the demotion\'s canonical check: refused as held, the R2 copy kept (gate on and off)');

    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
