'use strict';
// unique_views is "distinct visitors, ever": a visitor who comes back after their visit row was pruned (30 days) counts
// as a view again but not as a new visitor. Covers a signed-in visitor and an address visitor, a visit row from before
// the first-seen table (pruned without ever coming back first), two first visits at the same moment, and a prune that
// keeps a visit made since its cut-off.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-views-unique-'));
    process.env.VOD_PATH = tmp;
    process.env.VIEW_HASH_SECRET = 'test-view-hash-secret';
    const db = require('../server/db/database');
    const views = require('../server/views/service');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });
    const vodId = Number((await db.createVod({ app_id: 'live', user_id: 5, title: 'River', file_path: path.join(tmp, 'river.webm'), duration_seconds: 60, visibility: 'public' })).lastInsertRowid);

    const ua = 'Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0';
    const visit = (o) => views.recordView('vod', vodId, { userAgent: ua, ...o });
    const counts = async () => { const c = await views.counts('vod', vodId); return [Number(c.view_count), Number(c.unique_views)]; };
    const daysAgo = (d) => new Date(Date.now() - d * 86_400_000).toISOString().replace('T', ' ').slice(0, 19);
    const age = (days) => db.run('UPDATE content_visits SET last_at = ? WHERE content_type = ? AND content_id = ?', [daysAgo(days), 'vod', vodId]);

    // ── First visits: a signed-in person and an address ──
    let r = await visit({ userId: 9, ip: '198.51.100.1' });
    assert.deepStrictEqual([r.counted, r.unique], [true, true]);
    r = await visit({ ip: '198.51.100.7' });
    assert.deepStrictEqual([r.counted, r.unique], [true, true]);
    assert.deepStrictEqual(await counts(), [2, 2]);
    r = await visit({ userId: 9, ip: '198.51.100.1' });
    assert.strictEqual(r.reason, 'cooldown', 'a repeat inside the cooldown counts nothing');

    // ── 31 days on, their visit rows are pruned; they come back: views rise, distinct visitors do not ──
    await age(31);
    assert.strictEqual(Number(await views.prune(30)), 2, 'both old visit rows are pruned');
    assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM content_visits')).n), 0);
    r = await visit({ userId: 9, ip: '198.51.100.1' });
    assert.deepStrictEqual([r.counted, r.unique], [true, false], 'the signed-in visitor is not new');
    r = await visit({ ip: '198.51.100.7' });
    assert.deepStrictEqual([r.counted, r.unique], [true, false], 'the address visitor is not new');
    assert.deepStrictEqual(await counts(), [4, 2], 'four views, still two distinct visitors');

    // ── A visit row from before the first-seen table: pruned with no visit since, still not new afterwards ──
    await db.run('INSERT INTO content_visits (content_type, content_id, visitor, first_at, last_at) VALUES (?, ?, ?, ?, ?)', ['vod', vodId, 'u:44', daysAgo(40), daysAgo(35)]);
    await db.run('UPDATE vods SET view_count = view_count + 1, unique_views = unique_views + 1 WHERE id = ?', [vodId]);
    assert.deepStrictEqual(await counts(), [5, 3]);
    assert.strictEqual(Number(await views.prune(30)), 1, 'only the old row goes; the two fresh visits stay');
    r = await visit({ userId: 44, ip: '198.51.100.44' });
    assert.deepStrictEqual([r.counted, r.unique], [true, false], 'a visitor counted by the earlier release is not new');
    assert.deepStrictEqual(await counts(), [6, 3]);

    // ── Someone new is still new, once, also with two first visits at the same moment ──
    const both = await Promise.all([visit({ userId: 55, ip: '198.51.100.55' }), visit({ userId: 55, ip: '198.51.100.55' })]);
    assert.strictEqual(both.filter((x) => x.counted).length, 1, `one of two simultaneous first visits counts: ${JSON.stringify(both)}`);
    assert.deepStrictEqual(await counts(), [7, 4]);

    // ── returning-marker-failure-keeps-count-retry: a returning visitor after the cooldown whose first-seen write is
    // refused once counts nothing and keeps their old visit time, so the retry counts the view (and still not as new) ──
    await age(1);
    const lastAt = async (visitor) => String((await db.get('SELECT last_at FROM content_visits WHERE content_type = ? AND content_id = ? AND visitor = ?', ['vod', vodId, visitor])).last_at);
    const before = await lastAt('u:9');
    const realRun = db.run;
    let refused = 0;
    db.run = async (sql, params) => {
        if (/INSERT INTO content_visitors_seen/.test(sql) && refused === 0) { refused++; throw new Error('first-seen write refused'); }
        return realRun(sql, params);
    };
    try {
        r = await visit({ userId: 9, ip: '198.51.100.1' });
    } finally { db.run = realRun; }
    assert.strictEqual(refused, 1, 'the first-seen write was attempted and refused');
    assert.deepStrictEqual([r.counted, r.reason], [false, 'error'], 'a refused write counts nothing');
    assert.deepStrictEqual(await counts(), [7, 4], 'nothing half-counted');
    assert.strictEqual(await lastAt('u:9'), before, 'the visit time did not move, so the retry is not in a cooldown');
    r = await visit({ userId: 9, ip: '198.51.100.1' });
    assert.deepStrictEqual([r.counted, r.unique, r.reason], [true, false, undefined], 'the recovery retry counts the view, not a new visitor');
    assert.deepStrictEqual(await counts(), [8, 4]);
    assert.notStrictEqual(await lastAt('u:9'), before, 'the counted retry moves the visit time');
    // Control: a returning visit with nothing refused counts at once.
    r = await visit({ ip: '198.51.100.7' });
    assert.deepStrictEqual([r.counted, r.unique], [true, false], 'a returning address visitor after the cooldown counts');
    assert.deepStrictEqual(await counts(), [9, 4]);
    r = await visit({ userId: 9, ip: '198.51.100.1' });
    assert.strictEqual(r.reason, 'cooldown', 'and the cooldown starts again after the counted retry');

    // ── Two returning visits of one visitor at the same moment, after the cooldown: one view ──
    await age(1);
    const twice = await Promise.all([visit({ userId: 55, ip: '198.51.100.55' }), visit({ userId: 55, ip: '198.51.100.55' })]);
    assert.strictEqual(twice.filter((x) => x.counted).length, 1, `one of two simultaneous returning visits counts: ${JSON.stringify(twice)}`);
    assert.deepStrictEqual(await counts(), [10, 4]);

    // ── The first-seen table names nobody: no user id, no address, no time ──
    const seen = await db.all('SELECT * FROM content_visitors_seen');
    assert.strictEqual(seen.length, 4);
    for (const s of seen) {
        assert.deepStrictEqual(Object.keys(s).sort(), ['content_id', 'content_type', 'visitor_key']);
        assert.match(s.visitor_key, /^[0-9a-f]{32}$/);
    }

    console.log('views unique after prune: all tests passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
