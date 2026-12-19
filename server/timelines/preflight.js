'use strict';

// Route-scoped CORS preflight for the canonical timeline endpoints. Only these exact path/method pairs
// bypass the tenant /api/v1/:app preflight; every other /api/v1/timelines path or method stays tenant-owned.
const MOUNTS = '(?:\\/v1|\\/api\\/v1)\\/timelines';
const ENDPOINTS = [
    { re: new RegExp(`^${MOUNTS}/[^/]+\\/?$`), methods: ['GET', 'HEAD'] },
    { re: new RegExp(`^${MOUNTS}/[^/]+/(?:hls\\.m3u8|storyboard\\.vtt|sprite\\.jpg)\\/?$`), methods: ['GET', 'HEAD'] },
    { re: new RegExp(`^${MOUNTS}/[^/]+/asset/[^/]+/[^/]+\\/?$`), methods: ['GET', 'HEAD'] },
    { re: new RegExp(`^${MOUNTS}/[^/]+/markers/[^/]+\\/?$`), methods: ['PUT', 'DELETE'] },
];

function timelineEndpointMethods(pathname) {
    const path = String(pathname || '');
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
