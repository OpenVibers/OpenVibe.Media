/**
 * OpenVibe.Media — service entrypoint (port 4100)
 *
 * Multi-tenant media service: VOD ingest/recording (RTMP pull, RTP, browser
 * chunks), local/B2/R2 storage tiering with presigned-302 playback, clips,
 * files, thumbnails, legacy screenshot redirects, and OpenVibe.Events announcements. See CONTRACTS.md
 * (Media API v1) and README.md.
 */
'use strict';

// Restore-drill mode (MEDIA_DRILL=1, `ovhost drill media`): refuse an unsafe environment before the
// database is opened, then cut every way out of the process but its own HTTP port. The instance
// serves reads from a restored copy of the database, never opens a stored file and starts nothing else
// (server/drill.js).
require('dotenv').config();
const drill = require('./drill');
if (drill.enabled) {
    try {
        drill.assertSafe();
    } catch (err) {
        console.error(`[Drill] ${err.message}`);
        process.exit(1);
    }
    drill.installGuards();
    console.log(`[Drill] MEDIA_DRILL: restore-drill instance on ${process.env.HOST}:${process.env.PORT}, database ${(() => { try { const u = new URL(process.env.DATABASE_URL); return `${u.hostname}:${u.port || 5432}${u.pathname}`; } catch { return '(unset)'; } })()}. Reads only; no stored bytes, background work or outbound connections.`);
}

const fs = require('fs');
const express = require('express');
const { gracefulStop, telemetry } = require('openvibe-sdk/service');
const { createPgTelemetrySink, startTelemetryRetention } = require('openvibe-sdk/telemetry');
const config = require('./config');
const db = require('./db/database');
const auth = require('./auth');
const { createIndexNow, KEY_RE } = require('openvibe-shared/indexnow');

// Tests take the app and the server once the boot has finished: require('./server/index.js').ready.
const ready = (async () => {
    // ── Bootstrap ────────────────────────────────────────────────

    // A drill creates no storage directory (it writes no file) and seeds nothing: the copy is production's.
    if (!drill.enabled) {
        for (const dir of [config.vod.path, config.vod.clipsPath, config.pastes.path, config.thumbnails.path, config.files.path, config.objects.path]) {
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        }
    }

    // PostgreSQL first (migrations run as the owner), then what reads it before the app serves: Network's token cutoffs
    // (isRevoked() is synchronous) and the two revisioned tier policies (their get() reads memory).
    await db.initDb();
    // D11: load the configuration store, reseal old plaintext under the KEK, then blank the legacy secret copy
    // it holds. A restore drill writes nothing (MEDIA_DRILL).
    await require('./admin/site-config').init({ adopt: !drill.enabled });
    // Valkey (ADR-035): per-actor limit counters shared across processes (not in a drill: it connects nowhere).
    const valkey = !drill.enabled && config.valkey.url ? require('openvibe-sdk/valkey').createValkey({ url: config.valkey.url, prefix: config.valkey.prefix }) : null;
    require('./actor-limits').useValkey(valkey);
    // Demand rollups (F2.4, placement/demand.js): reads per object × region × 5-minute bucket on the same handle.
    require('./placement/demand').useValkey(valkey);
    if (!drill.enabled) await require('./revocations').load();
    // A restore drill's copy may predate sounds: which of its objects are renders is read once, before it serves
    // (derive.isSoundRender cannot wait for it; sounds/schema.js).
    else await require('./sounds/schema').schema();
    await require('./vod/tier-config').init(require('./vod/vod-storage').DEFAULTS);
    await require('./objects/tier-policy').init();
    await require('./placement/cost-tiers').init();
    await require('./placement/storage-policy').init();   // per-class sweep budgets and residency; before the tiering sweep starts
    // Placement core (F1 part A): the provider registry, signals + router. Boot the cheap live
    // health loop after the DB is open (it reads memory only) and the router is wired in.
    if (!drill.enabled) {
        try { await require('./placement/providers').probeAll(); } catch (err) { console.warn('[Placement] initial probe failed:', err.message); }
        try { require('./placement/providers').startHealthLoop(); } catch (err) { console.warn('[Placement] health loop did not start:', err.message); }
    }
    if (!drill.enabled) {
        await auth.ensureTokenOnlyApps();  // the first-party tenants, reached only with Network service tokens (C-71)
        auth.startJwksRefresh();     // a drill asks Network for nothing (app keys still verify against the copy)
    }

    const app = express();
    // Times leave with their zone (openvibe.design rule 148): the SQLite-era text columns are UTC.
    app.use(require('./iso-times').isoJsonTimes);
    // GET /openapi.json (SEO-3): this service's public API as OpenAPI 3.1, generated from the contracts
    // (openvibe-contracts); the operations they mark internal-only are left out.
    app.get('/openapi.json', (_req, res) => {
        const doc = require('openvibe-contracts').openapi.document('media');
        if (!doc) return res.status(404).type('text/plain').send('No API document.');
        const METHODS = new Set(['get', 'put', 'post', 'delete', 'patch', 'head', 'options']);
        const paths = {};
        for (const [p, item] of Object.entries(doc.paths || {})) {
            const kept = {};
            for (const [k, op] of Object.entries(item || {})) {
                if (!METHODS.has(k)) { kept[k] = op; continue; }
                const vis = [].concat((op && op['x-openvibe-visibility']) || []);
                if (vis.length && vis.every((v) => v === 'internal')) continue;
                kept[k] = op;
            }
            if (Object.keys(kept).some((k) => METHODS.has(k))) paths[p] = kept;
        }
        res.set('Cache-Control', 'public, max-age=3600').set('Access-Control-Allow-Origin', '*').json({ ...doc, paths });
    });
    app.disable('x-powered-by');   // the framework is nobody's business (it was in every answer)
    // Only the local reverse proxy (nginx on this host) is trusted to say who the client is: req.ip is
    // its X-Forwarded-For for loopback peers and the socket address for anyone else, so a direct caller
    // cannot pick its own IP (views, rate limits). `true` trusted every peer's header.
    app.set('trust proxy', require('./client-ip').TRUST_PROXY);
    // Metrics first, so every route below is measured (GET /metrics: loopback callers only).
    const release = require('openvibe-shared/release').createRelease({ service: 'media', root: require('path').join(__dirname, '..') });
    const observability = require('./observability');
    const instrumented = observability.instrument(app, { release: release.release });
    app.use(telemetry.middleware);   // request telemetry: a no-op until telemetry.init() below (never under a drill)
    // Per-actor limit refusals (server/actor-limits.js) are counted there: media_rate_limited_total.
    require('./actor-limits').bindMetrics(instrumented.registry);
    // A restore-drill instance answers reads only: 403 for every other method, on every path (before the
    // raw-body upload routes below).
    if (drill.enabled) app.use(drill.readOnly);
    // Object API v2 content uploads read the raw request body, so they sit ahead of the body parsers.
    app.put('/api/v2/:app/objects/:id/content', ...require('./objects/routes').contentHandlers);
    app.put('/api/v2/:app/objects/:id/multipart/:uploadId/parts/:n', ...require('./objects/routes').partHandlers);
    // Network's sign-out-everywhere cutoffs (server/revocations.js): signed, loopback-only. Before the JSON
    // parser, which would consume the raw body the signature is over.
    app.post('/internal/events', ...require('./revocations').handler());
    // The S3 surface (ADR-031, server/s3/routes.js) answers every request whose Host is an S3 host (MEDIA_S3_HOSTS,
    // s3.openvibe.media): nginx's vhost passes the request line untouched, because the client signed that exact path.
    // It reads raw bodies (PutObject, aws-chunked), so it sits ahead of the JSON parser. The zone and access-key doors
    // carry their own parsers and service-token guards.
    const s3 = require('./s3/routes');
    app.use((req, res, next) => (s3.isS3Host(req) ? s3(req, res, next) : next()));
    // Public streaming capability discovery (Streaming Core order step 8): anonymous metadata before the
    // credentialed API and page routes; HLS/transcode follow Media's runtime flags.
    require('./streaming-capabilities').mountPublicCapabilities(app, { config, contracts: require('openvibe-contracts') });
    app.use('/internal/zones', require('./s3/admin-routes').internalRouter());
    app.use('/api/v1/projects/:project/access-keys', require('./s3/admin-routes').keysRouter());
    app.use(express.json({ limit: '2mb' }));

    // IndexNow (openvibe-shared/indexnow): created once at boot from INDEXNOW_KEY. Unset → off, the
    // key file is not mounted and nothing is sent. When set, GET /<key>.txt is the key file engines
    // fetch before they accept a ping; the module owns the batching and the POST itself. The host and
    // key are operator configuration (MEDIA_PUBLIC_URL / INDEXNOW_KEY), never a tenant or a user URL.
    // A malformed key (createIndexNow refuses anything but 8–128 alphanumerics) disables IndexNow
    // instead of crashing the service at boot; the watch-page transitions still call the notifier,
    // which no-ops while disabled.
    let indexnow;
    try {
        indexnow = createIndexNow({ host: config.publicUrl, key: config.indexnow.key, cooldownMs: 0 }); // transitions are rare; the sitemap pings on each indexable one (02:37)
    } catch (err) {
        console.warn(`[IndexNow] disabled: ${err.message}`);
        indexnow = createIndexNow({ host: config.publicUrl, key: '' });
    }
    app.locals.indexnow = indexnow;
    require('./indexnow-notify').use(indexnow);
    // Mount on the key itself, not on `enabled`: enabled also goes false while sending is
    // silenced (NODE_ENV=test, drills), and the key file is public in both (the indexnow test).
    if (indexnow.enabled || KEY_RE.test(config.indexnow.key || '')) app.use(indexnow.keyFile);

    // ── Visitor sign-in (OAuth client `media` on the Network; same module as Community/Tools) ──
    // Host-only cookies on openvibe.media. No new dependency: cookies are parsed here.
    app.use((req, _res, next) => {
        req.cookies = {};
        for (const part of String(req.headers.cookie || '').split(';')) {
            const i = part.indexOf('='); if (i < 1) continue;
            try { req.cookies[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* malformed value */ }
        }
        next();
    });
    { const legal = require('openvibe-shared/legal'); app.get(legal.PATHS, legal.handler({ id: 'media', service: 'media', host: 'openvibe.media', name: 'OpenVibe.Media', profile: 'hosting' })); app.get('/tos', (_req, res) => res.redirect(301, '/terms')); }
    // Brand assets: icon set + web app manifest generated by openvibe-shared/scripts/build-app-icons.js
    // This site's own pinned copy of the OpenVibe Frame's browser files (openvibe-shared/serve).
    app.use('/shared', require('openvibe-shared/serve').handler());
    app.use('/assets', express.static(require('path').join(__dirname, 'brand'), { maxAge: '7d' }));
    app.get('/manifest.webmanifest', (_req, res) => res.type('application/manifest+json').sendFile(require('path').join(__dirname, 'brand', 'manifest.webmanifest')));
    // ── Internal: avatar ingestion (the Network asks; see server/avatars/ingest.js) ──
    {
        // Loopback only. A Network service token holding media.avatar.ingest (audience openvibe.media);
        // a Bearer is judged on the token alone (401 bad, 403 no capability) and nothing else opens the
        // route (server/service-guard.js). The handler stores native avatar objects.
        const avatars = require('./avatars/ingest');
        app.post('/internal/avatar-ingest', require('./service-guard').guard('media.avatar.ingest'),
            avatars.createIngestHandler({ db: require('./db/database'), config }));
        // A profile slot points at an avatar object: this is what makes softDelete refuse to break a working profile.
        app.post('/internal/avatar-adopt', require('./service-guard').guard('media.avatar.adopt'), avatars.createAdoptHandler());
        app.post('/internal/avatar-release', require('./service-guard').guard('media.avatar.release'), avatars.createReleaseHandler());
    }
    // ── Internal: retiring one legacy Live paste screenshot for OpenVibe.Community (see
    // server/objects/legacy-paste-retire.js). Same service-token guard and loopback rule as above;
    // the capability is media.object.delete and the handler refuses every other principal. ──
    {
        const retire = require('./objects/legacy-paste-retire');
        app.post(retire.PATH, require('./service-guard').guard(retire.CAPABILITY), ...retire.handlers());
    }
    // ── Internal: whether a photo or clip is a named person's own and open to anyone with its link (OpenVibe.Tours'
    // trip diary; see server/objects/lookup.js). Same guard and loopback rule; its own grant, media.object.lookup. ──
    {
        const lookup = require('./objects/lookup');
        app.post(lookup.PATH, require('./service-guard').guard(lookup.CAPABILITY), lookup.lookup);
    }
    // ── Internal: trusted Chat ownership for view refs (OpenVibe.Chat only; see server/views/chat-ownership.js). ──
    app.use('/internal/views/chat-ownership', express.json({ limit: '4mb' }), require('./views/chat-ownership'));
    // ── The owner's Setup reads every service's settings here (Network's /admin/setup and its guide), with a Network
    // service token for media.config.manage (2026-11-13: Media had no such route, so the guide said "OpenVibe.Media did
    // not answer"). Media's settings are its two storage policies (media.storage_tier, media.object_tier); it asks the
    // owner for nothing, so Setup lists no input of Media's. Built on first use, like the admin copy of the same routes.
    {
        let routes = null;
        app.use('/internal/config', require('./service-guard').guard('media.config.manage'), express.json({ limit: '64kb' }), (req, res, next) => {
            if (!routes) {
                const vodStorage = require('./vod/vod-storage');
                routes = require('openvibe-shared/config').adminRoutes([vodStorage.tierConfig.get(vodStorage.DEFAULTS), require('./objects/tier-policy').get()], {
                    basePath: '/', requireAdmin: (_rq, _rs, nx) => nx(), actor: (rq) => ({ type: 'service', id: (rq.principal && rq.principal.sub) || 'network' }),
                });
            }
            routes.handle(req, res, next);
        });
    }
    const userAuth = require('./user-auth');
    const userAuthConfig = {
        baseUrl: config.publicUrl, networkUrl: config.network.url, networkInternalUrl: config.network.internalUrl,
        cookies: { secure: /^https:/.test(config.publicUrl) },
        oauth: { clientId: process.env.OV_OAUTH_CLIENT_ID || 'media', clientSecret: process.env.OV_OAUTH_CLIENT_SECRET || '', redirectUri: process.env.OV_OAUTH_REDIRECT_URI || `${config.publicUrl}/auth/callback` },
    };
    // A restore drill signs nobody in: that would redeem codes at Network.
    if (drill.enabled) app.use('/auth', (req, res) => res.status(503).json({ error: 'This is a restore-drill instance (MEDIA_DRILL): no sign-in', code: 'media.drill_no_sign_in' }));
    const userAuthClient = userAuth.createAuthClient(userAuthConfig);
    app.use('/auth', userAuth.createAuthRoutes(userAuthConfig, userAuthClient));
    app.use(express.urlencoded({ extended: true, limit: '2mb' }));

    // CORS preflight for tenant API routes (per-app allow-list; auth-less OPTIONS). The frame search, frame read, frame
    // batch, transcript/audio-event read and canonical timeline routes below are not tenant routes: their route-scoped
    // preflight must answer on the /api/v1 alias too. Frame reads and the frame batch (server/frames/preflight.js) and
    // transcript/audio-event reads (server/transcripts/preflight.js) pass only for a canonical Media ID and a GET
    // preflight (POST for the batch), so tenant overlap paths and other methods keep the tenant preflight.
    const { isRoutePreflight } = require('./preflight');
    app.options(['/api/v1/:app/*', '/api/v2/:app/*'], async (req, res, next) => {
        if (isRoutePreflight(req.path, req.get('Access-Control-Request-Method'))) return next();
        await auth.tenantPreflight(req, res);
    });

    // ── Routes ───────────────────────────────────────────────────

    // What this server runs (ADR-016); the shared navbar's release-watch polls it. POST /release-metrics
    // takes open tabs' update reports into /metrics (release_client_updates_total). A restore drill
    // answers that POST with the readOnly 403 above, like every other write.
    release.mount(app, { registry: instrumented.registry });
    // GET /limits.json: the developer limits enforced here, from config (WS-N task 7; Codes renders them).
    require('./limits').mountLimits(app, config);

    app.get('/healthz', async (req, res) => {
        res.json({
            ok: true,
            service: 'openvibe-media',
            apps: (await db.listApps()).length,
            recordings: require('./vod/recorder').activeCount(),
            uptime_s: Math.round(process.uptime()),
        });
    });

    // Readiness: required = database + writable storage; optional (degraded) = Network key, remote tiers, events outbox.
    {
        // The event loop's longest pause of the last minute, in /api/ready's details. Not in a drill: it starts no timer.
        if (!drill.enabled) require('./loop-watch').start();
        const vodStorageForReady = require('./vod/vod-storage');
        observability.mountReady(app, instrumented.registry, {
            release: release.release, db, config, auth,
            recorder: require('./vod/recorder'),
            events: require('./events'),
            remote: { configured: (n) => vodStorageForReady.providerConfigured(n), probe: async (n) => await vodStorageForReady.readyProbe(n),
                fastCopies: () => vodStorageForReady.fastCopiesReady() },
            drill: drill.enabled,
        });
    }

    // Per-app media stats (app-key only) — hero/dashboard counters in the owning app.
    app.get('/api/v1/:app/stats', auth.tenantAuth({ verb: 'read' }), async (req, res) => {
        try {
            res.json(await db.getAppStats(req.appId));
        } catch (err) {
            console.error('[Stats] error:', err.message);
            res.status(500).json({ error: 'Failed to compute stats' });
        }
    });

    // Daily series behind a stat (vods, clips, hours) — "over time" charts in the owning app.
    app.get('/api/v1/:app/stats/series/:metric', auth.tenantAuth({ verb: 'read' }), async (req, res) => {
        try {
            const series = await db.getAppStatSeries(req.appId, String(req.params.metric), req.query.days);
            if (!series) return res.status(404).json({ error: 'Unknown metric' });
            res.json(series);
        } catch (err) {
            console.error('[Stats] series error:', err.message);
            res.status(500).json({ error: 'Failed to compute series' });
        }
    });

    if (!drill.enabled) setInterval(async () => {
        try { const n = await require('./views/service').prune(30); if (n) console.log(`[Views] pruned ${n} stale visit row(s)`); } catch { /* */ }
        try { const n = await require('./views/unified').prune(30); if (n) console.log(`[Views] pruned ${n} stale session row(s)`); } catch { /* */ }
    }, 12 * 3600 * 1000);
    // The object explorer (WS-G task 12): a signed-in person's own objects and usage, and the operator views
    // (server/me/routes.js). /api/v2/me sits ahead of /api/v2/:app/…, so "me" is never a tenant there.
    const me = require('./me/routes').createMeRoutes({ auth: userAuthClient });
    app.use('/api/v2/me', me.api);
    app.use('/me', me.pages);
    // The images the unsafe-image review holds for a person (server/objects/review-queue.js), for Network's review
    // inbox: staff.content.moderate, read-only. Ahead of /api/v1/:app/… so "review-queue" is never a tenant.
    app.use('/api/v1/review-queue', require('./objects/review-queue').router({ auth: userAuthClient }));
    // The authority resource index (ADR-048 §3, plan T13 step 8; capability media.resource.read): the resources
    // Media owns — its media objects — as common.resource-summary@1, for OpenVibe.Services to fan out and merge.
    // Loopback and a Network service token, like the other first-party routes (server/service-guard.js); mounted
    // ahead of /api/v1/:app/… so /api/v1/resources is never read as a tenant named "resources".
    app.use('/api/v1/resources', require('./registry/resource-control').router({ guard: require('./service-guard').guard('media.resource.control') }));
    app.use('/api/v1/resources', require('./registry/resource-index').router({ guard: require('./service-guard').guard('media.resource.read') }));

    // ── /api/v1/<kind>/<id>/share — the uniform share API (openvibe-sdk/share) ────
    // GET/PUT /api/v1/vod/:id/share (and clip), .../share/requests, .../share/transfer[/accept|decline|cancel],
    // GET /api/v1/share/people?name=, GET /api/v1/shared-with-me. Authentication is Media's own signed-in
    // viewer (ov_token or Bearer user JWT); an app key is never a share owner here. The router answers only
    // its own paths, so the rest of /api/v1 keeps its own 404 and the tenant routes below are untouched.
    {
        const sharingLib = require('./sharing');
        const sharing = sharingLib.createSharing({ db: db.getDb(), config });
        app.locals.sharing = sharing;
        const routed = Object.create(sharing.shares);
        routed.getWithRevision = async (viewer, ref) => { await sharing.ensure(ref.kind, ref.id); return await sharing.shares.getWithRevision(viewer, ref); };
        routed.update = async (viewer, ref, body, opts) => { await sharing.ensure(ref.kind, ref.id); return await sharing.shares.update(viewer, ref, body, opts); };
        routed.requestAccess = async (viewer, ref) => { await sharing.ensure(ref.kind, ref.id); return await sharing.shares.requestAccess(viewer, ref); };
        const shareApi = express.Router();
        shareApi.use(sharingLib.attachViewer);
        shareApi.use(sharing.shares.router({
            service: 'media',
            authenticate: (req) => (req.shareClaims ? sharingLib.shareViewer(req.shareClaims) : null),
            describe: sharingLib.describeRef(db.getDb()),
        }));
        const SHARE_PATH = /^\/api\/v1\/(?:shared-with-me$|share\/people$|(?:vod|clip)\/[^/]+\/share(?:\/|$))/;
        app.use((req, res, next) => (SHARE_PATH.test(req.path) ? shareApi(req, res, next) : next()));
        if (!drill.enabled) {
            const timer = setInterval(() => { sharing.work().catch(() => { /* logged inside */ }); }, 15_000);
            if (timer.unref) timer.unref();
            app.locals.sharingTimer = timer;
        }
    }

    // Composer attachments (composer.attachment@1): every site's composer uploads one person's file the same way.
    // It sits before /api/v1/:app so `attachments` is never read as a tenant. Public bytes are /a/<id>/<name>.
    {
        const attachments = require('./attachments/routes');
        attachments._ensureDirs();
        app.use('/api/v1/attachments', attachments);
        app.use('/a', attachments.publicRouter);
        if (!drill.enabled) app.locals.attachmentsCleanup = attachments.startCleanup();
    }
    // What is in a file (file-view@1) for every site: a med_… object or an att_… attachment, read once in a worker
    // thread and kept by reader number (server/previews/). Before /api/v1/:app, so `previews` is never a tenant.
    app.use('/api/v1/previews', require('./previews/routes'));
    // The one view API (server/views/unified.js): every content kind, from a browser beacon on any site. It sits
    // before the tenant routes and takes no app key, cookie or user id — only a Network person token when the viewer
    // has one. /api/v1/:app/views below is the older app-facing counter and keeps answering (N-1).
    app.use('/api/v1/views', require('./views/api'));
    app.use('/api/v1/:app/views', require('./views/routes'));
    // GET /api/v1/:app/watch/:watch_id: which item a watch id is (server/watch-routes.js, plan track U).
    app.use('/api/v1/:app/watch', require('./watch-routes'));
    app.use('/api/v1/:app/vods', require('./vod/routes'));
    app.use('/api/v1/:app/recordings', require('./vod/recordings').router);
    // On-demand WebP frame evidence for completed Media video objects (VODs, clips, native videos). Active live
    // recordings and live DVR asset leaves call next() so the live timeline frame routes mounted just below take them
    // first and hover previews keep working.
    const frameService = require('./frames/service').createFrameService();
    app.use(require('./frames/routes').createRoutes({ service: frameService, enabled: !drill.enabled }));
    // Sound peaks (media.sound-peaks@1) under the frames' access rules; off unless MEDIA_SOUND_PEAKS=1.
    app.use(require('./sounds/peaks-routes').createRoutes({ service: require('./sounds/peaks').createPeaksService({ frames: frameService }) }));
    const timeline = require('./timelines/runtime').createRuntime({
        config, recorder: require('./vod/recorder'),
        enabled: !drill.enabled && process.env.MEDIA_TIMELINE_ENABLED === '1',
    });
    app.locals.timelineService = timeline.service;
    app.use(timeline.routes);
    // Generic side-effect-free object access (used by AI screenshots, frames, audio and Live's transcript source) is
    // independent of the transcript API switch: disabling transcripts must never break generic Media reads.
    const transcriptRoutes = require('./transcripts/routes');
    app.use(transcriptRoutes.createAccessRoutes({ enabled: !drill.enabled }));
    // Subtitles/transcripts for any public media object (plan-media-brain §3): JSON, .vtt and .srt through the owning
    // app's transcript source, under the same object access policy as timelines. Read-only; disabled in a drill.
    const transcriptEnabled = !drill.enabled && process.env.MEDIA_TRANSCRIPT_API_ENABLED !== '0';
    const transcriptService = require('./transcripts/service').createTranscriptService();
    app.locals.transcriptService = transcriptService;
    app.use(transcriptRoutes.createRoutes({ enabled: transcriptEnabled, service: transcriptService }));
    const searchModule = require('./timelines/search');
    app.use(searchModule.createRoutes({
        service: searchModule.createSearchService({ timeline: timeline.service, transcript: transcriptEnabled ? transcriptService : null }),
        authenticate: require('./timelines/access').authenticate,
        accessPrincipal: transcriptRoutes.defaultAccessPrincipal,
        enabled: !drill.enabled,
    }));
    timeline.publisher.start();
    if (!drill.enabled && process.env.MEDIA_TIMELINE_ENABLED === '1' && process.env.MEDIA_BROADCAST_READ_ENABLED === '1') {
        const broadcastReads = require('./broadcasts/read-routes');
        const broadcastRead = require('./broadcasts/read');
        const eventSecret = process.env.MEDIA_BROADCAST_EVENTS_SECRET || null;
        const broadcastService = broadcastRead.createReadService({ eventSecret });
        const extraTools = [...require('./sounds/mcp-tools').createSoundTools({ reads: broadcastService })];
        if (config.hls.enabled && timeline.clip) {
            const clipTools = require('./broadcasts/timeline-clip-tool');
            extraTools.push(clipTools.createTimelineClipTool({
                reads: broadcastService, clip: timeline.clip, publishReady: true,
            }));
            extraTools.push(clipTools.createTimelineClipStatusTool({ reads: broadcastService, clip: timeline.clip }));
        }
        extraTools.push(require('./broadcasts/timeline-tool').createTimelineAtTool({
            timeline: timeline.service,
            transcript: transcriptEnabled ? transcriptService : null,
            reads: broadcastService,
        }));
        extraTools.push(require('./broadcasts/timeline-tool').createTimelineRangeTool({
            timeline: timeline.service,
            transcript: transcriptEnabled ? transcriptService : null,
            reads: broadcastService,
        }));
        extraTools.push(require('./broadcasts/timeline-tool').createTimelineFindTool({
            timeline: timeline.service,
            transcript: transcriptEnabled ? transcriptService : null,
            reads: broadcastService,
        }));
        extraTools.push(...require('./broadcasts/timeline-tool').createTimelineMarkerTools({ timeline: timeline.service }));
        extraTools.push(require('./broadcasts/timeline-tool').createTimelineSnapshotTool({
            timeline: timeline.service,
            reads: broadcastService,
        }));
        if (transcriptEnabled) {
            extraTools.push(require('./broadcasts/transcript-tool').createTranscriptTranslateTool({ transcript: transcriptService, objects: require('./objects/model') }));
        }
        extraTools.push(...require('./broadcasts/frame-tool').createFrameTools({ frames: frameService, reads: broadcastService, objects: require('./objects/model') }));
        extraTools.push(require('./transcripts/mcp-tool').createTranscriptTranslationTool({
            transcript: transcriptEnabled ? transcriptService : null,
        }));
        app.use(broadcastReads.createRoutes({ verify: userAuthClient.verify, delegatedVerify: userAuthClient.verifyDelegated,
            origin: new URL(config.publicUrl).origin, enabled: broadcastReads.enabledBy(process.env),
            service: broadcastService, eventSecret, extraTools }));
    }
    app.use('/api/v1/:app/clips', require('./vod/clips-routes'));
    app.use('/api/v1/:app/files', require('./files/routes'));
    app.use('/api/v1/:app/thumbnails', require('./thumbnails/routes'));
    app.use('/api/v1/:app/assets', require('./assets/routes'));
    app.use('/api/v1/:app/admin/storage', require('./admin/routes'));
    app.use('/api/v2/:app/objects', require('./objects/routes'));   // canonical object API (docs/object-model.md)
    app.use('/api/v2/:app/jobs', require('./jobs/routes'));         // media jobs: thumbnails, split/remux, invariant scans
    app.use('/api/v2/:app/sounds', require('./sounds/routes'));     // sounds: recipes over moments, rendered and cached (docs/sounds.md)
    app.use('/api/v2/:app/namespaces', require('./objects/namespace-routes'));   // a tenant's namespaces: policy, quotas, usage
    app.use('/o', require('./objects/routes').publicRouter);        // object bytes (public, or signed)
    app.use(require('./sounds/routes').publicRouter);                // /s/:snd/audio: the playback render, access rechecked
    // The agent layer (openvibe-shared/agent-layer): /.well-known/agent.json, and the Markdown twins of the public
    // pages (the media index, the update log and a watch page). Entered only for the manifest and a twin request — a `.md` path,
    // ?format=markdown or an explicit text/markdown preference — because the layer renders every page signed out, and a
    // watch page is not one page (the owner's Manage panel, a signed-in person's playlist form); /v/x.md would also be
    // read as an item id ending in .md. The app's own page names its twin in the head (server/public/page-frame.js).
    {
        const publicRoutes = require('./public/routes');
        const agentRouter = express.Router();
        require('openvibe-shared/agent-layer').mount(agentRouter, {
            descriptor: require('./agent-descriptor'),
            render: require('./agent-pages').createAgentPages({ router: publicRoutes, host: new URL(config.publicUrl).hostname, app }).renderPublicPage,
        });
        app.use((req, res, next) => {
            // The manifest exactly: the rest of /.well-known/ belongs to the app.
            if (req.path === '/.well-known/agent.json') return agentRouter(req, res, next);
            const p = String(req.path || '');
            if (p.endsWith('.md') || (req.query && req.query.format === 'markdown')
                || req.accepts(['html', 'text/markdown']) === 'text/markdown') return agentRouter(req, res, next);
            return next();
        });
        app.use(require('./link-header').linkHeader());   // SEO-24: the head's twin and llms.txt links, as a Link: header
        app.use(publicRoutes);   // /v /c /p /t /f, and the media index at /
    }
    app.use(require('./not-found').notFound);   // nothing matched: 404 with Media's CSP (Cloudflare's beacon allowed)

    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, next) => {
        console.error('[HTTP] Unhandled error:', err.message);
        if (!res.headersSent) res.status(err.status || 500).json({ error: err.message || 'Internal error' });
    });

    // ── Background jobs ──────────────────────────────────────────

    const recorder = require('./vod/recorder');
    const vodStorage = require('./vod/vod-storage');
    const healthJob = require('./vod/health-job');
    const thumbService = require('./thumbnails/thumbnail-service');

    const timers = [];
    let billing = null;   // usage readings → Billing (started below only when MEDIA_BILLING_INTERVAL_MS > 0)
    function every(ms, fn) {
        const t = setInterval(fn, ms);
        if (t.unref) t.unref();
        timers.push(t);
    }

    // A restore drill starts none of this: every job below reads or writes stored files, runs ffmpeg,
    // talks to B2/R2 or announces outcomes to Live.
    if (!drill.enabled) {
        vodStorage.checkProviders()
            .catch(err => console.warn('[Boot] Provider check failed:', err.message));
        vodStorage.start();                                        // tiering sweep
        healthJob.start().catch((err) => console.warn('[VOD] health job did not start:', err.message));   // health scan + quarantine cleanup
        require('./vod/clip-jobs').start().catch((err) => console.warn('[Clips] re-cut job did not start:', err.message));   // failed clip re-cuts (auto-retry, hot-fetch)
        require('./objects/verify-job').start();                   // scheduled copy verification (bounded batches; never deletes)
        require('./jobs/worker').start().catch((err) => console.warn('[Jobs] worker did not start:', err.message));   // media_jobs worker (light + heavy lanes; proposals wait for their owner)
        require('./objects/timeline-cache').sweep().catch((err) => console.warn('[Objects] timeline cache boot sweep:', err.message));
        require('./objects/owner-subject-job').start();            // owner_subject for objects that name only an app-local owner (asks Network)
        // Usage readings → Billing (plan T5 step 14): off by default (MEDIA_BILLING_INTERVAL_MS=0 starts nothing).
        // With an interval it aggregates each closed UTC day into one platform.usage-sample@1 gb-month reading and
        // relays it to billing.usage.record; without OV_BILLING_URL or OV_OAUTH_CLIENT_SECRET it stays queued.
        if (config.billing.intervalMs > 0) {
            billing = require('./billing').createMediaBilling({ db: db.getDb(), config: config.billing, networkUrl: config.network.internalUrl });
            billing.start();
        }
        // Descriptor watchdog: a leak here once pinned 80 GB of deleted recordings to the disk.
        every(5 * 60 * 1000, () => {
            try {
                const n = fs.readdirSync('/proc/self/fd').length;
                if (n > 1500) console.warn(`[Boot] ${n} open file descriptors — investigate a stream/handle leak (lsof -p ${process.pid} +L1)`);
            } catch { /* not linux */ }
        });
        every(60 * 1000, () => recorder.checkDisk());              // disk guardian
        // Zones being deleted (ADR-031 amendment): their objects are tombstoned and purged in batches, every minute.
        every(60 * 1000, async () => {
            try { const r = await require('./s3/zones').sweepDeleting(); if (r.tombstoned || r.purged) console.log(`[Zones] ${r.zones} deleting zone(s): ${r.tombstoned} tombstoned, ${r.purged} purged`); } catch (err) { console.warn('[Zones] deletion sweep:', err.message); }
        });
        // Per-zone usage on the S3 surface (ADR-031 section 8): counts flushed every 30 s, stored bytes sampled every
        // minute, and every closed hour sent as media.usage.recorded (server/s3/usage.js).
        const s3usage = require('./s3/usage');
        every(30 * 1000, async () => { try { await s3usage.flush(); } catch (err) { console.warn('[S3] usage flush:', err.message); } });
        // Bytes read out of B2 by purpose, against its daily cap (server/placement/b2-reads.js; the admin storage page),
        // and what a script kept on disk because its own last write failed (scripts/r2-eviction-drill.js).
        every(30 * 1000, async () => {
            try { await require('./placement/b2-reads').flush({ spooled: true }); } catch (err) { console.warn('[B2] read counts flush:', err.message); }
            try { await require('./placement/b2-cap-alerts').check(); } catch (err) { console.warn('[B2] cap alert check:', err.message); }
        });
        every(60 * 1000, async () => { try { await s3usage.sample(); } catch (err) { console.warn('[S3] usage sample:', err.message); } });
        every(5 * 60 * 1000, async () => {
            try { const n = await s3usage.emit(); if (n) console.log(`[S3] ${n} usage rollup(s) sent`); } catch (err) { console.warn('[S3] usage rollups:', err.message); }
            try { await s3usage.prune(); } catch (err) { console.warn('[S3] usage prune:', err.message); }
        });
        every(60 * 60 * 1000, () => thumbService.cleanupOldThumbnails());  // stale live thumbs
        // A private item's old picture addresses whose Cloudflare purge has not been confirmed: sent again until it is
        // (server/thumbnails/private-pictures.js; nothing is written down while the purge is not configured).
        every(5 * 60 * 1000, async () => {
            try {
                const r = await require('./thumbnails/private-pictures').sweepPurges();
                if (r.sent || r.failed || r.expired) console.log(`[Pictures] purge retry: ${r.sent} sent, ${r.failed} still failing, ${r.expired} past the edge's max-age`);
            } catch (err) { console.warn('[Pictures] purge retry:', err.message); }
            // A deleted, expired or erased attachment's /a/<id>/ addresses, the same way (server/attachments/purges.js).
            try {
                const r = await require('./attachments/purges').sweepPurges();
                if (r.sent || r.failed || r.expired) console.log(`[Attachments] purge retry: ${r.sent} sent, ${r.failed} still failing, ${r.expired} past the edge's max-age`);
            } catch (err) { console.warn('[Attachments] purge retry:', err.message); }
        });
        // On-demand frames of deleted or missing objects: their cached files, variants and retained index are erased.
        // One sweep at a time; an object whose removal failed keeps its folder and is retried by the next sweep.
        every(10 * 60 * 1000, async () => {
            try {
                const r = await frameService.sweepRemoved();
                if (r.removed) console.log(`[Frames] Removed the cached frames of ${r.removed} deleted object(s)`);
                if (r.failed) console.warn(`[Frames] removal sweep: ${r.failed} object(s) kept for the next sweep`);
            } catch (err) { console.warn('[Frames] removal sweep:', err.message); }
        });
        // Object model: purge native objects whose soft-delete retention has passed (held ones are kept).
        every(60 * 60 * 1000, async () => {
            try { const n = await require('./objects/model').purgeExpired(); if (n) console.log(`[Objects] Purged ${n} expired deleted object(s)`); } catch (err) { console.warn('[Objects] purge:', err.message); }
            // A deleted account's media that a retention hold kept: erased once the hold is released (server/account-data.js).
            try { const r = await require('./account-data').eraseReleased(); if (r.erased) console.log(`[AccountData] Erased ${r.erased} item(s) of deleted accounts after their hold, ${r.still_held} still held`); } catch (err) { console.warn('[AccountData] after-hold sweep:', err.message); }
            // A projected object (a deleted clip's/VOD's) whose durable timeline delete failed keeps its rows; retry them.
            try { const r = await require('./objects/timeline').sweepPendingRemovals(); if (r.objects) console.log(`[Objects] Timeline retry: ${r.removed} row(s) of ${r.objects} gone object(s) removed, ${r.pending} still pending`); } catch (err) { console.warn('[Objects] timeline retry:', err.message); }
            try {
                const r = await require('./loop-watch').during('timeline cache sweep', () => require('./objects/timeline-cache').sweep());
                if (r.removed) console.log(`[Objects] Timeline cache: evicted ${r.removed} local file(s)${r.draining ? ' for the disk drain (durable copies serve them)' : ''}`);
                if (r.orphans) console.log(`[Objects] Timeline cache: removed ${r.orphans} file(s) no row names (a cut that died before its commit)`);
            } catch (err) { console.warn('[Objects] timeline cache:', err.message); }
            // Incomplete multipart uploads past MEDIA_MULTIPART_TTL_HOURS: their parts are deleted (the objects stay uploading).
            try { const r = await require('./objects/multipart').purgeExpired(); if (r.expired || r.orphan_dirs) console.log(`[Objects] Multipart: ${r.expired} expired session(s), ${r.orphan_dirs} orphan part dir(s) removed`); } catch (err) { console.warn('[Objects] multipart purge:', err.message); }
            // S3 multipart uploads past their expiry (MEDIA_MULTIPART_TTL_HOURS): their parts are removed (server/s3/multipart.js).
            try { const n = await require('./s3/multipart').sweep(); if (n) console.log(`[S3] ${n} expired multipart upload(s) removed`); } catch (err) { console.warn('[S3] multipart sweep:', err.message); }
            // Native objects' popularity (ADR-021): a finished UTC day's viewer hashes and salt are deleted, only its counts stay (30 days).
            try { const r = await require('./objects/popularity').rotate(); if (r.hashes || r.salts || r.counts) console.log(`[Popularity] ${r.hashes} viewer hash(es) and ${r.salts} salt(s) of finished days deleted, ${r.counts} old daily count(s) pruned`); } catch (err) { console.warn('[Popularity] rotate:', err.message); }
            // Namespaces: uploads whose quota reservation expired are failed and their bytes freed; then every
            // namespace's usage snapshot is refreshed (v1 files, deletes and purges included).
            try {
                const ns = require('./objects/namespaces');
                const r = await ns.expireReservations();
                if (r.expired || r.dropped) console.log(`[Namespaces] ${r.expired} abandoned upload(s) expired, ${r.dropped} stale reservation(s) dropped`);
                await ns.reconcileAll();
            } catch (err) { console.warn('[Namespaces] sweep:', err.message); }
        });
        // Take the first namespaces usage snapshot after boot (then hourly and after each write).
        setTimeout(async () => {
            try { await require('./objects/namespaces').reconcileAll(); } catch (err) { console.warn('[Namespaces] reconcile:', err.message); }
        }, 15 * 1000).unref?.();

        // Recover from an unclean shutdown: rows stuck in is_recording with no live ffmpeg are finalized
        // from whatever hit the disk. With the job worker on, its orphan sweep queues a vod.finalize job
        // for each (retried with backoff; server/jobs/vod-finalize.js); without it, once, here.
        if (!config.jobs.enabled) setTimeout(async () => {
            try {
                const protection = require('./broadcasts/legacy-protection');
                const stuck = await db.all(`SELECT v.id FROM vods v WHERE v.is_recording = 1 AND ${protection.UNPROTECTED}`);
                for (const row of stuck) {
                    if (recorder.isRecording(row.id)) continue;
                    console.log(`[Boot] Finalizing orphaned recording vod ${row.id}`);
                    require('./vod/finalize').finalizeVod(row.id).catch(() => {});
                }
            } catch (err) {
                console.warn('[Boot] Orphan finalize sweep failed:', err.message);
            }
        }, 5000).unref?.();
    }

    // ── Listen + graceful shutdown ───────────────────────────────

    // Zero-downtime restarts (as OpenVibe.Live): when systemd owns the listener (deploy/systemd/openvibe-media.socket) it
    // hands it over as file descriptor 3, and connections that arrive during a restart wait in the kernel's accept queue
    // instead of being refused (64 refused connections on 2026-10-17 alone: thumbnails, pictures and video for every
    // site). Without the socket unit this is the usual listen.
    const socketActivated = process.env.LISTEN_FDS === '1' && Number(process.env.LISTEN_PID) === process.pid;
    if (socketActivated) console.log('[Server] socket-activated: listening on the socket systemd handed over (fd 3)');
    const server = app.listen(...(socketActivated ? [{ fd: 3 }] : [config.port, config.host]), () => {
        // Subscribe to Network's sign-out-everywhere cutoffs (not on a restore drill; retried a few times).
        if (!drill.enabled) {
            const subscribe = (n) => require('./revocations').ensureSubscription().catch((e) => {
                console.warn('[Events] token cutoff subscription not ready:', e.message);
                if (n < 5) setTimeout(() => subscribe(n + 1), 60_000 * n).unref();
            });
            subscribe(1);
        }
        if (drill.enabled) { console.log(`[Drill] Ready: http://${config.host}:${config.port} (reads only)`); return; }
        console.log(`[Media] OpenVibe.Media listening on ${config.host}:${config.port} (${config.nodeEnv})`);
        console.log(`[Media] Data: db=${config.db.url ? 'postgresql' : 'pglite'} vods=${config.vod.path} clips=${config.vod.clipsPath}`);
        console.log(`[Media] RTP ingest pool: udp ${config.rtp.portMin}-${config.rtp.portMax} (127.0.0.1)`);
        // Durable outcome events (roadmap Wave 3) go to OpenVibe.Events. Off without EVENTS_URL.
        try { require('./events').init(); } catch (err) { console.warn('[Events] not started:', err.message); }
        // Media's own watch pages in OpenVibe.Search (WS-O task 10): media.index_document.* through the same outbox.
        require('./public/search-documents').start().catch((err) => console.warn('[Search] documents not started:', err.message));
        // Transcripts Search holds (item 169): each is asked again every 10 minutes and on every object visibility
        // change or deletion, and tombstoned once no longer shared with Everyone (transcripts/index-document.js).
        require('./transcripts/index-document').start({ service: app.locals.transcriptService });
        // Watch ids (plan track U): fill the rows that predate them, a batch at a time, until none is left. It only
        // writes where watch_id IS NULL, so a restart resumes and a second run changes nothing; a read that needs an
        // id sooner fills its own row (watch-ids.ensure). A drill writes nothing and skips it.
        require('./watch-ids').backfillAll({ log: console })
            .then((r) => console.log(`[WatchId] backfill done: ${r.filled} row(s) filled, ${r.remaining} left without an id`))
            .catch((err) => console.warn('[WatchId] backfill stopped:', err.message));
        // Clips cut in recording time before #890 were saved public over a private recording: once, each is brought
        // down to its recording's visibility (vod/recording-clip-caps.js); a failure leaves it for the next boot.
        require('./vod/recording-clip-caps').sweep({ sharing: app.locals.sharing, log: console })
            .then((r) => { if (!r.skipped) console.log(`[Clips] recording clips: ${r.capped} of ${r.checked} capped at their recording's visibility${r.failed ? `, ${r.failed} left for the next boot` : ''}`); })
            .catch((err) => console.warn('[Clips] recording clip sweep stopped (tried again at the next boot):', err.message));
        // Legacy clips attached to a VOD follow the same one-time narrowing as later VOD visibility changes.
        require('./vod/vod-clip-caps').sweep({ sharing: app.locals.sharing, log: console })
            .then((r) => { if (!r.skipped) console.log(`[Clips] VOD clips: ${r.capped} capped across ${r.checked} VOD(s)${r.failed ? `, ${r.failed} left for the next boot` : ''}`); })
            .catch((err) => console.warn('[Clips] VOD clip sweep stopped (tried again at the next boot):', err.message));
        // Parts that joined a Private or Unlisted recording before #1021 kept their public visibility: once, each is
        // brought down to its recording's (vod/recording-part-caps.js); a failure leaves it for the next boot.
        require('./vod/recording-part-caps').sweep({ log: console })
            .then((r) => { if (!r.skipped) console.log(`[Recordings] parts: ${r.capped} part(s) of ${r.checked} recording(s) capped at their recording's visibility${r.failed ? `, ${r.failed} left for the next boot` : ''}`); })
            .catch((err) => console.warn('[Recordings] part sweep stopped (tried again at the next boot):', err.message));
    });

    // A drill whose port is taken stops instead of running unready.
    if (drill.enabled) server.once('error', (err) => { console.error(`[Drill] HTTP server: ${err.message}`); process.exit(1); });

    // SIGTERM/SIGINT (openvibe-sdk/service; docs/service.md's handles family): stopping() turns true at
    // once, the recorder stops first, then the background handles stop, the events outbox is reset and the
    // database closes. The recorder is the first `stop` step so it runs before the worker and the pollers,
    // as the hand-written shutdown ran it: stopAll() signals FFmpeg, which then gets VOD_STOP_GRACE_MS to
    // flush trailers. The drain gets 60 s so in-flight uploads and large downloads are not cut at the kit's
    // 4 s default; the whole stop is bounded at 70 s, the systemd unit's TimeoutStopSec (80 s) leaving room
    // (deploy/systemd/openvibe-media.service). Media exits 0 past the deadline, like the 5 s family. A step
    // that throws is logged and the stop goes on: the try/catch the hand-written shutdown carried lives in
    // the kit now.
    // Request telemetry (openvibe-sdk/service, plan T1): one aggregated sample per route template, method and status
    // class each minute, stored in Media's telemetry_samples table; rows older than 14 days go daily. A restore drill
    // starts neither (server/drill.js: no timer, no write).
    let telemetryRetention = null;
    if (!drill.enabled) {
        telemetry.init({ service: 'media', sink: createPgTelemetrySink({ db: db.getDb(), log: console }), skipPrefixes: ['/shared'], intervalMs: 60_000 });
        telemetryRetention = startTelemetryRetention({ db: db.getDb(), log: console, olderThanDays: 14 });
    }
    gracefulStop({
        name: 'Media',
        server,
        drainMs: 60000,
        stop: [
            () => recorder.stopAll(),
            () => timeline.publisher.stop(),
            () => vodStorage.stop(),
            () => healthJob.stop(),
            () => require('./objects/verify-job').stop(),
            () => require('./jobs/worker').stop(),
            () => require('./loop-watch').stop(),
            () => require('./objects/owner-subject-job').stop(),
            () => (billing ? billing.stop() : undefined),
            () => auth.stopJwksRefresh(),
            () => require('./events')._reset(),
            () => { const v = require('./actor-limits').valkey(); if (v) v.close().catch(() => {}); },
            () => { for (const t of timers) clearInterval(t); },
            () => require('./s3/usage').flush().catch((err) => console.warn('[S3] usage flush at stop:', err.message)),
            () => require('./placement/b2-reads').flush().catch((err) => console.warn('[B2] read counts flush at stop:', err.message)),
        ],
        // The origin reads GET /o/:id buffered (objects/origin-reads.js) are written after the drain, so the reads the
        // drain served count too, and before the database closes.
        close: [async () => { if (telemetryRetention) await telemetryRetention.stop(); await telemetry.stop(); },
            () => require('./objects/origin-reads').flush(), () => db.close()],
        deadlineMs: 70000,
        deadlineExitCode: 0,
    });
    return { app, server };
})();
ready.catch((err) => {
    console.error('[Media] failed to start:', err);
    process.exit(1);
});

module.exports = { ready };
