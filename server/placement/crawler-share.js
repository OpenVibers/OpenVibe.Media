'use strict';
/**
 * OpenVibe.Media — each crawler's daily share of the store that charges for downloads.
 *
 * Crawlers are welcome: pages, text, pictures, and every file on this server's disk or R2 have
 * no limit here. Backblaze charges by the gigabyte and stops ALL reads for the day at its cap, so on 2026-12-23 a few
 * crawlers fetching whole recordings left viewers without theirs. Of B2 alone, each crawler gets a daily share and all
 * of them together one; past it the answer is a 429 that says when to come back.
 *
 * The storage tier settings give one crawler 3 GB and all crawlers 10 GB per UTC day by default. The database
 * keeps reservations so a restart does not reset the allowance. The configured B2 cap's 60% mark ends crawler
 * B2 reads recorded by Media for the day. This is a bandwidth budget, not a security control.
 */
const db = require('../db/database');
const GB = 1e9;
const NAME = /\b([a-z][\w-]*(?:bot|spider|crawler|indexer|externalagent|externalhit)(?:-[a-z]+)?)\b/i;
const PAID = new Set(['b2']);
let queue = Promise.resolve();
function serial(fn) {
    const next = queue.then(fn);
    queue = next.catch(() => {});
    return next;
}
const settings = () => require('../vod/vod-storage').getSettings();
const retryAfter = (today, now) => Math.max(1, Math.ceil((Date.parse(`${today}T00:00:00Z`) + 86400e3 - now) / 1000));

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
async function take(req, { provider, size, count = true, now = Date.now() } = {}) {
    if (!PAID.has(String(provider || '').toLowerCase())) return { ok: true };
    const crawler = crawlerOf(req.headers && req.headers['user-agent']);
    if (!crawler) return { ok: true };
    const today = new Date(now).toISOString().slice(0, 10);
    const n = askedBytes(req, size);
    if (req.method !== 'HEAD' && !(Number(size) > 0)) return { ok: false, crawler, retryAfter: retryAfter(today, now) };
    if (!n) return { ok: true, crawler };
    return serial(async () => {
        try {
            const cfg = settings();
            const reads = await require('./b2-reads').report({ now, days: 1 });
            return await db.getDb().tx(async () => {
                // All workers reserve against the same UTC day. The process queue alone cannot
                // protect the aggregate quota when Media has more than one server process.
                await db.get('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked', [`media.crawler-b2:${today}`]);
                const rows = await db.get('SELECT COALESCE(SUM(bytes), 0) AS total FROM media_crawler_b2_read_days WHERE day = ?', [today]);
                const mineRow = await db.get('SELECT bytes FROM media_crawler_b2_read_days WHERE day = ? AND crawler = ?', [today, crawler]);
                const total = Number(rows?.total || 0), mine = Number(mineRow?.bytes || 0);
                const cap = Number(cfg.b2DailyReadCapGb) * GB;
                const over = mine + n > Number(cfg.b2CrawlerDailyGb) * GB || total + n > Number(cfg.b2CrawlersDailyGb) * GB
                    || !reads.available || !cap || Number(reads.today.bytes) + total + n >= cap * Number(cfg.b2CrawlerStopFraction);
                if (over) return { ok: false, crawler, retryAfter: retryAfter(today, now) };
                if (count) await db.run(`INSERT INTO media_crawler_b2_read_days (day, crawler, bytes) VALUES (?, ?, ?)
                    ON CONFLICT (day, crawler) DO UPDATE SET bytes = media_crawler_b2_read_days.bytes + excluded.bytes, updated_at = now()`, [today, crawler, n]);
                return { ok: true, crawler };
            });
        } catch (err) {
            console.warn('[CrawlerShare] B2 allowance unavailable:', err.message);
            return { ok: false, crawler, retryAfter: 60 };
        }
    });
}

/**
 * The light version a refused crawler is pointed to, or null. It is the transcript of the recording itself, or of the
 * recording a clip was cut from (`record.vod_id`: a clip's own id is not a VOD id), and only when that transcript is
 * open to everyone: the VOD is not private, not a clips-only shell (the rule of dev-data.getVodTranscript), a clip's
 * source is public by its column and by its share row, and the recording itself is read by its public audience.
 * `confirmed` says the caller's own audience read succeeded (serveMediaRecord's shareRead): a column audience the
 * share row could not confirm is not evidence that the item is public, so it names no link. Absent, it is false.
 * A failed lookup names no link; the refusal still says when to come back.
 */
async function lightUrl(kind, record, { audience, sharing, confirmed = false } = {}) {
    const vodId = Number(kind === 'vod' ? record && record.id : kind === 'clip' ? record && record.vod_id : null);
    if (!Number.isSafeInteger(vodId) || vodId <= 0 || confirmed !== true) return null;
    try {
        if (kind === 'vod' && audience !== 'public') return null;
        const v = kind === 'vod' ? record : await db.get('SELECT id, visibility, is_public, clips_only FROM vods WHERE id = ?', [vodId]);
        if (!v || Number(v.clips_only || 0)) return null;
        const visibility = v.visibility || (Number(v.is_public) ? 'public' : 'private');
        if (visibility === 'private' || (kind === 'clip' && visibility !== 'public')) return null;
        if (kind === 'clip' && sharing) {
            const share = await sharing.shareOf('vod', vodId);
            if (share && share.audience !== 'public') return null;
        }
        return `/v/${vodId}/transcript.json`;
    } catch (err) {
        console.warn('[CrawlerShare] light version unavailable:', err.message);
        return null;
    }
}

function refuse(res, share, light) {
    res.set({ 'Retry-After': String(share.retryAfter), 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
    const at = new Date(Date.now() + share.retryAfter * 1000).toISOString();
    return res.status(429).type('text/plain').send(`This B2 recording is available again at ${at}${light ? `; its light version is at ${light}` : ''}.\n`);
}

/** Today's gigabytes per crawler, for the admin. */
async function snapshot(now = Date.now()) {
    const day = new Date(now).toISOString().slice(0, 10);
    const rows = await db.all('SELECT crawler, bytes FROM media_crawler_b2_read_days WHERE day = ? ORDER BY bytes DESC', [day]);
    return { day, total_gb: +(rows.reduce((n, r) => n + Number(r.bytes), 0) / GB).toFixed(2),
        crawlers: Object.fromEntries(rows.map((r) => [r.crawler, +(Number(r.bytes) / GB).toFixed(2)])) };
}

module.exports = { take, refuse, lightUrl, crawlerOf, askedBytes, snapshot, _reset() { queue = Promise.resolve(); } };
