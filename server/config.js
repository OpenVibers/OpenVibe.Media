/**
 * OpenVibe.Media — Config
 *
 * Lean env-driven configuration per CONTRACTS.md (Media API v1).
 * Shapes (config.vod.path, config.vod.clipsPath, config.thumbnails.path)
 * are kept compatible with the inherited vod/thumbnail modules.
 */
require('dotenv').config();

const path = require('path');

function intEnv(name, fallback) {
    const v = parseInt(process.env[name] || '', 10);
    return Number.isFinite(v) ? v : fallback;
}

/** A decimal setting clamped to [min, max]; empty or not a number: the fallback (0 is a number, not "unset"). */
function numEnv(name, fallback, min, max) {
    const raw = String(process.env[name] ?? '').trim();
    const v = raw === '' ? NaN : Number(raw);
    return Math.max(min, Math.min(max, Number.isFinite(v) ? v : fallback));
}

const config = {
    port: intEnv('PORT', 4100),
    host: process.env.HOST || '0.0.0.0',
    nodeEnv: process.env.NODE_ENV || 'development',
    publicUrl: (process.env.MEDIA_PUBLIC_URL || 'https://openvibe.media').replace(/\/$/, ''),
    // A recording or clip made private: its old picture addresses are purged from Cloudflare's cache
    // (server/thumbnails/private-pictures.js). A Cache Purge-only token and openvibe.media's zone id; unset = off.
    cloudflare: {
        purgeToken: process.env.MEDIA_CLOUDFLARE_PURGE_TOKEN || '',
        zoneId: process.env.MEDIA_CLOUDFLARE_ZONE_ID || '',
    },

    // PostgreSQL (ADR-035): DATABASE_URL serves (PgBouncer), DATABASE_DIRECT_URL migrates (owner). Without them,
    // development uses an embedded PGlite database in data/pglite (MEDIA_PGLITE_DIR overrides it).
    db: {
        url: process.env.DATABASE_URL || '',
        directUrl: process.env.DATABASE_DIRECT_URL || '',
    },
    // The service's data directory (MEDIA_DATA_DIR): reports and drills are written under it.
    dataDir: process.env.MEDIA_DATA_DIR || './data',
    // Valkey (ADR-035): per-actor limit counters shared across processes; without it they count in this process.
    valkey: { url: process.env.VALKEY_URL || '', prefix: process.env.VALKEY_PREFIX || 'ov:media:' },
    // Placement demand (F2.4): the region tag on hotness counters. One Media host is one region today.
    demand: { region: process.env.MEDIA_DEMAND_REGION || 'local' },

    vod: {
        path: process.env.VOD_PATH || './data/vods',
        clipsPath: process.env.CLIPS_PATH || './data/clips',
        maxSizeMb: intEnv('MAX_VOD_SIZE_MB', 2048),
        // While an MP4 recording is written, its DVR is the playlist over the file itself (/v/:id/dvr.m3u8,
        // vod/fmp4-index.js). VOD_DVR_SNAPSHOT_MP4=0 also stops the periodic seekable copy of MP4 recordings (a full
        // copy-remux each pass: twice the disk and the I/O) once every DVR player reads the playlist. WebM keeps it.
        dvrSnapshotMp4: process.env.VOD_DVR_SNAPSHOT_MP4 !== '0',
    },
    pastes: {
        path: process.env.PASTES_PATH || './data/pastes',
        // OpenVibe.Community is the paste authority (2026-09-22): Media's /p/:slug and
        // /p/:slug/raw only redirect there. The origin of Community's paste URLs; the
        // default keeps the redirect working with no env var set.
        movedTo: String(process.env.PASTES_MOVED_TO || 'https://openvibe.community').replace(/\/+$/, ''),
    },
    assets: {
        path: process.env.ASSETS_PATH || './data/assets',
    },
    // C2PA credentials for published thumbnails (server/c2pa/sign.js): a configured c2patool signs the stored
    // thumbnail JPEG with the deployment's cert chain + key. All unset (the default) = thumbnails served unsigned.
    c2pa: {
        tool: process.env.MEDIA_C2PA_TOOL || '',
        cert: process.env.MEDIA_C2PA_CERT || '',
        key: process.env.MEDIA_C2PA_KEY || '',
        signer: process.env.MEDIA_C2PA_SIGNER || '',
        generator: process.env.MEDIA_C2PA_GENERATOR || 'OpenVibe Media pipeline',
        settings: process.env.MEDIA_C2PA_SETTINGS || '',
    },
    thumbnails: {
        path: process.env.THUMBNAILS_PATH || './data/thumbnails',
        // Resized and re-encoded thumbnails (GET /t/:id?w=&fmt=, server/thumbnails/variants.js): a rebuildable cache,
        // least recently used dropped over its budget.
        variants: {
            path: process.env.THUMBNAIL_VARIANTS_PATH || '',
            maxBytes: intEnv('MEDIA_THUMB_VARIANTS_MAX_BYTES', 512 * 1024 * 1024),
            concurrency: Math.max(1, intEnv('MEDIA_THUMB_VARIANTS_CONCURRENCY', 2)),
        },
    },
    files: {
        path: process.env.FILES_PATH || './data/files',
        maxSizeMb: intEnv('MAX_FILE_SIZE_MB', 256),
    },

    // Composer attachments (server/attachments/routes.js): one person's file before it is sent. An unkept one
    // expires after 24 hours; a keep moves it to the kept window. Bytes live under ATTACHMENTS_PATH/<att_…>/.
    attachments: {
        path: process.env.ATTACHMENTS_PATH || './data/attachments',
        ttlHours: intEnv('MEDIA_ATTACHMENT_TTL_HOURS', 24),
        keepDays: intEnv('MEDIA_ATTACHMENT_KEEP_DAYS', 30),
        // The web copy of a video no browser can play as it is (server/attachments/playback.js,
        // docs/attachments.md). Off, every video is served as it was uploaded.
        playback: {
            enabled: !['0', 'false', 'off'].includes(String(process.env.MEDIA_ATTACHMENT_PLAYBACK_ENABLED || '').toLowerCase()),
            maxSeconds: Math.max(0, intEnv('MEDIA_ATTACHMENT_PLAYBACK_MAX_SECONDS', 14400)),
            maxHeight: Math.max(240, intEnv('MEDIA_ATTACHMENT_PLAYBACK_MAX_HEIGHT', 1080)),
            maxFps: Math.max(1, intEnv('MEDIA_ATTACHMENT_PLAYBACK_MAX_FPS', 60)),
            crf: Math.min(51, Math.max(0, intEnv('MEDIA_ATTACHMENT_PLAYBACK_CRF', 23))),
            preset: process.env.MEDIA_ATTACHMENT_PLAYBACK_PRESET || 'veryfast',
            threads: Math.min(16, Math.max(1, intEnv('MEDIA_ATTACHMENT_PLAYBACK_THREADS', 2))),
        },
    },

    // Canonical object model (Wave 4): native v2 uploads, signed delivery, retention,
    // and the public playback object-size invariant (policy, not a copied constant).
    objects: {
        path: process.env.OBJECTS_PATH || './data/objects',
        maxUploadMb: intEnv('MEDIA_OBJECT_MAX_MB', 256),          // single-part upload limit
        retentionDays: intEnv('MEDIA_DELETE_RETENTION_DAYS', 30),  // soft-deleted bytes kept this long
        signingSecret: process.env.MEDIA_SIGNING_SECRET || '',
        signedUrlTtlS: intEnv('MEDIA_SIGNED_URL_TTL_S', 300),
        uploadTokenTtlS: intEnv('MEDIA_UPLOAD_TOKEN_TTL_S', 3600),
        publicMaxMb: intEnv('MEDIA_PUBLIC_OBJECT_MAX_MB', 500),
        publicTargetMb: intEnv('MEDIA_PUBLIC_OBJECT_TARGET_MB', 256),
        publicWarnMb: intEnv('MEDIA_PUBLIC_OBJECT_WARN_MB', 384),
        // Multipart uploads (server/objects/multipart.js): parts are stored locally and assembled at complete.
        multipartMaxMb: intEnv('MEDIA_MULTIPART_MAX_MB', 20480),         // largest object a multipart upload may declare
        multipartMinPartMb: intEnv('MEDIA_MULTIPART_MIN_PART_MB', 5),    // every part but the last is at least this
        multipartMaxPartMb: intEnv('MEDIA_MULTIPART_MAX_PART_MB', 256),
        multipartDefaultPartMb: intEnv('MEDIA_MULTIPART_PART_MB', 64),
        multipartTtlHours: intEnv('MEDIA_MULTIPART_TTL_HOURS', 24),      // an unfinished session's parts are purged after this
        uploadMinFreeMb: intEnv('MEDIA_UPLOAD_MIN_FREE_MB', 10240),      // multipart needs 2x its size free plus this
        // Namespaces and quotas (server/objects/namespaces.js): an upload holds its quota reservation this long
        // after its last step (init, a fresh URL, the bytes); then the hourly sweep fails it and frees its bytes.
        reservationHours: Math.max(1, intEnv('MEDIA_UPLOAD_RESERVATION_HOURS', 72)),
        maxChildNamespaces: Math.max(0, intEnv('MEDIA_NAMESPACE_MAX_CHILDREN', 100)),   // children per tenant
    },

    // On-demand frames (server/frames/service.js, docs/on-demand-frames.md): with MEDIA_FRAMES_STRIP_PENDING=1 a strip
    // that runs out of its work budget answers 202 with the frames it finished (or a status-only pending strip)
    // instead of 503. Off (the default) keeps the 503. With MEDIA_FRAMES_PENDING_AFTER_MS > 0 a single-frame read
    // waits at most that long; a rebuild still running then answers 202 frames.pending with Retry-After while the
    // work goes on. 0 (the default) keeps waiting for the whole work deadline.
    frames: {
        stripPending: process.env.MEDIA_FRAMES_STRIP_PENDING === '1',
        pendingAfterMs: Math.max(0, intEnv('MEDIA_FRAMES_PENDING_AFTER_MS', 0)),
    },

    // Per-actor limits at the capability boundaries (server/actor-limits.js, roadmap WS-R task 4): what a
    // read route allows each caller. Uploads, deletes and jobs set tighter numbers where they are mounted.
    limits: {
        minute: Math.max(1, intEnv('MEDIA_LIMITS_MINUTE', 120)),
        hour: Math.max(1, intEnv('MEDIA_LIMITS_HOUR', 3000)),
    },

    // Job system (server/jobs/; docs/object-model.md#jobs).
    // Segment-native video (docs/media-fabric.md §3, F3.1/F3.3): the object.cmaf and object.pack jobs and the HLS playlists read from
    // media_timeline (/o/:id/master.m3u8, /o/:id/source/…). Off by default: off, the job is refused and the routes 404.
    hls: {
        // Ask 288 explicitly enables the opening tier. Zero is the owner's off switch.
        startupSeconds: Math.min(300, Math.max(0, intEnv('MEDIA_HLS_STARTUP_SECONDS', 180))),
        enabled: ['1', 'true', 'on'].includes(String(process.env.MEDIA_HLS_ENABLED || '').toLowerCase()),
        transcode: ['1', 'true', 'on'].includes(String(process.env.MEDIA_CMAF_TRANSCODE || '').toLowerCase()),
        transcodeMaxSeconds: Math.max(0, intEnv('MEDIA_CMAF_TRANSCODE_MAX_SECONDS', 14400)),
        // libx264 threads for one transcode (2 on a 4-core host leaves room for live streams; it also runs at nice 15).
        transcodeThreads: Math.min(16, Math.max(1, intEnv('MEDIA_CMAF_TRANSCODE_THREADS', 2))),
        localMaxBytes: Math.max(0, intEnv('MEDIA_TIMELINE_LOCAL_MAX_BYTES', 10 * 1024 ** 3)),
        localMinFreeBytes: Math.max(0, intEnv('MEDIA_TIMELINE_LOCAL_MIN_FREE_BYTES', 8 * 1024 ** 3)),
        backfillPerHour: Math.max(0, intEnv('MEDIA_HLS_BACKFILL_PER_HOUR', 20)),
        // Lifetime of a signed playlist (purpose 'hls', accepted only by the HLS routes): 60 s to 12 h, 6 h by default.
        playlistTtlS: Math.min(43200, Math.max(60, intEnv('MEDIA_HLS_PLAYLIST_TTL_S', 21600))),
        // On-demand renditions (docs/media-fabric.md §5/F4): the rendition.create job and the extra master-playlist
        // variants. Also needs `enabled`; off by default, so no new rendition is cut or queued (an existing one serves).
        renditions: ['1', 'true', 'on'].includes(String(process.env.MEDIA_RENDITIONS || '').toLowerCase()),
        // Materialized clips (docs/materialized-clips.md/F3.6): with `enabled` and a source that has a source timeline,
        // clip.cut copies the source's interior segments into the clip's own rows and re-encodes only the two window
        // edges, instead of the full re-encode. Off by default: every clip is cut exactly as before.
        materialized: ['1', 'true', 'on'].includes(String(process.env.MEDIA_MATERIALIZED_CLIPS || '').toLowerCase()),
    },

    jobs: {
        enabled: !['0', 'false', 'off'].includes(String(process.env.MEDIA_JOBS_ENABLED || '').toLowerCase()),
        pollMs: intEnv('MEDIA_JOBS_POLL_MS', 5000),
        lightConcurrency: Math.max(1, intEnv('MEDIA_JOBS_LIGHT_CONCURRENCY', 2)),   // thumbnails, scans
        heavyConcurrency: Math.max(1, intEnv('MEDIA_JOBS_HEAVY_CONCURRENCY', 1)),   // split, remux
        finalizeConcurrency: Math.max(1, intEnv('MEDIA_JOBS_FINALIZE_CONCURRENCY', 1)),   // vod.finalize retries
        clipsConcurrency: Math.max(1, intEnv('MEDIA_JOBS_CLIPS_CONCURRENCY', 2)),   // clip.cut (runs while recording)
        playbackConcurrency: Math.max(1, intEnv('MEDIA_JOBS_PLAYBACK_CONCURRENCY', 1)),   // attachment.playback (the composer's web copy)
        soundConcurrency: Math.max(1, intEnv('MEDIA_JOBS_SOUND_CONCURRENCY', 1)),   // sound.render (runs while recording)
        // Heavy jobs wait while a recording is running (as the health job does), unless this is on.
        heavyWhileRecording: ['1', 'true', 'on'].includes(String(process.env.MEDIA_JOBS_HEAVY_WHILE_RECORDING || '').toLowerCase()),
        // … but no longer than this many minutes each (0 = as long as recordings run). Somebody streams nearly all day, so
        // new recordings had no timeline for hours, and at the per-tenant cap the next requests were refused.
        heavyMaxWaitMin: Math.max(0, intEnv('MEDIA_JOBS_HEAVY_MAX_WAIT_MIN', 60)),
        // Ask the host before batch work (server/jobs/headroom.js): e.g. `ovhost headroom --json`. Empty (default) = never
        // ask, batch work runs as before. On, the heavy lane, the tiering sweep's R2 promotions and routine VOD offloads
        // to B2 wait while it says defer; when it says storage offload, finished recordings move to B2 after a few hours.
        headroomCmd: String(process.env.MEDIA_HEADROOM_CMD || '').trim(),
        headroomCacheS: Math.max(10, intEnv('MEDIA_HEADROOM_CACHE_S', 60)),
        leaseS: Math.max(30, intEnv('MEDIA_JOBS_LEASE_S', 120)),
        // The size-invariant validator runs this often (hours; 0 = only on demand). It proposes jobs, never runs them.
        invariantScanHours: intEnv('MEDIA_INVARIANT_SCAN_HOURS', 24),
        // The missing-picture backfill (server/jobs/thumbnail.js sweepMissing): a small batch this often
        // (minutes; 0 = never). It queues the existing thumbnail.regenerate jobs for stored VODs whose
        // picture is missing or gone, so the home's replay rows stop showing a grey 1×1.
        thumbnailBackfillMin: intEnv('MEDIA_THUMBNAIL_BACKFILL_MIN', 2),
        thumbnailBackfillBatch: Math.max(1, Math.min(20, intEnv('MEDIA_THUMBNAIL_BACKFILL_BATCH', 10))),
        // The one-time redo of black pictures of the last 30 days (server/jobs/thumbnail.js sweepDarkRedo), one job at a
        // time on the backfill's clock. Off by default.
        thumbnailDarkRedo: ['1', 'true', 'on'].includes(String(process.env.MEDIA_THUMBNAIL_DARK_REDO || '').toLowerCase()),
        // The hover-preview backfill (server/jobs/preview.js sweepMissing): a small batch this often (minutes; 0 =
        // never), newest items first. Each is a 6 s 320 px encode in the light lane.
        previewBackfillMin: intEnv('MEDIA_PREVIEW_BACKFILL_MIN', 5),
        previewBackfillBatch: Math.max(1, Math.min(10, intEnv('MEDIA_PREVIEW_BACKFILL_BATCH', 2))),
        // The media enrichment backfill (server/jobs/enrich-backfill.js): seek sprites for ready videos, live then new
        // then older ones, this often (minutes; 0 = never, the default). At most BATCH of its jobs queued or running at
        // a time; NEW_HOURS is how recent an object must be to go before the backfill.
        enrichBackfillMin: Math.max(0, intEnv('MEDIA_ENRICH_BACKFILL_MIN', 0)),
        enrichBackfillBatch: Math.max(1, Math.min(20, intEnv('MEDIA_ENRICH_BACKFILL_BATCH', 4))),
        enrichNewHours: Math.max(1, intEnv('MEDIA_ENRICH_NEW_HOURS', 24)),
        // The older objects' pace (enrich-backfill.js backfillGate): at most this many of their jobs queued in any hour, one
        // at a time; 0 pauses them (live and new work goes on). Only with the backfill on (MEDIA_ENRICH_BACKFILL_MIN).
        enrichBackfillPerHour: Math.max(0, Math.min(600, intEnv('MEDIA_ENRICH_BACKFILL_PER_HOUR', 30))),
        // The same step queued the moment a video of at least 20 s is ready (a recording finalized, a clip cut, an upload
        // completed) instead of on the timed run (enrich-backfill.js queueReady): the hover pictures of every new
        // recording and clip. On by default since 12-28 (a new file is on this disk: no store read); 0 turns it off.
        enrichOnReady: !['0', 'false', 'off'].includes(String(process.env.MEDIA_ENRICH_ON_READY || '').toLowerCase()),
        // While no work machine takes the heavy jobs (work-machine.js), this server makes the hover pictures of new public
        // and unlisted recordings itself (server/jobs/stand-in.js): one at a time, nice 19, idle disk class, only on the
        // host's headroom answer "run", at most STAND_IN_CPU_SHARE of one core on average, and only for recordings up to
        // STAND_IN_MAX_HOURS long (a longer one waits for the machine). On by default; 0 turns it off.
        standIn: !['0', 'false', 'off'].includes(String(process.env.MEDIA_STAND_IN_PICTURES || '').toLowerCase()),
        // A number in the documented range is taken as it is (0 hours: nothing is made here; a share under 0.05 is 0.05);
        // only an empty or non-numeric value is the default.
        standInMaxHours: numEnv('MEDIA_STAND_IN_MAX_HOURS', 8, 0, 48),
        standInCpuShare: numEnv('MEDIA_STAND_IN_CPU_SHARE', 0.25, 0.05, 1),
        retentionDays: intEnv('MEDIA_JOBS_RETENTION_DAYS', 30),     // finished thumbnail jobs are pruned after this
    },

    // Scheduled copy verification (server/objects/verify-job.js; docs/object-model.md#scheduled-verification).
    verify: {
        enabled: !['0', 'false', 'off'].includes(String(process.env.MEDIA_VERIFY_ENABLED || '').toLowerCase()),
        intervalMin: intEnv('MEDIA_VERIFY_INTERVAL_MIN', 10),     // one batch this often
        batch: intEnv('MEDIA_VERIFY_BATCH', 50),                  // objects per run (least recently verified first)
        hashMaxMb: intEnv('MEDIA_VERIFY_HASH_MAX_MB', 64),        // sha256 local copies up to this size (objects with a content_hash)
        maxReuploads: intEnv('MEDIA_VERIFY_MAX_REUPLOADS', 2),    // missing remote copies restored from a good local copy, per run
        repairCorrupt: ['1', 'true', 'on'].includes(String(process.env.MEDIA_VERIFY_REPAIR_CORRUPT || '').toLowerCase()),
    },

    // Owner subjects (server/objects/owner-subject-job.js): objects that name only an app-local owner get
    // the owner's Network subject (usr_…) on the next run.
    ownerSubject: {
        enabled: !['0', 'false', 'off'].includes(String(process.env.MEDIA_OWNER_SUBJECT_SYNC || '').toLowerCase()),
        intervalMin: intEnv('MEDIA_OWNER_SUBJECT_INTERVAL_MIN', 10),
    },

    // Where POST /vods/:id/ingest/rtmp may make ffmpeg connect (an SSRF guard): host:port entries, or
    // host:low-high for a range of ports. By default Live's RTMP server on this host, and the loopback
    // play ports OpenRestream's RTMP workers take (OPENRE_RTMP_INTERNAL_PORT_MIN..MAX, 19360-19399):
    // its recordings are pulled from there. A URL without a port means 1935 (rtmp) / 443 (rtmps).
    rtmpPull: {
        allow: String(process.env.MEDIA_RTMP_PULL_ALLOW || '127.0.0.1:1935,localhost:1935,[::1]:1935,127.0.0.1:19360-19399')
            .split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
    },

    // Where POST /vods/:id/ingest/mpegts may pull an MPEG-TS stream over plain HTTP (the same SSRF guard, same
    // entry shapes). By default the loopback ports Live's JSMPEG relay listens on (9710-9899). Media itself makes
    // the request, follows no redirect and hands ffmpeg only the bytes. A URL without a port means 80.
    mpegtsPull: {
        allow: String(process.env.MEDIA_MPEGTS_PULL_ALLOW || '127.0.0.1:9710-9899')
            .split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
    },

    rtp: {
        portMin: intEnv('RTP_PORT_MIN', 12000),
        portMax: intEnv('RTP_PORT_MAX', 12199),
    },

    network: {
        url: (process.env.OV_NETWORK_URL || 'https://openvibe.network').replace(/\/$/, ''),
        internalUrl: (process.env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000').replace(/\/$/, ''),
    },

    // OpenVibe.AI, for the picture-orientation detector (server/images/ai-orientation.js): Media asks the
    // `pics.orientation` workflow with its own Network service token. The internal URL defaults to the host's own
    // AI service; with no OV_OAUTH_CLIENT_SECRET there is no token and the detector stays off.
    ai: {
        internalUrl: (process.env.OV_AI_INTERNAL_URL || 'http://127.0.0.1:4700').replace(/\/$/, ''),
        audience: process.env.OV_AI_AUDIENCE || 'openvibe.ai',
        clientId: process.env.OV_OAUTH_CLIENT_ID || 'media',
        clientSecret: process.env.OV_OAUTH_CLIENT_SECRET || '',
        timeoutMs: intEnv('MEDIA_AI_TIMEOUT_MS', 60000),
    },
    orientation: {
        // On upload and in the batch script; MEDIA_ORIENTATION=off stops both. Whether a picture is actually turned
        // is the owner's setting in AI (off by default), not this one.
        enabled: !['0', 'false', 'off'].includes(String(process.env.MEDIA_ORIENTATION || '').toLowerCase()),
        batch: Math.max(1, Math.min(500, intEnv('MEDIA_ORIENTATION_BATCH', 50))),
    },

    // Usage readings → OpenVibe.Billing (plan T5 step 14; server/billing.js). Off by default:
    // MEDIA_BILLING_INTERVAL_MS=0 starts no timer and aggregates/sends nothing. With an interval but no
    // OV_BILLING_URL (or no OV_OAUTH_CLIENT_SECRET) readings are aggregated and stay queued in billing_readings.
    billing: {
        intervalMs: Math.max(0, intEnv('MEDIA_BILLING_INTERVAL_MS', 0)),
        url: (process.env.OV_BILLING_URL || process.env.OV_BILLING_INTERNAL_URL || '').replace(/\/$/, ''),
        audience: process.env.OV_BILLING_AUDIENCE || 'openvibe.billing',
        clientId: process.env.OV_OAUTH_CLIENT_ID || 'media',
        clientSecret: process.env.OV_OAUTH_CLIENT_SECRET || '',
        timeoutMs: intEnv('MEDIA_BILLING_TIMEOUT_MS', 10000),
    },

    // IndexNow (openvibe-shared/indexnow): a key makes search engines recrawl a public page when it
    // appears or changes (the key file is served at /<key>.txt). Unset: off, no key file, nothing sent.
    indexnow: { key: String(process.env.INDEXNOW_KEY || '').trim() },

    apps: {
        // Developer-project tenants (ADR-014), created on first use by an app token: default quotas.
        // Applied when the tenant is created; an operator can change apps.quota_bytes afterwards.
        projectQuotaMb: Math.max(1, intEnv('MEDIA_APP_TENANT_QUOTA_MB', 1024)),
        sandboxQuotaMb: Math.max(1, intEnv('MEDIA_APP_SANDBOX_QUOTA_MB', 100)),
    },
};

// Resolve all storage paths to absolute
for (const p of ['path']) {
    config.vod[p] = path.resolve(config.vod[p]);
}
config.vod.clipsPath = path.resolve(config.vod.clipsPath);
config.pastes.path = path.resolve(config.pastes.path);
config.assets.path = path.resolve(config.assets.path);
config.thumbnails.path = path.resolve(config.thumbnails.path);
config.thumbnails.variants.path = path.resolve(config.thumbnails.variants.path || path.join(path.dirname(config.thumbnails.path), 'thumbnail-variants'));
// Variants of public image objects (GET /o/:id?w=&fmt=), beside the thumbnail variants, with the same budget each.
config.thumbnails.variants.objectsPath = path.resolve(process.env.OBJECT_VARIANTS_PATH || path.join(path.dirname(config.thumbnails.path), 'object-variants'));
config.files.path = path.resolve(config.files.path);
config.objects.path = path.resolve(config.objects.path);
config.dataDir = path.resolve(config.dataDir);

module.exports = config;
