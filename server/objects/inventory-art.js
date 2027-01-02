'use strict';

/**
 * Inventory's published SVG art predates strict XML parsing and can need the Media rasterizer
 * even after its local copy is tiered away. Read only the routed, signed provider object, within
 * the rasterizer's existing size and concurrency budgets. Bytes must match the ready object.
 */
const crypto = require('crypto');
const { SVG_MAX_BYTES } = require('../thumbnails/variants');
const { presignGet, REMOTE_PROVIDERS } = require('../vod/vod-storage');

const REMOTE_READ_MS = 3500;

async function readSvg(url, size, sha256, signal) {
    const response = await fetch(url, { signal, redirect: 'error' });
    const length = Number(response.headers.get('content-length'));
    if (response.status !== 200 || (length > 0 && length !== size)) {
        await response.body?.cancel();
        return null;
    }
    const parts = [];
    let received = 0;
    for await (const part of response.body || []) {
        received += part.byteLength;
        if (received > size) return null;   // returning closes the response stream
        parts.push(part);
    }
    if (received !== size) return null;
    const bytes = Buffer.concat(parts, received);
    return crypto.createHash('sha256').update(bytes).digest('hex') === sha256 ? bytes : null;
}

async function remoteInventoryVariant(obj, spec, decision, variants) {
    if (obj.app_id !== 'inventory' || obj.kind !== 'asset' || obj.visibility !== 'public' || !spec.svg) return null;
    const size = Number(obj.size_bytes);
    const sha256 = String(obj.content_hash || '').toLowerCase();
    if (!Number.isSafeInteger(size) || size < 1 || size > SVG_MAX_BYTES || !/^[a-f0-9]{64}$/.test(sha256)) return null;
    const choices = (decision.candidates || []).filter(loc => REMOTE_PROVIDERS.includes(loc.provider));
    if (!choices.length) return null;

    // The provider whose bytes this call drew, set only when this call's own read ran: a cached variant, or one a
    // concurrent read was already drawing, fetched nothing here (its origin read is counted once, by that read).
    let origin = null;
    const v = await variants.getRemoteSvg(obj.id, sha256, spec, async () => {
        const signal = AbortSignal.timeout(REMOTE_READ_MS);
        for (const loc of choices) {
            try {
                // This URL comes from the configured placement provider, never the browser.
                const url = loc.provider === decision.provider && loc.key === decision.key && decision.url
                    ? decision.url : await presignGet(loc.provider, loc.key, 300, { contentType: obj.mime_type });
                if (!url || signal.aborted) continue;
                const bytes = await readSvg(url, size, sha256, signal);
                if (bytes) { origin = { provider: loc.provider, bytes: size }; return bytes; }
            } catch { /* no URL, key or upstream error body in logs */ }
        }
        return null;
    });
    return v && origin && !v.hit ? { ...v, origin } : v;
}

module.exports = { remoteInventoryVariant };
