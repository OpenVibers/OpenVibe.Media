'use strict';
// Presentation-only names for the authorized HTML operator report. The JSON report and its
// authorization are unchanged. Never resolve an arbitrary id supplied by a request.
const db = require('../db/database');
const config = require('../config');
const appIcons = require('openvibe-shared/app-icons');
const { nameFor } = require('openvibe-shared/link-names');
const { parseJson } = require('../objects/model');

const projectId = app => /^(prj_[0-9A-HJKMNP-TV-Z]{26})(?:-sandbox)?$/.exec(String(app || ''))?.[1] || null;
const key = (app, id) => JSON.stringify([String(app || ''), String(id)]);
const title = (v, ...ids) => typeof v === 'string' && v.trim() && !ids.some(id => id != null && (String(id).length >= 8 ? v.includes(String(id)) : v.trim() === String(id))) &&
    !/\b(?:prj|med|mjob|usr|app|zon)_[A-Za-z0-9_-]+\b/i.test(v) ? v.trim().slice(0, 240) : null;

// Shared's pinned site registry is public and already cached. Do not infer that an unknown
// tenant is a known site merely by formatting its id as a name.
function siteOf(app) {
    const s = appIcons.site(app);
    return s ? { name: nameFor('openvibe.' + app) || s.name, icon: appIcons.url(app, 192) } : null;
}

// Only the same signed-in person's Network project list can authorize a project name.
// No service credential, per-project fallback or public lookup. Names not returned are not known.
async function listProjects(token) {
    if (!token) return [];
    const base = String(config.network.url || '').replace(/\/+$/, '');
    if (!base) return [];
    const response = await fetch(base + '/api/v1/projects?all=1', {
        headers: { authorization: 'Bearer ' + token, accept: 'application/json' },
        redirect: 'error', signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return [];
    const data = await response.json();
    return Array.isArray(data.projects) ? data.projects : [];
}

function mentioned(report) {
    const objects = new Map(), vods = new Map();
    const add = (map, app, id) => { if (app && id != null && id !== '') map.set(key(app, id), { app, id: String(id) }); };
    const m = report.missing, t = report.tiering, n = t.native_objects;
    for (const x of report.jobs.failed.recent) add(objects, x.app_id, x.object_id);
    for (const x of m.no_good_copy.objects) add(objects, x.app_id, x.id);
    for (const x of m.locations.missing_or_corrupt) add(objects, x.app_id, x.object_id);
    for (const x of m.layout_left?.vods || []) add(vods, x.app_id, x.id);
    for (const x of t.recent_problems) {
        add(objects, x.app_id, x.object_id);
        add(vods, x.app_id, x.vod_id);
    }
    for (const x of [...(n?.oversize_blocked?.objects || []), ...(n?.receipts_24h?.backoff?.objects || []),
        ...(n?.origin_7d?.objects || []), ...(n?.recent || [])]) add(objects, x.app_id, x.object_id);
    return { objects, vods };
}

// Read only the titles of the exact rows the report already references. Public projected
// recordings must still be public on their current legacy row; don't use a stale projection.
// A private object title is only available to the same owner (the existing explorer rule).
// Unknown, deleted, hidden, or failed reads never reuse an earlier title.
async function mediaNames(ids, subject, query = db.all) {
    const objects = new Map(), vods = new Map();
    const objectPairs = [...ids.objects.values()];
    const vodPairs = [...ids.vods.values()].filter(x=>/^\d+$/.test(x.id));
    if (!objectPairs.length && !vodPairs.length) return { objects, vods };
    const ph = a => a.map(()=>'(?,?)').join(',');
    const pairs = a => a.flatMap(x=>[x.app,x.id]);
    const owner = "o.owner_subject = ? AND o.owner_subject IS NOT NULL";
    const clear = "COALESCE(o.review_status,'clear') = 'clear' AND o.lifecycle_status <> 'deleted'";
    const firstParty = "a.app_id IS NOT NULL AND a.project_id IS NULL";
    const publicVod = "v.is_public = 1 AND COALESCE(v.visibility,'public') = 'public' AND COALESCE(v.is_recording,0) = 0 AND COALESCE(v.clips_only,0) = 0";
    const publicClip = "COALESCE(c.is_public,1) = 1 AND COALESCE(c.visibility,'public') = 'public' AND (c.vod_id IS NULL OR (cv.is_public = 1 AND COALESCE(cv.visibility,'public') = 'public' AND COALESCE(cv.clips_only,0) = 0))";
    const parts = [], args = [];
    if (objectPairs.length) {
        parts.push(`SELECT 'object' AS type, o.id, o.app_id, o.lifecycle_status AS state,
            CASE WHEN (${clear}) AND ((o.legacy_ref IS NULL AND ${owner}) OR (o.visibility='public' AND o.lifecycle_status='ready' AND ${firstParty}
                AND (o.legacy_ref IS NULL OR (o.kind='vod' AND v.id IS NOT NULL AND ${publicVod})
                    OR (o.kind='clip' AND c.id IS NOT NULL AND ${publicClip}) OR (o.kind='file' AND f.key IS NOT NULL))))
            THEN CASE WHEN o.legacy_ref IS NOT NULL AND o.kind='vod' THEN v.title
                      WHEN o.legacy_ref IS NOT NULL AND o.kind='clip' THEN c.title
                      WHEN o.legacy_ref IS NOT NULL AND o.kind='file' THEN f.original_name ELSE NULL END END AS title,
            CASE WHEN (${clear}) AND o.legacy_ref IS NULL AND ((${owner}) OR (o.visibility='public' AND o.lifecycle_status='ready' AND ${firstParty})) THEN o.metadata END AS metadata
            FROM media_objects o LEFT JOIN apps a ON a.app_id=o.app_id
            LEFT JOIN vods v ON v.id=CASE WHEN o.kind='vod' AND o.legacy_ref ~ '^legacy:[^:]+:vod:[0-9]{1,18}$' THEN split_part(o.legacy_ref,':',4)::bigint END AND v.object_id=o.id AND v.app_id=o.app_id AND o.legacy_ref='legacy:'||v.app_id||':vod:'||v.id::text
            LEFT JOIN clips c ON c.id=CASE WHEN o.kind='clip' AND o.legacy_ref ~ '^legacy:[^:]+:clip:[0-9]{1,18}$' THEN split_part(o.legacy_ref,':',4)::bigint END AND c.object_id=o.id AND c.app_id=o.app_id AND o.legacy_ref='legacy:'||c.app_id||':clip:'||c.id::text
            LEFT JOIN vods cv ON cv.id=c.vod_id AND cv.app_id=c.app_id
            LEFT JOIN files f ON o.kind='file' AND f.key=substring(o.legacy_ref from length('legacy:'||o.app_id||':file:')+1) AND f.object_id=o.id AND f.app_id=o.app_id AND o.legacy_ref='legacy:'||f.app_id||':file:'||f.key
            WHERE (o.app_id,o.id) IN (${ph(objectPairs)})`);
        args.push(subject, subject, ...pairs(objectPairs));
    }
    if (vodPairs.length) {
        parts.push(`SELECT 'vod' AS type, CAST(v.id AS text) AS id, v.app_id, o.lifecycle_status AS state,
            CASE WHEN (o.id IS NULL OR (${clear})) AND ((${owner} AND ${publicVod}) OR (${firstParty} AND ${publicVod}
                AND (o.id IS NULL OR (o.visibility='public' AND o.lifecycle_status='ready')))) THEN v.title END AS title, NULL AS metadata
            FROM vods v LEFT JOIN apps a ON a.app_id=v.app_id
            LEFT JOIN media_objects o ON o.id=v.object_id AND o.app_id=v.app_id
            WHERE (v.app_id,v.id) IN (${ph(vodPairs)})`);
        args.push(subject, ...pairs(vodPairs));
    }
    const rows = await query(parts.join(' UNION ALL '), args);
    for (const r of rows) {
        const k = key(r.app_id, r.id);
        const wanted = r.type === 'object' ? ids.objects : ids.vods;
        if (!wanted.has(k)) continue;
        const output = r.type === 'object' ? objects : vods;
        const md = parseJson(r.metadata, {}) || {};
        const label = r.state === 'deleted' ? 'a deleted file' : title(r.title, r.id, r.app_id) || title(md.title, r.id, r.app_id) || title(md.filename, r.id, r.app_id);
        if (label) output.set(k, label);
    }
    return { objects, vods };
}

async function namesFor(report, { subject, token, projects = listProjects, query = db.all } = {}) {
    const apps = new Map(), ids = mentioned(report);
    const wanted = new Set(report.tenants.map(projectId).filter(Boolean));
    // Private names are deliberately not reused across requests: a staff/project grant may
    // have changed or the lookup may fail. Each distinct name is kept for this whole page.
    const remote = wanted.size ? Promise.resolve().then(()=>projects(token)).catch(()=>[]) : Promise.resolve([]);
    const rows = await remote;
    // Re-read media after the potentially slow project lookup, so an object made
    // private while that answer was pending cannot be named from an earlier snapshot.
    const media = await mediaNames(ids, subject || null, query).catch(()=>({ objects: new Map(), vods: new Map() }));
    if (Array.isArray(rows)) for (const p of rows) {
        if (!p || !wanted.has(p.id) || p.archived_at) continue;
        const label = title(p.name, p.id);
        if (label) for (const app of report.tenants) if (projectId(app) === p.id) apps.set(app, { name: label + (app.endsWith('-sandbox') ? ' (sandbox)' : '') });
    }
    return { apps, ...media };
}

module.exports = { namesFor, siteOf, key, projectId };
