'use strict';
const assert = require('node:assert');
const http = require('node:http');
const express = require('express');
const { createRoutes } = require('../server/frames/routes');
const { frameError } = require('../server/frames/service');

const OBJECT_ID = 'med_01J0000000000000000000000A';
const ACTOR = { type: 'user', subject: 'usr_01J000000000000000000000A', username: 'tester' };
const FRAME = {
    id: 'f-abc123', at_ms: 12000, width: 640, height: 360, mime: 'image/webp',
    url: `/v1/frames/${OBJECT_ID}/assets/f-abc123.webp`, score: 0.5, reasons: ['scene'], source: 'sampled',
};

async function startRoute(searchIndex, hooks = {}) {
    const service = {
        authorize: async (id, actor) => {
            if (hooks.authorize) return hooks.authorize(id, actor);
            if (id !== OBJECT_ID) throw frameError(404, 'frames.not_available', 'Frame is not available');
            return { id: OBJECT_ID, app_id: 'live', kind: 'vod' };
        },
        isActiveRecording: async () => Boolean(hooks.active),
    };
    const app = express();
    app.use(express.json({ strict: false }));
    app.use(createRoutes({ service, authenticate: async () => ACTOR, enabled: true, searchIndex }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { server, base: `http://127.0.0.1:${server.address().port}` };
}

function stop(server) { server.closeAllConnections?.(); return new Promise((r) => server.close(r)); }

async function post(base, path, body) {
    const res = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* problem or HTML */ }
    return { status: res.status, headers: res.headers, body: json, text };
}

(async () => {
    const valid = { from_ms: 0, to_ms: 60000, query: 'the robot appears' };

    // No local vision index: contract-valid answer with truthful coverage none (never a false negative).
    {
        const { server, base } = await startRoute(null);
        try {
            const r = await post(base, `/v1/frames/${OBJECT_ID}/search`, valid);
            assert.equal(r.status, 200, r.text);
            assert.equal(r.body.object_id, OBJECT_ID);
            assert.equal(r.body.from_ms, 0);
            assert.equal(r.body.to_ms, 60000);
            assert.equal(r.body.index_model, 'local-clip');
            assert.equal(r.body.index_revision, 'none');
            assert.equal(r.body.coverage, 'none');
            assert.deepStrictEqual(r.body.matches, []);
            assert.strictEqual(r.body.next_cursor, null);
            assert.match(String(r.headers.get('cache-control')), /private.*no-store/i);
            const alias = await post(base, `/api/v1/frames/${OBJECT_ID}/search`, valid);
            assert.equal(alias.status, 200, alias.text);
            const cursor = await post(base, `/v1/frames/${OBJECT_ID}/search`, { ...valid, cursor: 'cursor-123456' });
            assert.equal(cursor.status, 409, cursor.text);
            assert.equal(cursor.body.code, 'frames.cursor_stale');
        } finally { await stop(server); }
    }

    // Provider answer is validated and returned; query and actor reach the provider.
    {
        let seen = null;
        const provider = {
            model: 'clip-vit-b-32', revision: 'idx-7',
            search: async (input) => {
                seen = input;
                return { coverage: 'partial', matches: [{ frame: FRAME, similarity: 0.73 }], next_cursor: 'next-12345678' };
            },
        };
        const { server, base } = await startRoute(provider);
        try {
            const r = await post(base, `/v1/frames/${OBJECT_ID}/search`, { ...valid, limit: 12, cursor: 'cursor-123456' });
            assert.equal(r.status, 200, r.text);
            assert.equal(r.body.index_model, 'clip-vit-b-32');
            assert.equal(r.body.index_revision, 'idx-7');
            assert.equal(r.body.coverage, 'partial');
            assert.equal(r.body.matches.length, 1);
            assert.deepStrictEqual(r.body.matches[0], { frame: FRAME, similarity: 0.73 });
            assert.equal(r.body.next_cursor, 'next-12345678');
            assert.equal(seen.object.id, OBJECT_ID);
            assert.equal(seen.actor.subject, ACTOR.subject);
            assert.equal(seen.request.limit, 12);
            assert.equal(seen.request.cursor, 'cursor-123456');
            assert.equal(seen.request.query, valid.query);
        } finally { await stop(server); }
    }

    // Invalid contract requests are frames.invalid_request.
    {
        const { server, base } = await startRoute(null);
        try {
            const badBodies = [
                null,
                [],
                { ...valid, extra: 1 },
                { from_ms: -1, to_ms: 10, query: 'x' },
                { from_ms: 100, to_ms: 100, query: 'x' },
                { from_ms: 0, to_ms: 24 * 3600 * 1000 + 1, query: 'x' },
                { from_ms: 0, to_ms: 10, query: '' },
                { from_ms: 0, to_ms: 10, query: '   ' },
                { from_ms: 0, to_ms: 10, query: 'x'.repeat(401) },
                { ...valid, limit: 0 },
                { ...valid, limit: 31 },
                { ...valid, limit: 1.5 },
                { ...valid, cursor: 'short' },
                { ...valid, cursor: 'bad cursor!!' },
            ];
            for (const body of badBodies) {
                const r = await post(base, `/v1/frames/${OBJECT_ID}/search`, body);
                assert.equal(r.status, 400, JSON.stringify({ body, status: r.status, text: r.text }));
                assert.equal(r.body.code, 'frames.invalid_request', r.text);
            }
        } finally { await stop(server); }
    }

    // Access denial is not found; active recordings have no cold search; bad provider output fails closed.
    {
        const denied = await startRoute(null, { authorize: async () => { throw frameError(403, 'frames.not_available', 'denied'); } });
        try {
            const r = await post(denied.base, `/v1/frames/${OBJECT_ID}/search`, valid);
            assert.equal(r.status, 404, r.text);
        } finally { await stop(denied.server); }

        const active = await startRoute(null, { active: true });
        try {
            const r = await post(active.base, `/v1/frames/${OBJECT_ID}/search`, valid);
            assert.equal(r.status, 404, r.text);
        } finally { await stop(active.server); }

        const broken = await startRoute({ model: 'clip-vit-b-32', revision: 'idx-1', search: async () => ({ coverage: 'complete', matches: [{ frame: { ...FRAME, url: '/v1/frames/med_OTHER/assets/x.webp' }, similarity: 0.2 }], next_cursor: null }) });
        try {
            const r = await post(broken.base, `/v1/frames/${OBJECT_ID}/search`, valid);
            assert.equal(r.status, 503, r.text);
            assert.equal(r.body.code, 'frames.unavailable');
        } finally { await stop(broken.server); }
    }

    console.log('frames search: OK');
})().catch((err) => { console.error(err); process.exit(1); });
