'use strict';

const crypto = require('node:crypto');
const db = require('../db/database');
const events = require('../events');
const model = require('../objects/model');
const recordings = require('../vod/recordings');
const { safe } = require('./access');

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const ms = (ticks, scale) => Math.round(ticks / scale * 1000);
const MAX_ASSETS = 28800; // bounded 8 h at one part per second; older content uses object HLS

const UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function createStore({ now = Date.now, notify = async () => {} } = {}) {
    async function bump(id) {
        await db.run('UPDATE media_utc_timelines SET revision = revision + 1, snapshot_at = statement_timestamp() WHERE object_id = ?', [id]);
        return await db.get('SELECT * FROM media_utc_timelines WHERE object_id = ?', [id]);
    }

    // The edge must be the snapshot's verified playable edge (service passes it from describe(view)). A store-only
    // mutation cannot verify tier bytes, so it reports the edge as unknown instead of pointing at a dead fragment.
    async function recordRange(objectId, head, range = null) {
        if (!head || !(Number(head.revision) >= 1)) return null;
        const parsed = Date.parse(head.snapshot_at);
        const snapshotAt = new Date(Number.isFinite(parsed) ? parsed : Date.now()).toISOString();
        const edgeMs = range && Number.isSafeInteger(range.live_edge_ms) && range.live_edge_ms >= 0 ? range.live_edge_ms : null;
        const edgeAt = range && typeof range.live_edge_at === 'string' && UTC_RE.test(range.live_edge_at) ? range.live_edge_at : null;
        return await events.recordTimeline('media.timeline.range', objectId, {
            object_id: objectId,
            revision: Number(head.revision),
            snapshot_at: snapshotAt,
            live_edge_at: edgeAt,
            live_edge_ms: edgeMs,
        });
    }

    async function append({ vod, fileKey, generation, init, parts }) {
        if (!parts.length) return null;
        return db.getDb().tx(async () => {
            await db.get('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))',
                ['media.timeline.association:live:stream:' + vod.stream_id]);
            const current = await db.get('SELECT * FROM vods WHERE id = ? AND app_id = ? FOR SHARE', [Number(vod.id), 'live']);
            if (!current || current.object_id !== vod.object_id || current.user_id !== vod.user_id || current.file_path !== vod.file_path || current.clips_only ||
                Number(current.stream_id) !== Number(vod.stream_id) || !safe(await model.getObject(current.object_id))) return null;
            const rec = await recordings.attachTimelineVod(vod);
            if (!rec?.id) return null;
            await db.run('INSERT INTO media_utc_timelines (object_id, app_id) VALUES (?, ?) ON CONFLICT DO NOTHING', [rec.id, 'live']);
            const timeline = await db.get('SELECT * FROM media_utc_timelines WHERE object_id = ? FOR UPDATE', [rec.id]);
            let epoch = await db.get('SELECT * FROM media_utc_epochs WHERE object_id = ? AND vod_id = ? AND capture_generation = ?',
                [rec.id, vod.id, generation]);
            if (!epoch) {
                const first = parts.find(p => p.info.independent);
                if (!first) return null;
                const tail = await db.get('SELECT coalesce(max(a.to_ms), 0) AS edge FROM media_utc_assets a JOIN media_utc_epochs e ON e.id = a.epoch_id WHERE e.object_id = ?', [rec.id]);
                const id = 'e' + sha256([rec.id, vod.id, generation].join(':')).slice(0, 32);
                await db.run('INSERT INTO media_utc_epochs (id, object_id, source_id, vod_id, file_key, capture_generation, first_tick, timescale, elapsed_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
                    [id, rec.id, vod.object_id, Number(vod.id), fileKey, generation, first.info.startTick, first.info.timescale, Number(tail.edge)]);
                epoch = await db.get('SELECT * FROM media_utc_epochs WHERE id = ?', [id]);
                await db.run('INSERT INTO media_utc_assets (epoch_id, name, file_offset, file_length, from_ms, to_ms, sha256) VALUES (?, ?, 0, ?, ?, ?, ?)',
                    [id, 'init.mp4', init.length, epoch.elapsed_ms, epoch.elapsed_ms, init.sha]);
            }
            if (epoch.file_key !== fileKey || epoch.source_id !== vod.object_id) return null;
            const last = await db.get("SELECT end_tick, file_offset FROM media_utc_assets WHERE epoch_id = ? AND name <> 'init.mp4' ORDER BY file_offset DESC LIMIT 1", [epoch.id]);
            let expected = Number(last?.end_tick ?? epoch.first_tick);
            let published = 0;
            const committed = [];
            for (const p of parts) {
                if (p.off <= Number(last?.file_offset ?? -1) || p.info.endTick <= expected) continue;
                if (p.info.timescale !== Number(epoch.timescale) || p.info.startTick !== expected) break;
                const from = Number(epoch.elapsed_ms) + ms(p.info.startTick - Number(epoch.first_tick), p.info.timescale);
                const to = Number(epoch.elapsed_ms) + ms(p.info.endTick - Number(epoch.first_tick), p.info.timescale);
                if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to <= from) break;
                const name = 'part-' + p.off + '.m4s';
                await db.run('INSERT INTO media_utc_assets (epoch_id, name, file_offset, file_length, from_ms, to_ms, start_tick, end_tick, independent, sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                    [epoch.id, name, p.off, p.length, from, to, p.info.startTick, p.info.endTick, p.info.independent, p.sha]);
                expected = p.info.endTick;
                published += 1;
                committed.push({ ...p, epoch: epoch.id, name, fromMs: from });
            }
            if (published) {
                const bumped = await bump(rec.id);
                await recordRange(rec.id, bumped);
            }
            // Coalesced post-commit invalidation for the legacy notify hook.
            const lastNotify = timeline.notified_at ? Date.parse(timeline.notified_at) : 0;
            if (published && now() - lastNotify >= 10_000) {
                await db.run('UPDATE media_utc_timelines SET notified_at = ? WHERE object_id = ?', [new Date(now()).toISOString(), rec.id]);
                db.getDb().afterCommit(() => notify({ objectId: rec.id, revision: Number(timeline.revision) + 1 }));
            }
            return { id: rec.id, epoch: epoch.id, committed };
        }, { retries: 1 });
    }

    // A Live DVR address uses the physical VOD's native object id, not its joined recording id.
    // Epochs retain the original part boundary even if an old fragment/asset is no longer playable.
    async function physical(id, appId) {
        return db.get(`SELECT t.object_id, t.app_id, r.state, v.id AS vod_id, v.is_recording, v.file_path,
                (SELECT min(e.elapsed_ms) FROM media_utc_epochs e
                 WHERE e.object_id = t.object_id AND e.source_id = v.object_id AND e.vod_id = v.id) AS offset_ms
            FROM vods v JOIN media_recording_parts p ON p.vod_id = v.id
            JOIN media_recordings r ON r.object_id = p.recording_object_id AND r.app_id = v.app_id
            JOIN media_utc_timelines t ON t.object_id = r.object_id AND t.app_id = r.app_id
            WHERE v.object_id = ? AND v.app_id = ? AND COALESCE(v.clips_only, 0) = 0`, [id, appId]);
    }

    async function load(objectId, { withMarkers = true, source = null } = {}) {
        return db.getDb().tx(async () => {
            // Standalone VODs and clips persist a timeline head without a media_recordings row (marker and
            // availability updates still bump it), so the head is read with a LEFT JOIN and pinned FOR SHARE so a
            // concurrent append cannot slip between the observed revision and its rows.
            const head = await db.get('SELECT t.*, r.state FROM media_utc_timelines t LEFT JOIN media_recordings r ON r.object_id = t.object_id WHERE t.object_id = ? FOR SHARE OF t', [objectId]);
            if (!head) return null;
            const args = [head.app_id, objectId];
            if (source) args.push(source.id, source.vodId);
            const rows = await db.all('SELECT a.*, e.source_id, e.vod_id, e.file_key, e.first_tick, e.timescale, e.elapsed_ms, e.anchor_tick, e.anchor_utc_ms, v.file_path, v.visibility AS vod_visibility FROM media_utc_epochs e JOIN media_utc_assets a ON a.epoch_id = e.id LEFT JOIN vods v ON v.id = e.vod_id AND v.object_id = e.source_id AND v.app_id = ? WHERE e.object_id = ?' +
                (source ? ' AND e.source_id = ? AND e.vod_id = ?' : '') + ' ORDER BY e.elapsed_ms, e.id, a.from_ms, a.file_offset LIMIT ?', [...args, MAX_ASSETS + 1]);
            // Only JSON snapshots need the stored markers; HLS playlist polls and derived views skip this locked read.
            const markers = withMarkers
                ? await db.all('SELECT marker_id, at_ms, kind FROM media_timeline_markers WHERE object_id = ? ORDER BY at_ms, marker_id', [objectId])
                : null;
            if (rows.length > MAX_ASSETS) return withMarkers ? { head, rows: [], markers } : { head, rows: [] }; // never misstate an incomplete index
            return withMarkers ? { head, rows, markers } : { head, rows };
        });
    }

    async function asset(objectId, epoch, name) {
        return db.get('SELECT a.*, e.source_id, e.vod_id, e.file_key, v.file_path, v.visibility AS vod_visibility FROM media_utc_assets a JOIN media_utc_epochs e ON e.id = a.epoch_id JOIN media_utc_timelines t ON t.object_id = e.object_id LEFT JOIN vods v ON v.id = e.vod_id AND v.object_id = e.source_id AND v.app_id = t.app_id WHERE e.object_id = ? AND e.id = ? AND a.name = ?',
            [objectId, epoch, name]);
    }

    // A sprite contains at most four fixed samples in one short epoch span. Check only that
    // envelope, never the entire recording, before reusing any previously emitted sheet.
    async function span(rootId, epoch, from, through) {
        const rows = await db.all(`SELECT a.*, e.source_id, e.vod_id, e.file_key, v.file_path, v.visibility AS vod_visibility
            FROM media_utc_assets a JOIN media_utc_epochs e ON e.id = a.epoch_id
            JOIN media_utc_timelines t ON t.object_id = e.object_id
            JOIN vods v ON v.id = e.vod_id AND v.object_id = e.source_id AND v.app_id = t.app_id
            WHERE e.object_id = ? AND e.id = ? AND a.name <> 'init.mp4' AND a.from_ms >= ? AND a.from_ms <= ?
            ORDER BY a.from_ms LIMIT 81`, [rootId, epoch, from, through]);
        return rows.length > 80 ? [] : rows;
    }

    // A producer must independently associate a UTC witness to a verified
    // indexed sample. Recorder start time and file mtime are never accepted.
    async function calibrate({ objectId, epochId, sourceObjectId, fileKey, sample, timescale, utcAtMs, uncertaintyMs }) {
        if (![sample, timescale, utcAtMs, uncertaintyMs].every(Number.isSafeInteger) || sample < 0 || timescale < 1
            || utcAtMs <= 0 || utcAtMs > 8.64e15 || uncertaintyMs < 0 || uncertaintyMs > 250) return false;
        return db.getDb().tx(async () => {
            const h = await db.get('SELECT object_id FROM media_utc_timelines WHERE object_id = ? FOR UPDATE', [objectId]);
            if (!h) return false;
            const e = await db.get('SELECT * FROM media_utc_epochs WHERE id = ? AND object_id = ? AND source_id = ? AND file_key = ? AND timescale = ?',
                [epochId, objectId, sourceObjectId, fileKey, timescale]);
            if (!e || e.anchor_tick != null || !await db.get("SELECT 1 FROM media_utc_assets WHERE epoch_id = ? AND start_tick = ? AND independent = true", [epochId, sample])) return false;
            await db.run('UPDATE media_utc_epochs SET anchor_tick = ?, anchor_utc_ms = ? WHERE id = ?', [sample, utcAtMs, epochId]);
            const bumped = await bump(objectId);
            await recordRange(objectId, bumped);
            return true;
        });
    }

    async function lockTimeline(objectId) {
        await db.run('INSERT INTO media_utc_timelines (object_id, app_id) SELECT id, app_id FROM media_objects WHERE id = ? ON CONFLICT DO NOTHING', [objectId]);
        return await db.get('SELECT * FROM media_utc_timelines WHERE object_id = ? FOR UPDATE', [objectId]);
    }

    async function fingerprint(obj, signature, { withMarkers = false, range = null, observedRevision } = {}) {
        return db.getDb().tx(async () => {
            // Only when the verified byte set changed, not at request time. Marker writes share this row lock and bump
            // revision themselves, so a snapshot that reads markers inside the same transaction never pairs a stale
            // marker list with a newer revision and a marker write never bumps a second time on the next GET.
            await db.run('INSERT INTO media_utc_timelines (object_id, app_id, signature) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [obj.id, obj.app_id, signature]);
            let h = await db.get('SELECT * FROM media_utc_timelines WHERE object_id = ? AND app_id = ? FOR UPDATE', [obj.id, obj.app_id]);
            // A view that began before a newer write must not publish its stale rows or playable edge under the newer
            // revision (nor overwrite the newer signature). The observed revision is checked under the row lock so the
            // caller can reload; a null observation means no row existed when the view started.
            if (observedRevision !== undefined) {
                const expected = observedRevision == null ? null : Number(observedRevision);
                const current = Number(h.revision);
                if (expected === null ? current !== 1 || h.signature !== signature : current !== expected) {
                    if (withMarkers) {
                        const markers = await db.all('SELECT marker_id, at_ms, kind FROM media_timeline_markers WHERE object_id = ? ORDER BY at_ms, marker_id', [obj.id]);
                        return { ...h, markers, stale: true };
                    }
                    return { ...h, stale: true };
                }
            }
            if (h.signature !== signature) {
                if (h.signature == null) {
                    // A marker write may have created the row and already bumped its revision for this view.
                    await db.run('UPDATE media_utc_timelines SET signature = ? WHERE object_id = ?', [signature, obj.id]);
                    h = await db.get('SELECT * FROM media_utc_timelines WHERE object_id = ?', [obj.id]);
                } else {
                    await db.run('UPDATE media_utc_timelines SET signature = ?, revision = revision + 1, snapshot_at = statement_timestamp() WHERE object_id = ?',
                        [signature, obj.id]);
                    h = await db.get('SELECT * FROM media_utc_timelines WHERE object_id = ?', [obj.id]);
                    await recordRange(obj.id, h, range);
                }
            }
            if (!withMarkers) return h;
            const markers = await db.all('SELECT marker_id, at_ms, kind FROM media_timeline_markers WHERE object_id = ? ORDER BY at_ms, marker_id', [obj.id]);
            return { ...h, markers };
        }, { retries: 1 });
    }

    async function markers(objectId) {
        return await db.all('SELECT marker_id, at_ms, kind FROM media_timeline_markers WHERE object_id = ? ORDER BY at_ms, marker_id', [objectId]);
    }

    async function upsertMarker(objectId, markerId, { at_ms, kind }, actorKey = null) {
        return db.getDb().tx(async () => {
            const head = await lockTimeline(objectId);
            if (!head) throw Object.assign(new Error('Timeline object not found'), { status: 404 });
            const existing = await db.get('SELECT 1 AS found FROM media_timeline_markers WHERE object_id = ? AND marker_id = ? FOR UPDATE', [objectId, markerId]);
            await db.run(`INSERT INTO media_timeline_markers (object_id, marker_id, at_ms, kind, updated_by, updated_at)
                VALUES (?, ?, ?, ?, ?, statement_timestamp())
                ON CONFLICT (object_id, marker_id) DO UPDATE SET at_ms = EXCLUDED.at_ms, kind = EXCLUDED.kind,
                    updated_by = EXCLUDED.updated_by, updated_at = statement_timestamp()`,
            [objectId, markerId, at_ms, kind, actorKey]);
            await db.run('UPDATE media_utc_timelines SET revision = revision + 1, snapshot_at = statement_timestamp() WHERE object_id = ?', [objectId]);
            const row = await db.get('SELECT revision FROM media_utc_timelines WHERE object_id = ?', [objectId]);
            await events.recordTimeline('media.timeline.marker', objectId, {
                object_id: objectId,
                revision: Number(row.revision),
                operation: 'upsert',
                marker: { id: String(markerId), at_ms: Number(at_ms), kind: String(kind) },
            });
            return { created: !existing, revision: Number(row.revision) };
        }, { retries: 1 });
    }

    async function removeMarker(objectId, markerId) {
        return db.getDb().tx(async () => {
            const head = await lockTimeline(objectId);
            if (!head) throw Object.assign(new Error('Timeline object not found'), { status: 404 });
            const existing = await db.get('SELECT marker_id, at_ms, kind FROM media_timeline_markers WHERE object_id = ? AND marker_id = ? FOR UPDATE', [objectId, markerId]);
            if (!existing) return { removed: false, revision: Number(head.revision) };
            await db.run('DELETE FROM media_timeline_markers WHERE object_id = ? AND marker_id = ?', [objectId, markerId]);
            await db.run('UPDATE media_utc_timelines SET revision = revision + 1, snapshot_at = statement_timestamp() WHERE object_id = ?', [objectId]);
            const row = await db.get('SELECT revision FROM media_utc_timelines WHERE object_id = ?', [objectId]);
            await events.recordTimeline('media.timeline.marker', objectId, {
                object_id: objectId,
                revision: Number(row.revision),
                operation: 'remove',
                marker: { id: String(existing.marker_id), at_ms: Number(existing.at_ms), kind: String(existing.kind) },
            });
            return { removed: true, revision: Number(row.revision) };
        }, { retries: 1 });
    }

    return { append, load, physical, asset, span, calibrate, fingerprint, markers, upsertMarker, removeMarker };
}

module.exports = { createStore, sha256, ms };
