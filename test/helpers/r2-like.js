'use strict';
// What the tests' fake S3 servers need to answer like R2 (developers.cloudflare.com/r2/objects/upload-objects, ETags):
// a PUT's ETag is the MD5 of its bytes, a multipart object's the MD5 of its parts' binary MD5s and "-<parts>", and
// the multipart calls themselves (the copy to R2 probes with a two-part upload before it reads a B2 byte).
const crypto = require('crypto');

const md5 = (buf) => crypto.createHash('md5').update(buf).digest('hex');
const composites = new WeakMap();      // a completed multipart body → its composite ETag
const uploads = new Map();             // uploadId → Map(partNumber → Buffer)

/** The quoted ETag R2 shows for these bytes. */
function etag(body) { return `"${composites.get(body) || md5(body)}"`; }

/**
 * Answer a multipart call (POST ?uploads, PUT ?partNumber&uploadId, POST ?uploadId, DELETE ?uploadId) and return
 * true, or return false for any other request. `body` is the request's decoded bytes; `put(key, bytes)` stores a
 * completed object the way the fake keeps its PUTs.
 */
function multipart(req, res, { url, bucket, key, body }, put) {
    const uploadId = url.searchParams.get('uploadId');
    if (req.method === 'POST' && url.searchParams.has('uploads')) {
        const id = crypto.randomBytes(6).toString('hex');
        uploads.set(id, new Map());
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end(`<InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${key}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
        return true;
    }
    if (!uploadId || !uploads.has(uploadId)) return false;
    const parts = uploads.get(uploadId);
    if (req.method === 'PUT') {
        parts.set(Number(url.searchParams.get('partNumber')), body);
        res.writeHead(200, { ETag: `"${md5(body)}"` });
        res.end();
    } else if (req.method === 'POST') {
        const numbers = [...body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((m) => Number(m[1]));
        const whole = Buffer.concat(numbers.map((n) => parts.get(n)));
        const sum = crypto.createHash('md5');
        for (const n of numbers) sum.update(Buffer.from(md5(parts.get(n)), 'hex'));
        composites.set(whole, `${sum.digest('hex')}-${numbers.length}`);
        uploads.delete(uploadId);
        put(key, whole);
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end(`<CompleteMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${key}</Key><ETag>${etag(whole)}</ETag></CompleteMultipartUploadResult>`);
    } else if (req.method === 'DELETE') {
        uploads.delete(uploadId);
        res.writeHead(204);
        res.end();
    } else return false;
    return true;
}

module.exports = { etag, multipart };
