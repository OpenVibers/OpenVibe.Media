'use strict';
// A creator's Report reads its rollups through their creator indexes (12-22, recheck of #764). #764 credits a
// network:profile row keyed by a stable subject to that subject, whatever creator_subject it stored. Written as a CASE
// in WHERE, that rule read every row of content_view_days, _site_days, _hours and _bot_days for each creator query
// (about 0.9 s for one Report at a million day rows, against 0.02 s through the index). This test seeds enough rows
// for the planner to prefer an index, runs a creator's Report and checks two things: no rollup is read by a
// sequential scan, and the numbers still follow the #764 rule and Chat's trusted owner rule (#763).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-views-index-'));
    for (const n of ['vods', 'clips', 'files', 'objects', 'thumbnails']) {
        const d = path.join(tmp, n);
        fs.mkdirSync(d, { recursive: true });
        process.env[`${n.toUpperCase()}_PATH`] = d;
    }
    process.env.MEDIA_PUBLIC_URL = 'https://media.test';
    // A fresh embedded database when run alone with plain node (npm test hands every file its own already).
    if (!process.env.MEDIA_PGLITE_DIR) process.env.MEDIA_PGLITE_DIR = path.join(tmp, 'pglite');
    delete process.env.EVENTS_URL;

    const db = require('../server/db/database');
    await db.initDb();
    const views = require('../server/views/unified');

    // 4000 media items over 10 days, item i owned by creator i % 2000 (two items each, 20 day rows per creator).
    const subjectSql = (expr) => `'usr_01JZ' || lpad((${expr})::text, 22, '0')`;
    const subject = (i) => `usr_01JZ${String(i).padStart(22, '0')}`;
    const today = new Date().toISOString().slice(0, 10);
    const thisHour = `${new Date().toISOString().slice(0, 13)}:00:00`;
    const day = "to_char(?::date - (g / 4000), 'YYYY-MM-DD')";
    const rows = 'FROM generate_series(0, 39999) g';
    await db.run(`INSERT INTO content_view_days (service, kind, item_id, day, site, creator_subject, views)
        SELECT 'media', 'vod', (g % 4000)::text, ${day}, 'media', ${subjectSql('g % 4000 % 2000')}, 1 ${rows}`, [today]);
    await db.run(`INSERT INTO content_view_site_days (service, kind, item_id, site, day, creator_subject, views)
        SELECT 'media', 'vod', (g % 4000)::text, 'media', ${day}, ${subjectSql('g % 4000 % 2000')}, 1 ${rows}`, [today]);
    await db.run(`INSERT INTO content_view_bot_days (service, kind, item_id, day, agent, creator_subject, views)
        SELECT 'media', 'vod', (g % 4000)::text, ${day}, 'Googlebot', ${subjectSql('g % 4000 % 2000')}, 1 ${rows}`, [today]);
    await db.run(`INSERT INTO content_view_hours (service, kind, item_id, hour, creator_subject, views, engaged)
        SELECT 'media', 'vod', (g % 4000)::text, to_char(?::timestamp - make_interval(hours => g / 4000), 'YYYY-MM-DD"T"HH24'),
               ${subjectSql('g % 4000 % 2000')}, 1, 0 ${rows}`, [thisHour]);

    // #764's rule: A's own profile counts for A even with a stale stored owner; B's profile never counts for A.
    const A = subject(7);
    const B = subject(8);
    const STALE = subject(1999);
    await db.run(`INSERT INTO content_view_days (service, kind, item_id, day, site, creator_subject, views)
        VALUES ('network', 'profile', ?, ?, 'network', ?, 50), ('network', 'profile', ?, ?, 'network', ?, 70)`,
    [A, today, STALE, B, today, A]);
    // #763's rule: a Chat ref Chat bound counts for its bound owner whatever creator_subject a row stored; a cleared
    // binding counts for nobody; an unbound ref keeps its stored owner until Chat activates the trusted reader. The
    // rows are seeded with the stale owners an old writer could have left (the insert guard would correct them).
    await db.run("SELECT set_config('ov.views_chat_owner', '1', false)");
    const chatRows = [['roomA', STALE, 30], ['roomB', A, 40], ['roomLegacy', A, 5], ['roomCleared', A, 9]];
    for (const [room, stored, v] of chatRows) {
        await db.run(`INSERT INTO content_view_days (service, kind, item_id, day, site, creator_subject, views)
            VALUES ('chat', 'room', ?, ?, 'chat', ?, ?)`, [room, today, stored, v]);
        await db.run(`INSERT INTO content_view_bot_days (service, kind, item_id, day, agent, creator_subject, views)
            VALUES ('chat', 'room', ?, ?, 'Googlebot', ?, 1)`, [room, today, stored]);
    }
    await db.run("SELECT set_config('ov.views_chat_owner', '', false)");
    await db.run(`INSERT INTO content_view_chat_owners (service, kind, item_id, owner_subject)
        VALUES ('chat', 'room', 'roomA', ?), ('chat', 'room', 'roomB', ?), ('chat', 'room', 'roomCleared', NULL)`, [A, B]);
    for (const t of ['content_view_days', 'content_view_site_days', 'content_view_bot_days', 'content_view_hours', 'content_view_chat_owners']) await db.run(`ANALYZE ${t}`);

    // Every query the Report sends, so each can be planned on its own.
    const seen = [];
    const original = { get: db.get, all: db.all };
    for (const fn of ['get', 'all']) db[fn] = async (sql, params = []) => { seen.push({ sql, params }); return await original[fn](sql, params); };
    const report = await views.aggregate({ scope: 'creator', id: A, real: true, by_day: true, by_kind: true, by_hour: true, by_agent: true, people: true, live_now: true });
    const topItems = await views.aggregate({ scope: 'item', creator: A, real: true });
    const bySite = await views.aggregate({ scope: 'site', creator: A, real: true });
    Object.assign(db, original);

    // A: two media items over 10 days (20), their own profile (50), the room Chat bound to them (30), their unbound
    // legacy room (5). Not B's profile, the room bound to B, nor the cleared room.
    assert.strictEqual(report.totals.views, 20 + 50 + 30 + 5, 'A\'s items, profile, bound room and unbound legacy room');
    assert.strictEqual(topItems.totals.views, 20 + 50 + 30 + 5, 'the same rule for a creator\'s top items');
    const itemIds = topItems.rows.map((r) => r.id);
    assert.ok(itemIds.includes(`network:profile:${A}`), 'A\'s profile is among A\'s items');
    assert.ok(!itemIds.includes(`network:profile:${B}`), 'B\'s profile is not among A\'s items');
    assert.ok(itemIds.includes('chat:room:roomA'), 'the room Chat bound to A is A\'s, whatever owner its rows stored');
    assert.ok(!itemIds.includes('chat:room:roomB'), 'a room bound to B is not A\'s, even with A stored on its rows');
    assert.ok(!itemIds.includes('chat:room:roomCleared'), 'a cleared binding gives the room to nobody');
    assert.strictEqual(bySite.totals.views, 20, 'site days: A\'s two items over 10 days');
    assert.strictEqual(report.bots.reduce((s, b) => s + b.views, 0), 20 + 1 + 1, 'crawlers on A\'s items and rooms');
    // Once Chat activates the trusted reader, an unbound room has no owner: A keeps only the room Chat bound.
    await db.run('UPDATE content_view_chat_owner_stage SET reads_active = true WHERE id = 1');
    const active = await views.aggregate({ scope: 'creator', id: A, real: true, by_agent: true });
    assert.strictEqual(active.totals.views, 20 + 50 + 30, 'after activation the unbound legacy room is no longer A\'s');
    assert.strictEqual(active.bots.reduce((s, b) => s + b.views, 0), 20 + 1, 'and neither are its crawlers');
    assert.strictEqual((await views.aggregate({ scope: 'item', creator: B, real: true })).totals.views, 20 + 70 + 40, 'B: their two items, their profile and the room bound to them');
    await db.run('UPDATE content_view_chat_owner_stage SET reads_active = false WHERE id = 1');

    const rollup = /content_view_(days|site_days|hours|bot_days)\b/;
    const planned = seen.filter((q) => rollup.test(q.sql));
    assert.ok(planned.length >= 6, `the Report reads the rollups (${planned.length} queries)`);
    for (const q of planned) {
        const plan = (await db.all(`EXPLAIN ${q.sql}`, q.params)).map((r) => Object.values(r)[0]).join('\n');
        assert.ok(!/Seq Scan on content_view_(days|site_days|hours|bot_days)\b/.test(plan),
            `a creator query reads a whole rollup instead of its index:\n${q.sql}\n${plan}`);
    }

    console.log(`views creator index: ${planned.length} creator queries use their indexes, #764 and #763 ownership kept`);
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
