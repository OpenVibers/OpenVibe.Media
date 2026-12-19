'use strict';

// Route-scoped CORS preflight for the canonical timeline endpoints. Only these exact path/method pairs
// bypass the tenant /api/v1/:app preflight; every other /api/v1/timelines path or method stays tenant-owned.
const MOUNTS = '(?:\\/v1|\\/api\\/v1)\\/timelines';
// Tenant routes mounted before the timeline router own these /api/v1/:app/<name> paths; GET/HEAD (and therefore
// their OPTIONS preflight) must stay with the tenant handlers, not the timeline snapshot route.
const TENANT_ROUTE_NAMES = new Set(['stats', 'views', 'watch', 'vods', 'recordings']);
const SNAPSHOT = new RegExp(`^(${MOUNTS})/([^/]+)\\/?$`);
const ENDPOINTS = [
    { re: new RegExp(`^${MOUNTS}/[^/]+/(?:hls\\.m3u8|storyboard\\.vtt|sprite\\.jpg)\\/?$`), methods: ['GET', 'HEAD'] },
    { re: new RegExp(`^${MOUNTS}/[^/]+/asset/[^/]+/[^/]+\\/?$`), methods: ['GET', 'HEAD'] },
    { re: new RegExp(`^${MOUNTS}/[^/]+/markers/[^/]+\\/?$`), methods: ['PUT', 'DELETE'] },
];

function timelineEndpointMethods(pathname) {
    const path = String(pathname || '');
    const snapshot = SNAPSHOT.exec(path);
    if (snapshot) {
        // On the /api/v1 alias Express matches its tenant routes case-insensitively; those GET handlers take
        // precedence over /:objectId. The direct /v1 mount has no tenant overlap.
        const tenantAlias = snapshot[1] === '/api/v1/timelines' && TENANT_ROUTE_NAMES.has(snapshot[2].toLowerCase());
        return tenantAlias ? null : ['GET', 'HEAD'];
    }
    for (const endpoint of ENDPOINTS) {
        if (endpoint.re.test(path)) return endpoint.methods;
    }
    return null;
}

function isTimelinePreflight(pathname, method) {
    const methods = timelineEndpointMethods(pathname);
    if (!methods) return false;
    return methods.includes(String(method || '').toUpperCase());
}

module.exports = { timelineEndpointMethods, isTimelinePreflight };
