'use strict';

const crypto = require('node:crypto');
const db = require('../db/database');
const model = require('../objects/model');
const recordings = require('../vod/recordings');
const { safe } = require('./access');

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const ms = (ticks, scale) => Math.round(ticks / scale * 1000);
const MAX_ASSETS = 28800; // bounded 8 h at one part per second; older content uses object HLS

function createStore({ now = Date.now, notify = async () => {} } = {}) {
    async function bump(id) {
        await db.run('UPDATE media_utc_timelines SET revision = revision + 1, snapshot_at = statement_timestamp() WHERE object_id = ?', [id]);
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
            if (published) await bump(rec.id);
            // Coalesced post-commit invalidation; no per-part outbox event.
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

    async function load(objectId, source = null) {
        const head = await db.get('SELECT t.*, r.state FROM media_utc_timelines t JOIN media_recordings r ON r.object_id = t.object_id WHERE t.object_id = ?', [objectId]);
        if (!head) return null;
        const args = [head.app_id, objectId];
        if (source) args.push(source.id, source.vodId);
        const rows = await db.all('SELECT a.*, e.source_id, e.vod_id, e.file_key, e.first_tick, e.timescale, e.elapsed_ms, e.anchor_tick, e.anchor_utc_ms, v.file_path, v.visibility AS vod_visibility FROM media_utc_epochs e JOIN media_utc_assets a ON a.epoch_id = e.id LEFT JOIN vods v ON v.id = e.vod_id AND v.object_id = e.source_id AND v.app_id = ? WHERE e.object_id = ?' +
            (source ? ' AND e.source_id = ? AND e.vod_id = ?' : '') + ' ORDER BY e.elapsed_ms, e.id, a.from_ms, a.file_offset LIMIT ?', [...args, MAX_ASSETS + 1]);
        if (rows.length > MAX_ASSETS) return { head, rows: [] }; // never misstate an incomplete index
        return { head, rows };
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
            await bump(objectId);
            return true;
        });
    }

    async function fingerprint(obj, signature) {
        return db.getDb().tx(async () => {
            // Only when the verified byte set changed, not at request time.
            await db.run('INSERT INTO media_utc_timelines (object_id, app_id, signature) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [obj.id, obj.app_id, signature]);
            const h = await db.get('SELECT * FROM media_utc_timelines WHERE object_id = ? AND app_id = ? FOR UPDATE', [obj.id, obj.app_id]);
            if (h.signature !== signature) {
                await db.run('UPDATE media_utc_timelines SET signature = ?, revision = revision + 1, snapshot_at = statement_timestamp() WHERE object_id = ?',
                    [signature, obj.id]);
                return db.get('SELECT * FROM media_utc_timelines WHERE object_id = ?', [obj.id]);
            }
            return h;
        }, { retries: 1 });
    }

    return { append, load, physical, asset, span, calibrate, fingerprint };
}

module.exports = { createStore, sha256, ms };
