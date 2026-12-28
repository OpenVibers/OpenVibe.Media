/**
 * OpenVibe.Media — signed object URLs and upload tokens
 *
 * HMAC-SHA256 over (purpose, object id, expiry) with MEDIA_SIGNING_SECRET.
 * Purposes are separate so a download signature can never be replayed as an
 * upload token or the other way round.
 *
 * Upload tokens (presigned PUT URLs) are scoped to the tenant, the object and its size:
 * "v2.<exp>.<size>.<mac>" over (put2, tenant, object id, size, exp); size 0 = "up to the
 * single-part limit" (the object was created without a declared size). Tokens of the earlier
 * form "<exp>.<mac>" (object only) are still accepted until they expire. Multipart sessions
 * get one token for all their parts: "mp1.<exp>.<mac>" over (mpart, tenant, object id,
 * upload id, total size, exp). Without the env secret a random
 * per-process secret is used (and a warning logged): links then stop working
 * at the next restart, which is safe but not what production wants.
 */
'use strict';

const crypto = require('crypto');
const config = require('../config');

let _ephemeral = null;
function secret() {
    if (config.objects.signingSecret) return config.objects.signingSecret;
    if (!_ephemeral) {
        _ephemeral = crypto.randomBytes(32).toString('hex');
        console.warn('[Objects] MEDIA_SIGNING_SECRET is not set — signed URLs and upload tokens die with this process');
    }
    return _ephemeral;
}

function mac(purpose, objectId, exp) {
    return crypto.createHmac('sha256', secret()).update(`${purpose}\n${objectId}\n${exp}`).digest('base64url');
}

function safeEqual(a, b) {
    const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
    return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

function nowS() { return Math.floor(Date.now() / 1000); }

const PLAYLIST_MAX_S = 12 * 3600;

/** Short-lived GET URL for /o/:id. ttl is clamped to [30 s, 1 h]. */
function signedDownloadUrl(objectId, ttlS = config.objects.signedUrlTtlS) {
    const exp = nowS() + Math.min(3600, Math.max(30, Number(ttlS) || config.objects.signedUrlTtlS));
    return {
        url: `${config.publicUrl}/o/${encodeURIComponent(objectId)}?exp=${exp}&sig=${mac('get', objectId, exp)}`,
        expires_at: new Date(exp * 1000).toISOString(),
    };
}

function verifyDownload(objectId, exp, sig) {
    const e = Number(exp);
    if (!Number.isInteger(e) || e < nowS()) return false;
    return safeEqual(sig, mac('get', objectId, e));
}

/**
 * A sound's render handed to a listener by GET /s/:snd/audio (sounds/routes.js), not to its maker. Its own purpose
 * ('hear'), so /o/:id knows who holds the link: it serves the render only while a listener may still hear the sound
 * (not private, every source not private), not while only its maker may. A 'get' signature is the maker's. The link
 * names the sound it was handed out for (`snd`, signed with the object): one render answers every sound of its maker
 * with the same edit (the render cache), so the render's own first sound is not the one a listener asked to hear.
 */
function signedHearUrl(objectId, soundId, ttlS = 300) {
    const exp = nowS() + Math.min(3600, Math.max(30, Number(ttlS) || 300));
    return {
        url: `${config.publicUrl}/o/${encodeURIComponent(objectId)}?snd=${encodeURIComponent(soundId)}&exp=${exp}&sig=${mac('hear', `${objectId}\n${soundId}`, exp)}`,
        expires_at: new Date(exp * 1000).toISOString(),
    };
}

function verifyHear(objectId, soundId, exp, sig) {
    const e = Number(exp);
    if (!soundId || !Number.isInteger(e) || e < nowS()) return false;
    return safeEqual(sig, mac('hear', `${objectId}\n${soundId}`, e));
}

/**
 * A 60-second operator evidence view of a hidden/quarantined object. Its own purpose ('operator') so a
 * normal download signature never opens a quarantine and this one expires quickly; the route that mints it
 * logs who asked. Only the public object route accepts it.
 */
function signedOperatorUrl(objectId, ttlS = 60) {
    const exp = nowS() + Math.min(300, Math.max(30, Number(ttlS) || 60));
    return {
        url: `${config.publicUrl}/o/${encodeURIComponent(objectId)}?exp=${exp}&sig=${mac('operator', objectId, exp)}`,
        expires_at: new Date(exp * 1000).toISOString(),
    };
}

function verifyOperator(objectId, exp, sig) {
    const e = Number(exp);
    if (!Number.isInteger(e) || e < nowS() || e > nowS() + 300) return false;
    return safeEqual(sig, mac('operator', objectId, e));
}

/**
 * Signed HLS master playlist of an object (/o/:id/master.m3u8), carried onto every playlist and segment URI under it.
 * Its own purpose ('hls'): a viewer plays a long VOD on one page load, so it lives longer than a download URL
 * (MEDIA_HLS_PLAYLIST_TTL_S, 60 s to 12 h), and only the HLS routes accept it — never GET /o/:id or any other route.
 */
function signedPlaylistUrl(objectId, ttlS = config.hls.playlistTtlS) {
    const exp = nowS() + Math.min(PLAYLIST_MAX_S, Math.max(60, Number(ttlS) || config.hls.playlistTtlS));
    return {
        url: `${config.publicUrl}/o/${encodeURIComponent(objectId)}/master.m3u8?exp=${exp}&sig=${mac('hls', objectId, exp)}`,
        expires_at: new Date(exp * 1000).toISOString(),
    };
}

function verifyPlaylist(objectId, exp, sig) {
    const e = Number(exp);
    if (!Number.isInteger(e) || e < nowS() || e > nowS() + PLAYLIST_MAX_S + 60) return false;
    return safeEqual(sig, mac('hls', objectId, e));
}

/**
 * Short-lived GET URL for a v1 file (/f/:key). Its own purpose ('getf') and id space (file:<key>), so
 * a file signature is never valid for an object or the other way round. Used for developer-project
 * sandbox files, which are never served without one.
 */
function signedFileUrl(key, ttlS = config.objects.signedUrlTtlS) {
    const exp = nowS() + Math.min(3600, Math.max(30, Number(ttlS) || config.objects.signedUrlTtlS));
    return {
        url: `${config.publicUrl}/f/${encodeURIComponent(key)}?exp=${exp}&sig=${mac('getf', `file:${key}`, exp)}`,
        expires_at: new Date(exp * 1000).toISOString(),
    };
}

function verifyFile(key, exp, sig) {
    const e = Number(exp);
    if (!Number.isInteger(e) || e < nowS()) return false;
    return safeEqual(sig, mac('getf', `file:${key}`, e));
}

/**
 * Short-lived GET URL for a private VOD or clip's bytes (/v/:id, /c/:id), for a reader that holds no key: OpenVibe.AI
 * transcribing a recording its owner's app asked for (roadmap WS-O task 2). Its own purpose per kind ('getv', 'getc')
 * and id space (vod:<id>, clip:<id>). Up to 6 hours: a transcript pass over a long recording reads it window by window.
 */
function signedMediaUrl(kind, id, ttlS = 3600) {
    const exp = nowS() + Math.min(6 * 3600, Math.max(30, Number(ttlS) || 3600));
    const purpose = kind === 'clip' ? 'getc' : 'getv';
    const route = kind === 'clip' ? 'c' : 'v';
    return {
        url: `${config.publicUrl}/${route}/${encodeURIComponent(id)}?exp=${exp}&sig=${mac(purpose, `${kind}:${id}`, exp)}`,
        expires_at: new Date(exp * 1000).toISOString(),
    };
}

function verifyMedia(kind, id, exp, sig) {
    const e = Number(exp);
    if (!Number.isInteger(e) || e < nowS() || e > nowS() + 6 * 3600 + 60) return false;
    return safeEqual(sig, mac(kind === 'clip' ? 'getc' : 'getv', `${kind}:${id}`, e));
}

/**
 * A private VOD or clip's picture (thumbnail, hover preview) for its owner's own pages: /t/<name>?exp=&sig= (purpose
 * 'gett', id space the file name). It opens that one file, never the recording's bytes. The expiry is the end of the
 * next 6-hour bucket, so one page load after another names the same URL (6 to 12 hours ahead).
 */
const PICTURE_BUCKET_S = 6 * 3600;
function signedPictureQuery(name) {
    const exp = (Math.floor(nowS() / PICTURE_BUCKET_S) + 2) * PICTURE_BUCKET_S;
    return `exp=${exp}&sig=${mac('gett', String(name), exp)}`;
}

function verifyPicture(name, exp, sig) {
    const e = Number(exp);
    if (!Number.isInteger(e) || e < nowS() || e > nowS() + 2 * PICTURE_BUCKET_S + 60) return false;
    return safeEqual(sig, mac('gett', String(name), e));
}

function macOf(parts) {
    return crypto.createHmac('sha256', secret()).update(parts.map(String).join('\n')).digest('base64url');
}

/** Upload token lifetime: 60 s to 24 h (default MEDIA_UPLOAD_TOKEN_TTL_S). */
function uploadTtl(ttlS) {
    return Math.min(86400, Math.max(60, Number(ttlS) || config.objects.uploadTokenTtlS || 3600));
}

/**
 * Token for PUT /api/v2/:app/objects/:id/content (a presigned single-PUT URL carries it as ?token=):
 * "v2.<exp>.<size>.<mac>" scoped to tenant + object + size.
 */
function uploadToken(objectId, ttlS = config.objects.uploadTokenTtlS, { tenant = '', size = 0 } = {}) {
    const exp = nowS() + uploadTtl(ttlS);
    const n = Math.max(0, Math.floor(Number(size) || 0));
    return { token: `v2.${exp}.${n}.${macOf(['put2', tenant, objectId, n, exp])}`, expires_at: new Date(exp * 1000).toISOString(), size: n };
}

/**
 * Check an upload token's signature for this object and tenant. Returns { ok, size } where size is
 * the byte count the token is scoped to (signed, so it cannot be altered): 0 = up to the single-part
 * limit, null = an earlier-form token (object only).
 */
function checkUploadToken(objectId, token, { tenant = '' } = {}) {
    const t = String(token || '');
    const v2 = /^v2\.(\d+)\.(\d+)\.([A-Za-z0-9_-]+)$/.exec(t);
    if (v2) {
        const exp = Number(v2[1]), n = Number(v2[2]);
        if (exp < nowS()) return { ok: false };
        return { ok: safeEqual(v2[3], macOf(['put2', tenant, objectId, n, exp])), size: n };
    }
    const m = /^(\d+)\.([A-Za-z0-9_-]+)$/.exec(t);
    if (!m) return { ok: false };
    const exp = Number(m[1]);
    if (exp < nowS()) return { ok: false };
    return { ok: safeEqual(m[2], mac('put', objectId, exp)), size: null };
}

/**
 * Valid for this object, in this tenant, for an object of `size` bytes: a token scoped to a size
 * is valid only while the object declares exactly that size (a size-0 token: any size up to the limit).
 */
function verifyUploadToken(objectId, token, { tenant = '', size } = {}) {
    const r = checkUploadToken(objectId, token, { tenant });
    if (!r.ok) return false;
    return size === undefined || r.size === null || r.size === 0 || r.size === Number(size);
}

/** One token for every part (and the status, complete and abort calls) of a multipart session. */
function multipartToken({ tenant, objectId, uploadId, totalSize, expiresAt }) {
    const exp = Math.floor(new Date(expiresAt).getTime() / 1000);
    return { token: `mp1.${exp}.${macOf(['mpart', tenant, objectId, uploadId, totalSize, exp])}`, expires_at: new Date(exp * 1000).toISOString() };
}

function verifyMultipartToken(token, { tenant, objectId, uploadId, totalSize }) {
    const m = /^mp1\.(\d+)\.([A-Za-z0-9_-]+)$/.exec(String(token || ''));
    if (!m) return false;
    const exp = Number(m[1]);
    if (exp < nowS()) return false;
    return safeEqual(m[2], macOf(['mpart', tenant, objectId, uploadId, totalSize, exp]));
}

module.exports = {
    signedDownloadUrl, verifyDownload, signedHearUrl, verifyHear, signedOperatorUrl, verifyOperator, signedPlaylistUrl, verifyPlaylist, signedFileUrl, verifyFile, signedMediaUrl, verifyMedia,
    signedPictureQuery, verifyPicture,
    uploadToken, uploadTtl, checkUploadToken, verifyUploadToken, multipartToken, verifyMultipartToken,
};
