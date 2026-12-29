'use strict';
// Crawler basics at the origin (server/public/crawl.js, pages.js): /robots.txt names the sitemap and
// keeps APIs out; /sitemap.xml lists the home and the watch pages Media is canonical for (public,
// ready, playable: a copy whose bytes were verified; not Live's, not AI clips, never
// private/unlisted/sandbox), and every listed page renders `index, follow`; /llms.txt maps the site;
// public watch pages carry a VideoObject; AI clips are noindex with no Person author, like on Live.
const assert = require('assert');

function assertSitemapLastmods(xml, tag = 'url') {
    const entries = [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))];
    for (const [, body] of entries) {
        const match = /<lastmod>(\d{4}-\d{2}-\d{2})<\/lastmod>/.exec(body);
        assert.ok(match, body);
        assert.strictEqual(new Date(match[1]).toISOString().slice(0, 10), match[1]);
    }
    return entries;
}

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-crawl-'));
    Object.assign(process.env, { MEDIA_PUBLIC_URL: 'https://media.test', VOD_PATH: path.join(tmp, 'vods'), CLIPS_PATH: path.join(tmp, 'clips') });

    const db = require('../server/db/database');
    const pages = require('../server/public/pages');
    const sourceVod = require('../server/public/source-vod');

    await db.upsertApp({ app_id: 'live', api_key: 'k1-live-crawl' });
    await db.upsertApp({ app_id: 'games', api_key: 'k2-games-crawl' });
    await db.ensureProjectTenant('prj_01TESTCRAWL00000000000000A', 'sandbox', 1024);
    const raw = db.getDb();
    const vod = raw.prepare(`INSERT INTO vods (id, app_id, title, file_path, is_public, visibility, is_recording, health_status, thumbnail_url, created_at, duration_seconds) OVERRIDING SYSTEM VALUE
        VALUES (?, ?, ?, '/x.mp4', ?, ?, ?, ?, ?, ?, 60) RETURNING id`);
    const clip = raw.prepare(`INSERT INTO clips (id, app_id, vod_id, title, file_path, is_public, visibility, auto_generated, status, created_at) OVERRIDING SYSTEM VALUE
        VALUES (?, ?, ?, ?, '/c.webm', ?, ?, ?, ?, ?) RETURNING id`);
    await vod.run(1, 'games', 'Games public', 1, 'public', 0, 'ok', '/t/g1.jpg', '2026-09-20 10:00:00');
    await vod.run(2, 'games', 'Games unlisted', 0, 'unlisted', 0, 'ok', null, '2026-09-20 11:00:00');
    await vod.run(3, 'games', 'Games private', 0, 'private', 0, 'ok', null, '2026-09-20 12:00:00');
    await vod.run(4, 'live', 'Live public', 1, 'public', 0, 'ok', null, '2026-09-21 10:00:00');
    await vod.run(5, 'games', 'Games recording', 1, 'public', 1, 'unknown', null, '2026-09-21 11:00:00');
    await vod.run(6, 'games', 'Games failed', 1, 'public', 0, 'corrupt', null, '2026-09-21 12:00:00');
    await vod.run(7, 'prj_01TESTCRAWL00000000000000A-sandbox', 'Sandbox', 1, 'public', 0, 'ok', null, '2026-09-21 13:00:00');
    await clip.run(11, 'games', 1, 'Games clip', 1, 'public', 0, 'ready', '2026-09-22 10:00:00');
    await clip.run(12, 'games', 1, 'AI moment', 1, 'public', 1, 'ready', '2026-09-22 11:00:00');
    await clip.run(13, 'games', 1, 'Cutting', 1, 'public', 0, 'processing', '2026-09-22 12:00:00');
    await clip.run(14, 'games', 1, 'Unlisted clip', 0, 'unlisted', 0, 'ready', '2026-09-22 13:00:00');
    await clip.run(15, 'live', 4, 'Live clip', 1, 'public', 0, 'ready', '2026-09-22 14:00:00');
    // AI clips whose source VOD is private, missing, or public and playable (the page links only the last).
    await clip.run(16, 'games', 3, 'AI private source', 1, 'public', 1, 'ready', '2026-09-22 15:00:00');
    await clip.run(17, 'games', 999, 'AI missing source', 1, 'public', 1, 'ready', '2026-09-22 16:00:00');
    await clip.run(18, 'games', 1, 'AI public source', 1, 'public', 1, 'ready', '2026-09-22 17:00:00');
    await clip.run(19, 'games', 8, 'AI unverified source', 1, 'public', 1, 'ready', '2026-09-22 18:00:00');
    // Public and finished, but its only copy (B2) has never been checked: not playable, never listed.
    await raw.prepare(`INSERT INTO vods (id, app_id, title, file_path, is_public, visibility, health_status, storage_provider, created_at, duration_seconds) OVERRIDING SYSTEM VALUE
        VALUES (8, 'games', 'Games unverified', '/gone.mp4', 1, 'public', 'ok', 'b2', '2026-09-21 14:00:00', 60) RETURNING id`).run();
    // The files behind the rows, then their objects: the local copies are checked (present) when projected.
    fs.mkdirSync(path.join(tmp, 'vods'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'clips'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'vods', 'x.mp4'), 'video bytes');
    fs.writeFileSync(path.join(tmp, 'clips', 'c.webm'), 'clip bytes');
    const model = require('../server/objects/model');
    const readiness = require('../server/objects/readiness');
    for (const id of [1, 2, 3, 4, 5, 6, 7, 8]) await model.sync('vod', id);
    for (const id of [11, 12, 13, 14, 15, 16, 17, 18, 19]) await model.sync('clip', id);

    const app = express();
    app.use('/api/v1/views', require('../server/views/api'));
    const publicRoutes = require('../server/public/routes');
    const config = require('../server/config');
    const agentRouter = express.Router();
    require('openvibe-shared/agent-layer').mount(agentRouter, {
        descriptor: require('../server/agent-descriptor'),
        render: require('../server/agent-pages').createAgentPages({ router: publicRoutes, host: new URL(config.publicUrl).hostname, app }).renderPublicPage,
    });
    // Same gating as server/index.js: the manifest and Markdown twin requests go through the agent layer,
    // including the /browse recipe that asks with Accept: text/markdown.
    app.use((req, res, next) => {
        if (req.path === '/.well-known/agent.json') return agentRouter(req, res, next);
        const p = String(req.path || '');
        if (p.endsWith('.md') || (req.query && req.query.format === 'markdown')
            || req.accepts(['html', 'text/markdown']) === 'text/markdown') return agentRouter(req, res, next);
        return next();
    });
    app.use('/', publicRoutes);
    const server = app.listen(0, '127.0.0.1');
    const get = (p, headers = {}) => new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: server.address().port, path: p, headers }, (res) => {
            let body = ''; res.setEncoding('utf8'); res.on('data', c => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        }).on('error', reject);
    });

    (async () => {
        await new Promise((res) => (server.listening ? res() : server.once('listening', res)));
        // ── thumbnails: open to every origin (Live samples a stream thumbnail's colours on a canvas) ──
        let t = await get('/t/g1.jpg', { origin: 'https://openvibe.live' });
        assert.strictEqual(t.status, 200);
        assert.strictEqual(t.headers['access-control-allow-origin'], '*', 'a thumbnail may be read cross-origin');
        assert.strictEqual(t.headers['cross-origin-resource-policy'], 'cross-origin');
        // ── robots.txt ──
        let r = await get('/robots.txt');
        assert.strictEqual(r.status, 200);
        assert.ok(r.headers['content-type'].startsWith('text/plain'));
        assert.ok(r.body.includes('Sitemap: https://media.test/sitemap.xml'));
        for (const d of ['/api/', '/auth/', '/o/', '/internal/']) assert.ok(r.body.includes(`Disallow: ${d}`), `robots keeps ${d} out`);
        assert.ok(/User-agent: GPTBot/.test(r.body) && /User-agent: ClaudeBot/.test(r.body), 'the AI-crawler policy is named');
        assert.ok(r.body.startsWith('# Hello, crawlers and AI agents'), 'robots greets agents');
        assert.ok(r.body.includes('/v/<id>/transcript.txt'), 'robots points to recording text');
        assert.ok(r.body.includes('/.well-known/mcp.json') && r.body.includes('https://openvibe.services/mcp'), 'robots names the MCP card and server');
        console.log('✅ /robots.txt: sitemap, APIs disallowed, AI crawlers named, agents greeted');

        // ── agent discovery: descriptor + MCP servers card ──
        const descriptor = require('../server/agent-descriptor');
        assert.equal(descriptor.mcp.url, 'https://openvibe.services/mcp');
        assert.equal(descriptor.mcp.transport, 'streamable-http');
        const manifest = require('openvibe-shared/agent-layer').agentManifest(descriptor);
        assert.equal(manifest.mcp.url, 'https://openvibe.services/mcp');
        r = await get('/.well-known/agent.json');
        assert.strictEqual(r.status, 200);
        const served = JSON.parse(r.body);
        assert.equal(served.mcp.url, 'https://openvibe.services/mcp');
        assert.equal(served.mcp.transport, 'streamable-http');
        for (const path of ['/.well-known/mcp.json', '/.well-known/mcp']) {
            r = await get(path);
            assert.strictEqual(r.status, 200, `${path} answers`);
            assert.ok(r.headers['content-type'].startsWith('application/json'));
            assert.equal(r.headers['cache-control'], 'public, max-age=3600');
            assert.equal(r.headers['access-control-allow-origin'], '*');
            const card = JSON.parse(r.body);
            assert.equal(card.network, 'OpenVibe');
            assert.equal(card.site, 'media.test');
            assert.ok(card.servers.some((x) => x.url === 'https://openvibe.services/mcp' && x.transport === 'streamable-http'));
            assert.equal(card.agentCard, 'https://media.test/.well-known/agent.json');
            assert.equal(card.llms, 'https://media.test/llms.txt');
        }
        console.log('✅ /.well-known/mcp.json + agent descriptor: network MCP card advertised');

        // ── sitemap.xml ──
        r = await get('/sitemap.xml');
        assert.strictEqual(r.status, 200);
        assert.ok(r.headers['content-type'].startsWith('application/xml'));
        const locs = [...r.body.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
        assert.deepStrictEqual(locs.filter(l => !l.includes('/t/')).sort(), ['https://media.test/', 'https://media.test/updates', 'https://media.test/c/11', 'https://media.test/v/1'].sort());
        assert.ok(r.body.includes('<image:loc>https://media.test/t/g1.jpg</image:loc>'), 'thumbnails as image entries');
        assert.strictEqual(assertSitemapLastmods(r.body).length, 4);
        assert.match(r.body, /<loc>https:\/\/media\.test\/v\/1<\/loc><lastmod>2026-09-20<\/lastmod>/);
        assert.match(r.body, /<loc>https:\/\/media\.test\/c\/11<\/loc><lastmod>2026-09-22<\/lastmod>/);
        for (const never of ['/v/2', '/v/3', '/v/4', '/v/5', '/v/6', '/v/7', '/v/8', '/c/12', '/c/13', '/c/14', '/c/15']) {
            assert.ok(!locs.includes(`https://media.test${never}`), `${never} is not listed`);
        }
        // Every listed watch page renders index, follow (no "submitted URL marked noindex").
        const byId = async (t, id) => await db.get(`SELECT * FROM ${t} WHERE id = ?`, [id]);
        const page = async (kind, row) => pages.renderWatchPage(kind, row, await readiness.forRow(row));
        assert.ok((await page('vod', await byId('vods', 1))).includes('content="index, follow"'));
        assert.ok((await page('clip', await byId('clips', 11))).includes('content="index, follow"'));
        assert.strictEqual((await readiness.forRow(await byId('vods', 8))).reason, 'verification_pending');
        assert.ok((await page('vod', await byId('vods', 8))).includes('content="noindex, follow"'), 'a page without a player never indexes');
        console.log('✅ /sitemap.xml: public playable items Media is canonical for; private, unlisted, sandbox, Live-owned, AI, recording, failed and unverified never');

        // ── video sitemap entries (M5-1): a listed watch page with a thumbnail carries a
        // <video:video> (title, description, thumbnail, and the video itself); one without a thumbnail
        // carries none, and nothing private/unlisted gains one. Google's rule: neither content_loc nor
        // player_loc may be the page's own <loc>, so the entry names the public bytes (?raw=1, the page's
        // VideoObject contentUrl) and no player_loc. ──
        const urlBlock = (xml, loc) => { const m = [...xml.matchAll(/<url>([\s\S]*?)<\/url>/g)].find((x) => x[1].includes(`<loc>${loc}</loc>`)); return m ? m[1] : null; };
        const assertVideoEntries = (xml) => {
            for (const [, body] of xml.matchAll(/<url>([\s\S]*?)<\/url>/g)) {
                const loc = /<loc>([^<]+)<\/loc>/.exec(body)[1];
                for (const [, v] of body.matchAll(/<video:video>([\s\S]*?)<\/video:video>/g)) {
                    const content = /<video:content_loc>([^<]+)<\/video:content_loc>/.exec(v);
                    const player = /<video:player_loc>([^<]+)<\/video:player_loc>/.exec(v);
                    assert.ok(content || player, `${loc}: a video entry names the video`);
                    for (const m of [content, player]) if (m) assert.notStrictEqual(m[1], loc, `${loc}: the video URL is not the page itself`);
                }
            }
        };
        assert.ok(r.body.includes('<video:video>'), 'sitemap carries video entries');
        assertVideoEntries(r.body);
        const v1 = urlBlock(r.body, 'https://media.test/v/1');
        assert.ok(v1.includes('<video:title>Games public</video:title>'), 'video entry titles the VOD');
        assert.ok(v1.includes('<video:thumbnail_loc>https://media.test/t/g1.jpg</video:thumbnail_loc>'), 'video entry names the thumbnail');
        assert.ok(v1.includes('<video:content_loc>https://media.test/v/1?raw=1</video:content_loc>'), 'video entry names the VOD\'s bytes');
        assert.ok(!r.body.includes('<video:player_loc>'), 'no player_loc: Media has no player URL apart from the page');
        assert.ok(!urlBlock(r.body, 'https://media.test/c/11').includes('<video:'), 'a clip without a thumbnail carries no video entry');
        assert.ok(!r.body.includes('Games private') && !r.body.includes('Games unlisted'), 'no video entry for private or unlisted items');
        // The named bytes are real and public: the URL answers the video, not the page.
        let bytes = await get('/v/1?raw=1', { 'user-agent': 'Googlebot-Video/1.0' });
        assert.strictEqual(bytes.status, 200, 'the VOD content_loc answers');
        assert.ok(/^video\//.test(bytes.headers['content-type']) && bytes.body === 'video bytes', 'the VOD content_loc is the video bytes');
        // A clip with a thumbnail gets its own entry, naming the clip's bytes.
        await raw.prepare("UPDATE clips SET thumbnail_url = '/t/c11.jpg', description = 'A clip of the public game' WHERE id = 11").run();
        try {
            const withClip = (await get('/sitemap.xml')).body;
            assertVideoEntries(withClip);
            const c11 = urlBlock(withClip, 'https://media.test/c/11');
            assert.ok(c11.includes('<video:title>Games clip</video:title>') && c11.includes('<video:description>A clip of the public game</video:description>'), 'video entry titles and describes the clip');
            assert.ok(c11.includes('<video:thumbnail_loc>https://media.test/t/c11.jpg</video:thumbnail_loc>'), 'the clip entry names its thumbnail');
            assert.ok(c11.includes('<video:content_loc>https://media.test/c/11?raw=1</video:content_loc>'), 'the clip entry names the clip\'s bytes');
            bytes = await get('/c/11?raw=1', { 'user-agent': 'Googlebot-Video/1.0' });
            assert.strictEqual(bytes.status, 200, 'the clip content_loc answers');
            assert.ok(/^video\//.test(bytes.headers['content-type']) && bytes.body === 'clip bytes', 'the clip content_loc is the clip bytes');
        } finally {
            await raw.prepare('UPDATE clips SET thumbnail_url = NULL, description = NULL WHERE id = 11').run();
        }
        // Size: a sitemap may be at most 50 MiB uncompressed; past a cap the oldest entries are cut, never the head.
        {
            const crawl = require('../server/public/crawl');
            assert.ok(crawl.SITEMAP_MAX_BYTES < 50 * 1024 * 1024, 'the cap is under 50 MiB');
            const head = [{ loc: 'https://media.test/' }];
            const many = Array.from({ length: 200 }, (_, i) => ({ loc: `https://media.test/v/${1000 - i}`, videos: [{ thumbnail_loc: 'https://media.test/t/x.jpg', title: `V${i}`, description: 'd'.repeat(2048), content_loc: `https://media.test/v/${1000 - i}?raw=1` }] }));
            const seo = require('openvibe-shared/seo');
            const whole = seo.sitemapXml([...head, ...many]);
            const cap = Math.floor(Buffer.byteLength(whole) / 3);
            const capped = crawl.cappedSitemapXml([...head, ...many], cap);
            assert.ok(Buffer.byteLength(capped) <= cap, 'the capped sitemap fits its cap');
            const keptLocs = [...capped.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
            assert.ok(keptLocs.length > 2 && keptLocs.length < 201, 'entries were cut, not all');
            assert.deepStrictEqual(keptLocs, [head[0].loc, ...many.slice(0, keptLocs.length - 1).map((u) => u.loc)], 'the head and the newest entries are kept');
            assert.ok(capped.endsWith('</urlset>\n') && capped.includes('xmlns:video='), 'still a whole sitemap');
            assert.strictEqual(crawl.cappedSitemapXml([...head, ...many], Buffer.byteLength(whole)), whole, 'under the cap nothing is cut');
        }
        console.log('✅ /sitemap.xml video entries: thumbnail-bearing public VODs and clips, naming their public bytes; capped under 50 MiB');

        // ── media index head (M5-1): the search terms people type, in title and description ──
        r = await get('/');
        assert.strictEqual(r.status, 200);
        assert.match(r.body, /<title>[^<]*video hosting[^<]*<\/title>/i, 'index title carries "video hosting"');
        assert.match(r.body, /<meta name="description" content="[^"]*without an account[^"]*"/i, 'index description says no account needed');

        // ── llms.txt ──
        r = await get('/llms.txt');
        assert.strictEqual(r.status, 200);
        assert.ok(r.body.startsWith('# OpenVibe.Media') && r.body.includes('https://media.test/sitemap.xml') && r.body.includes('AI clip'));
        assert.ok(r.body.includes('https://media.test/llms-full.txt'), 'the map links the full-text file');
        // AGT-5: Media's own pages are linked at their Markdown twins, and the secondary links end in Optional.
        assert.ok(r.body.includes('](https://media.test/index.md)'), 'the home link is not its twin');
        assert.ok(r.body.includes('](https://media.test/browse.md)'), 'a page link is not its twin');
        assert.ok(r.body.includes('\n## Optional\n'), 'no ## Optional section');
        // Media's own words make no cost claim; the directory of the other sites at the end (OpenVibe.Shared 4.557.0)
        // carries each site's own line, and one of them mentions free chips.
        assert.ok(!/\bfree\b/i.test(r.body.split('## The rest of OpenVibe')[0]), 'no cost claims');
        // 11-03: recordings and clips are watched on OpenVibe.Video, and the map says so (it named Live's pages).
        assert.ok(r.body.includes('https://openvibe.video/v/<id>') && !/OpenVibe\.Live, whose \/vod/.test(r.body), 'the canonical pages are on OpenVibe.Video');
        assert.ok(r.body.includes('/v/<id>/transcript.txt'), 'llms maps the light recording version');
        assert.ok(r.body.includes('GET /v1/frames/<med_id>?at_ms=N') && r.body.includes('/image returns WebP'),
            'the frames API line names the on-demand frame routes');
        // Agent command line: one block before Optional, real endpoints and agent links.
        assert.strictEqual((r.body.match(/^## Command line$/gm) || []).length, 1, 'one Command line section');
        const cliAt = r.body.indexOf('## Command line');
        const optAt = r.body.indexOf('## Optional');
        assert.ok(cliAt > 0 && optAt > cliAt, 'Command line comes before Optional');
        assert.ok(r.body.includes('curl -fsS "https://media.test/api/v1/views/counts?service=games&kind=vod&id=1" | jq "{views: .counts.views}"'), 'counts recipe');
        assert.ok(r.body.includes('Accept: text/markdown') && r.body.includes('https://media.test/browse'), 'Markdown twin recipe');
        for (const link of ['https://media.test/.well-known/agent.json', 'https://media.test/.well-known/mcp.json', 'https://media.test/openapi.json', 'https://openvibe.network/agents']) assert.ok(r.body.includes(link), `${link} linked`);
        // The network links (M5-1), pinned: their titles and addresses, in the section that carries them.
        {
            const net = r.body.split('## Watch and stream on the network\n')[1];
            assert.ok(net, 'the network section is there');
            const links = [...net.split('\n## ')[0].matchAll(/^- \[([^\]]+)\]\(([^)]+)\)/gm)].map((m) => [m[1], m[2]]);
            assert.deepStrictEqual(links, [
                ['Watch recordings and upload videos online on OpenVibe.Video', 'https://openvibe.video/'],
                ['Go live from your browser on OpenVibe.Live', 'https://openvibe.live/'],
                ['Group chat and chat rooms on OpenVibe.Chat', 'https://openvibe.chat/'],
            ], 'the network links');
        }
        console.log('✅ /llms.txt maps the site + agent command line');

        // Run the three published Command line commands against this loopback fixture, exactly as printed
        // in /llms.txt with only the production origin swapped for the test server.
        {
            const { execFile } = require('child_process');
            const { promisify } = require('util');
            const pexec = promisify(execFile);
            const cmds = r.body.split('\n').filter((l) => l.startsWith('curl -fsS '));
            assert.strictEqual(cmds.length, 3, 'three published commands');
            const fixtureBase = `http://127.0.0.1:${server.address().port}`;
            // Asynchronous so this process can keep answering the loopback HTTP requests while the commands run.
            const run = async (cmd) => (await pexec('bash', ['-c', cmd.replace('https://media.test', fixtureBase)], { encoding: 'utf8', timeout: 15000 })).stdout;

            const countsOut = await run(cmds[0]);             // curl .../api/v1/views/counts?... | jq "{views: .counts.views}"
            const parsed = JSON.parse(countsOut);
            assert.strictEqual(typeof parsed.views, 'number', 'published counts recipe prints a real number');
            const stored = JSON.parse((await get('/api/v1/views/counts?service=games&kind=vod&id=1')).body);
            assert.strictEqual(parsed.views, stored.counts.views);

            const browseMd = await run(cmds[1]);              // curl -H Accept: text/markdown .../browse?tab=videos | head -60
            assert.ok(browseMd.includes('Games public'), 'published Markdown command prints the seeded public VOD');
            assert.ok(browseMd.includes('/v/1'), 'and links its watch page');

            const llmsHead = await run(cmds[2]);              // curl .../llms.txt | head -20
            assert.ok(llmsHead.includes('# OpenVibe.Media') && llmsHead.includes('> The media service'), 'published llms command prints the map');

            // The documented Markdown route also answers by its named twin, and carries the seeded item.
            const md = await get('/browse', { accept: 'text/markdown' });
            assert.strictEqual(md.status, 200, 'Accept: text/markdown on /browse answers');
            assert.ok(String(md.headers['content-type']).startsWith('text/markdown'), 'browse twin is Markdown');
            assert.ok(md.body.includes('Games clip'), 'browse twin carries a seeded public item');
            const mdNamed = await get('/browse.md');
            assert.strictEqual(mdNamed.status, 200);
            assert.ok(String(mdNamed.headers['content-type']).startsWith('text/markdown'));
            assert.strictEqual(mdNamed.body, md.body, 'named twin matches Accept: text/markdown');
        }

        // ── llms-full.txt ──
        r = await get('/llms-full.txt');
        assert.strictEqual(r.status, 200);
        assert.ok(r.headers['content-type'].startsWith('text/plain'));
        assert.ok(r.body.startsWith('# OpenVibe.Media'), 'the llms.txt header');
        assert.ok(r.body.includes('### Games public') && r.body.includes('URL: https://media.test/v/1'), 'the full text of each indexable VOD page');
        assert.ok(r.body.includes('### Games clip') && r.body.includes('URL: https://media.test/c/11'), 'and each indexable clip page');
        assert.ok(r.body.includes('### Media index') && r.body.includes('URL: https://media.test/\n'), 'the index itself');
        assert.strictEqual((r.body.match(/^## Command line$/gm) || []).length, 1, 'one Command line section in llms-full');
        assert.ok(r.body.indexOf('## Command line') < r.body.indexOf('### Games public'), 'recipes come before the watch pages');
        assert.ok(r.body.includes('curl -fsS "https://media.test/api/v1/views/counts?service=games&kind=vod&id=1" | jq "{views: .counts.views}"'));
        assert.ok(Buffer.byteLength(r.body) <= 512 * 1024, 'llms-full stays inside its byte cap');
        // SEO-33 (11-03): what Media is, in full, whatever pages it is the canonical home of (it was 368 characters).
        assert.ok(r.body.includes('### What OpenVibe.Media is') && /stores and serves the network's recorded live streams/.test(r.body));
        assert.ok(r.body.includes('/v/<id>/transcript.json') && !/\bfree\b/i.test(r.body.split('### What OpenVibe.Media is')[1].split('\n### ')[0]));
        for (const never of ['/v/2', '/v/3', '/v/4', '/v/5', '/v/6', '/v/7', '/v/8', '/c/12', '/c/13', '/c/14', '/c/15']) {
            assert.ok(!r.body.includes(`URL: https://media.test${never}`), `${never} is not in llms-full`);
        }
        assert.strictEqual((await get('/llms-full.txt')).body, r.body, 'deterministic');
        // Memoized: a second build inside the 10-minute TTL reuses the first without touching the database.
        {
            const crawl = require('../server/public/crawl');
            const realAll = db.all; let calls = 0;
            db.all = (...a) => { calls++; return realAll(...a); };
            try {
                assert.strictEqual(await crawl.llmsFullTxt(), r.body, 'the cached body is returned');
                assert.strictEqual(calls, 0, 'a cached /llms-full.txt is rebuilt without another query');
            } finally { db.all = realAll; }
        }
        console.log('✅ /llms-full.txt: the full text of the index and every indexable watch page, and only those');

        // ── Watch pages: VideoObject on public pages; AI clips noindex, no Person, based on the VOD ──
        const ldOf = (html) => { const scripts = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]; assert.ok(scripts.length <= 1); return scripts.length ? JSON.parse(scripts[0][1])['@graph'][0] : null; };
        const pub = pages.renderWatchPage('vod', { ...await byId('vods', 1), username: 'gamer' });
        assert.strictEqual(ldOf(pub)['@type'], 'VideoObject');
        assert.deepStrictEqual(ldOf(pub).author, { '@type': 'Person', name: 'gamer', url: 'https://openvibe.games/@gamer' });
        assert.deepStrictEqual(ldOf(pub).creator, ldOf(pub).author);
        assert.strictEqual(ldOf(pub).isLiveBroadcast, undefined);
        const aiHtml = pages.renderWatchPage('clip', { ...await sourceVod.clipForPage(12), username: 'gamer' });
        assert.ok(aiHtml.includes('content="noindex, follow"'), 'AI clips never index');
        const aiLd = ldOf(aiHtml);
        assert.deepStrictEqual(aiLd.author, aiLd.creator, 'automation is credited to an organization');
        assert.deepStrictEqual(aiLd.creator, { '@type': 'Organization', name: 'OpenVibe AI', url: 'https://openvibe.network' });
        assert.strictEqual(aiLd.isBasedOn, 'https://media.test/v/1');
        assert.ok(aiHtml.includes('<span>AI clip</span>') && !aiHtml.includes('by gamer'));
        // The source VOD is linked only while /v/:id can answer 200 for it: private, missing and
        // unverified (no playable copy) ones are not.
        const nav = { accept: 'text/html', 'sec-fetch-dest': 'document' };
        for (const [id, linked] of [[16, false], [17, false], [18, true], [19, false]]) {
            r = await get(`/c/${id}`, nav);
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.body.includes('See the VOD this clip came from'), linked, `clip ${id}: source VOD card`);
            assert.strictEqual(r.body.includes('"isBasedOn"'), linked, `clip ${id}: source VOD isBasedOn`);
        }
        assert.ok(!(await sourceVod.clipForPage(19)).source_vod.playable, 'the joined source VOD is not playable');
        assert.ok((await get('/c/18', nav)).body.includes('https://media.test/v/1'), 'a public source VOD keeps its URL');
        assert.strictEqual(ldOf(pages.renderWatchPage('vod', await byId('vods', 2))), null, 'unlisted pages carry no structured data');
        assert.ok(pages.renderWatchPage('clip', await byId('clips', 15)).includes('content="noindex, follow"'), 'Live-owned: canonical on Live');
        r = await get('/c/12', { accept: 'text/html', 'sec-fetch-dest': 'document' });
        assert.strictEqual(r.status, 200);
        assert.ok(r.body.includes('content="noindex, follow"'));
        console.log('✅ watch pages: VideoObject when public; AI clips noindex, attributed to OpenVibe AI and their source VOD');

        // ── Search documents (search-documents.js): exactly the sitemap's watch pages; a page that stops
        //    qualifying gets one tombstone; nothing is sent twice ──
        const events = require('../server/events');
        events.init({ eventsUrl: 'http://127.0.0.1:9', clientSecret: 's', intervalMs: 3_600_000, fetchImpl: async () => { throw new Error('offline'); } });
        const search = require('../server/public/search-documents');
        const queued = async () => (await raw.prepare('SELECT envelope FROM event_outbox ORDER BY id').all()).map((x) => (typeof x.envelope === 'string' ? JSON.parse(x.envelope) : x.envelope)).filter((e) => /^media\.index_document\./.test(e.event_type));
        const { validate } = require('openvibe-contracts');
        await search.sync();
        const sent = await queued();
        assert.deepStrictEqual(sent.map((e) => e.payload.canonical_url).sort(), (await require('../server/public/crawl').sitemapEntries()).map((e) => e.loc).sort(), 'the same pages as the sitemap');
        for (const e of sent) { const v = validate(`${e.event_type}@1`, e.payload); assert.ok(v.valid, JSON.stringify(v.errors)); assert.strictEqual(e.priority, 'low'); assert.ok(!('app_id' in e.payload)); }
        await search.sync();
        assert.strictEqual((await queued()).length, sent.length, 'unchanged: nothing sent again');
        await raw.prepare("UPDATE vods SET visibility = 'private', is_public = 0 WHERE id = 1").run();
        await search.sync();
        const tomb = (await queued()).at(-1);
        assert.strictEqual(tomb.event_type, 'media.index_document.deleted');
        assert.deepStrictEqual(tomb.payload, { type: 'vod', id: '1', revision: 2 });
        assert.ok(validate('media.index_document.deleted@1', tomb.payload).valid);
        events._reset && events._reset();
        console.log('✅ search documents: the sitemap\'s pages, sent once, a tombstone when one goes private');

        server.close();
        await db.close();
        fs.rmSync(tmp, { recursive: true, force: true });
        console.log('\n✅ All crawler tests passed');
        process.exit(0);
    })().catch((err) => { console.error(err); server.close(); process.exit(1); });
})().catch((err) => { console.error(err); process.exit(1); });
