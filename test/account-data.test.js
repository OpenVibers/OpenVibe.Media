'use strict';
// Account export and deletion → Media (roadmap WS-B task 7, ADR-033): through POST /internal/events (signed),
// network.account.export_requested sends Media's part to Network (the subject's objects, VODs and clips, no storage or
// stream keys; the sounds they made, with every version), and network.account.deleted erases what the subject and its merged-in aliases own: native objects are
// soft-deleted, VODs, clips and files removed with their bytes, thumbnails marked deleted; held media is kept, counted and listed, and erased once its hold is released (eraseReleased). Media confirms with counts; a redelivery sends nothing twice, and a failed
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
            // Media's own exportPart and erase handle these: VODs, clips and files through the objects the person owns,
            // attachments by subject, sound versions with their sound. Each names the owner columns that code goes by
            // (openvibe-sdk 0.252.0 refuses a bare name): a VOD's, clip's or file's user_id is its object's
            // owner_user_id (objects/model.js), a marker's updated_by is erased with the object or cleared.
            tables: [
                { table: 'vods', handles: ['user_id'] },
                { table: 'clips', handles: ['user_id'] },
                { table: 'files', handles: ['user_id'] },
                { table: 'media_attachments', handles: ['subject'] },
                { table: 'media_sound_versions', handles: ['created_by'] },
                { table: 'media_timeline_markers', handles: ['updated_by'] },
            ],
            exempt: {
                token_revocations: "Network's cutoff for a subject's tokens (network.user.token_valid_after): kept so a token issued before it stays refused, after the account is gone too",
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
    await obj.run('med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D9', 'asset', DANA, null);                         // the render of her sound: goes with it
    await db.prepare("INSERT INTO media_holds (object_id, kind, reason) VALUES ('med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D3', 'moderation', 'report under review') RETURNING id").run();
    // Timeline markers: on her erased object, on her held one, and on Xena's D8 (one Dana set before handing it over).
    const marker = db.prepare("INSERT INTO media_timeline_markers (object_id, marker_id, at_ms, kind, updated_by) VALUES (?, ?, 1000, 'highlight', ?)");
    await marker.run('med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D1', 'm1', `user:${DANA}`);
    await marker.run('med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D3', 'm3', `user:${DANA}`);
    await marker.run('med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D8', 'm8dana', `user:${DANA}`);
    await marker.run('med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D8', 'm8xena', `user:${XENA}`);
    // Sounds: Dana's quotes Xena's file and has two versions (and a render, D9); Xena's quotes Dana's file and is Xena's.
    const recipes = require('../server/sounds/recipe');
    const DANA_SND = 'snd_01J8Z3Q4R5S6T7V8W9X0Y1Z2S1', XENA_SND = 'snd_01J8Z3Q4R5S6T7V8W9X0Y1Z2S2';
    const sound = async (id, owner, title, versions) => {
        await db.prepare("INSERT INTO media_sounds (id, app_id, namespace, owner_subject, title, head_version, visibility) VALUES (?, 'live', 'live', ?, ?, ?, 'public')").run(id, owner, title, versions.length);
        for (const [i, src] of versions.entries()) {
            const recipe = recipes.validate({ v: 1, parts: [{ src, from_ms: 0, to_ms: 1000 * (i + 1) }] });
            await db.prepare('INSERT INTO media_sound_versions (sound_id, version, body, body_hash, created_by) VALUES (?, ?, ?, ?, ?)').run(id, i + 1, JSON.stringify(recipe), recipes.bodyHash(recipe), owner);
            await db.prepare('INSERT INTO media_sound_inputs (sound_id, version, object_id, source_owner_subject, from_ms, to_ms) VALUES (?, ?, ?, ?, 0, ?)').run(id, i + 1, src, src.endsWith('D8') ? XENA : DANA, 1000 * (i + 1));
        }
    };
    await sound(DANA_SND, DANA, 'my remix', ['med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D8', 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D8']);
    await sound(XENA_SND, XENA, 'her remix', ['med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D1']);
    await db.prepare("UPDATE media_objects SET metadata = ? WHERE id = 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D9'").run(JSON.stringify({ sound_id: DANA_SND }));
    await db.prepare("INSERT INTO media_variants (object_id, variant_name, derived_object_id, recipe) VALUES ('med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D8', 'snd-m4a-1', 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D9', '{}')").run();
    await db.prepare("INSERT INTO media_sound_renders (app_id, owner_subject, render_key, format, object_id) VALUES ('live', ?, ?, 'm4a', 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D9')").run(DANA, 'a'.repeat(64));
    await db.prepare("INSERT INTO media_sound_encodes (job_id, app_id, owner_subject, render_key, format, duration_ms) VALUES ('job_dana_1', 'live', ?, ?, 'm4a', 2000)").run(DANA, 'a'.repeat(64));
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
            assert.strictEqual(files['objects.json'].length, 7, "the subject's own objects only");
            assert.deepStrictEqual(files['sounds.json'].map((x) => [x.id, x.title, x.versions.map((v) => v.version)]), [[DANA_SND, 'my remix', [2, 1]]], 'her sounds with every version, not Xena\'s');
            assert.strictEqual(files['sounds.json'][0].versions[0].recipe.parts[0].to_ms, 2000);
            assert.deepStrictEqual(files['vods.json'].map((v) => v.title), ['my stream']);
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
                await t.prepare("INSERT INTO media_objects (id, app_id, namespace, kind, owner_subject, visibility, lifecycle_status) VALUES ('med_01J8Z3Q4R5S6T7V8W9X0Y1Z2DA', 'live', 'live', 'asset', ?, 'private', 'ready')").run(DANA);
                await t.prepare("UPDATE media_sound_renders SET object_id = 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2DA' WHERE owner_subject = ?").run(DANA);
            };
            const racing = (inner) => new Proxy(inner, { get(target, prop) {
                if (prop === 'tx') return (fn) => target.tx((t) => fn(racing(t)));
                if (prop === 'prepare') {
                    return (sql) => {
                        const st = target.prepare(sql);
                        if (!/^DELETE FROM media_sounds WHERE id = \?$/.test(sql)) return st;
                        return { run: async (...a) => {
                            if (checkpoint && a[0] === DANA_SND) { const c = checkpoint; checkpoint = null; await c(target); }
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
            assert.deepStrictEqual(state, { D1: 'deleted', D2: 'deleted', D3: 'ready', D4: 'deleted', D5: 'deleted', D6: 'deleted', D7: 'deleted', D8: 'ready', D9: 'deleted', DA: 'deleted' },
                'the render committed during the erase is erased with the rest');
            assert.deepStrictEqual((await db.prepare('SELECT id FROM media_sounds').all()).map((r) => r.id), [XENA_SND], 'her sound is erased, Xena\'s stays');
            assert.deepStrictEqual((await db.prepare('SELECT DISTINCT sound_id, created_by FROM media_sound_versions').all()).map((r) => [r.sound_id, r.created_by]), [[XENA_SND, XENA]]);
            assert.strictEqual((await db.prepare('SELECT COUNT(*) AS n FROM media_sound_inputs WHERE sound_id = ?').get(DANA_SND)).n, 0);
            assert.strictEqual((await db.prepare('SELECT COUNT(*) AS n FROM media_sound_renders WHERE owner_subject = ?').get(DANA)).n, 0);
            assert.strictEqual((await db.prepare('SELECT COUNT(*) AS n FROM media_sound_encodes WHERE owner_subject = ?').get(DANA)).n, 0, 'nor the ledger of what she encoded');
            assert.strictEqual((await db.prepare("SELECT COUNT(*) AS n FROM media_variants WHERE derived_object_id = 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D9'").get()).n, 0, 'restoring a source brings no render back');
            assert.ok(!fs.existsSync(vodFile) && !fs.existsSync(clipFile), 'the bytes are gone');
            assert.deepStrictEqual((await db.prepare('SELECT object_id, marker_id, updated_by FROM media_timeline_markers ORDER BY object_id, marker_id').all()).map((r) => [r.object_id.slice(-2), r.marker_id, r.updated_by]),
                [['D3', 'm3', `user:${DANA}`], ['D8', 'm8dana', null], ['D8', 'm8xena', `user:${XENA}`]],
                'her erased object\'s markers go with it, the held one keeps its own, and on Xena\'s object hers stay without her id');
            assert.strictEqual((await db.prepare('SELECT COUNT(*) AS n FROM vods').get()).n + (await db.prepare('SELECT COUNT(*) AS n FROM clips').get()).n, 0);
            assert.strictEqual(await accountData.apply(del, { send }), 'confirmed', 'the retry confirms without erasing again');
            const conf = sent[1];
            assert.strictEqual(conf.path, '/internal/account-deletions/del_01J8Z3Q4R5S6T7V8W9X0Y1Z2G1/confirmations');
            assert.ok(validate('network.account-deletion-confirmation@1', conf.body).valid, JSON.stringify(validate('network.account-deletion-confirmation@1', conf.body).errors));
            assert.deepStrictEqual(conf.body.erased, { objects: 4, vods: 1, clips: 1, thumbnails: 1, sounds: 1 });
            assert.deepStrictEqual((await db.prepare('SELECT COUNT(*) AS n FROM media_sound_inputs WHERE source_owner_subject = ?').get(DANA)).n, 0,
                'no other sound names Dana as a source owner');
            assert.strictEqual((await db.prepare('SELECT COUNT(*) AS n FROM media_sound_inputs WHERE sound_id = ?').get(XENA_SND)).n, 1, "Xena's sound keeps its moment");
            assert.deepStrictEqual(conf.body.retained, { held_media: 1 });
            assert.strictEqual(await accountData.apply(del, { send }), 'unchanged');
            assert.strictEqual(sent.length, 2);

            // ── A sound the release before stored for Live's user 42 under the app-local owner app:live:user:42 (it did
            // not resolve the Network subject yet) is Leo's: Network maps 42 to him. His export carries it and his
            // erasure takes it with its render, cache row and encode; user 43's (Xena's) stays. A lookup that fails is
            // never read as "no such sound": the export and the deletion are refused, to be redelivered ──
            const LEO = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2E7', LEO_SND = 'snd_01J8Z3Q4R5S6T7V8W9X0Y1Z2S3', XENA_OLD_SND = 'snd_01J8Z3Q4R5S6T7V8W9X0Y1Z2S4';
            const LEO_RENDER = 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2DB';
            await sound(LEO_SND, 'app:live:user:42', 'old remix', ['med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D8']);
            await sound(XENA_OLD_SND, 'app:live:user:43', 'old remix of hers', ['med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D8']);
            await db.prepare("UPDATE media_sounds SET owner_user_id = substring(owner_subject from '[0-9]+$') WHERE id IN (?, ?)").run(LEO_SND, XENA_OLD_SND);
            await db.prepare("INSERT INTO media_objects (id, app_id, namespace, kind, owner_subject, owner_app, owner_user_id, visibility, lifecycle_status, metadata) VALUES (?, 'live', 'live', 'asset', 'app:live:user:42', 'live', 42, 'public', 'ready', ?)")
                .run(LEO_RENDER, JSON.stringify({ sound_id: LEO_SND }));
            await db.prepare("INSERT INTO media_variants (object_id, variant_name, derived_object_id, recipe) VALUES ('med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D8', ?, ?, '{}')").run(`snd-${LEO_RENDER}-m4a`, LEO_RENDER);
            await db.prepare("INSERT INTO media_sound_renders (app_id, owner_subject, render_key, format, object_id) VALUES ('live', 'app:live:user:42', ?, 'm4a', ?)").run('b'.repeat(64), LEO_RENDER);
            await db.prepare("INSERT INTO media_sound_encodes (job_id, app_id, owner_subject, render_key, format, duration_ms) VALUES ('job_leo_1', 'live', 'app:live:user:42', ?, 'm4a', 1000)").run('b'.repeat(64));
            const asked = [];
            let networkDown = false;
            const resolve = async (system, list) => {
                asked.push([system, [...list].sort()]);
                if (networkDown) throw new Error('Network resolve-batch 503: unavailable');
                return new Map(list.map((id) => [id, { 42: LEO, 43: XENA }[id] || null]));
            };
            const leoSent = [];
            const leoSend = async (p, body) => { leoSent.push({ path: p, body }); return { ok: true, status: 200 }; };
            const leoExp = ev('network.account.export_requested', { export_id: 'exp_01J8Z3Q4R5S6T7V8W9X0Y1Z2F2', subject: LEO, requested_at: new Date().toISOString(), deadline: new Date(Date.now() + 1800000).toISOString() });
            const leoDel = ev('network.account.deleted', { deletion_id: 'del_01J8Z3Q4R5S6T7V8W9X0Y1Z2G2', subject: LEO, requested_at: new Date().toISOString(), deleted_at: new Date().toISOString() });
            networkDown = true;
            await assert.rejects(accountData.apply(leoExp, { send: leoSend, resolve }), /resolve-batch 503/, 'a failed lookup is no export without the old sounds');
            await assert.rejects(accountData.apply(leoDel, { send: leoSend, resolve }), /resolve-batch 503/, 'nor a deletion confirmed without them');
            networkDown = false;
            assert.strictEqual(leoSent.length, 0, 'nothing was sent to Network');
            assert.strictEqual((await db.prepare('SELECT COUNT(*) AS n FROM media_sounds WHERE id = ?').get(LEO_SND)).n, 1, 'and nothing was erased before the lookup');
            assert.deepStrictEqual(asked, [['live', ['42', '43']], ['live', ['42', '43']]], "Live's app-local owners are asked about, once per request");
            assert.strictEqual(await accountData.apply(leoExp, { send: leoSend, resolve }), 'exported');
            const leoFiles = Object.fromEntries(leoSent[0].body.files.map((f) => [f.name, f.content]));
            assert.ok(validate('network.account-export-part@1', leoSent[0].body).valid, JSON.stringify(validate('network.account-export-part@1', leoSent[0].body).errors));
            assert.deepStrictEqual((leoFiles['sounds.json'] || []).map((x) => [x.id, x.title]), [[LEO_SND, 'old remix']], "Leo's old sound, not user 43's");
            assert.deepStrictEqual(leoFiles['objects.json'].map((o) => o.id), [LEO_RENDER], 'and its render');
            assert.strictEqual(await accountData.apply(leoDel, { send: leoSend, resolve }), 'erased');
            assert.deepStrictEqual(leoSent[1].body.erased, { sounds: 1 }, JSON.stringify(leoSent[1].body));
            assert.deepStrictEqual((await db.prepare("SELECT id FROM media_sounds WHERE id IN (?, ?) ORDER BY id").all(LEO_SND, XENA_OLD_SND)).map((r) => r.id), [XENA_OLD_SND],
                "Leo's old sound is erased, user 43's stays");
            assert.strictEqual((await db.prepare('SELECT COUNT(*) AS n FROM media_sound_versions WHERE sound_id = ?').get(LEO_SND)).n, 0, 'with its versions');
            assert.strictEqual((await db.prepare('SELECT COUNT(*) AS n FROM media_sound_inputs WHERE sound_id = ?').get(LEO_SND)).n, 0, 'and moments');
            assert.strictEqual((await db.prepare("SELECT lifecycle_status AS s FROM media_objects WHERE id = ?").get(LEO_RENDER)).s, 'deleted', 'its render');
            assert.deepStrictEqual([(await db.prepare("SELECT COUNT(*) AS n FROM media_sound_renders WHERE owner_subject = 'app:live:user:42'").get()).n,
                (await db.prepare("SELECT COUNT(*) AS n FROM media_sound_encodes WHERE owner_subject = 'app:live:user:42'").get()).n], [0, 0], 'its cache row and encode');

            // ── Mia (Live's user 50) streamed and made a clip, then deleted her account before the owner-subject job
            // gave those objects her subject: they carry only owner_app live + owner_user_id 50. Network maps 50 to her,
            // so her export lists them and her deletion removes the rows, objects and files and counts them. User 43's
            // object (Xena's) and user 51's (Network does not know 51) stay. A failed lookup erases nothing ──
            const MIA = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2E8';
            const MIA_VOD = 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2M1', MIA_CLIP = 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2M2', MIA_THUMB = 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2M3';
            const XENA_LOCAL = 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2M4', UNKNOWN_LOCAL = 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2M5';
            const local = db.prepare("INSERT INTO media_objects (id, app_id, namespace, kind, owner_app, owner_user_id, visibility, lifecycle_status, legacy_ref) VALUES (?, 'live', 'live', ?, 'live', ?, 'public', 'ready', ?)");
            await local.run(MIA_VOD, 'vod', 50, 'legacy:live:vod:11');
            await local.run(MIA_CLIP, 'clip', 50, 'legacy:live:clip:12');
            await local.run(MIA_THUMB, 'thumbnail', 50, 'legacy:live:thumb:11');
            await local.run(XENA_LOCAL, 'file', 43, null);
            await local.run(UNKNOWN_LOCAL, 'file', 51, null);
            const miaVodFile = path.join(tmp, 'vod11.mp4'); fs.writeFileSync(miaVodFile, 'v');
            const miaClipFile = path.join(tmp, 'clip12.mp4'); fs.writeFileSync(miaClipFile, 'c');
            await db.prepare("INSERT INTO vods (id, app_id, user_id, title, file_path, object_id) OVERRIDING SYSTEM VALUE VALUES (11, 'live', 50, 'mia live', ?, ?) RETURNING id").run(miaVodFile, MIA_VOD);
            await db.prepare("INSERT INTO clips (id, app_id, user_id, vod_id, title, file_path, object_id) OVERRIDING SYSTEM VALUE VALUES (12, 'live', 50, 11, 'mia clip', ?, ?) RETURNING id").run(miaClipFile, MIA_CLIP);
            const miaAsked = [];
            let jobRunsNow = false;
            const miaResolve = async (system, list) => {
                miaAsked.push([system, [...list].sort()]);
                if (networkDown) throw new Error('Network resolve-batch 503: unavailable');
                // The owner-subject job gives her clip its subject while the deletion is between lookup and query.
                if (jobRunsNow) { jobRunsNow = false; await db.prepare('UPDATE media_objects SET owner_subject = ? WHERE id = ? AND owner_subject IS NULL').run(MIA, MIA_CLIP); }
                return new Map(list.map((id) => [id, { 43: XENA, 50: MIA }[id] || null]));
            };
            const miaSent = [];
            const miaSend = async (p, body) => { miaSent.push({ path: p, body }); return { ok: true, status: 200 }; };
            const miaExp = ev('network.account.export_requested', { export_id: 'exp_01J8Z3Q4R5S6T7V8W9X0Y1Z2F3', subject: MIA, requested_at: new Date().toISOString(), deadline: new Date(Date.now() + 1800000).toISOString() });
            const miaDel = ev('network.account.deleted', { deletion_id: 'del_01J8Z3Q4R5S6T7V8W9X0Y1Z2G3', subject: MIA, requested_at: new Date().toISOString(), deleted_at: new Date().toISOString() });
            networkDown = true;
            await assert.rejects(accountData.apply(miaExp, { send: miaSend, resolve: miaResolve }), /resolve-batch 503/, 'a failed lookup is no export without her recordings');
            await assert.rejects(accountData.apply(miaDel, { send: miaSend, resolve: miaResolve }), /resolve-batch 503/, 'nor a deletion confirmed without them');
            networkDown = false;
            assert.strictEqual(miaSent.length, 0, 'nothing was sent to Network');
            assert.strictEqual((await db.prepare('SELECT COUNT(*) AS n FROM vods WHERE id = 11').get()).n, 1, 'and nothing was erased before the lookup');
            assert.ok(miaAsked.length && miaAsked.every(([system, list]) => system === 'live' && list.includes('50') && list.includes('51')), JSON.stringify(miaAsked));
            assert.strictEqual(await accountData.apply(miaExp, { send: miaSend, resolve: miaResolve }), 'exported');
            assert.ok(validate('network.account-export-part@1', miaSent[0].body).valid, JSON.stringify(validate('network.account-export-part@1', miaSent[0].body).errors));
            const miaFiles = Object.fromEntries(miaSent[0].body.files.map((f) => [f.name, f.content]));
            assert.deepStrictEqual(miaFiles['objects.json'].map((o) => o.id).sort(), [MIA_VOD, MIA_CLIP, MIA_THUMB].sort(), 'her recording, clip and thumbnail, nobody else\'s');
            assert.deepStrictEqual(miaFiles['vods.json'].map((v) => v.title), ['mia live']);
            assert.deepStrictEqual(miaFiles['clips.json'].map((c) => c.title), ['mia clip']);
            jobRunsNow = true;
            assert.strictEqual(await accountData.apply(miaDel, { send: miaSend, resolve: miaResolve }), 'erased');
            assert.strictEqual(jobRunsNow, false, 'the job ran during the deletion');
            assert.deepStrictEqual(miaSent[1].body.erased, { vods: 1, clips: 1, thumbnails: 1 }, JSON.stringify(miaSent[1].body));
            assert.deepStrictEqual(miaSent[1].body.retained, {});
            assert.ok(!fs.existsSync(miaVodFile) && !fs.existsSync(miaClipFile), 'her files are gone');
            assert.strictEqual((await db.prepare('SELECT COUNT(*) AS n FROM vods WHERE id = 11').get()).n + (await db.prepare('SELECT COUNT(*) AS n FROM clips WHERE id = 12').get()).n, 0, 'and the rows');
            const miaState = Object.fromEntries((await db.prepare('SELECT id, lifecycle_status AS s FROM media_objects WHERE id IN (?, ?, ?, ?, ?)').all(MIA_VOD, MIA_CLIP, MIA_THUMB, XENA_LOCAL, UNKNOWN_LOCAL)).map((r) => [r.id.slice(-2), r.s]));
            assert.deepStrictEqual(miaState, { M1: 'deleted', M2: 'deleted', M3: 'deleted', M4: 'ready', M5: 'ready' }, "her objects are deleted; Xena's and the unknown user's stay");

            // ── Nora (Live's user 60) deleted her account while her recording was under a retention hold and before the
            // owner-subject job gave it her id: the recording, its clip (which inherits the hold) and a second file were
            // kept and counted. The job then fills in her id. Each item is erased once its hold is released, not before;
            // a sweep run twice erases nothing twice; a hold placed again between the check and the write keeps the
            // bytes; an item that changed hands meanwhile is not erased; a failed erase keeps the item for the next sweep ──
            const model = require('../server/objects/model');
            const NORA = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2E9';
            const N_VOD = 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2N1', N_CLIP = 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2N2', N_FILE = 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2N3', N_GIVEN = 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2N4';
            await local.run(N_VOD, 'vod', 60, 'legacy:live:vod:21');
            await local.run(N_CLIP, 'clip', 60, 'legacy:live:clip:22');
            await local.run(N_FILE, 'file', 60, 'legacy:live:file:nora-file');
            await db.prepare("INSERT INTO files (key, app_id, user_id, original_name, object_id) VALUES ('nora-file', 'live', 60, 'n.txt', ?)").run(N_FILE);
            await local.run(N_GIVEN, 'file', 60, null);
            const nVodFile = path.join(tmp, 'vod21.mp4'); fs.writeFileSync(nVodFile, 'v');
            const nClipFile = path.join(tmp, 'clip22.mp4'); fs.writeFileSync(nClipFile, 'c');
            await db.prepare("INSERT INTO vods (id, app_id, user_id, title, file_path, object_id) OVERRIDING SYSTEM VALUE VALUES (21, 'live', 60, 'nora live', ?, ?) RETURNING id").run(nVodFile, N_VOD);
            await db.prepare("INSERT INTO clips (id, app_id, user_id, vod_id, title, file_path, object_id) OVERRIDING SYSTEM VALUE VALUES (22, 'live', 60, 21, 'nora clip', ?, ?) RETURNING id").run(nClipFile, N_CLIP);
            const vodHold = await model.placeHold({ object_id: N_VOD, kind: 'dmca', reason: 'takedown notice', created_by: 'staff' });
            const fileHold = await model.placeHold({ object_id: N_FILE, kind: 'moderation', reason: 'report', created_by: 'staff' });
            const givenHold = await model.placeHold({ object_id: N_GIVEN, kind: 'moderation', reason: 'report', created_by: 'staff' });
            const noraResolve = async (system, list) => new Map(list.map((id) => [id, { 43: XENA, 50: MIA, 60: NORA }[id] || null]));
            const noraSent = [];
            const noraDel = ev('network.account.deleted', { deletion_id: 'del_01J8Z3Q4R5S6T7V8W9X0Y1Z2G4', subject: NORA, requested_at: new Date().toISOString(), deleted_at: new Date().toISOString() });
            assert.strictEqual(await accountData.apply(noraDel, { send: async (p, body) => { noraSent.push(body); return { ok: true, status: 200 }; }, resolve: noraResolve }), 'erased');
            assert.deepStrictEqual(noraSent[0].retained, { held_media: 4 }, JSON.stringify(noraSent[0]));
            assert.ok(validate('network.account-deletion-confirmation@1', noraSent[0]).valid, 'the confirmation keeps its shape');
            const statusOf = async (id) => (await db.prepare('SELECT lifecycle_status AS s FROM media_objects WHERE id = ?').get(id)).s;
            assert.deepStrictEqual(await accountData.eraseReleased(db), { erased: 0, still_held: 5 }, 'nothing goes while it is held (hers and Dana\'s file)');
            assert.deepStrictEqual([await statusOf(N_VOD), await statusOf(N_CLIP), fs.existsSync(nVodFile)], ['ready', 'ready', true]);
            // The owner-subject job fills in her id afterwards; the hold on the recording is released.
            await db.prepare('UPDATE media_objects SET owner_subject = ? WHERE id IN (?, ?) AND owner_subject IS NULL').run(NORA, N_VOD, N_FILE);
            await model.releaseHold(vodHold.id, 'staff');
            // A failed erase is no erasure: the clip's row delete fails once, and the clip stays listed.
            let failClip = true;
            const flaky = new Proxy(db, { get(target, prop) {
                if (prop === 'prepare') return (sql) => {
                    const st = target.prepare(sql);
                    if (!failClip || !/^DELETE FROM clips WHERE id = \?$/.test(sql)) return st;
                    return { run: async () => { failClip = false; throw new Error('connection reset'); } };
                };
                const v = target[prop];
                return typeof v === 'function' ? v.bind(target) : v;
            } });
            assert.deepStrictEqual(await accountData.eraseReleased(flaky), { erased: 1, still_held: 4 });
            assert.deepStrictEqual([await statusOf(N_VOD), (await db.prepare('SELECT COUNT(*) AS n FROM vods WHERE id = 21').get()).n, fs.existsSync(nVodFile)], ['deleted', 0, false],
                'her recording goes once its hold is released, now that it has her id');
            assert.deepStrictEqual([await statusOf(N_CLIP), fs.existsSync(nClipFile)], ['ready', true], 'the clip whose erase failed is kept');
            assert.deepStrictEqual(await accountData.eraseReleased(db), { erased: 1, still_held: 3 }, 'and erased on the next sweep');
            assert.deepStrictEqual([await statusOf(N_CLIP), fs.existsSync(nClipFile)], ['deleted', false]);
            assert.deepStrictEqual(await accountData.eraseReleased(db), { erased: 0, still_held: 3 }, 'a second sweep erases nothing twice');
            // A hold placed again between the sweep's check and its write: the write is refused and no byte is gone.
            await model.releaseHold(fileHold.id, 'staff');
            let relock = true;
            const racing2 = new Proxy(db, { get(target, prop) {
                if (prop === 'prepare') return (sql) => {
                    const st = target.prepare(sql);
                    if (!relock || !/^DELETE FROM files WHERE key = \?$/.test(sql)) return st;
                    return { run: async (...a) => { relock = false; await model.placeHold({ object_id: N_FILE, kind: 'admin', reason: 'again', created_by: 'staff' }); return st.run(...a); } };
                };
                const v = target[prop];
                return typeof v === 'function' ? v.bind(target) : v;
            } });
            // The other file changed hands while it was held (Live gave it to user 43): it is not erased and leaves the list.
            await db.prepare('UPDATE media_objects SET owner_user_id = 43 WHERE id = ?').run(N_GIVEN);
            await model.releaseHold(givenHold.id, 'staff');
            const raced = await accountData.eraseReleased(racing2);
            assert.strictEqual(await statusOf(N_GIVEN), 'ready', 'what is no longer hers is not erased');
            assert.strictEqual(relock, false, 'the hold went on between the check and the write');
            assert.deepStrictEqual(raced, { erased: 0, still_held: 2 });
            assert.deepStrictEqual([await statusOf(N_FILE), (await db.prepare("SELECT COUNT(*) AS n FROM files WHERE key = 'nora-file'").get()).n], ['ready', 1], 'the refused write keeps the file');
            await db.prepare('UPDATE media_holds SET released_at = ov_now() WHERE object_id = ? AND released_at IS NULL').run(N_FILE);
            assert.deepStrictEqual(await accountData.eraseReleased(db), { erased: 1, still_held: 1 });
            assert.strictEqual(await statusOf(N_FILE), 'deleted', 'her file goes when its last hold is released');
            const noraRec = JSON.parse((await db.prepare('SELECT outcome FROM account_data_events WHERE id = ?').get(noraDel.payload.deletion_id)).outcome);
            assert.deepStrictEqual([noraRec.held, noraRec.after_hold, noraRec.retained], [[], { vods: 1, clips: 1, files: 1 }, { held_media: 4 }],
                'the record lists nothing left, adds up what went after the hold, and keeps what Network was told');
            assert.strictEqual(await accountData.apply(noraDel, { send: async () => assert.fail('sent twice') }), 'unchanged');

            // ── Remy (Live's user 70) made a sound before the release resolved Network subjects: it and its render are
            // stored under the app-local owner app:live:user:70 (never rewritten), and the render was under a hold when
            // he deleted his account. The render is kept, listed with that owner and its tenant, and erased once the
            // hold is released; user 71's render under the same kind of owner stays ──
            const REMY = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2EB', REMY_SND = 'snd_01J8Z3Q4R5S6T7V8W9X0Y1Z2S5';
            const REMY_RENDER = 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2R1', OTHER_RENDER = 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2R2';
            await sound(REMY_SND, 'app:live:user:70', 'held remix', ['med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D8']);
            await db.prepare("UPDATE media_sounds SET owner_user_id = '70' WHERE id = ?").run(REMY_SND);
            const appOwned = db.prepare("INSERT INTO media_objects (id, app_id, namespace, kind, owner_subject, owner_app, owner_user_id, visibility, lifecycle_status, metadata) VALUES (?, 'live', 'live', 'asset', ?, 'live', ?, 'public', 'ready', ?)");
            await appOwned.run(REMY_RENDER, 'app:live:user:70', 70, JSON.stringify({ sound_id: REMY_SND }));
            await appOwned.run(OTHER_RENDER, 'app:live:user:71', 71, '{}');
            await db.prepare("INSERT INTO media_variants (object_id, variant_name, derived_object_id, recipe) VALUES ('med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D8', ?, ?, '{}')").run(`snd-${REMY_RENDER}-m4a`, REMY_RENDER);
            await db.prepare("INSERT INTO media_sound_renders (app_id, owner_subject, render_key, format, object_id) VALUES ('live', 'app:live:user:70', ?, 'm4a', ?)").run('c'.repeat(64), REMY_RENDER);
            const remyHold = await model.placeHold({ object_id: REMY_RENDER, kind: 'dmca', reason: 'takedown notice', created_by: 'staff' });
            const sweepResolve = async (system, list) => new Map(list.map((id) => [id, { 43: XENA, 50: MIA, 60: NORA, 70: REMY, 80: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2EC' }[id] || null]));
            const remySent = [];
            const remyDel = ev('network.account.deleted', { deletion_id: 'del_01J8Z3Q4R5S6T7V8W9X0Y1Z2G6', subject: REMY, requested_at: new Date().toISOString(), deleted_at: new Date().toISOString() });
            assert.strictEqual(await accountData.apply(remyDel, { send: async (p, body) => { remySent.push(body); return { ok: true, status: 200 }; }, resolve: sweepResolve }), 'erased');
            assert.deepStrictEqual([remySent[0].erased, remySent[0].retained], [{ sounds: 1 }, { held_media: 1 }], JSON.stringify(remySent[0]));
            const remyRec = async () => JSON.parse((await db.prepare('SELECT outcome FROM account_data_events WHERE id = ?').get(remyDel.payload.deletion_id)).outcome);
            assert.deepStrictEqual((await remyRec()).held, [{ id: REMY_RENDER, app: 'live', owner: 'app:live:user:70' }], 'the held render is listed with the owner it was found by');
            assert.deepStrictEqual(await accountData.eraseReleased(db), { erased: 0, still_held: 2 }, "nothing goes while it is held (his render and Dana's file)");
            assert.strictEqual(await statusOf(REMY_RENDER), 'ready');
            await model.releaseHold(remyHold.id, 'staff');
            assert.deepStrictEqual(await accountData.eraseReleased(db), { erased: 1, still_held: 1 }, 'his render goes once its hold is released');
            assert.deepStrictEqual([await statusOf(REMY_RENDER), await statusOf(OTHER_RENDER)], ['deleted', 'ready'], "his render, not user 71's");
            assert.deepStrictEqual([(await remyRec()).held, (await remyRec()).after_hold], [[], { objects: 1 }], 'and the record says so truly');

            // ── Ivy (Live's user 90) deleted her account while her file was held and had no Network id yet: it is listed
            // with Live's user id and its tenant. Meanwhile the file came to name user 90 of another app (another person):
            // it is not erased, and leaves the list ──
            const IVY = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2ED', IVY_FILE = 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2I1';
            await local.run(IVY_FILE, 'file', 90, null);
            const ivyHold = await model.placeHold({ object_id: IVY_FILE, kind: 'moderation', reason: 'report', created_by: 'staff' });
            const ivyDel = ev('network.account.deleted', { deletion_id: 'del_01J8Z3Q4R5S6T7V8W9X0Y1Z2G7', subject: IVY, requested_at: new Date().toISOString(), deleted_at: new Date().toISOString() });
            const ivyResolve = async (system, list) => new Map(list.map((id) => [id, id === '90' ? IVY : null]));
            assert.strictEqual(await accountData.apply(ivyDel, { send: async () => ({ ok: true, status: 200 }), resolve: ivyResolve }), 'erased');
            const ivyRec = async () => JSON.parse((await db.prepare('SELECT outcome FROM account_data_events WHERE id = ?').get(ivyDel.payload.deletion_id)).outcome);
            assert.deepStrictEqual((await ivyRec()).held, [{ id: IVY_FILE, app: 'live', user: '90' }], 'listed with the tenant its user id belongs to');
            await db.prepare("UPDATE media_objects SET owner_app = 'tools' WHERE id = ?").run(IVY_FILE);
            await model.releaseHold(ivyHold.id, 'staff');
            assert.deepStrictEqual(await accountData.eraseReleased(db), { erased: 0, still_held: 1 });
            assert.strictEqual(await statusOf(IVY_FILE), 'ready', "another app's user 90 is not Ivy");
            assert.deepStrictEqual((await ivyRec()).held, [], 'and it leaves the list');

            // ── A deletion recorded by the release before (counts only, no list) and Dana's held file: both are erased
            // once released, the old one by its subject and only as many as it kept ──
            await db.prepare("UPDATE media_holds SET released_at = ov_now() WHERE object_id = 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D3'").run();
            const PAST = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2EA';
            await db.prepare("INSERT INTO account_data_events (id, kind, subject, outcome, sent_at) VALUES ('del_01J8Z3Q4R5S6T7V8W9X0Y1Z2G5', 'deletion', ?, ?, ?)")
                .run(PAST, JSON.stringify({ erased: {}, retained: { held_media: 1 } }), new Date().toISOString());
            await obj.run('med_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1', 'file', PAST, null);
            assert.deepStrictEqual(await accountData.eraseReleased(db, { resolve: sweepResolve }), { erased: 2, still_held: 0 });
            assert.deepStrictEqual([await statusOf('med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D3'), await statusOf('med_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1')], ['deleted', 'deleted']);
            assert.strictEqual((await db.prepare("SELECT COUNT(*) AS n FROM media_timeline_markers WHERE object_id = 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D3'").get()).n, 0, 'its markers go with it once the hold is released');
            await obj.run('med_01J8Z3Q4R5S6T7V8W9X0Y1Z2P2', 'file', PAST, null);
            assert.deepStrictEqual(await accountData.eraseReleased(db, { resolve: sweepResolve }), { erased: 0, still_held: 0 }, 'the old record is done once its first sweep took up what it kept');

            // ── An old record whose kept item is a render under an app-local owner (Live's user 80, whom Network maps to
            // its subject): found the way the deletion found it, and erased once released. A failed lookup erases
            // nothing and leaves the record for the next sweep ──
            const PAST2 = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2EC', PAST2_RENDER = 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2R3';
            await db.prepare("INSERT INTO account_data_events (id, kind, subject, outcome, sent_at) VALUES ('del_01J8Z3Q4R5S6T7V8W9X0Y1Z2G8', 'deletion', ?, ?, ?)")
                .run(PAST2, JSON.stringify({ erased: {}, retained: { held_media: 1 } }), new Date().toISOString());
            await appOwned.run(PAST2_RENDER, 'app:live:user:80', 80, '{}');
            const down = async () => { throw new Error('Network resolve-batch 503: unavailable'); };
            assert.deepStrictEqual(await accountData.eraseReleased(db, { resolve: down }), { erased: 0, still_held: 0 });
            assert.strictEqual(await statusOf(PAST2_RENDER), 'ready', 'a failed lookup is not "none of theirs"');
            assert.deepStrictEqual(JSON.parse((await db.prepare("SELECT outcome FROM account_data_events WHERE id = 'del_01J8Z3Q4R5S6T7V8W9X0Y1Z2G8'").get()).outcome).after_hold, undefined);
            assert.deepStrictEqual(await accountData.eraseReleased(db, { resolve: sweepResolve }), { erased: 1, still_held: 0 });
            assert.deepStrictEqual([await statusOf(PAST2_RENDER), await statusOf(OTHER_RENDER)], ['deleted', 'ready'], "the old record's app-owned render goes, user 71's stays");

            // ── An old record (counts only) kept one held file; by the first sweep another object of that person also
            // exists (a finalize that committed after the deletion). The count must not be spent on that one: the held
            // file is still erased once its hold is released ──
            const PAST3 = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2EE', PAST3_HELD = 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2Q1', PAST3_LATE = 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2Q2';
            await db.prepare("INSERT INTO account_data_events (id, kind, subject, outcome, sent_at) VALUES ('del_01J8Z3Q4R5S6T7V8W9X0Y1Z2G9', 'deletion', ?, ?, ?)")
                .run(PAST3, JSON.stringify({ erased: {}, retained: { held_media: 1 } }), new Date().toISOString());
            await obj.run(PAST3_HELD, 'file', PAST3, null);
            const past3Hold = await model.placeHold({ object_id: PAST3_HELD, kind: 'dmca', reason: 'takedown notice', created_by: 'staff' });
            await obj.run(PAST3_LATE, 'file', PAST3, null);
            assert.deepStrictEqual(await accountData.eraseReleased(db, { resolve: sweepResolve }), { erased: 1, still_held: 1 });
            assert.deepStrictEqual([await statusOf(PAST3_HELD), await statusOf(PAST3_LATE)], ['ready', 'deleted'], 'the held file stays while held; the other one of hers goes');
            const past3Rec = JSON.parse((await db.prepare("SELECT outcome FROM account_data_events WHERE id = 'del_01J8Z3Q4R5S6T7V8W9X0Y1Z2G9'").get()).outcome);
            assert.deepStrictEqual(past3Rec.held, [{ id: PAST3_HELD }], 'the old record now lists what it still keeps');
            await model.releaseHold(past3Hold.id, 'staff');
            assert.deepStrictEqual(await accountData.eraseReleased(db, { resolve: sweepResolve }), { erased: 1, still_held: 0 });
            assert.strictEqual(await statusOf(PAST3_HELD), 'deleted', 'the file the old deletion kept goes once its hold is released');

            // ── Olga (Live's user 95) had her Network id on her held recording when she deleted her account; an operator
            // then rolls the owner-subject backfill back (owner_subject cleared, still Live's user 95). It is still hers ──
            const OLGA = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2EF', OLGA_FILE = 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2Q3';
            await local.run(OLGA_FILE, 'file', 95, null);
            await db.prepare('UPDATE media_objects SET owner_subject = ? WHERE id = ?').run(OLGA, OLGA_FILE);
            const olgaHold = await model.placeHold({ object_id: OLGA_FILE, kind: 'moderation', reason: 'report', created_by: 'staff' });
            const olgaDel = ev('network.account.deleted', { deletion_id: 'del_01J8Z3Q4R5S6T7V8W9X0Y1Z2GA', subject: OLGA, requested_at: new Date().toISOString(), deleted_at: new Date().toISOString() });
            const olgaResolve = async (system, list) => new Map(list.map((id) => [id, id === '95' ? OLGA : null]));
            assert.strictEqual(await accountData.apply(olgaDel, { send: async () => ({ ok: true, status: 200 }), resolve: olgaResolve }), 'erased');
            await require('../server/objects/owner-subject').rollbackChanges(db, [{ id: OLGA_FILE, owner_subject: OLGA, owner_app: 'live', owner_user_id: 95 }], { apply: true });
            assert.strictEqual((await db.prepare('SELECT owner_subject FROM media_objects WHERE id = ?').get(OLGA_FILE)).owner_subject, null);
            await model.releaseHold(olgaHold.id, 'staff');
            await accountData.eraseReleased(db, { resolve: olgaResolve });
            assert.strictEqual(await statusOf(OLGA_FILE), 'deleted', 'her file, still Live user 95\'s, goes after its hold');
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
        console.log('media account export and deletion: all checks passed');
    })().catch((e) => { console.error(e); process.exit(1); });
})().catch((err) => { console.error(err); process.exit(1); });
