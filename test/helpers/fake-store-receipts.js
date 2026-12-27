'use strict';
// What a real B2 or R2 answers about the bytes it holds, for the tests' local fake S3 servers (vod-storage.js
// uploadFile and copyBetweenProviders check it before a copy counts):
//   - R2 validates the SHA-256 of a PUT that asks for one and shows it on a HEAD (x-amz-checksum-sha256);
//   - a B2 upload goes through B2's native API (server/vod/b2-native-upload.js), whose SHA-256 file info a HEAD of
//     the S3 API shows as x-amz-meta-sha256. fakeB2Native keeps that upload on this machine: no test may call
//     api.backblazeb2.com.
// A receipt belongs to the very Buffer stored: bytes put there any other way (a fixture, a copy made before receipts
// were recorded) have none.
const crypto = require('crypto');
const fs = require('fs');

const receipts = new WeakMap();

/** The bytes of a fake PUT: an aws-chunked body (what the SDK sends with a checksum trailer) without its framing. */
function putBody(req, chunks) {
    const buf = Buffer.concat(chunks);
    const h = req.headers || {};
    if (!h['x-amz-decoded-content-length'] && !/aws-chunked/.test(h['content-encoding'] || '')) return buf;
    const out = [];
    let i = 0;
    for (;;) {
        const nl = buf.indexOf('\r\n', i);
        const size = parseInt(buf.subarray(i, nl).toString().split(';')[0], 16);
        if (!size) break;
        out.push(buf.subarray(nl + 2, nl + 2 + size));
        i = nl + 2 + size + 2;
    }
    return Buffer.concat(out);
}

/** A fake PUT stored `body`: when the request asked for a SHA-256 (header or trailer), the store validated it. */
function notePut(req, body) {
    const h = req.headers || {};
    const asked = /sha256/i.test(String(h['x-amz-sdk-checksum-algorithm'] || '')) || /sha256/i.test(String(h['x-amz-trailer'] || ''))
        || !!h['x-amz-checksum-sha256'];
    if (asked) receipts.set(body, { 'x-amz-checksum-sha256': crypto.createHash('sha256').update(body).digest('base64') });
    return body;
}

/** The receipt headers a HEAD of `body` answers with ({} for bytes stored without one). */
function headers(body) {
    return (body && typeof body === 'object' && receipts.get(body)) || {};
}

/** B2's native uploader against the fake bucket: `put(key, body)` stores the bytes (it may throw, as a refused upload
 *  does); a HEAD of them then shows their SHA-256 file info, as B2 does. */
function fakeB2Native(put) {
    const native = require('../../server/vod/b2-native-upload');
    native.upload = async ({ key, filePath }) => {
        const body = await fs.promises.readFile(filePath);
        const sha256 = crypto.createHash('sha256').update(body).digest('hex');
        await put(key, body);
        receipts.set(body, { 'x-amz-meta-sha256': sha256 });
        return { size: body.length, sha256 };
    };
    return native;
}

/** A fixture copy as the current code leaves it in `provider` ('b2' or 'r2'): its own Buffer of `bytes`, with the
 *  receipt that provider's upload left (B2's SHA-256 file info, R2's validated SHA-256). */
function stored(provider, bytes) {
    const body = Buffer.from(bytes);
    const digest = crypto.createHash('sha256').update(body).digest();
    if (provider === 'b2') receipts.set(body, { 'x-amz-meta-sha256': digest.toString('hex') });
    else if (provider === 'r2') receipts.set(body, { 'x-amz-checksum-sha256': digest.toString('base64') });
    else throw new Error(`no receipt for provider ${provider}`);
    return body;
}

module.exports = { putBody, notePut, headers, fakeB2Native, stored };
