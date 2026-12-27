'use strict';
// Clips made in the same second have no order of their own: two pages of one list showed a clip twice and left another
// out (the home page's "Recent Clips", 2026-12-23). Every list ends in the id.
const assert = require('assert');

(async () => {
    const db = require('../server/db/database');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });
    for (let id = 1; id <= 23; id++) {
        await db.run(`INSERT INTO clips (id, app_id, user_id, title, status, visibility, is_public, view_count, created_at) OVERRIDING SYSTEM VALUE
                      VALUES (?, 'live', 5, 'Clip', 'ready', 'public', 1, 3, '2026-12-23 11:20:05')`, [id]);
    }
    // A row rewritten in place moves on disk: the order must not follow it.
    for (const id of [4, 11, 19]) await db.run("UPDATE clips SET title = 'Clip again' WHERE id = ?", [id]);
    const newest = Array.from({ length: 23 }, (_, i) => 23 - i);
    for (const [order, want] of [['newest', newest], ['oldest', [...newest].reverse()], ['views', newest], ['peak_viewers', newest]]) {
        for (const limit of [4, 5, 23]) {
            const seen = [];
            for (let offset = 0; offset < 23; offset += limit) seen.push(...(await db.listClips('live', { order, limit, offset })).map((c) => Number(c.id)));
            assert.deepStrictEqual(seen, want, `${order}, ${limit} a page: every clip once, in one order`);
        }
    }
    for (let i = 1; i <= 5; i++) await db.run(`INSERT INTO files (key, app_id, created_at) VALUES (?, 'live', '2026-12-23 11:20:05')`, [`file-${i}`]);
    const files = [...await db.listFiles('live', { limit: 3, offset: 0 }), ...await db.listFiles('live', { limit: 3, offset: 3 })].map((f) => f.key);
    assert.deepStrictEqual(files, ['file-5', 'file-4', 'file-3', 'file-2', 'file-1'], 'files have a key, not an id');
    console.log('list order ties: all checks passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
