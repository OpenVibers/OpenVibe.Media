'use strict';
// Media's control API (ADR-048, plan T13 step 10; capability media.resource.control): OpenVibe.Services deletes a
// person's object, or an object of a project the person administers, with a first-party service token on loopback.
// The delete is the API's soft delete (restorable until the retention period ends); held and legacy objects are refused.
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');

process.env.OV_NETWORK_URL = 'https://openvibe.network';
process.env.MEDIA_PUBLIC_URL = 'https://media.test';

(async () => {
    const express = require('express');
    const { ids, serviceAuth, validate } = require('openvibe-contracts');
    const auth = require('../server/auth');
    const db = require('../server/db/database');
    const { guard } = require('../server/service-guard');
    const control = require('../server/registry/resource-control');

    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    auth._setNetworkPublicKeyForTests(keys.publicKey);
    const now = Math.floor(Date.now() / 1000);
    const tok = (over = {}) => serviceAuth.signServiceToken({
        iss: 'https://openvibe.network', sub: 'svc:services', actor_type: 'service',
        aud: ['openvibe.media'], cap: ['media.resource.control'], iat: now, exp: now + 300, jti: `tok_rc_${crypto.randomBytes(6).toString('hex')}`, ...over,
    }, keys.privateKey);

    const admins = new Set();
    let networkDown = false;
    let held = null;   // { waiting, gate }: isAdmin waits for the gate (two requests deciding at once)
    const projects = { isAdmin: async (p, s) => {
        if (held) { held.waiting++; await held.gate; }
        if (networkDown) throw new Error('down');
        return admins.has(`${p}|${s}`);
    } };
    const app = express();
    let tick = 0;   // every answer has its own time, so two answers to one key are told apart
    app.use('/api/v1/resources', control.router({ guard: guard('media.resource.control'), projects, db, now: () => Date.now() + (tick++) }));
    const server = http.createServer(app);

    const prjA = ids.newId('project'); const prjB = ids.newId('project');
    const kim = ids.newId('user'); const lee = ids.newId('user');
    await db.run("INSERT INTO apps (app_id, name, api_key_hash, project_id, env) VALUES (?, 'A', '', ?, 'production'), (?, 'B', '', ?, 'production')", [prjA, prjA, prjB, prjB]);
    const at = '2026-10-01 00:00:00';
    const obj = async (app, owner, { legacy = null, status = 'ready' } = {}) => {
        const id = ids.newId('media');
        await db.run("INSERT INTO media_objects (id, app_id, namespace, kind, owner_subject, visibility, lifecycle_status, legacy_ref, created_at, updated_at) VALUES (?, ?, ?, 'file', ?, 'private', ?, ?, ?, ?)",
            [id, app, app, owner, status, legacy, at, at]);
        return id;
    };
    const statusOf = async (id) => (await db.get('SELECT lifecycle_status FROM media_objects WHERE id = ?', [id])).lifecycle_status;
    const ovrn = (id, prj = prjA) => `ovrn:media:${prj}:object/${id}`;
    const ask = (id, who, extra = {}) => ({ action: 'delete', resource: ovrn(id), project_id: prjA, idempotency_key: `k-${crypto.randomUUID()}`, on_behalf_of: { type: 'user', id: who }, ...extra });
    const valid = (body) => assert.deepStrictEqual(validate('common.resource-control-result@1', body).errors, [], JSON.stringify(body));

    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = async (body, token = tok(), headers = {}) => {
        const r = await fetch(`${base}/api/v1/resources/control`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: JSON.stringify(body) });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    let passed = 0;
    const check = async (name, fn) => { await fn(); passed++; };
    try {
        await check('a first-party service token with media.resource.control, on loopback, and nothing else', async () => {
            const id = await obj(prjA, kim);
            const body = ask(id, kim, { dry_run: true });
            assert.strictEqual((await post(body, null)).status, 401);
            assert.strictEqual((await post(body, tok({ cap: ['media.resource.read'] }))).status, 403);
            assert.ok([401, 403].includes((await post(body, tok({ sub: `app:${ids.newId('app')}`, actor_type: 'app' }))).status), 'an app token never controls');
            assert.strictEqual((await post(body, tok(), { 'x-forwarded-for': '203.0.113.9' })).status, 404, 'nothing proxied reaches it');
            assert.strictEqual((await post({ action: 'delete' })).status, 400);
        });

        await check('the owner deletes their object: a soft delete they can restore; a repeat replays the answer', async () => {
            const id = await obj(prjA, kim);
            const body = ask(id, kim);
            const first = await post(body);
            assert.strictEqual(first.status, 200);
            valid(first.body);
            assert.deepStrictEqual([first.body.state, first.body.result.status, first.body.result.changed], ['done', 'deleted', true]);
            assert.ok(Date.parse(first.body.result.restorable_until) > Date.now(), 'restorable until its retention period ends');
            assert.strictEqual(await statusOf(id), 'deleted');
            assert.deepStrictEqual((await post(body)).body, first.body, 'the same key answers the stored result');
            const conflict = await post({ ...body, dry_run: true });
            assert.deepStrictEqual([conflict.status, conflict.body.code], [409, 'control.idempotency_conflict']);
            const again = await post(ask(id, kim));
            assert.deepStrictEqual([again.body.state, again.body.result], ['done', { status: 'deleted', changed: false }]);
        });

        await check('an admin of the project deletes what its app stored; anyone else is told it does not exist', async () => {
            const id = await obj(prjA, null);
            const refused = await post(ask(id, lee));
            valid(refused.body);
            assert.deepStrictEqual([refused.body.state, refused.body.problem.code], ['refused', 'resources.unknown_resource']);
            admins.add(`${prjA}|${lee}`);
            const dry = await post(ask(id, lee, { dry_run: true }));
            assert.deepStrictEqual([dry.body.state, dry.body.result.dry_run], ['done', true]);
            assert.strictEqual(await statusOf(id), 'ready', 'a dry run applies nothing');
            networkDown = true;
            const down = await post(ask(id, lee));
            valid(down.body);
            assert.deepStrictEqual([down.body.state, down.body.problem.code], ['failed', 'identity.unavailable']);
            networkDown = false;
            assert.strictEqual((await post(ask(id, lee))).body.result.changed, true);
            admins.clear();
        });

        await check('a delete Network could not decide is decided again on a retry with the same key', async () => {
            admins.add(`${prjA}|${lee}`);
            const id = await obj(prjA, null);
            const body = ask(id, lee);
            networkDown = true;
            const down = await post(body);
            assert.deepStrictEqual([down.body.state, down.body.problem.code], ['failed', 'identity.unavailable']);
            assert.strictEqual(await statusOf(id), 'ready', 'nothing changed');
            networkDown = false;
            const retry = await post(body);
            valid(retry.body);
            assert.deepStrictEqual([retry.body.state, retry.body.result.changed], ['done', true], JSON.stringify(retry.body));
            assert.strictEqual(await statusOf(id), 'deleted');
            assert.deepStrictEqual((await post(body)).body, retry.body, 'the final answer is the one kept');

            // A 'failed' answer kept by the release before this one is decided again as well, and replaced.
            const older = await obj(prjA, null);
            const oldBody = ask(older, lee);
            await db.run('INSERT INTO media_control_log (caller, project_id, idempotency_key, digest, response, created_at) VALUES (?, ?, ?, ?, ?, ?)',
                ['svc:services', prjA, oldBody.idempotency_key, control.digestOf(oldBody), JSON.stringify(down.body), Date.now()]);
            const decided = await post(oldBody);
            assert.deepStrictEqual([decided.body.state, decided.body.result.changed], ['done', true], JSON.stringify(decided.body));
            assert.deepStrictEqual((await post(oldBody)).body, decided.body);
            assert.strictEqual((await post({ ...oldBody, dry_run: true })).body.code, 'control.idempotency_conflict');

            // Two repeats sent at once give the same answer.
            const twin = await obj(prjA, null);
            const twinBody = ask(twin, lee);
            let release;
            held = { waiting: 0, gate: new Promise((r) => { release = r; }) };
            const both = Promise.all([post(twinBody), post(twinBody)]);
            while (held.waiting < 2) await new Promise((r) => setTimeout(r, 5));
            release();
            held = null;
            const [x, y] = await both;
            assert.deepStrictEqual(x.body, y.body, 'both answer the one answer kept');
            assert.strictEqual(await statusOf(twin), 'deleted');
            admins.clear();
        });

        await check('one key, two different requests at once: the second is refused before it changes anything', async () => {
            admins.add(`${prjA}|${lee}`);
            const first = await obj(prjA, null); const second = await obj(prjA, null);
            const key = `k-${crypto.randomUUID()}`;
            let release;
            held = { waiting: 0, gate: new Promise((r) => { release = r; }) };
            const a = post({ ...ask(first, lee), idempotency_key: key });
            while (held.waiting < 1) await new Promise((r) => setTimeout(r, 5));
            // What an earlier release would replay for this key meanwhile: a valid answer that says "retry".
            const binding = await db.get('SELECT response FROM media_control_log WHERE idempotency_key = ?', [key]);
            if (binding) valid(typeof binding.response === 'string' ? JSON.parse(binding.response) : binding.response);
            // The first is still asking Network. The second either answers at once, or (the fault) reaches Network too.
            let b = null;
            const bp = post({ ...ask(second, lee), idempotency_key: key }).then((x) => { b = x; });
            while (!b && held.waiting < 2) await new Promise((r) => setTimeout(r, 5));
            release();
            held = null;
            const [x] = await Promise.all([a, bp]);
            assert.deepStrictEqual([x.body.state, x.body.result.changed], ['done', true], JSON.stringify(x.body));
            assert.deepStrictEqual([b.status, b.body.code], [409, 'control.idempotency_conflict'], JSON.stringify(b.body));
            assert.strictEqual(await statusOf(first), 'deleted');
            assert.strictEqual(await statusOf(second), 'ready', 'the refused request deleted nothing');

            // A failed answer leaves no row: an earlier release running beside this one has nothing to replay.
            const down = await obj(prjA, null);
            const body = ask(down, lee);
            networkDown = true;
            assert.strictEqual((await post(body)).body.state, 'failed');
            networkDown = false;
            assert.strictEqual(await db.get('SELECT 1 AS x FROM media_control_log WHERE idempotency_key = ?', [body.idempotency_key]), undefined);
            admins.clear();
        });

        await check('only Network\'s own membership answers decide; anything else is failed, kept for no retry', async () => {
            const { createProjects } = require('../server/registry/projects');
            let reply = null;
            const fetchImpl = async (url) => (String(url).endsWith('/oauth/token')
                ? new Response(JSON.stringify({ access_token: 'tok', token_type: 'Bearer', expires_in: 300 }), { status: 200, headers: { 'content-type': 'application/json' } })
                : reply());
            const jsonReply = (status, body) => () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
            const real = createProjects({ networkUrl: 'http://network.test', clientSecret: 'test-secret', fetchImpl });
            const member = (over = {}) => ({ project_id: prjA, subject: lee, role: 'admin', archived: false, added_at: null, ...over });
            const says = async () => { try { return await real.isAdmin(prjA, lee); } catch { return 'unavailable'; } };
            reply = jsonReply(200, member()); assert.strictEqual(await says(), true);
            reply = jsonReply(200, member({ archived: true })); assert.strictEqual(await says(), false);
            reply = jsonReply(200, member({ role: 'developer' })); assert.strictEqual(await says(), false);
            reply = jsonReply(404, { code: 'project.member_not_found' }); assert.strictEqual(await says(), false);
            for (const other of [
                () => new Response('<html>down for maintenance</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
                jsonReply(200, member({ subject: kim })),
                jsonReply(200, member({ project_id: prjB })),
                jsonReply(200, {}),
                () => new Response('not found', { status: 404 }),
                jsonReply(503, { code: 'unavailable' }),
            ]) {
                reply = other;
                assert.strictEqual(await says(), 'unavailable', String(other));
            }

            // Through the control API: a page in place of Network's answer refuses nothing for good.
            const viaNetwork = express();
            viaNetwork.use('/api/v1/resources', control.router({ guard: guard('media.resource.control'), projects: real, db }));
            const srv = http.createServer(viaNetwork);
            await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
            try {
                const id = await obj(prjA, null);
                const body = ask(id, lee);
                const send = async () => {
                    const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/v1/resources/control`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tok()}` }, body: JSON.stringify(body) });
                    return r.json();
                };
                reply = () => new Response('<html>down for maintenance</html>', { status: 200, headers: { 'content-type': 'text/html' } });
                const odd = await send();
                valid(odd);
                assert.deepStrictEqual([odd.state, odd.problem.code], ['failed', 'identity.unavailable'], JSON.stringify(odd));
                assert.strictEqual(await statusOf(id), 'ready');
                reply = jsonReply(200, member());
                const retry = await send();
                assert.deepStrictEqual([retry.state, retry.result.changed], ['done', true], JSON.stringify(retry));
            } finally { srv.close(); }
        });

        await check('held and legacy objects are refused; only delete; only inside the object\'s own project', async () => {
            const held = await obj(prjA, kim);
            await db.run("INSERT INTO media_holds (object_id, kind, reason) VALUES (?, 'moderation', 'report under review')", [held]);
            assert.strictEqual((await post(ask(held, kim))).body.problem.code, 'media.object.held');
            const legacy = await obj(prjA, kim, { legacy: `vod:${crypto.randomInt(1e9)}` });
            assert.strictEqual((await post(ask(legacy, kim))).body.problem.code, 'media.object.legacy_managed');
            const id = await obj(prjA, kim);
            const stop = await post({ ...ask(id, kim), action: 'stop' });
            valid(stop.body);
            assert.strictEqual(stop.body.problem.code, 'control.unsupported_action');
            const elsewhere = await obj(prjB, kim);
            assert.strictEqual((await post({ ...ask(elsewhere, kim), resource: ovrn(elsewhere, prjA) })).body.problem.code, 'resources.unknown_resource');
            for (const x of [held, legacy, id, elsewhere]) assert.strictEqual(await statusOf(x), 'ready');
        });
    } finally {
        server.close();
    }
    console.log(`resource control: ${passed} checks passed`);
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
