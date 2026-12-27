'use strict';
/**
 * OpenVibe.Media — each crawler's daily share of the store that charges for downloads.
 *
 * Crawlers are welcome: pages, text, pictures, and every file that costs nothing to send (this server's disk, R2) have
 * no limit here. Backblaze charges by the gigabyte and stops ALL reads for the day at its cap, so on 2026-12-23 a few
 * crawlers fetching whole recordings left viewers without theirs. Of B2 alone, each crawler gets a daily share and all
 * of them together one; past it the answer is a 429 that says when to come back.
 *
 *   MEDIA_CRAWLER_DAILY_GB=10    one crawler's share of B2 per UTC day
 *   MEDIA_CRAWLERS_DAILY_GB=40   all crawlers together
 *
 * Counted in memory by the name in the user agent (a restart starts the day again): a budget, not a security control.
 */
const GB = 1e9;
const NAME = /\b([a-z][\w-]*(?:bot|spider|crawler|indexer|externalagent|externalhit)(?:-[a-z]+)?)\b/i;
const PAID = new Set(['b2']);

let day = '', used = new Map(), total = 0;

const gb = (name, fallback) => { const v = Number(process.env[name]); return process.env[name] !== undefined && process.env[name] !== '' && Number.isFinite(v) && v >= 0 ? v : fallback; };

/** The crawler's own name in lower case, or null for a person's browser, a player or one of our services. */
function crawlerOf(userAgent) {
    const ua = String(userAgent || '').slice(0, 400);
    if (/^openvibe/i.test(ua)) return null;
    const m = NAME.exec(ua);
    return m ? m[1].toLowerCase() : null;
}

/** How many bytes this request asks for of a file of `size` bytes. */
function askedBytes(req, size) {
    const all = Math.max(0, Number(size) || 0);
    if (req.method === 'HEAD') return 0;
    const m = /^bytes=(\d*)-(\d*)$/.exec(String((req.headers && req.headers.range) || '').trim());
    if (!m || (!m[1] && !m[2])) return all;
    if (!m[1]) return Math.min(all, Number(m[2]));
    const end = m[2] ? Math.min(Number(m[2]), Math.max(0, all - 1)) : all - 1;
    return Math.max(0, end - Number(m[1]) + 1);
}

/**
 * May this read go to `provider`? { ok: true } or { ok: false, crawler, retryAfter } (seconds to the next UTC day).
 * `count: false` only asks (the first hop of a read that another host then serves and counts).
 */
function take(req, { provider, size, count = true, now = Date.now() } = {}) {
    if (!PAID.has(String(provider || '').toLowerCase())) return { ok: true };
    const crawler = crawlerOf(req.headers && req.headers['user-agent']);
    if (!crawler) return { ok: true };
    const today = new Date(now).toISOString().slice(0, 10);
    if (today !== day) { day = today; used = new Map(); total = 0; }
    const mine = used.get(crawler) || 0;
    if (mine >= gb('MEDIA_CRAWLER_DAILY_GB', 10) * GB || total >= gb('MEDIA_CRAWLERS_DAILY_GB', 40) * GB) {
        return { ok: false, crawler, retryAfter: Math.max(60, Math.ceil((Date.parse(`${today}T00:00:00Z`) + 86400e3 - now) / 1000)) };
    }
    if (count) { const n = askedBytes(req, size); used.set(crawler, mine + n); total += n; }
    return { ok: true, crawler };
}

function refuse(res, share) {
    res.set({ 'Retry-After': String(share.retryAfter), 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
    return res.status(429).json({ error: 'You are welcome here. Your share of this one store is used for today: this file is available again after midnight UTC. Pages, text and pictures have no such limit.' });
}

/** Today's gigabytes per crawler, for the admin. */
const snapshot = () => ({ day, total_gb: +(total / GB).toFixed(2), crawlers: Object.fromEntries([...used].sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, +(v / GB).toFixed(2)])) });

module.exports = { take, refuse, crawlerOf, askedBytes, snapshot, _reset() { day = ''; used = new Map(); total = 0; } };
