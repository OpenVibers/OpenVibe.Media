'use strict';
// Two copies to R2 at once (an admin's POST /tiers/move beside the tiering sweep, or the VOD sweep beside the native
// objects' one) share the probe that asks R2 before a B2 byte is read (vod-storage probeR2Upload). Each used to send
// its own two-part probe to the same key: one checked and removed it while the other was still to HEAD it, so that
// copy failed ("R2 copy size did not match the uploaded bytes", at the probe) though R2 took everything. Now the
// copies wait on one probe: one probe upload, both copies go.
// A probe pass holds an hour. R2 refusing a copy within that hour used to leave the pass standing, so every copy in
// it read the recording from B2 (each read counts against B2's daily allowance) before R2 refused it again. Now a
// refused copy voids the pass: the next copy asks R2 first and reads no B2 byte. So does a copy whose proof fails after
// R2 took it (an ETag that is not the bytes' MD5), from B2 or from a local file.
// The fake R2 answers with R2's MD5 ETags; a probe completed while another probe upload is open waits for it, and the
// second HEAD of the probe key waits until the first probe was removed (the order a slow store gives).
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-r2-probe-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    const PROBE = '_ov-probe/r2-upload-shape';
    const md5 = (b) => crypto.createHash('md5').update(b).digest('hex');
    const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
    const bodies = { 'vods/a.mp4': crypto.randomBytes(4096), 'vods/b.mp4': crypto.randomBytes(5000),
        'vods/c.mp4': crypto.randomBytes(6000), 'vods/d.mp4': crypto.randomBytes(7000),
        'vods/e.mp4': crypto.randomBytes(3000), 'vods/f.mp4': crypto.randomBytes(3100), 'vods/g.mp4': crypto.randomBytes(3200),
        'vods/h.mp4': crypto.randomBytes(3300), 'vods/i.mp4': crypto.randomBytes(3400), 'vods/j.mp4': crypto.randomBytes(3500) };
    const b2Read = {};                                     // key → bytes B2 sent for it
    let refuse = null;                                     // a header R2 answers 501 NotImplemented to
    let wrongEtag = false;                                 // R2's HEADs name an ETag that is not the bytes' MD5
    let headFault = null;                                  // 'short' | 'missing': R2's HEAD of a copy (never of the probe) shows one byte fewer, or no object

    const r2 = new Map();                                  // key → { size, etag }
    const uploads = new Map();                             // uploadId → { key, parts: Map(n → Buffer) }
    const seen = { probeCreates: 0, probeHeads: 0, probeDeletes: 0 };
    const heldCompletes = [];                              // probe completes waiting for the other open probe upload
    const heldHeads = [];                                  // the second probe HEAD, until the first probe was removed
    const openProbes = () => [...uploads.values()].filter((u) => u.key === PROBE).length;

    const s3 = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        const [, bucket, ...rest] = decodeURIComponent(u.pathname).split('/');
        const key = rest.join('/');
        const raw = [];
        req.on('data', (c) => raw.push(c));
        req.on('end', () => {
            const body = Buffer.concat(raw);
            if (!key) { res.writeHead(200); return res.end(); }
            if (bucket === 'b2-bucket') {
                const bytes = bodies[key];
                if (!bytes) { res.writeHead(404); return res.end(); }
                res.writeHead(200, { 'Content-Length': bytes.length, ETag: `"${md5(bytes)}"`, 'Content-Type': 'video/mp4', 'x-amz-meta-sha256': sha(bytes) });
                if (req.method !== 'HEAD') b2Read[key] = (b2Read[key] || 0) + bytes.length;
                return res.end(req.method === 'HEAD' ? undefined : bytes);
            }
            if (refuse && (req.headers[refuse] || String(req.headers['x-amz-trailer'] || '').includes(refuse))) {
                res.writeHead(501, { 'Content-Type': 'application/xml' });
                return res.end(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>NotImplemented</Code><Message>Header '${refuse}' with value '${req.headers[refuse] || 'trailer'}' not implemented</Message></Error>`);
            }
            const uploadId = u.searchParams.get('uploadId');
            const answerHead = () => {
                const obj = r2.get(key);
                if (!obj || (headFault === 'missing' && key !== PROBE)) { res.writeHead(404); return res.end(); }
                res.writeHead(200, { 'Content-Length': obj.size - (headFault === 'short' && key !== PROBE ? 1 : 0), ETag: `"${wrongEtag ? '0'.repeat(32) : obj.etag}"`, 'Content-Type': 'application/octet-stream' });
                res.end();
            };
            if (req.method === 'HEAD') {
                if (key === PROBE && ++seen.probeHeads === 2 && !seen.probeDeletes) return heldHeads.push(answerHead);
                return answerHead();
            }
            if (req.method === 'DELETE') {
                if (uploadId) uploads.delete(uploadId);
                else { r2.delete(key); if (key === PROBE) { seen.probeDeletes++; heldHeads.splice(0).forEach((f) => f()); } }
                res.writeHead(204); return res.end();
            }
            if (req.method === 'POST' && u.searchParams.has('uploads')) {
                if (key === PROBE) seen.probeCreates++;
                const id = crypto.randomBytes(8).toString('hex');
                uploads.set(id, { key, parts: new Map() });
                res.writeHead(200, { 'Content-Type': 'application/xml' });
                return res.end(`<InitiateMultipartUploadResult><Bucket>r2-bucket</Bucket><Key>${key}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
            }
            if (req.method === 'PUT' && uploadId) {
                uploads.get(uploadId).parts.set(Number(u.searchParams.get('partNumber')), body);
                res.writeHead(200, { ETag: `"${md5(body)}"` });
                return res.end();
            }
            if (req.method === 'POST' && uploadId) {
                const up = uploads.get(uploadId);
                const complete = () => {
                    const numbers = [...body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((m) => Number(m[1]));
                    const sum = crypto.createHash('md5');
                    for (const p of numbers) sum.update(Buffer.from(md5(up.parts.get(p)), 'hex'));
                    const etag = `${sum.digest('hex')}-${numbers.length}`;
                    r2.set(up.key, { size: numbers.reduce((s, p) => s + up.parts.get(p).length, 0), etag });
                    res.writeHead(200, { 'Content-Type': 'application/xml' });
                    res.end(`<CompleteMultipartUploadResult><Bucket>r2-bucket</Bucket><Key>${up.key}</Key><ETag>"${etag}"</ETag></CompleteMultipartUploadResult>`);
                };
                uploads.delete(uploadId);
                if (up.key === PROBE && openProbes()) return heldCompletes.push(complete);
                complete();
                return heldCompletes.splice(0).forEach((f) => f());
            }
            if (req.method === 'PUT') { r2.set(key, { size: body.length, etag: md5(body) }); res.writeHead(200, { ETag: `"${md5(body)}"` }); return res.end(); }
            res.writeHead(405); res.end();
        });
    });
    await new Promise((r) => s3.listen(0, '127.0.0.1', r));
    const endpoint = `http://127.0.0.1:${s3.address().port}`;
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'), ASSETS_PATH: dir('assets'),
        MEDIA_DATA_DIR: dir('data'),
        MEDIA_B2_ENDPOINT: endpoint, MEDIA_B2_BUCKET: 'b2-bucket', MEDIA_B2_KEY_ID: 'k', MEDIA_B2_APP_KEY: 's', MEDIA_B2_REGION: 'us-west-004',
        MEDIA_R2_ENDPOINT: endpoint, MEDIA_R2_BUCKET: 'r2-bucket', MEDIA_R2_ACCESS_KEY_ID: 'k', MEDIA_R2_SECRET_ACCESS_KEY: 's',
    });
    const storage = require('../server/vod/vod-storage');
    await storage.tierConfig.init(storage.DEFAULTS);

    const settled = await Promise.allSettled([storage.copyBetweenProviders('b2', 'r2', 'vods/a.mp4'),
        storage.copyBetweenProviders('b2', 'r2', 'vods/b.mp4')]);
    const why = settled.map((s) => s.status === 'rejected' ? s.reason.message : 'ok').join('; ');
    assert.deepStrictEqual(settled.map((s) => s.status), ['fulfilled', 'fulfilled'], `both copies go: ${why}`);
    assert.strictEqual(seen.probeCreates, 1, 'two copies at once send one probe');
    for (const key of ['vods/a.mp4', 'vods/b.mp4']) {
        const bytes = bodies[key];
        assert.strictEqual(r2.get(key)?.etag, md5(bytes), `${key} is in R2`);
        const sent = settled[key === 'vods/a.mp4' ? 0 : 1].value;
        assert.deepStrictEqual([sent.size, sent.sha256, sent.providerChecksum], [bytes.length, sha(bytes), `md5:${md5(bytes)}`]);
    }
    assert.ok(!r2.has(PROBE), 'the probe object is removed');
    console.log('ok two copies at once share one probe, and both go');

    // Within the hour the pass holds, R2 starts refusing what the copies send.
    refuse = 'x-amz-checksum-crc32';
    const refusedCopy = await storage.copyBetweenProviders('b2', 'r2', 'vods/c.mp4').then(() => null, (err) => err);
    assert.ok(refusedCopy, 'R2 refused the copy');
    assert.strictEqual(refusedCopy.$metadata?.httpStatusCode, 501, refusedCopy.message);
    assert.strictEqual(b2Read['vods/c.mp4'], bodies['vods/c.mp4'].length, 'the copy under the standing pass read the recording once');
    const next = await storage.copyBetweenProviders('b2', 'r2', 'vods/d.mp4').then(() => null, (err) => err);
    assert.ok(next, 'R2 refused the next copy too');
    assert.strictEqual(next.r2Probe, true, `the next copy asks R2 first: ${next.message}`);
    assert.strictEqual(b2Read['vods/d.mp4'] || 0, 0, 'and reads no B2 byte');
    console.log('ok a refused copy voids the probe pass: the next refused copy reads no B2 byte');

    // R2 takes the upload, but its proof fails after it (the HEAD's ETag is not the MD5 of the bytes sent): that is R2
    // refusing the copy too (classified refused by the promotion), so it voids the pass like a 501 during the upload.
    // Each path that copies to R2 is asked: the copy from B2 and the upload of a local file.
    const fromB2 = () => (key) => storage.copyBetweenProviders('b2', 'r2', key);
    const localFile = path.join(process.env.VOD_PATH, 'h.mp4');
    fs.writeFileSync(localFile, bodies['vods/h.mp4']);
    const local = () => (key) => storage.uploadFile('r2', key, localFile, 'video/mp4');
    const cases = [
        { name: 'a copy from B2 whose proof fails after the upload', copy: fromB2(), key: 'vods/e.mp4', next: 'vods/f.mp4', fail: () => { wrongEtag = true; } },
        { name: 'an upload of a local file whose proof fails after it', copy: local(), key: 'vods/h.mp4', next: 'vods/g.mp4', fail: () => { wrongEtag = true; } },
        { name: 'a copy from B2 that R2 shows one byte short', copy: fromB2(), key: 'vods/e.mp4', next: 'vods/f.mp4', fail: () => { headFault = 'short'; }, heals: true },
        { name: 'a copy from B2 that R2 shows no object for', copy: fromB2(), key: 'vods/e.mp4', next: 'vods/f.mp4', fail: () => { headFault = 'missing'; }, heals: true },
        { name: 'an upload of a local file that R2 shows one byte short', copy: local(), key: 'vods/h.mp4', next: 'vods/g.mp4', fail: () => { headFault = 'short'; }, heals: true },
        { name: 'an upload of a local file that R2 shows no object for', copy: local(), key: 'vods/h.mp4', next: 'vods/g.mp4', fail: () => { headFault = 'missing'; }, heals: true },
        { name: 'an upload of a local file that R2 answers 501', copy: local(), key: 'vods/h.mp4', next: 'vods/i.mp4', fail: () => { refuse = 'x-amz-checksum-crc32'; } },
    ];
    let warm = 'vods/a.mp4';
    let standing = false;                                  // the last case ended with a copy that went: its pass stands
    for (const c of cases) {
        refuse = null; wrongEtag = false; headFault = null;
        const creates = seen.probeCreates;
        await storage.copyBetweenProviders('b2', 'r2', warm);           // a passing probe (the pass was void), then a copy
        assert.strictEqual(seen.probeCreates, creates + (standing ? 0 : 1), `${c.name}: a pass stands before it`);
        standing = false;
        warm = warm === 'vods/a.mp4' ? 'vods/b.mp4' : 'vods/a.mp4';
        c.fail();
        const failedCopy = await c.copy(c.key).then(() => null, (err) => err);
        assert.ok(failedCopy, `${c.name}: R2 refused it`);
        assert.ok(require('../server/vod/r2-proof').storeRefusal(failedCopy), `${c.name}: a refusal, not a transport error: ${failedCopy.message}`);
        assert.ok(!failedCopy.r2Probe, `${c.name}: under the standing pass, no probe asked`);
        if (c.heals) {
            // The fault leaves R2 with the copy; the probe is not the one that failed, so only its pass says whether it asks again.
            headFault = null;
            const probes = seen.probeCreates;
            const healed = await storage.copyBetweenProviders('b2', 'r2', c.next).then(() => null, (err) => err);
            assert.strictEqual(healed, null, `${c.name}: the next copy goes: ${healed?.message}`);
            assert.strictEqual(seen.probeCreates, probes + 1, `${c.name}: the next copy asked R2 first`);
            console.log(`ok ${c.name} voids the probe pass: the next copy asks R2 first`);
            standing = true;
            continue;
        }
        const after = await storage.copyBetweenProviders('b2', 'r2', c.next).then(() => null, (err) => err);
        assert.ok(after, `${c.name}: the next copy is refused`);
        assert.strictEqual(after.r2Probe, true, `${c.name}: the next copy asks R2 first: ${after.message}`);
        assert.strictEqual(b2Read[c.next] || 0, 0, `${c.name}: and reads no B2 byte`);
        console.log(`ok ${c.name} voids the probe pass: the next copy reads no B2 byte`);
    }

    s3.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('r2-probe-shared: copies at once share one probe; a refused copy voids its pass');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
