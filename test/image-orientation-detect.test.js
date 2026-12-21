'use strict';
// The model-backed detector: a picture whose EXIF did not settle it is marked unknown, asked about at 256 px, and
// turned only above the owner's confidence; below it nothing changes and the receipt is still kept.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-detect-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    process.env.VOD_PATH = dir('vods'); process.env.FILES_PATH = dir('files'); process.env.OBJECTS_PATH = dir('objects');
    process.env.THUMBNAILS_PATH = dir('thumbnails'); process.env.MEDIA_PUBLIC_URL = 'https://media.test';
    process.env.MEDIA_SIGNING_SECRET = 'test-signing-secret'; process.env.MEDIA_OBJECT_MAX_MB = '1';

    const db = require('../server/db/database');
    const config = require('../server/config');
    const model = require('../server/objects/model');
    const { createDetector } = require('../server/images/ai-orientation');
    await db.initDb();
    await db.upsertApp({ app_id: 'media-hub', api_key: 'mh-key' });
    const SUBJECT = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
    const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

    let answer = { rotation: 90, confidence: 0.9 };
    let setting = { confidence: 0.8 };
    const fetchImpl = async (url) => {
        if (String(url).includes('/oauth/token')) {
            return new Response(JSON.stringify({ access_token: 'test-token', token_type: 'Bearer', expires_in: 3600 }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ method: 'vision', answered: true, ...answer, setting, model: 'see', receipt_id: 'rcpt_test', cost_usd: 0.0001 }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const detector = createDetector({ config: { ...config, ai: { internalUrl: 'http://ai.test', clientSecret: 's', clientId: 'media', audience: 'openvibe.ai', timeoutMs: 5000 }, orientation: { enabled: true } }, db, fetchImpl, log: { warn: () => {} } });

    async function picture() {
        const file = await sharp({ create: { width: 30, height: 20, channels: 3, background: '#3c3' } }).jpeg().toBuffer();
        const id = await model.createObject({ app_id: 'media-hub', namespace: 'media-hub', kind: 'file', owner_subject: SUBJECT, visibility: 'private', lifecycle_status: 'ready', mime_type: 'image/jpeg', size_bytes: file.length, content_hash: sha(file) });
        const key = path.join(config.objects.path, `${id}.jpg`);
        fs.writeFileSync(key, file);
        await model.updateObject(id, { canonical_provider: 'local', canonical_key: key });
        await model.upsertLocation(id, { provider: 'local', key, state: 'present', size_bytes: file.length, checksum: sha(file), verified: true });
        return { id, key, obj: await model.getObject(id) };
    }

    const currentKey = async (id) => (await model.listLocations(id)).find((l) => l.provider === 'local' && l.state === 'present').key;
    try {
        // Above the confidence: marked unknown first, then turned, with the model's answer and receipt kept.
        const a = await picture();
        const out = await detector.detect(a.obj);
        assert.strictEqual(out.status, 'turned', JSON.stringify(out));
        assert.strictEqual(out.rotation, 90);
        const md = model.parseJson((await model.getObject(a.id)).metadata, {});
        assert.strictEqual(md.orientation_status, 'orientation applied by model');
        assert.strictEqual(md.orientation_model_rotation, 90);
        assert.strictEqual(md.orientation_model_confidence, 0.9);
        assert.strictEqual(md.orientation_receipt, 'rcpt_test');
        assert.strictEqual(md.rotation, 90);
        const turned = await sharp(await currentKey(a.id)).metadata();
        assert.deepStrictEqual([turned.width, turned.height], [20, 30]);

        // Below the confidence: the answer is kept, the picture is not turned, and it stays unknown for another look.
        answer = { rotation: 180, confidence: 0.4 };
        const b = await picture();
        const low = await detector.detect(b.obj);
        assert.deepStrictEqual([low.status, low.turned, low.rotation], ['below_confidence', false, 180]);
        const lowMd = model.parseJson((await model.getObject(b.id)).metadata, {});
        assert.strictEqual(lowMd.orientation_status, 'orientation unknown');
        assert.strictEqual(lowMd.orientation_model_confidence, 0.4);
        const untouched = await sharp(await currentKey(b.id)).metadata();
        assert.deepStrictEqual([untouched.width, untouched.height], [30, 20]);

        // Malformed answers are rejected before coercion: null/empty/missing rotation and null confidence
        // must not become a genuine upright zero or a zero-confidence observation.
        for (const [label, bad] of [
            ['missing rotation', { confidence: 0.9 }],
            ['null rotation', { rotation: null, confidence: 0.9 }],
            ['empty rotation', { rotation: '', confidence: 0.9 }],
            ['non-numeric rotation', { rotation: 'not a turn', confidence: 0.9 }],
            ['45 degree rotation', { rotation: 45, confidence: 0.9 }],
            ['missing confidence', { rotation: 90 }],
            ['null confidence', { rotation: 90, confidence: null }],
            ['empty confidence', { rotation: 90, confidence: '' }],
            ['non-numeric confidence', { rotation: 90, confidence: 'very' }],
            ['out-of-range confidence', { rotation: 90, confidence: 1.5 }],
        ]) {
            answer = bad;
            const pic = await picture();
            const beforeKey = await currentKey(pic.id);
            const before = sha(fs.readFileSync(beforeKey));
            const out = await detector.detect(pic.obj);
            assert.deepStrictEqual([out.status, out.turned, out.rotation, out.confidence], ['unreadable', false, null, null], label);
            assert.strictEqual(sha(fs.readFileSync(await currentKey(pic.id))), before, `${label}: pixels untouched`);
            const md = model.parseJson((await model.getObject(pic.id)).metadata, {});
            assert.strictEqual(md.orientation_reason, 'model answer unusable', label);
            assert.strictEqual(md.orientation_status, 'orientation unknown', label);
            if (bad.rotation == null || bad.rotation === '' || typeof bad.rotation !== 'number') {
                assert.strictEqual(md.orientation_model_rotation, null, `${label}: malformed rotation is not zero`);
            }
            if (bad.confidence == null || bad.confidence === '' || typeof bad.confidence !== 'number') {
                assert.strictEqual(md.orientation_model_confidence, null, `${label}: malformed confidence is not zero`);
            }
        }

        // Genuine zero rotation, genuine zero/low confidence and supported aliases remain usable.
        answer = { rotation: 0, confidence: 0.9 };
        const upright = await picture();
        const uprightOut = await detector.detect(upright.obj);
        assert.deepStrictEqual([uprightOut.status, uprightOut.turned, uprightOut.rotation], ['upright', false, 0]);
        const uprightMd = model.parseJson((await model.getObject(upright.id)).metadata, {});
        assert.deepStrictEqual([uprightMd.orientation_status, uprightMd.orientation_model_rotation, uprightMd.orientation_model_confidence],
            ['orientation checked', 0, 0.9]);
        assert.deepStrictEqual(await sharp(await currentKey(upright.id)).metadata().then((m) => [m.width, m.height]), [30, 20]);

        answer = { rotation: 180, confidence: 0 };
        const zeroConf = await picture();
        const zeroConfOut = await detector.detect(zeroConf.obj);
        assert.deepStrictEqual([zeroConfOut.status, zeroConfOut.turned, zeroConfOut.confidence], ['below_confidence', false, 0]);
        const zeroConfMd = model.parseJson((await model.getObject(zeroConf.id)).metadata, {});
        assert.strictEqual(zeroConfMd.orientation_model_confidence, 0);
        assert.strictEqual(zeroConfMd.orientation_status, 'orientation unknown');

        // Zero confidence on an upright answer is below the threshold too: it never settles the picture as upright.
        answer = { rotation: 0, confidence: 0 };
        const zeroUpright = await picture();
        const zeroUprightOut = await detector.detect(zeroUpright.obj);
        assert.deepStrictEqual([zeroUprightOut.status, zeroUprightOut.turned, zeroUprightOut.rotation, zeroUprightOut.confidence],
            ['below_confidence', false, 0, 0]);
        const zeroUprightMd = model.parseJson((await model.getObject(zeroUpright.id)).metadata, {});
        assert.deepStrictEqual([zeroUprightMd.orientation_status, zeroUprightMd.orientation_model_confidence], ['orientation unknown', 0]);

        // Missing or malformed threshold settings reject the whole answer rather than passing an upright/a turn.
        for (const [label, badSetting] of [
            ['missing setting', undefined],
            ['missing threshold', {}],
            ['null threshold', { confidence: null }],
            ['malformed threshold', { confidence: 'not a confidence' }],
            ['out-of-range threshold', { confidence: 1.7 }],
        ]) {
            answer = label === 'missing setting' ? { rotation: 0, confidence: 0.99 } : { rotation: 180, confidence: 0.99 };
            setting = badSetting;
            const pic = await picture();
            const beforeKey = await currentKey(pic.id);
            const beforePixels = sha(fs.readFileSync(beforeKey));
            const out = await detector.detect(pic.obj);
            assert.deepStrictEqual([out.status, out.turned, out.rotation, out.confidence], ['unreadable', false, null, null], label);
            const md = model.parseJson((await model.getObject(pic.id)).metadata, {});
            assert.strictEqual(md.orientation_status, 'orientation unknown', label);
            assert.strictEqual(md.orientation_reason, 'model answer unusable', label);
            assert.strictEqual(sha(fs.readFileSync(await currentKey(pic.id))), beforePixels, `${label}: pixels untouched`);
        }
        setting = { confidence: 0.8 };

        for (const [label, alias, expectedRotation, expectedConfidence] of [
            ['degrees + high label', { degrees: 90, confidence: 'high' }, 90, 0.9],
            ['quarter_turns alias', { quarter_turns: 1, confidence: 0.9 }, 90, 0.9],
            ['unit string + numeric string', { rotation: '90 degrees', confidence: '0.9' }, 90, 0.9],
            ['null rotation falls back to degrees', { rotation: null, degrees: 90, confidence: 0.9 }, 90, 0.9],
        ]) {
            answer = alias;
            const pic = await picture();
            const out = await detector.detect(pic.obj);
            assert.deepStrictEqual([out.status, out.turned, out.rotation, out.confidence], ['turned', true, expectedRotation, expectedConfidence], label);
            const md = model.parseJson((await model.getObject(pic.id)).metadata, {});
            assert.deepStrictEqual([md.orientation_model_rotation, md.orientation_model_confidence], [expectedRotation, expectedConfidence], label);
            const turned = await sharp(await currentKey(pic.id)).metadata();
            assert.deepStrictEqual([turned.width, turned.height], [20, 30], label);
        }
        console.log('image orientation detector: 256 px ask, confidence gate, receipt kept; malformed rejected; zero/low/aliases preserved');
    } finally {
        await db.close().catch(() => {});
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
