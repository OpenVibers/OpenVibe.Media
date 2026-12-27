'use strict';
/** Daily B2 cap alerts, claimed with the Events outbox in one transaction. */
const db = require('../db/database');

/**
 * Today's and yesterday's use against the cap. A read keeps the UTC day it was made on, so the flush that writes
 * the last minute before midnight lands after it: yesterday is checked again, and its (day, threshold) key keeps each
 * alert to once.
 */
async function check({ now = Date.now(), report = (opts) => require('./b2-reads').report(opts),
    snapshot = (at) => require('./crawler-share').snapshot(at),
    record = (...args) => require('../events').record(...args),
    kick = () => require('../events').kick() } = {}) {
    const usage = await report({ now, days: 2 });
    if (!usage.available || !(usage.cap_bytes > 0) || !usage.today) return { alerted: [], reason: 'usage unavailable' };
    const prior = (usage.days || []).find((d) => d && d.day && d.day < usage.today.day);
    const days = [];
    if (prior) days.push({ day: prior.day, bytes: Number(prior.bytes) || 0,
        by_purpose: Object.entries(prior.by_purpose || {}).map(([purpose, v]) => ({ purpose, bytes: v.bytes, reads: v.reads }))
            .sort((a, b) => b.bytes - a.bytes || a.purpose.localeCompare(b.purpose)) });
    days.push(usage.today);
    const alerted = [];
    for (const day of days) {
        const thresholds = [60, 85].filter((pct) => day.bytes >= usage.cap_bytes * pct / 100);
        if (!thresholds.length) continue;
        // The two lists are separate views of use. Crawler reservations can overlap a purpose.
        const crawlers = await snapshot(day === usage.today ? now : Date.parse(`${day.day}T00:00:00Z`));
        for (const thresholdPercent of thresholds) {
            const payload = {
                kind: `b2_cap_${thresholdPercent}`,
                day: day.day,
                threshold_percent: thresholdPercent,
                used_bytes: day.bytes,
                cap_bytes: usage.cap_bytes,
                by_purpose: day.by_purpose.map(({ purpose, bytes, reads }) => ({ purpose, bytes, reads })),
                crawler_reservations: crawlers.crawlers,
                uncounted: usage.not_counted_yet,
                at: new Date(now).toISOString(),
            };
            const claimed = await db.getDb().tx(async () => {
                const row = await db.get(`INSERT INTO media_b2_cap_alert_days (day, threshold_percent) VALUES (?, ?)
                    ON CONFLICT (day, threshold_percent) DO NOTHING RETURNING day`, [day.day, thresholdPercent]);
                if (!row) return false;
                // A missing outbox is not a delivered alert: roll back the claim and try again later.
                if (!await record('storage.alert', null, payload)) throw new Error('B2 cap alert outbox unavailable');
                return true;
            });
            if (claimed) {
                alerted.push(thresholdPercent);
                require('./metrics-binding').alert(payload.kind);
                console.error(`[B2] daily cap ${thresholdPercent}% reached on ${day.day}: ${JSON.stringify(payload)}`);
                kick();
            }
        }
    }
    return { alerted };
}

module.exports = { check };
