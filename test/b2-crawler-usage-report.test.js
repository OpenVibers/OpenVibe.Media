'use strict';
// Crawler reservations appear alongside paid-store purposes in the app-key API and staff page.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

(async () => {
    if (!globalThis.__ovMediaTestDb) process.env.MEDIA_PGLITE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-b2-crawler-report-'));
    const db = require('../server/db/database');
    await db.initDb();
    await db.upsertApp({ app_id: 'live', api_key: 'crawler-report-test-key' });
    const storage = require('../server/vod/vod-storage');
    await storage.tierConfig.init(storage.DEFAULTS);
    const reads = require('../server/placement/b2-reads');
    await db.run(`INSERT INTO media_crawler_b2_read_days (day, crawler, bytes) VALUES (?, ?, ?)`,
        [reads.dayOf(Date.now()), 'gptbot', 1500000000]);

    const express = require('express');
    const app = express();
    app.use('/api/v1/:app/admin/storage', require('../server/admin/routes'));
    const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
    try {
        const result = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/live/admin/storage/b2-reads`,
            { headers: { Authorization: 'Bearer crawler-report-test-key' } });
        assert.strictEqual(result.status, 200);
        const body = await result.json();
        assert.strictEqual(body.crawler_reservations.crawlers.gptbot, 1.5);
        assert.strictEqual(body.today.day, reads.dayOf(Date.now()));

        const report = await require('../server/me/ops').report({ appId: 'live' });
        assert.strictEqual(report.b2_reads.crawler_reservations.crawlers.gptbot, 1.5);
        const html = require('../server/me/pages').renderOps({
            person: { subject: 'usr_01J8Z3Q4X5Y6Z7A8B9C0D1E2F3' }, report, canRecompute: false });
        assert.ok(html.includes('Crawler B2 reservations today') && html.includes('gptbot'));
    } finally {
        await new Promise((ok) => server.close(ok));
    }
    console.log('b2-crawler-usage-report: admin API and storage page show durable crawler reservations');
})().catch((err) => { console.error(err); process.exitCode = 1; });
