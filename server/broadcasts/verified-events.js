'use strict';

const { createHmac, timingSafeEqual } = require('node:crypto');
const { ids, validate } = require('openvibe-contracts');
const SID = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const MED = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const EVT = /^evt_[0-9A-HJKMNP-TV-Z]{26}$/;
const CURSOR = /^[A-Za-z0-9_-]{10,400}\.[A-Za-z0-9_-]{43}$/;
const CURSOR_AGE_MS = 15 * 60 * 1000;
const fail = (status) => Object.assign(new Error(status === 404 ? 'Broadcast not found'
    : status === 400 ? 'Invalid timeline event query' : 'Verified timeline history unavailable'), { status });
const safe = (n, min = 0) => Number.isSafeInteger(n) && n >= min;
const matches = (re, value) => typeof value === 'string' && re.test(value);
const compare = (a, b) => a.revision - b.revision || (a.event_id > b.event_id ? 1 : a.event_id < b.event_id ? -1 : 0);

function project(objectId, head, parts) {
    const result = [], seen = new Set();
    let previous = null;
    if (!Array.isArray(parts) || parts.length > 256) throw fail(503);
    for (const part of parts) {
        const revision = Number(part.sealed_revision), start = Number(part.from_ms), end = Number(part.to_ms);
        if (!safe(revision, 1) || !safe(start) || !safe(end) || start >= end
            || (previous && (revision <= previous.revision || start < previous.end))
            || !matches(EVT, part.boundary_event_id)) throw fail(503);
        const gap = previous && previous.end < start;
        if (gap ? !matches(EVT, part.gap_event_id) : part.gap_event_id != null) throw fail(503);
        const add = (event_id, kind, at_ms, playback, payload) => {
            if (seen.has(event_id)) throw fail(503);
            seen.add(event_id);
            const record = { event_id, object_id: objectId, part_id: part.part_id, revision,
                source: { kind: 'media', event_id }, at_ms, playback: { state: playback }, provenance: 'confirmed', kind, payload };
            if (!validate('media.timeline-event@1', record).valid) throw fail(503);
            if (revision <= head) result.push(record);
        };
        add(part.boundary_event_id, 'part_boundary', start, 'unavailable', {});
        if (gap) add(part.gap_event_id, 'gap', previous.end, 'gap', { to_ms: start, reason: part.gap_reason });
        previous = { end, revision };
    }
    return result.sort(compare);
}

async function recordSealed(t, row, part) {
    const previous = await t.prepare(`SELECT to_ms FROM media_broadcast_parts
        WHERE object_id=? AND generation<? AND state='sealed' ORDER BY generation DESC LIMIT 1`)
        .get(row.object_id, part.generation);
    const moved = await t.prepare(`UPDATE media_broadcast_parts
        SET sealed_revision=?,boundary_event_id=?,gap_event_id=?
        WHERE object_id=? AND part_id=? AND state='sealed' AND sealed_revision IS NULL
        RETURNING part_id`).get(row.revision, 'evt_' + ids.ulid(),
        previous && Number(previous.to_ms) < Number(part.from_ms) ? 'evt_' + ids.ulid() : null,
        row.object_id, part.part_id);
    if (!moved) throw fail(503);
}

function createEventReader({ db, secret, now = Date.now }) {
    if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32) throw new Error('Stable cursor secret required');
    const mac = (object, actor, acl, data) => createHmac('sha256', secret)
        .update(JSON.stringify(['media.broadcast.events/v1', object, actor, acl, data])).digest();
    return async function events(actor, object, query = {}) {
        if (!matches(SID, actor) || !matches(MED, object)) throw fail(404);
        if (!validate('media.timeline-event-query@1', query).valid) throw fail(400);
        const { limit = 40, cursor } = query;
        const row = await db.get(`SELECT b.revision,b.timeline_events_covered,o.visibility,o.lifecycle_status,
            o.review_status,o.review_category,o.updated_at::text AS object_stamp,o.reviewed_at::text AS review_stamp,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('part_id',p.part_id,
                'from_ms',p.from_ms,'to_ms',p.to_ms,'sealed_revision',p.sealed_revision,
                'boundary_event_id',p.boundary_event_id,'gap_event_id',p.gap_event_id,
                'gap_reason',p.gap_reason) ORDER BY p.generation)
                FROM media_broadcast_parts p WHERE p.object_id=b.object_id AND p.state='sealed'), '[]'::jsonb) AS parts
            FROM media_broadcasts b JOIN media_objects o ON o.id=b.object_id
            WHERE b.object_id=? AND b.owner_subject=? AND o.owner_subject=b.owner_subject
                AND b.dedicated_revoked_at IS NULL AND o.app_id='live' AND o.kind IN ('vod','asset')
                AND o.lifecycle_status IN ('ready','uploading') AND (o.review_status IS NULL OR o.review_status='clear')
                AND (o.review_category IS NULL OR o.review_category NOT IN ('minor_sexual','sex_acts'))`, [object, actor]);
        if (!row) throw fail(404);
        const currentHead = Number(row.revision);
        if (row.timeline_events_covered !== true || !safe(currentHead, 1) || !Array.isArray(row.parts)) throw fail(503);
        const acl = [row.visibility, row.lifecycle_status, row.review_status, row.review_category, row.object_stamp, row.review_stamp];
        const time = now();
        let head = currentHead, after = null, expires = time + CURSOR_AGE_MS;
        if (cursor) {
            if (!matches(CURSOR, cursor)) throw fail(400);
            const [data, encodedMac] = cursor.split('.');
            const supplied = Buffer.from(encodedMac, 'base64url');
            if (supplied.length !== 32 || supplied.toString('base64url') !== encodedMac
                || !timingSafeEqual(supplied, mac(object, actor, acl, data))) throw fail(400);
            try {
                const [h, r, id, e] = JSON.parse(Buffer.from(data, 'base64url').toString());
                if (!safe(h, 1) || h > currentHead || !safe(r, 1) || r > h || !matches(EVT, id)
                    || !safe(e, time + 1) || e > time + CURSOR_AGE_MS) throw fail(400);
                head = h;
                after = { revision: r, event_id: id };
                expires = e;
            } catch { throw fail(400); }
        }
        if (row.parts.some(p => Number(p.sealed_revision) > currentHead)) throw fail(503);
        const all = project(object, head, row.parts);
        const start = after ? all.findIndex(event => compare(event, after) === 0) + 1 : 0;
        if (after && start === 0) throw fail(400);
        const events = all.slice(start, start + limit), tail = events.at(-1);
        let next_cursor = null;
        if (tail && start + limit < all.length) {
            const data = Buffer.from(JSON.stringify([head, tail.revision, tail.event_id, expires])).toString('base64url');
            next_cursor = data + '.' + mac(object, actor, acl, data).toString('base64url');
        }
        const result = { object_id: object, head_revision: head, events, next_cursor };
        if (!validate('media.timeline-event-list@1', result).valid) throw fail(503);
        return result;
    };
}

module.exports = { createEventReader, recordSealed };
