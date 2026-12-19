'use strict';

const auth = require('../auth');
const db = require('../db/database');
const model = require('../objects/model');
const { capabilities } = require('openvibe-contracts');
const { missing, isObjectId, parseId, ClipProblem } = require('../clip/utc-service');

const READ = 'media.timeline.read';
const CLIP = 'media.timeline.clip.create';
const SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const SCOPE = /^svc:[a-z0-9-]+$/;
const safe = (obj) => !!obj && ['ready', 'uploading'].includes(obj.lifecycle_status)
    && !['pending', 'hidden', 'quarantined', 'rejected'].includes(obj.review_status)
    && !['minor_sexual', 'sex_acts'].includes(obj.review_category);

async function authenticate(req, { capability = READ, allowAnonymous = true, allowDelegated = false } = {}) {
    const h = req.get('Authorization');
    if (!h && allowAnonymous) return { type: 'anonymous' };
    const token = /^Bearer ([^ ,]+)$/i.exec(h || '')?.[1];
    if (!token) throw new ClipProblem(401, 'token.invalid', 'A verified caller is required');

    const service = await auth.verifyServiceToken(token);
    if (service) {
        if (!capabilities.grants(service.cap, capability)) throw missing();
        return { type: 'service', service, capability, forwarded: parseId(req.get('X-OV-User-Id')) };
    }
    // A verified Network delegated person token for Media (read or write scope) is accepted only on read routes that
    // opt in (frame metadata/images/assets, whose URLs are returned by the owner-only MCP frame tools).
    if (allowDelegated && typeof auth.verifyDelegatedToken === 'function') {
        const delegated = await auth.verifyDelegatedToken(token);
        if (delegated && delegated.typ === 'delegated') {
            const aud = Array.isArray(delegated.aud) ? delegated.aud : [delegated.aud];
            const subject = delegated.subject_id || delegated.sub;
            const acts = !!(delegated.act && typeof delegated.act.sub === 'string' && delegated.act.sub.length > 0);
            const scopeOk = delegated.scope === 'read' || delegated.scope === 'write';
            if (aud.includes('openvibe.media') && SUBJECT.test(String(subject || '')) && acts && scopeOk
                && Array.isArray(delegated.svc) && delegated.svc.includes('media')) {
                return { type: 'user', subject, key: subject, delegated: true };
            }
        }
    }
    const user = await auth.viewerOf(token);
    if (!SUBJECT.test(user?.subject)) throw new ClipProblem(401, 'token.invalid', 'A verified caller is required');
    return { type: 'user', subject: user.subject, key: user.subject };
}

function owns(obj, principal) {
    if (principal?.type === 'user') return principal.subject === obj.owner_subject;
    if (principal?.type !== 'service') return false;
    const c = principal.service;
    // The caller-supplied app-local id is admissible only for that owning app's
    // verified service token with the same write authority as older Media APIs.
    return c.sub === 'svc:' + obj.app_id && SCOPE.test(c.sub)
        && (!!obj.owner_app && obj.owner_app === obj.app_id)
        && principal.forwarded != null && principal.forwarded === Number(obj.owner_user_id)
        && capabilities.grants(c.cap, 'media.object.upload');
}

async function allow({ object: obj, principal, role, forObject, capability } = {}) {
    if (!safe(obj) || !obj.namespace || await db.isSandboxTenant(obj.app_id)) return false;
    if (role === 'source' && forObject && (forObject.app_id !== obj.app_id || forObject.namespace !== obj.namespace
        || (forObject.owner_user_id != null && Number(forObject.owner_user_id) !== Number(obj.owner_user_id)))) return false;
    if (principal?.type === 'service') {
        if (!capabilities.check({ ...principal.service, ns: auth.grantedNamespaces(principal.service) },
            capability || principal.capability || READ, { namespace: obj.namespace }).allowed) return false;
    }
    if (capability === CLIP) return owns(obj, principal);
    if (obj.visibility === 'private') return owns(obj, principal);
    return ['public', 'unlisted'].includes(obj.visibility);
}

async function objectFor(objectId, principal, capability) {
    if (!isObjectId(objectId)) throw missing();
    const obj = await model.getObject(objectId);
    if (!await allow({ object: obj, principal, capability })) throw missing();
    return obj;
}

function resource(obj) {
    return { objectId: obj.id, appId: obj.app_id, ownerUserId: obj.owner_user_id, visibility: obj.visibility, namespace: obj.namespace };
}

module.exports = { READ, CLIP, safe, authenticate, allow, owns, objectFor, resource };
