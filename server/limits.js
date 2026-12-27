'use strict';
/**
 * GET /limits.json (roadmap WS-N task 7): the limits a developer project meets here, read from the
 * running configuration, so OpenVibe.Services' limits page (openvibe.services/docs/limits) shows what is
 * enforced and never restates it. Public: these are the defaults a project's tenant starts with; an
 * operator's per-namespace quota (scripts/namespaces.js) is not here.
 *
 *   limits[]  id, label, capability (the grant it bounds), unit (count | bytes | hours | days),
 *             production and sandbox (the project's environment), exceeded (what the caller gets past it)
 */
const MB = 1024 * 1024;

function limitsOf(config) {
    const o = config.objects;
    const t = config.apps;
    const both = (v) => ({ production: v, sandbox: v });
    const sounds = require('./sounds/recipe');
    return {
        service: 'media',
        scope: 'per project tenant and environment; namespaces app.<project_id> and app.<project_id>.sandbox (WS-G task 2)',
        limits: [
            { id: 'storage_bytes', label: 'Stored bytes (across your storage namespaces)', capability: 'media.object.upload', unit: 'bytes',
                production: t.projectQuotaMb * MB, sandbox: t.sandboxQuotaMb * MB, exceeded: '413 media.quota.exceeded' },
            { id: 'child_namespaces', label: 'Namespaces below the root', capability: 'media.object.upload', unit: 'count',
                ...both(o.maxChildNamespaces), exceeded: '413 media.quota.namespaces_exceeded' },
            { id: 'single_upload_bytes', label: 'Size of a single-part upload', capability: 'media.object.upload', unit: 'bytes',
                ...both(o.maxUploadMb * MB), exceeded: '413 media.object.too_large' },
            { id: 'multipart_bytes', label: 'Size of a multipart upload', capability: 'media.object.upload', unit: 'bytes',
                ...both(o.multipartMaxMb * MB), exceeded: '413 media.object.too_large' },
            { id: 'part_bytes', label: 'Size of one multipart part', capability: 'media.object.upload', unit: 'bytes',
                ...both(o.multipartMaxPartMb * MB), exceeded: '413 media.object.too_large' },
            { id: 'public_object_bytes', label: 'Size of an object played publicly', capability: 'media.object.upload', unit: 'bytes',
                ...both(o.publicMaxMb * MB), exceeded: '422 media.invariant.public_object_too_large' },
            { id: 'unfinished_upload_hours', label: 'Hours an unfinished upload holds its quota', capability: 'media.object.upload', unit: 'hours',
                ...both(o.reservationHours), exceeded: 'failed, bytes freed' },
            { id: 'sound_render_hours_per_day', label: 'Hours of sound rendered per person per day (12 when every source is your own)', capability: 'media.derivative.create', unit: 'hours',
                ...both(4), exceeded: '429 media.sound.daily_limit' },
            { id: 'sound_output_hours', label: 'Length of one sound (4 hours when every source is your own)', capability: 'media.derivative.create', unit: 'hours',
                ...both(sounds.MAX_OUTPUT_MS / 3600000), exceeded: '422 media.sound.too_long' },
            { id: 'sound_parts', label: 'Parts in one sound recipe (from at most 16 sources)', capability: 'media.derivative.create', unit: 'count',
                ...both(sounds.MAX_PARTS), exceeded: '400 media.sound.invalid' },
            { id: 'deleted_retention_days', label: 'Days a deleted object can be restored', capability: 'media.object.delete', unit: 'days',
                ...both(o.retentionDays), exceeded: 'purged' },
        ],
    };
}

function mountLimits(app, config) {
    app.get('/limits.json', (_req, res) => {
        // Per-actor rate limits (server/actor-limits.js), as the routes declared them: per caller, per minute and hour.
        const rate_limits = require('./actor-limits').registered().map((l) => ({ ...l, per: 'caller (principal, person, else address)', exceeded: '429 rate_limited' }));
        res.set('Cache-Control', 'public, max-age=300').set('Access-Control-Allow-Origin', '*').json({ ...limitsOf(config), rate_limits });
    });
}

module.exports = { limitsOf, mountLimits };
