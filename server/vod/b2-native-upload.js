/** Backblaze's native uploader validates each SHA-1 before accepting bytes.
 * SHA-256 is recorded as file info so later HEADs can check the same copy without egress.
 * The S3 API does not promise a validated checksum for B2 multipart uploads. */
'use strict';

const fs = require('fs');
const crypto = require('crypto');

const PART = 64 * 1024 * 1024;
const AUTH_URL = 'https://api.backblazeb2.com/b2api/v4/b2_authorize_account';

// The API lives on *.backblazeb2.com; the address a file or part goes to is a storage pod, pod-NNN-NNNN-NN.backblaze.com
// (backblaze.com/apidocs/b2-get-upload-url). 12-27 to 12-28: only the first was let through, so no recording left this disk.
const API_HOST = /(^|\.)backblazeb2\.com$/, UPLOAD_HOST = /(^|\.)backblaze(b2)?\.com$/;
function safeUrl(raw, host = API_HOST) {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || !host.test(url.hostname)) throw new Error(`Unexpected B2 ${host === API_HOST ? 'API' : 'upload'} address: ${url.protocol}//${url.hostname}`);
    return url.toString();
}

const TRIES = 5;
const AGAIN = (status) => status === 401 || status === 408 || status === 429 || status >= 500;
const pause = (ms, signal) => new Promise((resolve, reject) => {
    const t = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
    const stop = () => { clearTimeout(t); reject(signal.reason || new Error('B2 upload aborted')); };
    if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true });
});
/**
 * Sends bytes to a pod. A busy pod answers 503 (or 401, 408, 429, or drops the connection): Backblaze asks for a NEW upload
 * address then, and the same bytes again. `where` asks for an address, `opts` makes the request (a stream is read once).
 */
async function send(fetchImpl, what, where, opts, signal, waitMs) {
    for (let n = 1; ; n++) {
        const dest = await where();
        const url = safeUrl(dest.uploadUrl, UPLOAD_HOST);
        let res = null, failed = null;
        try { res = await fetchImpl(url, opts(dest)); } catch (err) { failed = err; }
        if (signal?.aborted) throw signal.reason || new Error('B2 upload aborted');
        if (res && res.ok) return await res.json();
        if (n >= TRIES || (res && !AGAIN(res.status))) throw failed || new Error(`B2 ${what} upload returned HTTP ${res.status}`);
        await res?.body?.cancel?.().catch(() => {});
        await pause(waitMs * 2 ** (n - 1), signal);
    }
}

async function request(fetchImpl, url, token, body, signal) {
    const res = await fetchImpl(safeUrl(url), {
        method: 'POST', signal, redirect: 'error',
        headers: { Authorization: token, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`B2 API returned HTTP ${res.status}`);
    return await res.json();
}

async function hashes(filePath, size, signal) {
    const full = crypto.createHash('sha256');
    const parts = [];
    let part = crypto.createHash('sha1');
    let inPart = 0;
    let read = 0;
    for await (const chunk of fs.createReadStream(filePath)) {
        if (signal?.aborted) throw signal.reason || new Error('B2 upload aborted');
        full.update(chunk);
        let offset = 0;
        while (offset < chunk.length) {
            const n = Math.min(PART - inPart, chunk.length - offset);
            part.update(chunk.subarray(offset, offset + n));
            inPart += n;
            read += n;
            offset += n;
            if (inPart === PART) {
                parts.push(part.digest('hex'));
                part = crypto.createHash('sha1');
                inPart = 0;
            }
        }
    }
    if (inPart || !size) parts.push(part.digest('hex'));
    if (read !== size) throw new Error('B2 upload source changed during hashing');
    return { sha256: full.digest('hex'), parts };
}

async function sha256File(filePath) {
    const digest = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(filePath)) digest.update(chunk);
    return digest.digest('hex');
}

function sameSource(before, after) {
    return before.size === after.size && before.mtimeMs === after.mtimeMs && before.ino === after.ino;
}

function apiUrl(auth, action) {
    const base = auth?.apiInfo?.storageApi?.apiUrl;
    if (!base) throw new Error('B2 authorization omitted the API URL');
    return `${safeUrl(base).replace(/\/$/, '')}/b2api/v4/${action}`;
}

async function upload({ keyId, appKey, bucket, key, filePath, contentType, signal, fetchImpl = globalThis.fetch, waitMs = 1000 }) {
    if (!keyId || !appKey || !bucket) throw new Error('B2 upload is not configured');
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) throw new Error('B2 upload source is not a file');
    const checks = await hashes(filePath, stat.size, signal);
    if (!sameSource(stat, await fs.promises.stat(filePath))) throw new Error('B2 upload source changed after hashing');
    const basic = `Basic ${Buffer.from(`${keyId}:${appKey}`).toString('base64')}`;
    const authRes = await fetchImpl(AUTH_URL, { headers: { Authorization: basic }, signal, redirect: 'error' });
    if (!authRes.ok) throw new Error(`B2 authorization returned HTTP ${authRes.status}`);
    const auth = await authRes.json();
    const token = auth.authorizationToken;
    if (!token) throw new Error('B2 authorization omitted its token');
    const allowed = auth?.apiInfo?.storageApi?.allowed?.buckets || [];
    let bucketId = allowed.find((item) => item.name === bucket)?.id;
    if (!bucketId) {
        const listed = await request(fetchImpl, apiUrl(auth, 'b2_list_buckets'), token,
            { accountId: auth.accountId, bucketName: bucket }, signal);
        bucketId = listed.buckets?.find((item) => item.bucketName === bucket)?.bucketId;
    }
    if (!bucketId) throw new Error('B2 bucket is unavailable to this key');
    const info = { sha256: checks.sha256 };
    let result;
    if (stat.size <= PART) {
        result = await send(fetchImpl, 'file', () => request(fetchImpl, apiUrl(auth, 'b2_get_upload_url'), token, { bucketId }, signal), (dest) => ({
            method: 'POST', signal, redirect: 'error', duplex: 'half', body: fs.createReadStream(filePath),
            headers: {
                Authorization: dest.authorizationToken, 'X-Bz-File-Name': encodeURIComponent(key),
                'X-Bz-Content-Sha1': checks.parts[0], 'X-Bz-Info-sha256': checks.sha256,
                'Content-Type': contentType, 'Content-Length': String(stat.size),
            },
        }), signal, waitMs);
        if (result.contentSha1 !== checks.parts[0]) throw new Error('B2 returned a different file SHA-1');
    } else {
        const started = await request(fetchImpl, apiUrl(auth, 'b2_start_large_file'), token,
            { bucketId, fileName: key, contentType, fileInfo: info }, signal);
        if (!started.fileId) throw new Error('B2 did not start the large upload');
        try {
            for (let i = 0; i < checks.parts.length; i++) {
                const start = i * PART;
                const end = Math.min(stat.size, start + PART) - 1;
                const uploaded = await send(fetchImpl, 'part', () => request(fetchImpl, apiUrl(auth, 'b2_get_upload_part_url'), token,
                    { fileId: started.fileId }, signal), (dest) => ({
                    method: 'POST', signal, redirect: 'error', duplex: 'half', body: fs.createReadStream(filePath, { start, end }),
                    headers: {
                        Authorization: dest.authorizationToken, 'X-Bz-Part-Number': String(i + 1),
                        'X-Bz-Content-Sha1': checks.parts[i], 'Content-Length': String(end - start + 1),
                    },
                }), signal, waitMs);
                if (uploaded.contentSha1 !== checks.parts[i] || Number(uploaded.contentLength) !== end - start + 1) {
                    throw new Error('B2 returned a different part checksum or size');
                }
            }
            result = await request(fetchImpl, apiUrl(auth, 'b2_finish_large_file'), token,
                { fileId: started.fileId, partSha1Array: checks.parts }, signal);
        } catch (err) {
            await request(fetchImpl, apiUrl(auth, 'b2_cancel_large_file'), token,
                { fileId: started.fileId }, undefined).catch(() => {});
            throw err;
        }
    }
    if (!sameSource(stat, await fs.promises.stat(filePath))) throw new Error('B2 upload source changed while sending');
    if (result.fileInfo?.sha256 !== checks.sha256 || Number(result.contentLength) !== stat.size || result.fileName !== key) {
        throw new Error('B2 returned different file metadata or size');
    }
    return { size: stat.size, sha256: checks.sha256 };
}

module.exports = { upload, sha256File, PART };
