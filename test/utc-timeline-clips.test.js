'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
const test = require('node:test');
const express = require('express');
const { createUtcClipRouter } = require('../server/clip/utc-routes');
const { ClipProblem, createUtcClipService, windowOf } = require('../server/clip/utc-service');
const { exactRows } = require('../server/clip/utc-window');

const objectA = 'med_01K9WC28KB3AXPVD0C9W3E7Y6F';
const objectB = 'med_01K9WC28KB3AXPVD0C9W3E7Y6G';
const clipId = (n) => 'med_' + String(n).padStart(26, '0');
const a = { key: 'session:1', userId: 11, subject: 'usr_01K9WC28KB3AXPVD0C9W3E7Y6F' };
const b = { key: 'session:2', userId: 12, subject: 'usr_01K9WC28KB3AXPVD0C9W3E7Y6G' };
const tenant = 'fixture-uploads';
const from = '2026-12-17T09:12:00Z';
const to = '2026-12-17T09:12:20Z';
const body = { object_id: objectA, from, to };
const elapsedBody = { object_id: objectA, from_ms: 12000, to_ms: 32000 };
const key = 'clip-request-01';
const initName = 'init.mp4';

const makeError = (code, message, options) => Object.assign(new Error(message), { code, ...options });

function fixture() {
    const byKey = new Map(), byId = new Map();
    const state = { seq: 0, resolveCount: 0, published: 0, checks: [], allowed: true, broken: null, revision: 1,
        epochId: 'part-1', visibility: 'private', sourceTenant: tenant, pinObjectId: null };
    const store = {
        find: (k, appId) => byKey.get(k)?.app_id === appId ? byKey.get(k) : null,
        findClip: (id) => byId.get(id),
        durationLimitMs: () => 60_000,
        accept(request, source) {
            if (byKey.has(request.scopeKey)) return { replayed: true, row: byKey.get(request.scopeKey) };
            const id = ++state.seq, objectId = clipId(id);
            const row = {
                scope_key: request.scopeKey, request_hash: request.requestHash, principal: request.principal,
                object_id: request.objectId, app_id: request.appId, axis: request.axis, from_ms: request.fromMs, to_ms: request.toMs,
                source, clip_id: id, clip_object_id: objectId, job_id: 'job-' + id,
                clip_status: 'processing', actual_from_ms: null, actual_to_ms: null,
            };
            row.accepted = this.result(row);
            byKey.set(request.scopeKey, row);
            byId.set(objectId, row);
            return { replayed: false, row };
        },
        result(row) {
            return {
                object_id: row.object_id, clip_object_id: row.clip_object_id, ...windowOf(row.axis, row.from_ms, row.to_ms),
                actual: row.clip_status === 'ready' ? windowOf(row.axis, row.actual_from_ms, row.actual_to_ms) : null,
                clip: { id: row.clip_id, app_id: tenant, visibility: 'private', status: row.clip_status, is_public: false },
            };
        },
        publish({ id, request }) {
            const row = byId.get(id);
            row.actual_from_ms = request.fromMs;
            row.actual_to_ms = request.toMs;
            row.clip_status = 'ready';
            state.published++;
        },
        fail({ id }) { byId.get(id).clip_status = 'failed'; },
        wake() {},
    };
    const service = createUtcClipService({
        store, jobError: makeError,
        authorize({ principal, objectId, action, clipObjectId }) {
            state.checks.push([principal.key, objectId, action, clipObjectId]);
            return state.allowed && { objectId, appId: tenant, namespace: 'fixture/namespace',
                visibility: state.visibility, ownerUserId: a.userId };
        },
        resolveWindow({ objectId, axis, fromMs, toMs }) {
            state.resolveCount++;
            if (state.broken === 'gap' || (state.broken === 'no-anchor' && axis === 'utc')) return null;
            if (state.broken === 'unknown') throw new ClipProblem(503, 'timeline.unavailable', 'not verified yet');
            const startMs = axis === 'utc' ? 12000 : fromMs;
            return { objectId, appId: state.sourceTenant, format: 'static-v1', epochId: state.epochId, revision: state.revision,
                pinObjectId: state.pinObjectId ?? objectId, startMs, endMs: startMs + toMs - fromMs };
        },
    });
    const create = (principal = a, request = body, idempotencyKey = key) => service.create({ body: request, key: idempotencyKey, principal });
    const read = (n, principal = a) => service.read({ clipObjectId: clipId(n), principal });
    const jobRun = (n = 1, overrides = {}) => service.jobSpec.run({
        id: 'job-' + n, app_id: tenant, object_id: clipId(n), params: { clip_object_id: clipId(n) },
    }, {
        signal: new AbortController().signal, attempt: 1,
        saveCheckpoint: async (_cp, update) => update(), ...overrides,
    });
    return { state, service, store, create, read, jobRun };
}

test('normalizes UTC dates and returns one private canonical acceptance across simultaneous retries', async () => {
    const { create, state, read, jobRun } = fixture();
    const receipts = await Promise.all([create(), create(a, { ...body, from: from.replace('Z', '.000Z') })]);
    assert.deepEqual(receipts[0], receipts[1]);
    assert.equal(state.seq, 1);
    assert.deepEqual(receipts[0], {
        object_id: objectA, clip_object_id: clipId(1), from: '2026-12-17T09:12:00.000Z', to: '2026-12-17T09:12:20.000Z', actual: null,
        clip: { id: 1, app_id: tenant, visibility: 'private', status: 'processing', is_public: false },
    });
    // Extending a snapshot does not change its already verified, exact bounds.
    state.revision++;
    assert.equal((await jobRun()).status, 'ready');
    assert.equal((await jobRun()).status, 'ready');
    const before = state.resolveCount;
    state.broken = 'gap';
    assert.deepEqual(await create(), receipts[0]);
    assert.equal(state.resolveCount, before, 'a verified replay does not require current byte availability');
    const result = await read(1);
    assert.deepEqual(result.actual, { from: receipts[0].from, to: receipts[0].to });
    assert.equal(result.clip.status, 'ready');
    assert.equal(state.published, 1);
});

test('elapsed uploads need no UTC anchor and never invent a UTC response', async () => {
    const { create, state, read, jobRun } = fixture();
    state.broken = 'no-anchor';
    await assert.rejects(create(), { status: 422, code: 'timeline.window_unavailable' });
    const receipt = await create(a, elapsedBody);
    assert.equal(receipt.from_ms, 12_000);
    assert.equal(receipt.to_ms, 32_000);
    assert.equal(receipt.from, undefined);
    assert.equal(receipt.actual, null);
    await assert.rejects(create(), { status: 409, code: 'idempotency.conflict' });
    await jobRun();
    const status = await read(1);
    assert.deepEqual(status.actual, { from_ms: 12_000, to_ms: 32_000 });
    assert.equal(status.from, undefined);
});

test('current authorization plus principal, tenant and canonical-object identity apply to replay and status', async () => {
    const { create, state, read, jobRun } = fixture();
    await create();
    await assert.rejects(create(a, { ...body, to: '2026-12-17T09:12:21Z' }), { status: 409, code: 'idempotency.conflict' });
    await assert.rejects(read(1, b), { status: 404 });
    await assert.rejects(read(1, { ...a, tenant: 'cross-namespace' }), { status: 404 });
    await assert.rejects(create({ ...a, tenant: 'cross-namespace' }), { status: 404 });
    assert.notEqual((await create(b)).clip_object_id, clipId(1));
    assert.notEqual((await create(a, { ...body, object_id: objectB })).clip_object_id, clipId(1));
    state.allowed = false;
    await assert.rejects(create(), { status: 404 });
    await assert.rejects(read(1), { status: 404 });
    await assert.rejects(jobRun(), { permanent: true });
    assert.equal(state.published, 0);
    assert.deepEqual(state.checks.at(-1), [a.key, objectA, 'publish', clipId(1)]);
});

test('bad or mixed coordinates, extra fields, gaps and source outages never enqueue', async () => {
    const { create, state } = fixture();
    for (const request of [
        { ...body, from: '2026-02-30T09:12:00Z' }, { ...body, to: to.replace('Z', '+00:00') },
        { ...body, from: to }, { ...body, to: from }, { ...body, object_id: 3222 }, { ...body, object_id: 'vod:3222' },
        { ...body, app_id: 'live' }, { ...body, from_ms: 0, to_ms: 2000 }, { ...elapsedBody, from_ms: -1 },
        { ...elapsedBody, to_ms: Number.MAX_SAFE_INTEGER + 1 }, { ...elapsedBody, from_ms: 1.2 },
    ]) await assert.rejects(create(a, request), { status: 400, code: 'timeline.invalid_window' });
    for (const badKey of ['', 'small', '含Unicode', 'whitespace key', 'x'.repeat(201)]) {
        await assert.rejects(create(a, body, badKey), { status: 400, code: 'idempotency.invalid_key' });
    }
    state.broken = 'gap';
    await assert.rejects(create(), { status: 422, code: 'timeline.window_unavailable' });
    state.broken = 'unknown';
    await assert.rejects(create(), { status: 503, code: 'timeline.unavailable' });
    state.broken = null;
    state.sourceTenant = 'other';
    await assert.rejects(create(), { status: 422, code: 'timeline.window_unavailable' });
    assert.equal(state.seq, 0);
});

test('replacement epoch, source, visibility, lost fence and repeated outage cannot publish', async () => {
    for (const [field, value] of [['epochId', 'other-broadcast'], ['visibility', 'public'], ['pinObjectId', objectB]]) {
        const { create, state, jobRun, read } = fixture();
        await create();
        state[field] = value;
        await assert.rejects(jobRun(), { permanent: true });
        assert.equal(state.published, 0);
        const result = await read(1);
        assert.equal(result.actual, null);
        assert.equal(result.clip.status, 'failed');
    }
    const { create, state, jobRun, read } = fixture();
    await create();
    await assert.rejects(jobRun(1, {
        saveCheckpoint: async () => { throw makeError('media.job.lease_lost', 'test worker lost its claim'); },
    }), { code: 'media.job.lease_lost' });
    assert.equal((await read(1)).clip.status, 'processing');
    assert.equal(state.published, 0);
    state.broken = 'unknown';
    await assert.rejects(jobRun(), { permanent: false });
    assert.equal((await read(1)).actual, null);
    await assert.rejects(jobRun(1, { attempt: 4 }), { permanent: false });
    assert.equal((await read(1)).clip.status, 'failed');
});

test('full adjacent certified segments only: no implicit keyframe widening or seams', () => {
    const timeline = { INIT_NAME: initName, segmentName: (n) => String(n) + '.m4s' };
    const sha = 'a'.repeat(64), init = { seq: 0, name: initName, sha256: sha };
    const mk = (start, end, more) => ({ start_ms: start, end_ms: end, keyframe_ms: start, sha256: sha, ...more });
    const valid = [mk(4000, 6000), mk(6000, 8000)];
    const rows = exactRows(init, valid, 4000, 8000, timeline);
    assert.deepEqual(rows.map((r) => [r.seq, r.start_ms, r.end_ms]), [[0, 0, 0], [1, 0, 2000], [2, 2000, 4000]]);
    for (const refs of [
        [mk(3900, 6000), valid[1]], [valid[0], mk(6001, 8000)],
        [valid[0], mk(5999, 8000)], [valid[0], mk(6000, 8050)],
        [valid[0], mk(6000, 8000, { keyframe_ms: null })],
        [valid[0], mk(6000, 8000, { init_name: 'different-init.mp4' })],
        [valid[0], mk(6000, 8000, { sha256: null })],
    ]) assert.throws(() => exactRows(init, refs, 4000, 8000, timeline), { status: 422 });
    assert.throws(() => exactRows(null, valid, 4000, 8000, timeline), { status: 422 });
});

test('HTTP exact capabilities, canonical Location, problem JSON, duplicate key rejection and no-store', async () => {
    const { service, state } = fixture();
    const app = express(), seen = [];
    app.use('/v1/clips', createUtcClipRouter({
        service, authenticate(req, options) {
            seen.push(options);
            if (req.get('Authorization') !== 'Bearer fixture-valid') throw new ClipProblem(401, 'token.invalid', 'bad fixture token');
            return a;
        },
    }));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port + '/v1/clips';
    const headers = { Authorization: 'Bearer fixture-valid', 'Content-Type': 'application/json', 'Idempotency-Key': key };
    try {
        const post = (h = headers, json = body) => fetch(url, { method: 'POST', headers: h, body: JSON.stringify(json) });
        const bad = await post({ ...headers, Authorization: 'Bearer fixture-bad', 'X-OV-App-Key': 'still-never-fallback' });
        assert.equal(bad.status, 401);
        assert.match(bad.headers.get('content-type'), /application\/problem\+json/);
        assert.equal((await bad.json()).code, 'token.invalid');
        const duplicate = await new Promise((resolve, reject) => {
            const r = http.request(url, { method: 'POST', headers: { ...headers, 'Idempotency-Key': [key, key] } },
                (resp) => { resp.resume(); resp.on('end', () => resolve(resp.statusCode)); });
            r.on('error', reject); r.end(JSON.stringify(body));
        });
        assert.equal(duplicate, 400);
        const accepted = await post();
        assert.equal(accepted.status, 202);
        assert.equal(accepted.headers.get('location'), '/v1/clips/' + clipId(1));
        assert.match(accepted.headers.get('cache-control'), /no-store/);
        assert.equal((await accepted.json()).actual, null);
        const get = await fetch(url + '/' + clipId(1), { headers });
        assert.equal(get.status, 200);
        assert.equal((await get.json()).clip.visibility, 'private');
        assert.equal((await fetch(url + '/1', { headers })).status, 404, 'legacy ids are not timeline status ids');
        assert.deepEqual(seen.map(Object.keys), [['capability'], ['capability'], ['capability'], ['capability'], ['capability']]);
        assert.deepEqual(seen.at(-1), { capability: 'media.timeline.read' });
        assert.equal(seen[0].capability, 'media.timeline.clip.create');
        assert.equal(state.seq, 1);
    } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }
});
