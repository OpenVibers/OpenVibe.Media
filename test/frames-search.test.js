'use strict';
const assert = require('node:assert');
const http = require('node:http');
const express = require('express');
const { createRoutes } = require('../server/frames/routes');
const { frameError } = require('../server/frames/service');

const OBJECT_ID = 'med_01J0000000000000000000000A';
const ACTOR = { type: 'user', subject: 'usr_01J000000000000000000000A', username: 'tester' };
const STAMP = '0123456789ab' + 'c'.repeat(52);
const LEAF = 'f0123456789ab-' + 'a'.repeat(32) + '.webp';
const LEAF_B = 'f0123456789ab-' + 'b'.repeat(32) + '.webp';
function frame(leaf, at_ms, extra = {}) {
    return {
        id: leaf.slice(0, -5), at_ms, width: 640, height: 360, mime: 'image/webp',
        url: `/v1/frames/${OBJECT_ID}/assets/${leaf}`, score: 0.5, reasons: ['scene'], source: 'sampled', ...extra,
    };
}
const FRAME = frame(LEAF, 12000);

async function startRoute(searchIndex, hooks = {}) {
    let authOpts = null;
    let authCalls = 0;
    let activeCalls = 0;
    let stampCalls = 0;
    const service = {
        authorize: async (id, actor) => {
            authCalls += 1;
            if (hooks.authorize) return hooks.authorize(id, actor, authCalls);
            if (id !== OBJECT_ID) throw frameError(404, 'frames.not_available', 'Frame is not available');
            return { id: OBJECT_ID, app_id: 'live', kind: 'vod', namespace: 'live', owner_subject: ACTOR.subject, lifecycle_status: 'ready' };
        },
        isActiveRecording: async () => {
            activeCalls += 1;
            return typeof hooks.active === 'function' ? hooks.active(activeCalls) : Boolean(hooks.active);
        },
        sourceStamp: async () => {
            stampCalls += 1;
            return typeof hooks.stamp === 'function' ? hooks.stamp(stampCalls) : (hooks.stamp ?? STAMP);
        },
        assetPresent: async (obj, leaf) => (hooks.assetPresent ? hooks.assetPresent(obj, leaf) : leaf === LEAF || leaf === LEAF_B),
    };
    const authenticate = hooks.authenticate || (async (req, opts) => { authOpts = opts; return ACTOR; });
    const app = express();
    app.use(express.json({ strict: false }));
    app.use(createRoutes({ service, authenticate, enabled: true, searchIndex }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { server, base: `http://127.0.0.1:${server.address().port}`, authOpts: () => authOpts, authCalls: () => authCalls };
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

    // No local vision index: contract-valid answer with truthful coverage none; scoped grant required.
    {
        const { server, base, authOpts } = await startRoute(null);
        try {
            const r = await post(base, `/v1/frames/${OBJECT_ID}/search`, valid);
            assert.equal(r.status, 200, r.text);
            assert.equal(authOpts().capability, 'media.frames.search');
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

    // Provider answer is validated, sorted deterministically, and returned; query and actor reach it.
    {
        let seen = null;
        const frameB = frame(LEAF_B, 9000);
        const provider = {
            model: 'clip-vit-b-32', revision: 'idx-7',
            search: async (input) => {
                seen = input;
                return {
                    coverage: 'partial',
                    matches: [
                        { frame: FRAME, similarity: 0.73 },
                        { frame: frameB, similarity: 0.73 },
                    ],
                    next_cursor: 'next-12345678',
                };
            },
        };
        const { server, base } = await startRoute(provider);
        try {
            const r = await post(base, `/v1/frames/${OBJECT_ID}/search`, { ...valid, limit: 12, cursor: 'cursor-123456' });
            assert.equal(r.status, 200, r.text);
            assert.equal(r.body.index_model, 'clip-vit-b-32');
            assert.equal(r.body.index_revision, 'idx-7');
            assert.equal(r.body.coverage, 'partial');
            assert.equal(r.body.matches.length, 2);
            assert.equal(r.body.matches[0].frame.at_ms, 9000, 'elapsed ascending after equal similarity');
            assert.equal(r.body.matches[1].frame.at_ms, 12000);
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
                null, [],
                { ...valid, extra: 1 },
                { from_ms: -1, to_ms: 10, query: 'x' },
                { from_ms: 100, to_ms: 100, query: 'x' },
                { from_ms: 0, to_ms: 24 * 3600 * 1000 + 1, query: 'x' },
                { from_ms: 0, to_ms: 10, query: '' },
                { from_ms: 0, to_ms: 10, query: '   ' },
                { from_ms: 0, to_ms: 10, query: 'x'.repeat(401) },
                { ...valid, limit: 0 }, { ...valid, limit: 31 }, { ...valid, limit: 1.5 },
                { ...valid, cursor: 'short' }, { ...valid, cursor: 'bad cursor!!' },
            ];
            for (const body of badBodies) {
                const r = await post(base, `/v1/frames/${OBJECT_ID}/search`, body);
                assert.equal(r.status, 400, JSON.stringify({ body, status: r.status, text: r.text }));
                assert.equal(r.body.code, 'frames.invalid_request', r.text);
            }
        } finally { await stop(server); }
    }

    // Refused callers: signed out and other-person/private requests fail before provider search.
    {
        const signout = await startRoute({ model: 'm', revision: 'r', search: async () => { throw new Error('must not search'); } }, {
            authenticate: async () => { throw Object.assign(new Error('A verified caller is required'), { status: 401, code: 'token.invalid' }); },
        });
        try {
            const r = await post(signout.base, `/v1/frames/${OBJECT_ID}/search`, valid);
            assert.equal(r.status, 401, r.text);
            assert.equal(r.body.code, 'token.invalid');
        } finally { await stop(signout.server); }

        let searched = 0;
        const denied = await startRoute({ model: 'm', revision: 'r', search: async () => { searched += 1; return { coverage: 'none', matches: [], next_cursor: null }; } }, {
            authorize: async () => { throw frameError(403, 'frames.not_available', 'denied'); },
        });
        try {
            const r = await post(denied.base, `/v1/frames/${OBJECT_ID}/search`, valid);
            assert.equal(r.status, 404, r.text);
            assert.equal(searched, 0);
        } finally { await stop(denied.server); }
    }

    // Active recordings return the documented search error, never a generic route 404.
    {
        const active = await startRoute(null, { active: true });
        try {
            const r = await post(active.base, `/v1/frames/${OBJECT_ID}/search`, valid);
            assert.equal(r.status, 404, r.text);
            assert.equal(r.body.code, 'frames.not_available');
        } finally { await stop(active.server); }
    }

    // Post-provider rechecks: access, active state, source identity and source stamp must still match.
    {
        let searched = 0;
        const provider = { model: 'm', revision: 'r1', search: async () => { searched += 1; return { coverage: 'complete', matches: [{ frame: FRAME, similarity: 0.5 }], next_cursor: null }; } };
        const revoked = await startRoute(provider, { authorize: async (id, actor, call) => {
            if (call > 1) throw frameError(403, 'frames.not_available', 'revoked');
            return { id: OBJECT_ID, app_id: 'live', kind: 'vod', namespace: 'live', owner_subject: ACTOR.subject, lifecycle_status: 'ready' };
        } });
        try {
            const r = await post(revoked.base, `/v1/frames/${OBJECT_ID}/search`, valid);
            assert.equal(r.status, 404, r.text);
            assert.equal(searched, 1);
        } finally { await stop(revoked.server); }

        const reopened = await startRoute(provider, { active: (call) => call > 1 });
        try {
            const r = await post(reopened.base, `/v1/frames/${OBJECT_ID}/search`, valid);
            assert.equal(r.status, 404, r.text);
            assert.equal(r.body.code, 'frames.not_available');
        } finally { await stop(reopened.server); }

        const changed = await startRoute(provider, { authorize: async (id, actor, call) => ({
            id: OBJECT_ID, app_id: 'live', kind: 'vod', namespace: 'live', owner_subject: ACTOR.subject,
            lifecycle_status: 'ready', content_hash: call > 1 ? 'new-content' : 'old-content',
        }) });
        try {
            const r = await post(changed.base, `/v1/frames/${OBJECT_ID}/search`, valid);
            assert.equal(r.status, 409, r.text);
            assert.equal(r.body.code, 'frames.cursor_stale');
        } finally { await stop(changed.server); }

        const restamped = await startRoute(provider, { stamp: (call) => call > 1 ? 'fedcba987654' + 'd'.repeat(52) : STAMP });
        try {
            const r = await post(restamped.base, `/v1/frames/${OBJECT_ID}/search`, valid);
            assert.equal(r.status, 409, r.text);
            assert.equal(r.body.code, 'frames.cursor_stale');
        } finally { await stop(restamped.server); }
    }

    // Bad provider answers fail closed: limit, range, servable URL/leaf, and absent retained file.
    {
        const frameB = frame(LEAF_B, 9000);
        const badProviders = [
            [{ coverage: 'complete', matches: [{ frame: FRAME, similarity: 0.2 }], next_cursor: null }, { limit: 1 }, {}, frameB, true],
            [{ coverage: 'complete', matches: [{ frame: frame(LEAF_B, 70000), similarity: 0.2 }], next_cursor: null }, {}, {}],
            [{ coverage: 'complete', matches: [{ frame: { ...FRAME, url: `/v1/frames/${OBJECT_ID}/assets/x.webp` }, similarity: 0.2 }], next_cursor: null }, {}, {}],
            [{ coverage: 'complete', matches: [{ frame: { ...FRAME, url: `/v1/frames/med_OTHER/assets/${LEAF}` }, similarity: 0.2 }], next_cursor: null }, {}, {}],
            [{ coverage: 'complete', matches: [{ frame: FRAME, similarity: 0.2 }], next_cursor: null }, {}, { assetPresent: async () => false }],
            [{ coverage: 'complete', matches: [{ frame: { ...FRAME, mime: 'image/jpeg' }, similarity: 0.2 }], next_cursor: null }, {}, {}],
            [{ coverage: 'complete', matches: [{ frame: FRAME, similarity: 0.2 }], next_cursor: null }, { limit: 1 }, { assetPresent: async () => true }, frameB, true],
        ];
        for (const [answer, requestExtra, hooks, secondFrame, two] of badProviders) {
            const provider = {
                model: 'clip-vit-b-32', revision: 'idx-1',
                search: async () => two
                    ? { coverage: 'complete', matches: [{ frame: FRAME, similarity: 0.2 }, { frame: secondFrame, similarity: 0.3 }], next_cursor: null }
                    : answer,
            };
            const app = await startRoute(provider, hooks);
            try {
                const r = await post(app.base, `/v1/frames/${OBJECT_ID}/search`, { ...valid, ...requestExtra });
                assert.equal(r.status, 503, r.text);
                assert.equal(r.body.code, 'frames.unavailable');
            } finally { await stop(app.server); }
        }
    }

    console.log('frames search: OK');
})().catch((err) => { console.error(err); process.exit(1); });
