'use strict';
// The alert and its Events claim commit together, once per threshold and UTC day.
const assert = require('assert');

(async () => {
    const db = require('../server/db/database');
    const alerts = require('../server/placement/b2-cap-alerts');
    await db.initDb();
    const day = '2026-12-23';
    const now = Date.parse(`${day}T12:00:00Z`);
    const usage = (bytes, on = day) => ({ available: true, cap_bytes: 200e9,
        today: { day: on, bytes, by_purpose: [{ purpose: 'verify', bytes, reads: 2 }] },
        not_counted_yet: ['Direct viewer reads'] });
    const emitted = [];
    let kicks = 0;
    const opts = { now, snapshot: async () => ({ crawlers: { gptbot: 1.5 } }),
        record: async (type, app, payload) => { emitted.push({ type, app, payload }); return { event_id: 'queued' }; },
        kick: () => { kicks++; } };
    assert.deepStrictEqual((await alerts.check({ ...opts, report: async () => usage(119e9) })).alerted, []);
    assert.deepStrictEqual((await alerts.check({ ...opts, report: async () => usage(120e9) })).alerted, [60]);
    assert.deepStrictEqual((await alerts.check({ ...opts, report: async () => usage(170e9) })).alerted, [85]);
    assert.deepStrictEqual((await alerts.check({ ...opts, report: async () => usage(190e9) })).alerted, [],
        'a new process reading the same database must not send an alert again');
    assert.strictEqual(kicks, 2);
    assert.deepStrictEqual(emitted.map((x) => x.payload.threshold_percent), [60, 85]);
    assert.deepStrictEqual(emitted[0].payload.by_purpose, [{ purpose: 'verify', bytes: 120e9, reads: 2 }]);
    assert.deepStrictEqual(emitted[0].payload.crawler_reservations, { gptbot: 1.5 });
    assert.strictEqual(emitted[0].type, 'storage.alert');
    assert.strictEqual(emitted[0].app, null);

    const nextDay = '2026-12-24';
    await assert.rejects(alerts.check({ ...opts, now: now + 86400e3, report: async () => usage(120e9, nextDay),
        record: async () => null }), /outbox unavailable/);
    assert.strictEqual((await db.get('SELECT COUNT(*) AS n FROM media_b2_cap_alert_days WHERE day = ?', [nextDay])).n, 0,
        'an absent outbox rolls back the one-per-day claim');
    assert.deepStrictEqual((await alerts.check({ ...opts, now: now + 86400e3,
        report: async () => usage(120e9, nextDay) })).alerted, [60]);
    assert.deepStrictEqual((await alerts.check({ ...opts, report: async () => ({ available: false }) })).alerted, []);
    console.log('b2-cap-alerts: 60 and 85 percent once per UTC day, with purpose and crawler attribution');
})().catch((err) => { console.error(err); process.exitCode = 1; });
