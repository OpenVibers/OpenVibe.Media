/**
 * OpenVibe.Media — Tenancy & Auth middleware
 *
 * Two credential types (per CONTRACTS.md, Media API v1):
 *   1. App API key — `Authorization: Bearer <app_api_key>` (server-to-server).
 *      Constant-time hash compare against the `apps` row; a key is ONLY valid
 *      for its own `:app` path segment.
 *   2. Network user JWT — RS256, verified OFFLINE (openvibe-sdk/auth verifyUserToken) against Network's keys:
 *      createNetworkKeys over OV_NETWORK_URL's JWKS, loaded at boot (retried every 30 s until it loads,
 *      refreshed every 15 minutes, a rotation followed on an unknown kid). The same keys verify service
 *      tokens and the site sign-in (server/user-auth.js).
 *      Browser endpoints additionally check the Origin header against the
 *      app's allowed_origins list.
 *
 * Tenants: the first-party ones are created at boot by ensureTokenOnlyApps and reached only with Network service
 * tokens; developer-project tenants are created on first use (ADR-014). No app key is seeded or issued (C-71): an
 * app key (stored as a sha256 hash) exists only where a test or the smoke script writes one with db.upsertApp.
 *
 * Network principal tokens (service and developer app tokens) are checked per namespace for one of
 * five verbs: read, list, write, delete, transform (VERBS below; objects/namespaces.js has the rows).
 */
'use strict';

const crypto = require('crypto');
const contracts = require('openvibe-contracts');
const sdkAuth = require('openvibe-sdk/auth');
const db = require('./db/database');
const config = require('./config');

const { capabilities, http } = contracts;

// ── Network keys (offline user-JWT and service-token verification) ──

// Created here, fetched only by startJwksRefresh() at boot (never in a drill) or by the first verification.
let keys = sdkAuth.createNetworkKeys({ network: config.network.url, log: console });

/** Network's keys, for server/user-auth.js (the site sign-in verifies with the same ones). */
function networkKeys() { return keys; }

/** Boot: load the keys now, retry every 30 s while Network boots, refresh every 15 minutes. */
function startJwksRefresh() { keys.start().catch(() => { /* logged by the JWKS client */ }); }

/** Whether the Network keys have loaded (user JWTs and service tokens verify only once they have). */
function jwksLoaded() { return keys.loaded(); }

function stopJwksRefresh() { keys.stop(); }

/** One fetch now: the keys, or null. */
async function fetchNetworkPublicKey() { return await keys.refresh(); }

/**
 * A Network session token for this service, or null: RS256, issuer, expiry, never a service principal or a typed
 * token (openvibe-sdk/auth verifyUserToken), `aud` must include openvibe.media when it is present, and it must be
 * newer than the person's sign-out-everywhere cutoff (server/revocations.js).
 */
async function verifyUserJwt(token) {
    if (!token) return null;
    let payload;
    try { payload = await sdkAuth.verifyUserToken(String(token), { ...keys.verifyOptions, issuer: config.network.url }); } catch { return null; }
    if (payload.aud) {
        const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
        if (!aud.includes('openvibe.media')) return null;
    }
    // Issued before the person's sign-out-everywhere cutoff (network.user.token_valid_after): no longer valid here.
    if (require('./revocations').isRevoked(payload)) return null;
    return payload;
}

/** A Network delegated person token scoped to Media, or null. Never a session; only an explicit scoped check may use it. */
async function verifyDelegatedToken(token) {
    if (!token) return null;
    let payload;
    try {
        payload = await sdkAuth.verifyUserToken(String(token), {
            ...keys.verifyOptions, issuer: config.network.url, delegated: { service: 'media' },
        });
    } catch { return null; }
    if (!payload) return null;
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud.includes('openvibe.media')) return null;
    if (require('./revocations').isRevoked(payload)) return null;
    return payload;
}

/**
 * Verify a Network-issued principal token for this service (sub svc:/app:/mod:).
 * Returns { ok, claims } or { ok: false, code, reason }. `acceptSandbox` is true only on the
 * developer-project tenant routes; everywhere else an env=sandbox token is token.sandbox_refused.
 */
async function verifyServiceTokenResult(token, { acceptSandbox = false } = {}) {
    return await sdkAuth.verifyServiceToken(token, { ...keys.verifyOptions, issuer: config.network.url, audience: 'openvibe.media', contracts, acceptSandbox });
}

/** A Network-issued service token for this service (sandbox tokens refused), or null. */
async function verifyServiceToken(token) {
    const r = await verifyServiceTokenResult(token);
    return r.ok ? r.claims : null;
}

function problem(res, status, code, detail) {
    return http.sendProblem(res, status, code, { detail });
}

// ── Namespace grants: five verbs (roadmap WS-G task 2; docs/object-model.md#namespaces-grants-and-quotas) ──

/**
 * Each verb is one capability, checked for one namespace against the token's `ns`. The first id is
 * the verb's own; the broader ids after it grant it too, so the tokens Network issued before the
 * verbs were split keep working (upload also deletes and transforms, read also lists). A namespace
 * whose policy sets strict_verbs accepts only the verb's own id.
 */
const VERBS = Object.freeze({
    read: ['media.object.read'],
    list: ['media.object.list', 'media.object.read'],
    write: ['media.object.upload'],
    delete: ['media.object.delete', 'media.object.upload'],
    transform: ['media.derivative.create', 'media.object.upload'],
});

/**
 * The namespaces a token was granted. A developer app token's own project id (the `ns` Network
 * issued before namespaces were rows) means the whole project, app.<project_id>.* (both its tenants).
 */
function grantedNamespaces(claims) {
    const ns = claims && Array.isArray(claims.ns) ? claims.ns.map(String) : [];
    if (!claims || !isAppPrincipal(claims) || !claims.project_id) return ns;
    return [...new Set(ns.map(n => (n === claims.project_id ? `app.${claims.project_id}.*` : n)))];
}

/** Does the grant list cover `root` or anything below it (a token for one child reaches its tenant)? */
function touchesTenant(nsList, root) {
    if (capabilities.namespaceAllowed(nsList, root)) return true;
    return nsList.some(n => (n.endsWith('.*') ? n.slice(0, -2) : n).startsWith(`${root}.`));
}

/**
 * May a token with `claims` do `verb` in `namespace`? { allowed, code, reason }; namespace undefined
 * checks the capability only. The ids are Media's own, so this does not need the installed contracts
 * catalog to know the newer ones (media.object.list, media.object.delete).
 */
function verbAllowed(claims, verb, namespace, { strict = false } = {}) {
    const ids = VERBS[verb];
    if (!ids) return { allowed: false, code: 'capability.unknown', reason: `no verb ${verb}` };
    const held = (strict ? ids.slice(0, 1) : ids).some(id => capabilities.grants(claims && claims.cap, id));
    if (!held) return { allowed: false, code: 'capability.denied', reason: `${ids[0]} not granted${strict ? ` (${namespace} accepts only it)` : ''}` };
    if (namespace !== undefined && !capabilities.namespaceAllowed(grantedNamespaces(claims), namespace)) {
        return { allowed: false, code: 'capability.namespace_denied', reason: `namespace ${namespace} not granted` };
    }
    return { allowed: true, code: null, reason: null };
}

/**
 * The tenant-level decision in tenantAuth. A `verb` route that is not `namespaced` works in the
 * tenant's root and is decided here in full. A `namespaced` route (objects v2, the job actions, the
 * namespace reads) checks each namespace it touches with namespaceGrant(); here the token must hold
 * the verb and some namespace of this tenant. A `capability` route checks it for the root, as before.
 */
async function tenantGrant(claims, { capability, verb, namespaced }, appId, root) {
    if (!verb) return capabilities.check({ ...claims, ns: grantedNamespaces(claims) }, capability, { namespace: root });
    if (!namespaced) return verbAllowed(claims, verb, root, { strict: await require('./objects/namespaces').isStrict(appId, root) });
    const c = verbAllowed(claims, verb, undefined);
    if (!c.allowed) return c;
    return touchesTenant(grantedNamespaces(claims), root) ? c : { allowed: false, code: 'capability.namespace_denied', reason: `namespace ${root} not granted` };
}

/**
 * May this request do `verb` in `namespace` of its tenant? The app key (and an upload or session
 * token, scoped to its object already) may do anything; a Network token as its grant says.
 */
async function namespaceGrant(req, verb, namespace) {
    if (!req.grant) return { allowed: true, code: null, reason: null };
    return verbAllowed(req.grant, verb, namespace, { strict: await require('./objects/namespaces').isStrict(req.appId, namespace) });
}

// ── Developer-project tenants (roadmap Wave 20, ADR-014) ─────

const PROJECT_ID_RE = /^prj_[0-9A-HJKMNP-TV-Z]{26}$/;
const isAppPrincipal = (claims) => !!claims && (claims.actor_type === 'app' || /^app:/.test(String(claims.sub || '')));

/**
 * An app token on /api/v1/<project_id>/files or /api/v2/<project_id>/(objects|jobs|namespaces). The
 * path names the project; the token's env picks the tenant row (production prj_<ULID>, sandbox
 * prj_<ULID>-sandbox), which is created on first use with the default quota. Its namespaces are
 * app.<project_id> and app.<project_id>.sandbox with their children. Nothing is created unless the
 * token's project_id is the path's project and the token holds this route's verb there.
 */
async function projectTenant(req, res, next, projectId, claims, grant) {
    if (claims.project_id !== projectId) {
        return problem(res, 403, 'capability.namespace_denied', `this app token belongs to ${claims.project_id || 'no project'}, not ${projectId}`);
    }
    const env = claims.env === 'sandbox' ? 'sandbox' : 'production';
    const tenantId = db.projectTenantId(projectId, env);
    const c = await tenantGrant(claims, grant, tenantId, db.rootNamespace({ app_id: tenantId, project_id: projectId, env }));
    if (!c.allowed) return problem(res, 403, c.code, c.reason);
    let tenant;
    try {
        tenant = await db.ensureProjectTenant(projectId, env, (env === 'sandbox' ? config.apps.sandboxQuotaMb : config.apps.projectQuotaMb) * 1024 * 1024);
    } catch (err) {
        if (err.code === 'media.tenant.conflict') return problem(res, 409, err.code, err.message);
        throw err;
    }
    req.appId = tenant.app_id;       // the tenant (storage, quota, namespace of objects)
    req.appRow = tenant;
    req.appPath = projectId;         // what the URL says; used to build URLs back to this tenant
    req.authType = 'app';
    req.tenantEnv = env;
    req.principal = { sub: claims.sub, cap: claims.cap, jti: claims.jti, project_id: projectId, env };
    req.grant = claims;
    return next();
}

/** The path segment a tenant is addressed by: its project id for developer-project tenants. */
function tenantPath(app) {
    return app && app.project_id ? app.project_id : app && app.app_id;
}

/**
 * The first-party tenants. Every one is reached only with its service's Network service token: no app key is ever
 * issued, and none is seeded (MEDIA_APPS_SEED / MEDIA_APP_KEYS are gone, compatibility register C-71). A missing
 * tenant is created with its quota (0 = no tenant quota) and browser origins; an existing row is left as it is, so an
 * operator's quota or origins stand. Developer-project tenants are created on first use instead (ADR-014).
 */
async function ensureTokenOnlyApps() {
    for (const [appId, name, quotaGb, origins] of [
        ['live', 'OpenVibe.Live', 0, ['https://openvibe.live']],   // VODs, clips, thumbnails, avatars (C-70)
        ['community', 'OpenVibe.Community', 10, []],
        ['locker', 'OpenVibe.Locker', 0, []], // Private ciphertext; Locker reserves each person's quota.
        ['tools', 'OpenVibe.Tools', 20, ['https://openvibe.tools']],       // Wave 11 job results (TOOLS_JOB_RESULTS=media)
        ['games', 'OpenVibe.Games', 10, ['https://openvibe.games', 'https://play.openvibe.games']],   // Wave 12 map-editor assets
        ['wiki', 'OpenVibe.Wiki', 10, []],         // Wave 16 page attachments
        ['blog', 'OpenVibe.Blog', 10, []],         // Wave 16 post attachments
        ['ai', 'OpenVibe.AI', 10, []],              // the shared image task's find/make pictures (rich-content §4/§5)
        ['inventory', 'OpenVibe.Inventory', 1, []],     // Workshop badge images
        ['media-hub', 'OpenVibe.MediaHub', 100, []],    // the OpenVibe.Download drive
        ['codes', 'OpenVibe.Codes', 5, []],          // a task's screenshots, private to the person (Codes #188, 10-30)
        ['host', 'OpenVibe.Host', 10, []],          // the screenshot baselines ovhost shots captures (plan L9, 11-06)
        ['tours', 'OpenVibe.Tours', 5, ['https://openvibe.tours']],   // licensed place photos copied from Commons/Openverse (11-08)
        // Files people attach in an agent conversation (the menu's Vibe, Actor, Codes: Network's /api/frame/runs/files goes
        // through Chat's /api/chat/vibe/files). Missing until 11-18, so every such attachment failed "404: Unknown app".
        ['chat', 'OpenVibe.Chat', 20, ['https://openvibe.chat']],
        // Actor's private objects: a sandbox skill's code, a person's photo for their agent, and script_run's npm packages
        // bundles (plan §AD.26). Network has granted Actor this tenant since the skills work, but it was never created
        // here, so every one of them failed "404: Unknown app" (found 11-18 by the first real script_run with packages).
        ['actor', 'OpenVibe.Actor', 10, []],
        // Space's deploy files (12-11, the owner: "leverage OpenVibe.download and the OpenVibe media … for assets on space
        // … then we don't have to have so much on the main server"): SPACE_OBJECT_STORE=media writes each file through to
        // this tenant and keeps local disk as the read cache. Network granted Space media.object.* (Network #1346), but the
        // tenant was missing, so the first deploy failed "404: Unknown app" (12-11). Space enforces its own per-project
        // quotas, so the tenant has none, as Live's.
        ['space', 'OpenVibe.Space', 0, []],
    ]) {
        if (!await db.getApp(appId)) {
            await db.run("INSERT INTO apps (app_id, name, api_key_hash, quota_bytes, allowed_origins) VALUES (?, ?, '', ?, ?)", [appId, name, quotaGb * 1024 ** 3, JSON.stringify(origins)]);
        }
        await db.ensureRootNamespace(await db.getApp(appId));
    }
}

// ── App key check (constant-time) ────────────────────────────

function checkAppKey(app, presentedKey) {
    if (!app || !presentedKey) return false;
    const presentedHash = Buffer.from(db.hashApiKey(presentedKey), 'hex');
    const storedHash = Buffer.from(String(app.api_key_hash || ''), 'hex');
    if (presentedHash.length !== storedHash.length || !storedHash.length) return false;
    return crypto.timingSafeEqual(presentedHash, storedHash);
}

function bearerToken(req) {
    const h = req.headers.authorization;
    if (h && h.startsWith('Bearer ')) return h.slice(7).trim();
    return null;
}

/**
 * The user an app-key caller is acting on behalf of, from X-OV-User-Id.
 *
 * Every user_id column in this database holds an id in the CALLING APP's own user-id
 * space — that is the only space an app can resolve back to a person. A Network JWT
 * cannot supply one: its `sub` is the Network's id for that account, which collides
 * with an unrelated local account in each app (Network #57 and Live's user #57 are
 * different people). So a server that wants to act as one of its users says which one
 * explicitly, over its app key.
 *
 * Only the app key unlocks this, and an app key never reaches a browser — it lives in
 * the app's server process. A caller holding one can already write any user_id it likes
 * through the request body, so this grants no reach it did not have.
 */
function actingUserId(req) {
    const raw = req.headers['x-ov-user-id'];
    if (raw == null || raw === '') return null;
    const n = Number(String(raw).trim());
    return Number.isInteger(n) && n > 0 ? n : null;
}

// ── Middleware ───────────────────────────────────────────────

/**
 * Resolve the `:app` path segment to req.appRow / req.appId, then authenticate.
 *
 * @param {object} opts
 * @param {boolean} [opts.allowUser=false]  also accept a Network user JWT
 *        (browser endpoints); Origin, when present, must be allow-listed.
 * @param {string} [opts.verb]  read | list | write | delete | transform: the route accepts Network
 *        tokens that hold the verb (VERBS) for the tenant's root namespace
 * @param {boolean} [opts.namespaced=false]  with `verb`: the route checks each namespace it touches
 *        (namespaceGrant); a token holding the verb for any namespace of the tenant gets through
 * @param {string} [opts.capability]  instead of a verb: one capability, for the root namespace
 * @param {boolean} [opts.project=false]  the route also serves developer-project tenants, so a
 *        /<project_id>/ `:app` segment resolves to that project's tenant — app tokens and their
 *        sandbox twins are accepted there. Without it a project id is no more than an unknown app
 *        (naming a verb must not open a first-party route, like the v1 VOD/clip API, to app tokens).
 */
function tenantAuth({ allowUser = false, capability = null, verb = null, namespaced = false, project = false } = {}) {
    if (verb && !VERBS[verb]) throw new Error(`tenantAuth: unknown verb ${verb}`);
    const named = verb ? VERBS[verb][0] : capability;
    const grant = { capability, verb, namespaced };
    return async (req, res, next) => {
        const appId = String(req.params.app || '').trim();
        const token = bearerToken(req);

        // 0) Principal tokens first, so a sandbox token is refused as such (never a 404 that hints
        //    at which tenants exist). Only a route that opts in (`project: true`) treats a
        //    /<project_id>/ segment as that project's tenant and accepts an app token (or sandbox twin).
        const appRoute = project && !!named && PROJECT_ID_RE.test(appId);
        let svc = null;
        if (token && token.split('.').length === 3) {
            const r = await verifyServiceTokenResult(token, { acceptSandbox: appRoute });
            if (r.ok) svc = r.claims;
            else if (r.code === 'token.sandbox_refused') {
                return problem(res, 401, 'token.sandbox_refused', 'sandbox tokens are accepted only on developer-project tenant routes (/api/v1/<project_id>/files, /api/v2/<project_id>/objects)');
            }
        }
        if (svc && isAppPrincipal(svc)) {
            // Developer apps reach only their own project's tenant, and only on routes that name a capability.
            if (!appRoute) {
                return problem(res, 403, named ? 'capability.namespace_denied' : 'capability.denied',
                    named ? 'app tokens reach only /<project_id>/ tenants' : 'app tokens are not accepted on this route');
            }
            return await projectTenant(req, res, next, appId, svc, grant);
        }
        if (svc && svc.env === 'sandbox') return problem(res, 401, 'token.sandbox_refused', 'only developer-app sandbox tokens are accepted, on their own project tenant');

        const app = appId ? await db.getApp(appId) : null;
        // Developer-project tenants are reachable only through their project's app tokens (above).
        if (!app || app.project_id) return res.status(404).json({ error: 'Unknown app' });
        req.appId = appId;
        req.appRow = app;

        // 1) App API key — only valid for its own :app segment. A valid key of a
        //    DIFFERENT app must NOT fall through to anything else.
        if (token && checkAppKey(app, token)) {
            req.authType = 'app';
            // Acting on behalf of one of the app's own users: same authority as a user
            // call, so every ownership check below applies — now comparing ids that are
            // actually in the same space as the stored ones.
            const onBehalf = actingUserId(req);
            if (onBehalf != null) {
                req.authType = 'user';
                req.userId = onBehalf;
            }
            return next();
        }
        if (token && await isKeyOfOtherApp(token, appId)) {
            return res.status(403).json({ error: 'API key not valid for this app' });
        }

        // 1b) A service-principal token from OpenVibe.Network (roadmap Wave 1, ADR-003). Accepted only on
        //     routes that name the verb (or capability) they perform, and only for the namespaces of this
        //     tenant the token was granted (the root is the :app id). It carries the app's authority for
        //     that one action.
        if (svc) {
            if (!named) return problem(res, 403, 'capability.denied', 'service tokens are not accepted on this route');
            const c = await tenantGrant(svc, grant, appId, db.rootNamespace(app));
            if (!c.allowed) return problem(res, 403, c.code, c.reason);
            req.authType = 'app';
            req.principal = { sub: svc.sub, cap: svc.cap, jti: svc.jti };
            req.grant = svc;
            // X-OV-User-Id, exactly as under the app key above: a service token is issued to this app's
            // own backend for this tenant and never reaches a browser — the same reasoning. The tenant
            // was granted just above, so a token can never borrow another tenant's user-id space.
            // First-party service principals only (svc:…): a developer app's token never names a user this way.
            const onBehalf = String(svc.sub || '').startsWith('svc:') ? actingUserId(req) : null;
            if (onBehalf != null) {
                req.authType = 'user';
                req.userId = onBehalf;
            }
            return next();
        }

        // 2) A Network user JWT is a real credential, but it cannot say WHICH of an app's
        //    users is calling. It names the account by the Network's id; every user_id
        //    stored here is in the app's own space. They are different numbers over the
        //    same people, so reading identity out of the JWT filed writes under an
        //    unrelated account and made the ownership checks below compare one space
        //    against the other. Both callers that used this path — openvibe.live and the
        //    openvibe.tools paste gateway — now go through their own server, which knows
        //    its users, and name the caller in X-OV-User-Id.
        //
        //    Answered specifically rather than falling through to a bare 401, so anyone
        //    who builds against the old shape is told what to do instead.
        if (allowUser && token && await verifyUserJwt(token)) {
            return res.status(403).json({
                error: 'A user JWT cannot identify a user here. Call from your server with '
                    + 'your app key and set X-OV-User-Id to the caller\'s id in YOUR user space.',
            });
        }

        return res.status(401).json({ error: 'Authentication required' });
    };
}

/** Does the presented key belong to some OTHER app? (for a precise 403) */
async function isKeyOfOtherApp(presentedKey, exceptAppId) {
    const hash = db.hashApiKey(presentedKey);
    const row = await db.get('SELECT app_id FROM apps WHERE api_key_hash = ?', [hash]);
    return !!(row && row.app_id !== exceptAppId);
}

/**
 * Optional identity on PUBLIC serving routes (/v /c /p /t /f): attaches the owning app
 * (via any valid app key), and the user that app says it is acting for. Never rejects.
 *
 * A Network JWT is deliberately NOT an identity here — see tenantAuth for why its
 * subject cannot be used as an app-local user id.
 */
async function optionalIdentity(req, _res, next) {
    const token = bearerToken(req);
    if (token) {
        const hash = db.hashApiKey(token);
        const appRow = await db.get('SELECT * FROM apps WHERE api_key_hash = ?', [hash]);
        if (appRow) {
            req.authType = 'app';
            req.appRow = appRow;
            req.appId = appRow.app_id;
            const onBehalf = actingUserId(req);
            if (onBehalf != null) {
                req.authType = 'user';
                req.userId = onBehalf;
            }
        }
    }
    next();
}

/**
 * The canonical subject of a signed-in viewer, or null. Used only by the public view API to dedupe a person's views
 * across sessions: it is not an app-local user id and no route may use it as one (see tenantAuth's note above).
 */
async function viewerSubject(token) {
    const payload = await verifyUserJwt(token);
    if (!payload) return null;
    return String(payload.subject_id || payload.sub || '') || null;
}

/**
 * Who a view-count reader is (the two view counts, 12-16: real numbers only for the creator and admins): the canonical
 * subject and whether Network's role says admin, or null. Only server/views/api.js uses it, to decide whether to add
 * an item's real numbers; never as an app-local user id.
 */
async function viewerOf(token) {
    const payload = await verifyUserJwt(token);
    if (!payload) return null;
    const subject = String(payload.subject_id || payload.sub || '') || null;
    return subject ? { subject, admin: String(payload.role || '') === 'admin' } : null;
}

/** The tenant API's CORS answer: every method a tenant route takes (PATCH edits a sound), for an allow-listed origin. */
const TENANT_CORS_METHODS = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
const TENANT_CORS_HEADERS = 'Authorization, Content-Type, X-Upload-Token, X-Content-SHA256, Idempotency-Key, If-Match, traceparent, X-OpenVibe-Request-Id';
function allowTenantOrigin(res, appRow, origin) {
    if (!origin || !appRow || !db.appAllowedOrigins(appRow).includes(origin)) return false;
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Headers', TENANT_CORS_HEADERS);
    res.set('Access-Control-Allow-Methods', TENANT_CORS_METHODS);
    return true;
}

/** CORS for tenant API routes — reflects allow-listed origins per app. */
function tenantCors(req, res, next) {
    allowTenantOrigin(res, req.appRow, req.headers.origin);
    next();
}

/** The preflight of /api/v1/:app/* and /api/v2/:app/* (server/index.js): 204, with the CORS headers for an allowed origin. */
async function tenantPreflight(req, res) {
    allowTenantOrigin(res, await db.getApp(String(req.params.app || '')), req.headers.origin);
    res.sendStatus(204);
}

module.exports = {
    tenantAuth,
    tenantPath,
    VERBS,
    verbAllowed,
    namespaceGrant,
    grantedNamespaces,
    ensureTokenOnlyApps,
    verifyServiceToken,
    verifyServiceTokenResult,
    verifyDelegatedToken,
    isAppPrincipal,
    PROJECT_ID_RE,
    // Tests pin a key (a PEM) instead of Network's JWKS; null goes back to the JWKS.
    _setNetworkPublicKeyForTests(pem) {
        keys.stop();
        keys = pem ? sdkAuth.createNetworkKeys({ publicKey: pem }) : sdkAuth.createNetworkKeys({ network: config.network.url, log: console });
    },
    networkKeys,
    tenantCors,
    tenantPreflight,
    TENANT_CORS_METHODS,
    optionalIdentity,
    viewerSubject,
    viewerOf,
    // verifyUserJwt stays internal: it proves a token is a genuine Network credential,
    // but its subject is a Network id and must never be used as an app-local user id.
    startJwksRefresh,
    stopJwksRefresh,
    jwksLoaded,
    fetchNetworkPublicKey,
};
