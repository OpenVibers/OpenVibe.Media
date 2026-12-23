'use strict';
// The admin decisions list filtered by receipt (plan new 118): GET /tiers/objects/decisions?receipt=held lists the
// refusals a hold made, apart from the other refusals, the way receipts24h counts them. Reporting only: the gate
// stays off, no byte is copied, and every row is written straight to the log, as an older release would have.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-receipt-filter-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
    });
    const db = require('../server/db/database');
    const storage = require('../server/vod/vod-storage');
    await storage.tierConfig.init(storage.DEFAULTS);
    await require('../server/objects/tier-policy').init();
    await require('../server/placement/storage-policy').init();
    const tiering = require('../server/objects/tiering');
    assert.strictEqual(require('../server/objects/tier-policy').settings().active, false, 'the gate stays off');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-receipt-filter' });
    await db.upsertApp({ app_id: 'games', api_key: 'games-key-receipt-filter' });

    let seq = 0;
    const row = async (action, outcome, error = null, app = 'live') => {
        const objectId = `med_rf${String(++seq).padStart(4, '0')}`;
        await db.run(`INSERT INTO media_object_tier_decisions (decided_at, object_id, app_id, action, from_provider, to_provider, outcome, trigger, reason, error)
                VALUES (ov_now_iso(?), ?, ?, ?, 'local', 'r2', ?, 'sweep', 'test', ?)`, [`-${60 - seq} minutes`, objectId, app, action, outcome, error]);
        return objectId;
    };
    const proposed = await row('promote', 'dry_run');
    const applied = await row('promote', 'done');
    const already = await row('promote', 'already');
    const heldPromote = await row('promote', 'refused', 'held');
    const otherRefusal = await row('promote', 'refused', 'R2 is not available');
    const failed = await row('promote', 'failed', 'the R2 copy read back does not match');
    const heldDemote = await row('demote', 'refused', 'held');
    const gamesHeld = await row('promote', 'refused', 'held', 'games');

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/admin/storage', require('../server/admin/routes'));
    const server = await new Promise((ok) => { const x = app.listen(0, '127.0.0.1', () => ok(x)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const call = (p, key = 'live-key-receipt-filter', appId = 'live') => new Promise((resolve, reject) => {
        http.get(`${base}/${appId}/admin/storage${p}`, { headers: { Authorization: `Bearer ${key}` } }, (res) => {
            const b = []; res.on('data', (c) => b.push(c));
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(b).toString() || '{}') }));
        }).on('error', reject);
    });
    const ids = (r) => r.body.decisions.map((d) => d.object_id);

    // ── 1. receipt=held: the refusals a hold made, newest first, this app only ──
    let r = await call('/tiers/objects/decisions?receipt=held');
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(ids(r), [heldDemote, heldPromote], 'both held rows and nothing else');
    assert.ok(r.body.decisions.every((d) => d.receipt === 'held' && d.outcome === 'refused' && d.error === 'held'));
    r = await call('/tiers/objects/decisions?receipt=held', 'games-key-receipt-filter', 'games');
    assert.deepStrictEqual(ids(r), [gamesHeld], 'each app sees its own');
    console.log('✅ receipt=held lists the held refusals only, tenant scoped');

    // ── 2. Every other receipt, and receipt beside action and outcome ──
    for (const [receipt, want] of [['refused', [otherRefusal]], ['decided', [proposed]], ['applied', [applied]], ['already', [already]], ['failed', [failed]]]) {
        r = await call(`/tiers/objects/decisions?receipt=${receipt}`);
        assert.deepStrictEqual([r.status, ids(r)], [200, want], receipt);
        assert.ok(r.body.decisions.every((d) => d.receipt === receipt), receipt);
    }
    assert.deepStrictEqual(ids(await call('/tiers/objects/decisions?receipt=held&action=promote')), [heldPromote]);
    assert.deepStrictEqual(ids(await call('/tiers/objects/decisions?receipt=held&outcome=done')), [], 'filters add up');
    r = await call('/tiers/objects/decisions?outcome=refused');
    assert.deepStrictEqual(r.body.decisions.map((d) => [d.object_id, d.receipt]), [[heldDemote, 'held'], [otherRefusal, 'refused'], [heldPromote, 'held']],
        'outcome=refused still lists both kinds, each labelled');
    console.log('✅ refused, decided, applied, already and failed each list their own; receipt adds to action and outcome');

    // ── 3. Pages: limit and before_id under the filter ──
    r = await call('/tiers/objects/decisions?receipt=held&limit=1');
    assert.deepStrictEqual([ids(r), r.body.next_before_id != null], [[heldDemote], true]);
    r = await call(`/tiers/objects/decisions?receipt=held&limit=1&before_id=${r.body.next_before_id}`);
    assert.deepStrictEqual([ids(r), r.body.next_before_id], [[heldPromote], null]);
    console.log('✅ the filtered list pages with limit and before_id');

    // ── 4. An unknown receipt is refused, never read as "no filter" ──
    for (const bad of ['nope', 'backoff', 'HELD', 'held&receipt=refused']) {
        r = await call(`/tiers/objects/decisions?receipt=${bad}`);
        assert.deepStrictEqual([r.status, /receipt must be one of decided, applied, already, held, refused, failed/.test(r.body.error)], [400, true], bad);
    }
    await assert.rejects(() => tiering.listDecisions({ appId: 'live', receipt: 'nope' }), (e) => e.status === 400, 'the reader refuses it too');
    assert.ok((await call('/tiers/objects/decisions?receipt=held', 'wrong-key')).status >= 401);
    console.log('✅ an unknown receipt answers 400 (route and reader); a wrong key is refused');

    // ── 5. One definition: the list's receipts add up to receipts24h, and two calls at once agree ──
    const all = (await tiering.listDecisions({ appId: 'live', limit: 200 })).decisions;
    const counts = await tiering.receipts24h({ appId: 'live' });
    for (const action of ['promote', 'demote']) {
        for (const k of tiering.RECEIPTS) {
            assert.strictEqual(all.filter((d) => d.action === action && d.receipt === k).length, counts[action][k], `${action} ${k}`);
        }
    }
    const [x, y] = await Promise.all([call('/tiers/objects/decisions?receipt=held'), call('/tiers/objects/decisions?receipt=held')]);
    assert.deepStrictEqual(x.body, y.body);
    r = await call('/tiers/objects/policy');
    assert.ok(r.body.decisions.recent.length === 7 && r.body.decisions.recent.every((d) => tiering.RECEIPTS.includes(d.receipt)), 'the policy view labels its recent rows too');
    console.log('✅ the list and receipts24h classify alike; two calls at once agree; the policy view shows each receipt');

    // ── 6. Rows the previous release wrote: a hold placed during the copy was error 'changed during the copy' ──
    // (its reason says so); a removal during the copy has the same error and stays a plain refusal.
    const legacy = async (objectId, reason) => await db.run(`INSERT INTO media_object_tier_decisions (decided_at, object_id, app_id, action, from_provider, to_provider, outcome, trigger, reason, error)
            VALUES (ov_now_iso('-5 minutes'), ?, 'live', 'promote', 'local', 'r2', 'refused', 'sweep', ?, 'changed during the copy')`, [objectId, reason]);
    const model = require('../server/objects/model');
    const lateHold = await model.createObject({ app_id: 'live', namespace: 'live', kind: 'file', visibility: 'public', lifecycle_status: 'ready',
        mime_type: 'application/octet-stream', size_bytes: 4096, content_hash: 'a'.repeat(64), canonical_provider: 'local', metadata: { filename: 'x.bin' } });
    await legacy(lateHold, 'popular: 900 unique viewers in 7 days; refused: the object was put under a hold during the copy (the copy was removed)');
    const removed = 'med_rf_removed';
    await legacy(removed, 'popular: 900 unique viewers in 7 days; refused: the object was removed during the copy (the copy was removed)');
    r = await call('/tiers/objects/decisions?receipt=held');
    assert.deepStrictEqual(ids(r), [lateHold, heldDemote, heldPromote], "the previous release's late hold lists as held");
    r = await call('/tiers/objects/decisions?receipt=refused');
    assert.deepStrictEqual(ids(r), [removed, otherRefusal], 'a removal during the copy stays a refusal');
    const counts2 = await tiering.receipts24h({ appId: 'live' });
    assert.deepStrictEqual([counts2.promote.held, counts2.promote.refused], [2, 2], JSON.stringify(counts2.promote));
    // The sweep logs one refusal of each kind a day: the old late-hold row is a hold's, so another refusal of that
    // object the same day is still logged (its canonical copy is not on record) and lists as refused.
    const refusedNow = await tiering.promote(lateHold, { trigger: 'sweep', reason: 'popular' });
    assert.deepStrictEqual([refusedNow.outcome, refusedNow.repeat, refusedNow.error], ['refused', false, 'no canonical copy on record'], JSON.stringify(refusedNow));
    r = await call(`/tiers/objects/decisions?object_id=${lateHold}`);
    assert.deepStrictEqual(r.body.decisions.map((d) => d.receipt), ['refused', 'held'], JSON.stringify(r.body));
    console.log("✅ the previous release's hold during the copy lists and counts as held; the next other refusal is still logged");

    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
