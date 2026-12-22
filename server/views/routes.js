/**
 * OpenVibe.Media — app-facing view API (mounted at /api/v1/:app/views, app key).
 *
 *   POST /            { type: 'vod'|'clip'|'file', id, ip?, user_id?, user_agent? }
 *                     Apps that render their own watch pages call this when the page
 *                     opens. The real client IP travels in X-Forwarded-For (Live's proxy sets
 *                     it) or `ip`; the viewer's user id in X-OV-User-Id or `user_id`.
 *                     → { counted, unique, reason?, view_count, unique_views }
 *   GET  /?type=vod&ids=1,2,3   → { counts: { "1": {view_count, unique_views}, ... } }
 */
'use strict';
const express = require('express');
const db = require('../db/database');
const { tenantAuth } = require('../auth');
const views = require('./service');

const router = express.Router({ mergeParams: true });

async function ownerOf(type, id) {
    const t = views.TABLES[type]; if (!t) return null;
    try { const r = await db.get(`SELECT user_id FROM ${t.table} WHERE id = ?`, [id]); return r ? r.user_id : null; } catch { return null; }
}

router.post('/', tenantAuth(), async (req, res) => {
    const body = req.body || {};
    const type = String(body.type || '');
    const id = parseInt(body.id, 10);
    if (!views.TABLES[type] || !id) return res.status(400).json({ error: 'type (vod|clip|file) and id required' });
    // Deletion/tenancy guard: only the owning app may count views on its content.
    const t = views.TABLES[type];
    const row = await db.get(`SELECT app_id, user_id FROM ${t.table} WHERE id = ?`, [id]);
    if (!row) return res.status(404).json({ error: 'Not found' });
    if (row.app_id && row.app_id !== req.appId) return res.status(403).json({ error: 'Not your content' });
    const userId = body.user_id != null ? body.user_id : (req.userId != null ? req.userId : null);
    const out = await views.recordView(type, id, { req, ip: body.ip || undefined, userId, ownerUserId: row.user_id, userAgent: body.user_agent || undefined });
    // The distinct-visitor count is the creator's number: only a first-party service that asked for the real
    // numbers reads it. The public view count stays.
    if (!require('./real').tenantMayReadReal(req)) delete out.unique_views;
    res.json(out);
});

router.get('/', tenantAuth({ allowUser: true }), async (req, res) => {
    const type = String(req.query.type || '');
    if (!views.TABLES[type]) return res.status(400).json({ error: 'type required' });
    const ids = String(req.query.ids || '').split(',').map(x => parseInt(x, 10)).filter(n => Number.isInteger(n) && n > 0).slice(0, 200);
    const counts = await views.countsMany(type, ids);
    // The distinct-visitor count is the creator's number: only a first-party service that asked for the real
    // numbers reads it. The public view count stays.
    if (!require('./real').tenantMayReadReal(req)) for (const row of Object.values(counts)) delete row.unique_views;
    res.json(require('./real').privateAnswer(res, { type, counts }));
});

module.exports = router;
