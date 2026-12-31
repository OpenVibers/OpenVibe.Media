'use strict';
/**
 * How an R2 copy proves its bytes (pure; vod-storage, reconcile and verify-job read the same rules).
 *
 * Cloudflare's R2 S3 API (developers.cloudflare.com/r2/api/s3/api, read 2026-12-30): SHA-256 is a COMPOSITE-only
 * checksum, FULL_OBJECT only for CRC-64/NVME, and UploadPart lists Content-MD5 as its only checksum header. Since
 * #935 every multipart copy to R2 sent x-amz-checksum-sha256 on each UploadPart and R2 answered 501 "Header
 * 'x-amz-checksum-sha256' with value '…' not implemented". So no SHA-256 is asked of R2 any more. The proof is R2's
 * ETag, which R2 documents as the MD5 of a single PUT and, for a multipart upload, the MD5 of the parts' binary MD5s
 * followed by "-<parts>". We compute those MD5s ourselves over the very bytes we send (beside their whole-file
 * SHA-256, which binds them to B2's copy), check every part's ETag and the object's, and record the receipt as
 * "md5:<hex>" (one PUT) or "md5:<hex>-<parts>" (composite). Receipts recorded before (an R2 SHA-256, plain base64)
 * keep being read as they were.
 */
const crypto = require('crypto');

const MD5_PREFIX = 'md5:';
const isMd5Receipt = (receipt) => typeof receipt === 'string' && receipt.startsWith(MD5_PREFIX);
const etagHex = (etag) => (etag ? String(etag).replace(/^W\//, '').replace(/"/g, '').trim().toLowerCase() : null);

/** Which proof a recorded R2 receipt is: md5 (one PUT's ETag), md5-composite (parts' MD5s), sha256, sha256-composite. */
function proofKind(receipt) {
    if (!receipt) return null;
    const composite = /-\d+$/.test(receipt);
    return `${isMd5Receipt(receipt) ? 'md5' : 'sha256'}${composite ? '-composite' : ''}`;
}

/**
 * The receipt this HEAD shows, read the way the recorded one was written: an md5 receipt compares with the ETag,
 * any other (or none recorded) with the stored SHA-256. null: the HEAD carries nothing to compare.
 */
function seenReceipt(head, recorded) {
    if (!head) return null;
    if (isMd5Receipt(recorded)) { const hex = etagHex(head.etag); return hex ? MD5_PREFIX + hex : null; }
    return head.checksumSha256 || null;
}

/** The proof of an upload did not hold (storeRefusal reads it as R2 refusing the copy, not as a transport error). */
const proofError = (message, extra = {}) => Object.assign(new Error(message), { code: 'media.r2_proof', ...extra });

/**
 * The md5 receipt the upload must produce: partMd5s are our MD5s (hex) of each part's bytes as sent, uploadedParts
 * what R2 answered per part (lib-storage's uploadedParts, sorted; empty for a single PUT). A part whose ETag is not
 * our MD5 of it was not stored as sent: that throws a proof error, named the same for every part and recording (the
 * part is in err.part) so three of them in a row stop a promotion round like any other refusal.
 */
function expectedMd5Receipt(partMd5s, uploadedParts = []) {
    if (!uploadedParts.length) return partMd5s.length === 1 ? MD5_PREFIX + partMd5s[0] : null;
    if (uploadedParts.length !== partMd5s.length) throw proofError('R2 stored another number of parts than were sent', { stored: uploadedParts.length, sent: partMd5s.length });
    uploadedParts.forEach((part, i) => {
        if (etagHex(part.ETag) !== partMd5s[i]) throw proofError('R2 part ETag is not the MD5 of the bytes sent', { part: i + 1 });
    });
    const composite = crypto.createHash('md5');
    for (const hex of partMd5s) composite.update(Buffer.from(hex, 'hex'));
    return `${MD5_PREFIX}${composite.digest('hex')}-${partMd5s.length}`;
}

/**
 * A store's answer that refuses the upload's shape itself (not one recording): R2's 501 NotImplemented for a header
 * it does not take, or a probe whose proof did not hold. The same refusal for every recording, so it is named
 * without the header's value in it ('…'): three in a row stop a promotion round.
 */
function storeRefusal(err) {
    if (!err) return null;
    const status = err.$metadata?.httpStatusCode;
    if (status !== 501 && err.name !== 'NotImplemented' && err.Code !== 'NotImplemented' && err.code !== 'media.r2_proof') return null;
    return String(err.message || err.name || 'refused').replace(/(with value )'[^']*'/gi, "$1'…'").slice(0, 200);
}

module.exports = { MD5_PREFIX, isMd5Receipt, etagHex, proofKind, seenReceipt, expectedMd5Receipt, proofError, storeRefusal };
