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

    // late-flush-after-midnight: reads made before midnight keep their UTC day, but the 30 s flush that writes them
    // runs after it. The day they crossed 60 and 85 percent is still alerted, once each, through the real counts.
    const storage = require('../server/vod/vod-storage');
    await storage.tierConfig.init(storage.DEFAULTS);
    const reads = require('../server/placement/b2-reads');
    reads._reset();
    const late = '2026-12-25';
    const beforeMidnight = Date.parse(`${late}T23:59:00Z`);
    const afterMidnight = Date.parse('2026-12-26T00:00:10Z');
    const lateEmitted = [];
    const lateOpts = { snapshot: async (at) => ({ day: reads.dayOf(at), crawlers: { [`bot-${reads.dayOf(at)}`]: 1 } }),
        record: async (type, app, payload) => { lateEmitted.push(payload); return { event_id: 'queued' }; }, kick: () => {} };
    reads.add('b2', 'verify', 100e9, { now: beforeMidnight });
    await reads.flush();
    assert.deepStrictEqual((await alerts.check({ ...lateOpts, now: beforeMidnight })).alerted, [],
        'before midnight, 100 of 200 GB is under both thresholds');
    reads.add('b2', 'verify', 70e9, { now: beforeMidnight + 59e3 });       // 170 of 200 GB, still the 25th
    reads.add('b2', 'move', 1e9, { now: afterMidnight });                  // 1 of 200 GB on the 26th
    await reads.flush();
    assert.deepStrictEqual((await alerts.check({ ...lateOpts, now: afterMidnight })).alerted, [60, 85],
        'a flush after midnight still alerts the day its reads crossed the thresholds');
    assert.deepStrictEqual(lateEmitted.map((x) => [x.day, x.threshold_percent, x.used_bytes]),
        [[late, 60, 170e9], [late, 85, 170e9]]);
    assert.deepStrictEqual(lateEmitted[0].by_purpose, [{ purpose: 'verify', bytes: 170e9, reads: 2 }]);
    assert.deepStrictEqual(lateEmitted[0].crawler_reservations, { [`bot-${late}`]: 1 }, 'that day\'s crawler reservations');
    assert.deepStrictEqual((await alerts.check({ ...lateOpts, now: afterMidnight + 30e3 })).alerted, [],
        'the late day is alerted once');
    assert.strictEqual((await db.get('SELECT COUNT(*) AS n FROM media_b2_cap_alert_days WHERE day = ?', [late])).n, 2);
    assert.strictEqual((await db.get("SELECT COUNT(*) AS n FROM media_b2_cap_alert_days WHERE day = '2026-12-26'")).n, 0);
    console.log('b2-cap-alerts: 60 and 85 percent once per UTC day, with purpose and crawler attribution');
})().catch((err) => { console.error(err); process.exitCode = 1; });
