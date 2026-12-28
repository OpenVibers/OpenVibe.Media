'use strict';
// The B2 native API validates SHA-1 per file/part and preserves SHA-256 metadata.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { upload, PART } = require('../server/vod/b2-native-upload');

const json = (body, status = 200) => new Response(JSON.stringify(body), { status,
    headers: { 'content-type': 'application/json' } });
const digest = (algorithm, bytes) => crypto.createHash(algorithm).update(bytes).digest('hex');

function provider({ wrongPart = false } = {}) {
    const state = { parts: [], cancelled: false, finished: false };
    const fetchImpl = async (raw, opts = {}) => {
        const url = new URL(raw);
        if (url.pathname.endsWith('/b2_authorize_account')) return json({ accountId: 'account', authorizationToken: 'auth',
            apiInfo: { storageApi: { apiUrl: 'https://api.backblazeb2.com',
                allowed: { buckets: [{ id: 'bucket-id', name: 'bucket' }] } } } });
        const body = opts.body && typeof opts.body === 'string' ? JSON.parse(opts.body) : null;
        if (url.pathname.endsWith('/b2_get_upload_url')) return json({ uploadUrl: 'https://upload.backblazeb2.com/file', authorizationToken: 'upload' });
        if (url.pathname.endsWith('/b2_start_large_file')) {
            state.info = body.fileInfo;
            return json({ fileId: 'file-id' });
        }
        if (url.pathname.endsWith('/b2_get_upload_part_url')) return json({ uploadUrl: 'https://upload.backblazeb2.com/part', authorizationToken: 'part' });
        if (url.pathname.endsWith('/file') || url.pathname.endsWith('/part')) {
            const chunks = [];
            for await (const chunk of opts.body) chunks.push(chunk);
            const bytes = Buffer.concat(chunks);
            assert.strictEqual(digest('sha1', bytes), opts.headers['X-Bz-Content-Sha1']);
            if (url.pathname.endsWith('/file')) return json({ contentSha1: digest('sha1', bytes), fileInfo: {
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
            contentType: 'video/webm', fetchImpl: p.fetchImpl };
        const sent = await upload(args);
        assert.strictEqual(sent.sha256, digest('sha256', Buffer.from('validated recording')));
        assert.strictEqual(sent.size, 19);
        fs.truncateSync(filePath, PART + 1);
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
