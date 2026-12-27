'use strict';
/** Daily B2 cap alerts, claimed with the Events outbox in one transaction. */
const db = require('../db/database');

async function check({ now = Date.now(), report = (opts) => require('./b2-reads').report(opts),
    snapshot = (at) => require('./crawler-share').snapshot(at),
    record = (...args) => require('../events').record(...args),
    kick = () => require('../events').kick() } = {}) {
    const usage = await report({ now, days: 1 });
    if (!usage.available || !(usage.cap_bytes > 0) || !usage.today) return { alerted: [], reason: 'usage unavailable' };
    const thresholds = [60, 85].filter((pct) => usage.today.bytes >= usage.cap_bytes * pct / 100);
    if (!thresholds.length) return { alerted: [] };
    // The two lists are separate views of use. Crawler reservations can overlap a purpose.
    const crawlers = await snapshot(now);
    const alerted = [];
    for (const thresholdPercent of thresholds) {
        const payload = {
            kind: `b2_cap_${thresholdPercent}`,
            day: usage.today.day,
            threshold_percent: thresholdPercent,
            used_bytes: usage.today.bytes,
            cap_bytes: usage.cap_bytes,
            by_purpose: usage.today.by_purpose.map(({ purpose, bytes, reads }) => ({ purpose, bytes, reads })),
            crawler_reservations: crawlers.crawlers,
            uncounted: usage.not_counted_yet,
            at: new Date(now).toISOString(),
        };
        const claimed = await db.getDb().tx(async () => {
            const row = await db.get(`INSERT INTO media_b2_cap_alert_days (day, threshold_percent) VALUES (?, ?)
                ON CONFLICT (day, threshold_percent) DO NOTHING RETURNING day`, [usage.today.day, thresholdPercent]);
            if (!row) return false;
            // A missing outbox is not a delivered alert: roll back the claim and try again later.
            if (!await record('storage.alert', null, payload)) throw new Error('B2 cap alert outbox unavailable');
            return true;
        });
        if (claimed) {
            alerted.push(thresholdPercent);
            require('./metrics-binding').alert(payload.kind);
            console.error(`[B2] daily cap ${thresholdPercent}% reached: ${JSON.stringify(payload)}`);
            kick();
        }
    }
    return { alerted };
}

module.exports = { check };
