'use strict';
// The updates page says what it is, which site it is on and where it sits, shows the trail it names and points to its
// Markdown twin (the owner, 12-27: pages say what they belong to). Read as a crawler with
// openvibe-shared/crawler-readability.
//   node test/updates-page-says-what-it-belongs-to.test.js
const assert = require('assert');
const express = require('express');
const audit = require('openvibe-shared/crawler-readability');

(async () => {
    const app = express();
    app.use(require('../server/public/routes'));
    const server = app.listen(0);
    try {
        const base = `http://127.0.0.1:${server.address().port}`;
        const res = await fetch(`${base}/updates`, { headers: { accept: 'text/html' } });
        assert.strictEqual(res.status, 200);
        const html = await res.text();
        const problems = audit.page(html, { url: 'https://openvibe.media/updates' }).problems.map((p) => p.code);
        for (const code of ['no-structured-data', 'no-website', 'no-organization', 'website-not-in-org', 'no-breadcrumbs', 'no-markdown-link', 'schema-not-on-page']) {
            assert.ok(!problems.includes(code), 'the updates page is not missing ' + code + ' (found: ' + problems.join(', ') + ')');
        }
        assert.ok(/<nav class="ov-crumbs" aria-label="Breadcrumbs">/.test(html), 'the trail the data names is on the page');
        assert.strictEqual((html.match(/application\/ld\+json/g) || []).length, 1, 'one structured-data script');
    } finally { server.close(); }
    console.log('the updates page says what it belongs to: site, organization, breadcrumbs and Markdown twin');
})().catch((e) => { console.error(e); process.exit(1); });
