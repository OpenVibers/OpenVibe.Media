'use strict';
// The updates page says what it is, which site it is on and where it sits, shows the trail it names and points to its
// Markdown twin, and that twin answers with the same page (the owner, 12-27: pages say what they belong to). Read as a
// crawler reads it, with the released openvibe-shared the app is pinned to: one structured-data graph whose WebPage is
// part of OpenVibe.Media's WebSite, published by OpenVibe's Organization, a BreadcrumbList whose every step is on the
// page, and a Markdown alternate that the agent layer, mounted as server/index.js mounts it, really serves.
//   node test/updates-page-says-what-it-belongs-to.test.js
const assert = require('assert');
const http = require('http');
const express = require('express');

process.env.MEDIA_PUBLIC_URL = 'https://media.test';

(async () => {
    const publicRoutes = require('../server/public/routes');
    const app = express();
    // The twin is the page's own render, in-process (server/agent-pages.js): every call of the renderer is counted, and so
    // is every request the agent layer would make back to the site when the renderer has no page (its loopback fallback).
    let routerCalls = 0;
    let loopbacks = 0;
    const countedRouter = (req, res, next) => { routerCalls += 1; return publicRoutes(req, res, next); };
    const { renderPublicPage } = require('../server/agent-pages').createAgentPages({ router: countedRouter, host: 'media.test', app });
    const agentRouter = express.Router();
    require('openvibe-shared/agent-layer').mount(agentRouter, { descriptor: require('../server/agent-descriptor'), render: renderPublicPage });
    app.use((req, res, next) => { if (req.headers['x-ov-twin']) loopbacks += 1; next(); });
    // Same gating as server/index.js: a twin request goes through the agent layer, a page request to the page.
    app.use((req, res, next) => {
        const p = String(req.path || '');
        if (p.endsWith('.md') || (req.query && req.query.format === 'markdown')
            || req.accepts(['html', 'text/markdown']) === 'text/markdown') return agentRouter(req, res, next);
        return next();
    });
    app.use(publicRoutes);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => (server.listening ? resolve() : server.once('listening', resolve)));
    const get = (p, headers = {}) => new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: server.address().port, path: p, headers }, (res) => {
            let body = ''; res.setEncoding('utf8'); res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        }).on('error', reject);
    });
    try {
        const res = await get('/updates', { accept: 'text/html' });
        assert.strictEqual(res.status, 200);
        const html = res.body;

        // ── The structured data: one graph, and every node in it resolves ──
        const scripts = [...html.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)];
        assert.strictEqual(scripts.length, 1, 'one structured-data script');
        const graph = JSON.parse(scripts[0][1])['@graph'];
        assert.ok(Array.isArray(graph), 'the script is one @graph');
        const of = (type) => graph.filter((n) => [].concat(n['@type'] || []).includes(type));
        const [pageNode] = of('WebPage');
        assert.ok(pageNode && pageNode.url === 'https://media.test/updates', 'the page says what it is');
        const sites = of('WebSite');
        assert.strictEqual(sites.length, 1, 'the page names its site once');
        assert.strictEqual(sites[0]['@id'], 'https://media.test/#site');
        assert.strictEqual(sites[0].name, 'OpenVibe.Media');
        assert.strictEqual(pageNode.isPartOf && pageNode.isPartOf['@id'], sites[0]['@id'], 'the page is part of that site');
        const orgs = of('Organization');
        assert.strictEqual(orgs.length, 1, 'OpenVibe is named once');
        assert.strictEqual(orgs[0]['@id'], 'https://openvibe.network/#org');
        assert.strictEqual(sites[0].publisher && sites[0].publisher['@id'], orgs[0]['@id'], 'the site belongs to OpenVibe');

        // ── The trail: what the data names is what the page shows ──
        const [crumbs] = of('BreadcrumbList');
        assert.ok(crumbs, 'breadcrumbs');
        const nav = /<nav class="ov-crumbs" aria-label="Breadcrumbs">([\s\S]*?)<\/nav>/.exec(html);
        assert.ok(nav, 'the trail the data names is on the page');
        const steps = crumbs.itemListElement;
        assert.deepStrictEqual(steps.map((s) => s.name), ['OpenVibe.Media', 'What shipped']);
        assert.strictEqual(steps[steps.length - 1].item, 'https://media.test/updates', 'the trail ends at this page');
        for (const s of steps) assert.ok(nav[1].includes(`>${s.name}<`), `the step "${s.name}" is shown`);
        assert.ok(nav[1].includes('<a href="/">OpenVibe.Media</a>'), 'the first step links where the data says');

        // ── The Markdown twin: named in the head, rendered from the same page, and served ──
        const rendered = await renderPublicPage('/updates');
        assert.ok(rendered && typeof rendered.html === 'string', 'the twin renderer has the updates page');
        assert.strictEqual(routerCalls, 1, 'rendered once, by the public router');
        assert.strictEqual(rendered.html, html, 'the twin is read from the page a browser gets');
        const alt = /<link rel="alternate" type="text\/markdown" href="([^"]+)">/.exec(html);
        assert.ok(alt, 'the page names its Markdown twin');
        assert.strictEqual(alt[1], 'https://media.test/updates.md');
        const md = await get(new URL(alt[1]).pathname);
        assert.strictEqual(md.status, 200, 'the twin the page names answers');
        assert.ok(String(md.headers['content-type']).startsWith('text/markdown'), 'and it is Markdown');
        assert.ok(md.body.includes('What shipped on OpenVibe.Media'), 'the twin carries the page heading');
        assert.ok(/Every change deployed to OpenVibe\.Media, newest first/.test(md.body), 'and the page text');
        const negotiated = await get('/updates', { accept: 'text/markdown' });
        assert.strictEqual(negotiated.status, 200);
        assert.strictEqual(negotiated.body, md.body, 'the named twin is the one Accept: text/markdown gets');
        assert.strictEqual(loopbacks, 0, 'the twin came from the in-process render, not a request back to the site');
        assert.strictEqual(routerCalls, 3, 'one render for each twin read');
    } finally { server.close(); }
    console.log('the updates page says what it belongs to: site, organization, breadcrumbs and a Markdown twin that answers');
})().catch((e) => { console.error(e); process.exit(1); });
