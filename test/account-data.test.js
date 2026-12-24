'use strict';
// Account export and deletion → Media (roadmap WS-B task 7, ADR-033): through POST /internal/events (signed),
// network.account.export_requested sends Media's part to Network (the subject's objects, VODs and clips, no storage or
// stream keys), and network.account.deleted erases what the subject and its merged-in aliases own: native objects are
// soft-deleted, VODs, clips and files removed with their bytes, thumbnails marked deleted; held media is kept and counted. Media confirms with counts; a redelivery sends nothing twice, and a failed
// confirmation is retried without erasing again.
//   node test/account-data.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-account-data-'));
    process.env.MEDIA_INBOUND_EVENTS_SECRET = 'm'.repeat(40);
    const log = console.log;
    console.log = (...a) => { if (!/^\[/.test(String(a[0]))) log(...a); };
    console.warn = () => {};
    const { validate } = require('openvibe-contracts');
    const accountData = require('../server/account-data');
    const { uncovered } = require('openvibe-sdk/account-data');
    const db = require('../server/db/database').getDb();
    {
        const missing = await uncovered(db, {
            taskKeyed: ['vods', 'clips', 'files', 'media_attachments', 'media_sound_versions'],
            exempt: {
                account_data_events: 'the ledger of requests itself: which export and deletion Media applied',
                assets: 'legacy rows keyed by Live\'s numeric user id, not a Network subject',
                media_access_keys: 'project-scoped S3 keys; the project owns them and created_by is the issuer audit trail',
                config_snapshots: 'the configuration audit trail, attributed to the staff member who changed it',
                media_holds: 'a moderation, DMCA or legal hold is kept until it is released',
                media_avatar_refs: 'which object a profile picture points at: erase() releases the person\'s references first, and the objects they name are erased separately',
                media_jobs: 'operational job history, without the person\'s content',
                media_namespaces: 'a namespace belongs to an app or project, not a person',
                pastes: 'a frozen table Community owns and erases itself',
                paste_comments: 'a frozen table Community owns and erases itself',
                paste_likes: 'a frozen table Community owns and erases itself',
                share_members: 'who a recording is shared with: exported as shared_with_me.json, erased with the account',
                share_access_requests: 'pending access requests: transient, erased with the account',
                share_transfers: 'pending ownership transfers: transient, erased with the account',
                share_deliveries: 'the delivery queue for share events/notifications; rows carry ids',
                share_log: 'the append-only sharing audit trail; ids only, no titles or content',
                shares: 'the share.v1 row of a recording: exported as shares.json, erased with its owner',
            },
        });
        assert.deepStrictEqual(missing, [], `a table with a person column is neither covered nor exempted: ${missing.join(', ')}`);
    }

    const DANA = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2A3', OLD = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2B4', XENA = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2C5';
    const obj = db.prepare("INSERT INTO media_objects (id, app_id, namespace, kind, owner_subject, visibility, lifecycle_status, legacy_ref) VALUES (?, 'live', 'live', ?, ?, 'public', 'ready', ?)");
    await obj.run('med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D1', 'file', DANA, null);                          // native: soft-deleted
    await obj.run('med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D2', 'file', OLD, null);                           // native, merged-in alias: soft-deleted
    await obj.run('med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D3', 'file', DANA, null);                          // held: kept
    await obj.run('med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D4', 'vod', DANA, 'legacy:live:vod:7');            // VOD: removed
    await obj.run('med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D5', 'clip', DANA, 'legacy:live:clip:9');          // clip: removed
    await obj.run('med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D6', 'thumbnail', DANA, 'legacy:live:thumb:7');    // thumbnail: marked deleted
    await obj.run('med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D7', 'screenshot', DANA, 'legacy:live:paste:abc'); // legacy screenshot object: deleted
    await obj.run('med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D8', 'file', XENA, null);                          // someone else's
    await db.prepare("INSERT INTO media_holds (object_id, kind, reason) VALUES ('med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D3', 'moderation', 'report under review') RETURNING id").run();
    // Sounds: Dana's recipe over her own file (exported, then erased with its versions, inputs and pending render), and
    // Xena's over the same file (kept, but no longer naming Dana as the source's owner).
    const sound = async (id, owner, version) => {
        await db.prepare("INSERT INTO media_sounds (id, app_id, namespace, owner_subject, title) VALUES (?, 'live', 'live', ?, ?) RETURNING id").run(id, owner, `${owner} sound`);
        await db.prepare("INSERT INTO media_sound_versions (sound_id, version, body, body_hash, created_by) VALUES (?, 1, ?, ?, ?) RETURNING sound_id").run(id, JSON.stringify(version), 'a'.repeat(64), owner);
        await db.prepare("INSERT INTO media_sound_inputs (sound_id, version, object_id, source_owner_subject, from_ms, to_ms) VALUES (?, 1, 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D1', ?, 0, 1000) RETURNING sound_id").run(id, DANA);
        await db.prepare("INSERT INTO media_sound_renders (app_id, owner_subject, render_key, format) VALUES ('live', ?, ?, 'm4a') RETURNING render_key").run(owner, (owner === DANA ? 'd' : 'x').repeat(64));
    };
    const recipe = { v: 1, parts: [{ src: 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D1', from_ms: 0, to_ms: 1000 }] };
    await sound('snd_01J8Z3Q4R5S6T7V8W9X0Y1Z2H1', DANA, recipe);
    await sound('snd_01J8Z3Q4R5S6T7V8W9X0Y1Z2H2', XENA, recipe);
    const vodFile = path.join(tmp, 'vod7.mp4'); fs.writeFileSync(vodFile, 'x');
    const clipFile = path.join(tmp, 'clip9.mp4'); fs.writeFileSync(clipFile, 'y');
    await db.prepare("INSERT INTO vods (id, app_id, user_id, title, stream_key, storage_key, file_path, object_id) OVERRIDING SYSTEM VALUE VALUES (7, 'live', 20, 'my stream', 'sk_secret', 'b2/secret/key', ?, 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D4') RETURNING id").run(vodFile);
    await db.prepare("INSERT INTO clips (id, app_id, user_id, vod_id, title, file_path, object_id) OVERRIDING SYSTEM VALUE VALUES (9, 'live', 20, 7, 'my clip', ?, 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D5') RETURNING id").run(clipFile);

    const ev = (type, payload) => ({ event_id: 'evt_01J8Z3Q4R5S6T7V8W9X0Y1Z2E1', event_type: type, version: 1, source: 'network', visibility: 'internal', timestamp: new Date().toISOString(), payload });

    (async () => {
        const sent = [];
        let failNext = false;
        const send = async (p, body) => { if (failNext) { failNext = false; return { ok: false, status: 503 }; } sent.push({ path: p, body }); return { ok: true, status: 200 }; };
        try {
            assert.ok(require('../server/revocations').TOPICS.includes('network.account.deleted'), 'Media subscribes');
            // ── Export ──
            const exp = ev('network.account.export_requested', { export_id: 'exp_01J8Z3Q4R5S6T7V8W9X0Y1Z2F1', subject: DANA, requested_at: new Date().toISOString(), deadline: new Date(Date.now() + 1800000).toISOString() });
            assert.strictEqual(await accountData.apply({ ...exp, source: 'live' }, { send }), 'ignored:source');
            assert.strictEqual(await accountData.apply(exp, { send }), 'exported');
            const part = sent[0].body;
            assert.ok(validate('network.account-export-part@1', part).valid, JSON.stringify(validate('network.account-export-part@1', part).errors));
            const files = Object.fromEntries(part.files.map((f) => [f.name, f.content]));
            assert.strictEqual(files['objects.json'].length, 6, "the subject's own objects only");
            assert.deepStrictEqual(files['vods.json'].map((v) => v.title), ['my stream']);
            assert.deepStrictEqual(files['sounds.json'].map((x) => [x.id, x.title, x.versions.map((v) => [v.version, v.recipe])]),
                [['snd_01J8Z3Q4R5S6T7V8W9X0Y1Z2H1', `${DANA} sound`, [[1, recipe]]]], "the subject's own sounds, with their recipes");
            assert.ok(!JSON.stringify(files['sounds.json']).includes('a'.repeat(64)), 'no hashes or idempotency keys');
            assert.ok(!JSON.stringify(part).includes('sk_secret') && !JSON.stringify(part).includes('b2/secret/key'), 'no stream or storage keys');
            assert.strictEqual(await accountData.apply(exp, { send }), 'unchanged');
            assert.strictEqual(sent.length, 1);

            // ── Deletion ──
            const del = ev('network.account.deleted', { deletion_id: 'del_01J8Z3Q4R5S6T7V8W9X0Y1Z2G1', subject: DANA, aliases: [OLD], requested_at: new Date().toISOString(), deleted_at: new Date().toISOString() });
            failNext = true;
            // The race with a render finishing: its checkpoint locks Dana's sound row, writes the render object and
            // commits just before erase's DELETE of that sound gets the row. That object must be erased too, not left
            // ready under the erased owner (it is when the objects were listed before the sounds went).
            let checkpoint = async (t) => {
                await t.prepare("INSERT INTO media_objects (id, app_id, namespace, kind, owner_subject, visibility, lifecycle_status) VALUES ('med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D9', 'live', 'live', 'asset', ?, 'private', 'ready')").run(DANA);
                await t.prepare("UPDATE media_sound_renders SET object_id = 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D9' WHERE owner_subject = ?").run(DANA);
            };
            const racing = (inner) => new Proxy(inner, { get(target, prop) {
                if (prop === 'tx') return (fn) => target.tx((t) => fn(racing(t)));
                if (prop === 'prepare') {
                    return (sql) => {
                        const st = target.prepare(sql);
                        if (!/^DELETE FROM media_sounds WHERE id = \?$/.test(sql)) return st;
                        return { run: async (...a) => {
                            if (checkpoint && a[0] === 'snd_01J8Z3Q4R5S6T7V8W9X0Y1Z2H1') { const c = checkpoint; checkpoint = null; await c(target); }
                            return st.run(...a);
                        } };
                    };
                }
                const v = target[prop];
                return typeof v === 'function' ? v.bind(target) : v;
            } });
            await assert.rejects(accountData.apply(del, { send, db: racing(db) }), /confirmation refused: 503/);
            assert.strictEqual(checkpoint, null, 'the render checkpoint ran inside the erase');
            const state = Object.fromEntries((await db.prepare('SELECT id, lifecycle_status AS s FROM media_objects').all()).map((r) => [r.id.slice(-2), r.s]));
            assert.deepStrictEqual(state, { D1: 'deleted', D2: 'deleted', D3: 'ready', D4: 'deleted', D5: 'deleted', D6: 'deleted', D7: 'deleted', D8: 'ready', D9: 'deleted' },
                'the render committed during the erase is erased with the rest');
            assert.ok(!fs.existsSync(vodFile) && !fs.existsSync(clipFile), 'the bytes are gone');
            assert.strictEqual((await db.prepare('SELECT COUNT(*) AS n FROM vods').get()).n + (await db.prepare('SELECT COUNT(*) AS n FROM clips').get()).n, 0);
            assert.strictEqual(await accountData.apply(del, { send }), 'confirmed', 'the retry confirms without erasing again');
            const conf = sent[1];
            assert.strictEqual(conf.path, '/internal/account-deletions/del_01J8Z3Q4R5S6T7V8W9X0Y1Z2G1/confirmations');
            assert.ok(validate('network.account-deletion-confirmation@1', conf.body).valid, JSON.stringify(validate('network.account-deletion-confirmation@1', conf.body).errors));
            assert.deepStrictEqual(conf.body.erased, { objects: 4, vods: 1, clips: 1, thumbnails: 1, sounds: 1 });
            const ids = async (sql) => (await db.prepare(sql).all()).map((r) => Object.values(r).join(' '));
            assert.deepStrictEqual(await ids('SELECT id FROM media_sounds'), ['snd_01J8Z3Q4R5S6T7V8W9X0Y1Z2H2'], "Dana's sound is gone, Xena's stays");
            assert.deepStrictEqual(await ids('SELECT sound_id FROM media_sound_versions'), ['snd_01J8Z3Q4R5S6T7V8W9X0Y1Z2H2'], 'with its versions');
            assert.deepStrictEqual(await ids("SELECT sound_id, COALESCE(source_owner_subject, '-') FROM media_sound_inputs"), ['snd_01J8Z3Q4R5S6T7V8W9X0Y1Z2H2 -'],
                'its inputs go, and no other sound names Dana as a source owner');
            assert.deepStrictEqual(await ids('SELECT owner_subject FROM media_sound_renders'), [XENA], "Dana's render cache rows go");
            assert.deepStrictEqual(conf.body.retained, { held_media: 1 });
            assert.strictEqual(await accountData.apply(del, { send }), 'unchanged');
            assert.strictEqual(sent.length, 2);
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
        console.log('media account export and deletion: all checks passed');
    })().catch((e) => { console.error(e); process.exit(1); });
})().catch((err) => { console.error(err); process.exit(1); });
