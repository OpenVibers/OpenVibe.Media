'use strict';

/**
 * GET /api/v1/review-queue: the images the unsafe-image review (objects/review.js) holds for a person, oldest
 * first, for OpenVibe.Network's review inbox (Network server/admin/review-queue.js) to show beside the
 * publications. Each publication service answers the same path; this is Media's.
 *
 *   pending   the image check (OpenVibe.Vision) has not answered, so the image is served to nobody
 *   hidden    the check found sex acts or porn, so the image was made private; an operator may overrule it
 *
 * Who may read it: a person's Network access token for openvibe.media holding staff.content.moderate (the staff
 * capability that decides review queues on the content products). Service, app and FedCM tokens are refused.
 *
 * What it does not do, on purpose:
 *   - No decision. The decision stays POST /api/v2/:app/objects/:id/review-decision, which only Vision's operator
 *     service token may call; each item names that route and who decides, so a list never authorizes a decision.
 *   - No image, URL, file name, owner or note: an item is the object id, its tenant, its type, its state and why.
 *   - No quarantined image (sexual content involving a minor). Those are held as evidence and handled through
 *     Vision's operator report, never in a broad inbox.
 */
const express = require('express');
const { http, staff } = require('openvibe-contracts');
const cache = require('openvibe-shared/cache-policy');
const { identify } = require('../me/routes');
const { limits } = require('../actor-limits');

const CAPABILITY = 'staff.content.moderate';
const MAX_ITEMS = 500;
// Waiting for a person: pending or hidden, never a quarantine (category 3 is Vision's operator report), still stored.
// A visible upload is pending from init, before any byte arrives: one still uploading, or failed when its
// reservation expired (its bytes deleted), holds no image to review, so only a finished upload is listed.
const WAITING = `o.review_status IN ('pending', 'hidden')
    AND (o.review_category IS NULL OR o.review_category <> 'minor_sexual')
    AND o.lifecycle_status IN ('ready', 'archived') AND o.deleted_at IS NULL`;
const REASONS = Object.freeze({
    pending: { code: 'review_pending', text: 'The image check has not answered yet, so nobody is shown the image.' },
    hidden: { code: 'review_hidden_sex_acts', text: 'The image check found sexual content, so the image was made private. An operator can confirm or overrule it.' },
});
const TYPE = (mime) => {
    const m = /^image\/([a-z0-9.+-]{1,40})$/i.exec(String(mime || ''));
    return m ? m[1].toLowerCase() : null;
};

/** The queue: pending and hidden images that still exist, oldest wait first. */
async function list(db, { limit = MAX_ITEMS } = {}) {
    const max = Math.max(1, Math.min(MAX_ITEMS, Number(limit) || MAX_ITEMS));
    // created_at is UTC text (ov_now); a hidden image waits from when the check hid it.
    const rows = await db.all(`SELECT q.id, q.app_id, q.mime_type, q.review_status,
            to_char(q.waits AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS waiting_since FROM (
            SELECT o.id, o.app_id, o.mime_type, o.review_status,
                CASE WHEN o.review_status = 'hidden' AND o.reviewed_at IS NOT NULL THEN o.reviewed_at
                     ELSE o.created_at::timestamp AT TIME ZONE 'UTC' END AS waits
            FROM media_objects o
            WHERE ${WAITING}) q
        ORDER BY q.waits, q.id
        LIMIT ?`, [max + 1]);
    const more = rows.length > max;
    const items = [];
    for (const r of rows.slice(0, max)) {
        const waitingSince = r.waiting_since;
        if (!waitingSince || !Number.isFinite(Date.parse(waitingSince))) continue;
        const type = TYPE(r.mime_type);
        items.push({
            site: 'media',
            kind: 'media_image',
            id: r.id,
            app: r.app_id,
            title: `${type ? `${type.toUpperCase()} image` : 'Image'} ${r.id}`,
            state: r.review_status,
            createdAt: waitingSince,
            url: null,
            editUrl: null,
            reasons: [REASONS[r.review_status]],
            review: {
                decided_by: 'OpenVibe.Vision',
                path: `/api/v2/${encodeURIComponent(r.app_id)}/objects/${encodeURIComponent(r.id)}/review-decision`,
                note: 'Only the image check\'s operator decides; a person\'s token cannot.',
            },
        });
    }
    const counts = { pending: 0, hidden: 0 };
    for (const c of await db.all(`SELECT o.review_status, COUNT(*) AS n FROM media_objects o WHERE ${WAITING} GROUP BY o.review_status`)) counts[c.review_status] = Number(c.n) || 0;
    return { items, counts, more };
}

function router({ auth, db = require('../db/database') }) {
    const r = express.Router();
    r.get('/', (_req, res, next) => {
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        res.set('X-Robots-Tag', 'noindex, nofollow');
        next();
    }, identify(auth), limits('media.review_queue'), async (req, res) => {
        if (!req.person) {
            const code = req.personError === 'drill' ? 503 : 401;
            return http.sendProblem(res, code, code === 503 ? 'media.drill_no_sign_in' : 'auth.required', { detail: 'Sign in as OpenVibe staff to read the review queue' });
        }
        let allowed = false;
        try { allowed = staff.can(req.person.claims, CAPABILITY); } catch { allowed = false; }
        if (!allowed) return http.sendProblem(res, 403, 'review.forbidden', { detail: `${CAPABILITY} required` });
        try {
            res.json({ site: 'media', ...await list(db) });
        } catch (err) {
            console.error('[ReviewQueue] list error:', err.message);
            http.sendProblem(res, 500, 'media.review_queue_failed', { detail: 'The review queue could not be read' });
        }
    });
    return r;
}

module.exports = { router, list, CAPABILITY };
