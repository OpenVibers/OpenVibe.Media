'use strict';
// The B2 native API validates SHA-1 per file/part and preserves SHA-256 metadata. The stand-in answers with the hosts of
// Backblaze's own examples: the API on apiNNN.backblazeb2.com, an upload address on a pod, pod-NNN-NNNN-NN.backblaze.com
// (with made-up upload hosts this test stayed green while no recording could be moved, 12-27 to 12-28).
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { upload, PART } = require('../server/vod/b2-native-upload');

const json = (body, status = 200) => new Response(JSON.stringify(body), { status,
    headers: { 'content-type': 'application/json' } });
const digest = (algorithm, bytes) => crypto.createHash(algorithm).update(bytes).digest('hex');

function provider({ wrongPart = false, pod = 'https://pod-000-1005-03.backblaze.com', busy = 0, busyWith = 503 } = {}) {
    const state = { parts: [], cancelled: false, finished: false, addresses: 0, busy };
    const fetchImpl = async (raw, opts = {}) => {
        const url = new URL(raw);
        if (url.pathname.endsWith('/b2_authorize_account')) return json({ accountId: 'account', authorizationToken: 'auth',
            apiInfo: { storageApi: { apiUrl: 'https://api001.backblazeb2.com',
                allowed: { buckets: [{ id: 'bucket-id', name: 'bucket' }] } } } });
        const body = opts.body && typeof opts.body === 'string' ? JSON.parse(opts.body) : null;
        if (url.pathname.endsWith('/b2_get_upload_url')) { state.addresses++; return json({ uploadUrl: `${pod}/b2api/v4/b2_upload_file?cvt=c001_v0001005_t0027&bucket=4a48`, authorizationToken: 'upload' }); }
        if (url.pathname.endsWith('/b2_start_large_file')) {
            state.info = body.fileInfo;
            return json({ fileId: 'file-id' });
        }
        if (url.pathname.endsWith('/b2_get_upload_part_url')) { state.addresses++; return json({ uploadUrl: `${pod}/b2api/v4/b2_upload_part/4_ze73/0037`, authorizationToken: 'part' }); }
        if (/\/b2_upload_(file|part)(\/|$)/.test(url.pathname)) {
            const whole = url.pathname.endsWith('/b2_upload_file');
            const chunks = [];
            for await (const chunk of opts.body) chunks.push(chunk);
            const bytes = Buffer.concat(chunks);
            if (state.busy > 0) { state.busy--; if (busyWith === 'drop') throw new TypeError('fetch failed'); return json({ code: 'service_unavailable' }, busyWith); }
            assert.strictEqual(digest('sha1', bytes), opts.headers['X-Bz-Content-Sha1']);
            if (whole) return json({ contentSha1: digest('sha1', bytes), fileInfo: {
                sha256: opts.headers['X-Bz-Info-sha256'] }, contentLength: bytes.length, fileName: 'recording.webm' });
            state.parts.push(digest('sha1', bytes));
            return json({ contentSha1: wrongPart ? 'wrong' : digest('sha1', bytes), contentLength: bytes.length });
        }
        if (url.pathname.endsWith('/b2_cancel_large_file')) { state.cancelled = true; return json({}); }
        if (url.pathname.endsWith('/b2_finish_large_file')) {
            assert.deepStrictEqual(body.partSha1Array, state.parts);
            state.finished = true;
            return json({ fileInfo: state.info, contentLength: PART + 1, fileName: 'recording.webm' });
        }
        throw new Error(`unexpected B2 path ${url.pathname}`);
    };
    return { fetchImpl, state };
}

(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-b2-check-'));
    try {
        const filePath = path.join(root, 'recording.webm');
        fs.writeFileSync(filePath, 'validated recording');
        const p = provider();
        const args = { keyId: 'test-id', appKey: 'test-key', bucket: 'bucket', key: 'recording.webm', filePath,
            contentType: 'video/webm', fetchImpl: p.fetchImpl, waitMs: 1 };
        const sent = await upload(args);
        assert.strictEqual(sent.sha256, digest('sha256', Buffer.from('validated recording')));
        assert.strictEqual(sent.size, 19);
        // An address that is not Backblaze's gets no byte, and the message names the host.
        for (const pod of ['https://pod-000-1005-03.backblaze.com.example.org', 'https://notbackblaze.com', 'http://pod-000-1005-03.backblaze.com']) {
            await assert.rejects(upload({ ...args, fetchImpl: provider({ pod }).fetchImpl }), /Unexpected B2 upload address: https?:\/\/[a-z0-9.-]+$/, pod);
        }
        // A busy pod: a new address each time, the same bytes; five times busy is a failure; a refusal is one at once.
        for (const busyWith of [503, 429, 401, 'drop']) {
            const q = provider({ busy: 2, busyWith });
            assert.strictEqual((await upload({ ...args, fetchImpl: q.fetchImpl })).size, 19, String(busyWith));
            assert.strictEqual(q.state.addresses, 3, `${busyWith}: a new address for each try`);
        }
        const never = provider({ busy: 99 });
        await assert.rejects(upload({ ...args, fetchImpl: never.fetchImpl }), /B2 file upload returned HTTP 503/);
        assert.strictEqual(never.state.addresses, 5);
        const refused = provider({ busy: 99, busyWith: 400 });
        await assert.rejects(upload({ ...args, fetchImpl: refused.fetchImpl }), /HTTP 400/);
        assert.strictEqual(refused.state.addresses, 1);
        fs.truncateSync(filePath, PART + 1);
        const hiccup = provider({ busy: 1 });
        assert.strictEqual((await upload({ ...args, fetchImpl: hiccup.fetchImpl })).size, PART + 1, 'one busy answer does not throw a large upload away');
        assert.deepStrictEqual([hiccup.state.parts.length, hiccup.state.finished, hiccup.state.cancelled], [2, true, false]);
        const large = provider();
        const multi = await upload({ ...args, fetchImpl: large.fetchImpl });
        assert.strictEqual(multi.size, PART + 1);
        assert.strictEqual(large.state.parts.length, 2);
        assert.strictEqual(large.state.finished, true);
        const rejected = provider({ wrongPart: true });
        await assert.rejects(upload({ ...args, fetchImpl: rejected.fetchImpl }), /different part checksum/);
        assert.strictEqual(rejected.state.cancelled, true);
        assert.strictEqual(fs.statSync(filePath).size, PART + 1, 'rejected upload keeps its source');
        console.log('b2-native-upload-checksum: provider validates each part and failed uploads keep the source');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
})().catch((err) => { console.error(err); process.exitCode = 1; });
