// HTTP client abstraction.
//
// Default backend is undici (built into Node). When TLS_IMPERSONATE=1
// is set, we lazy-load node-tls-client and route every request through
// a TLS-fingerprint impersonation session. Some upstreams (notably
// chub.ai behind Cloudflare) reject Node's default JA3 fingerprint
// with 403; the impersonating client makes the connection look like a
// real Chrome. The exact profile is controlled by
// TLS_IMPERSONATE_PROFILE (default: chrome_120).
//
// node-tls-client is an optional dependency: it pulls a ~100MB native
// .so via koffi. Users who don't need impersonation can keep the image
// slim.

import { request as undiciRequest, ProxyAgent, setGlobalDispatcher } from 'undici';

// Outbound proxy. When set, every undici request goes through this URL
// (an HTTP CONNECT proxy: http://host:port). Useful for routing through
// a VPN tunnel or a SOCKS bridge that lifts geo-blocks. node-tls-client
// honours the same value via its own Session option below.
const UPSTREAM_PROXY = process.env.UPSTREAM_PROXY || '';
if (UPSTREAM_PROXY) {
    setGlobalDispatcher(new ProxyAgent(UPSTREAM_PROXY));
}

const TLS_IMPERSONATE_ENABLED =
    process.env.TLS_IMPERSONATE === '1' ||
    process.env.TLS_IMPERSONATE === 'true';
const TLS_PROFILE = process.env.TLS_IMPERSONATE_PROFILE || 'chrome_120';

let _tlsSession = null;
let _tlsLoadError = null;

async function getTlsSession() {
    if (_tlsSession) return _tlsSession;
    if (_tlsLoadError) throw _tlsLoadError;
    try {
        const { Session } = await import('node-tls-client');
        const opts = {
            clientIdentifier: TLS_PROFILE,
            timeout: 30000,
        };
        if (UPSTREAM_PROXY) opts.proxy = UPSTREAM_PROXY;
        _tlsSession = new Session(opts);
        console.log(`[charlib-proxy] TLS impersonation active (profile=${TLS_PROFILE})`);
        return _tlsSession;
    } catch (err) {
        _tlsLoadError = new Error(
            `TLS_IMPERSONATE is set but node-tls-client could not be loaded: ${err.message}. ` +
            `Either install the optional dependency or unset TLS_IMPERSONATE.`,
        );
        throw _tlsLoadError;
    }
}

/**
 * Perform an HTTP request, returning a normalised
 *   { statusCode, headers, body }
 * shape regardless of which backend handled it.
 *
 * The body is always a Node Readable stream so the caller can pipe it
 * straight to the Express response without buffering the whole payload.
 */
export async function doRequest(url, { method, headers, body, signal }) {
    if (TLS_IMPERSONATE_ENABLED) {
        return tlsRequest(url, { method, headers, body, signal });
    }
    return undiciRequestNormalised(url, { method, headers, body, signal });
}

async function undiciRequestNormalised(url, { method, headers, body, signal }) {
    const r = await undiciRequest(url, { method, headers, body, signal });
    return {
        statusCode: r.statusCode,
        headers: r.headers,
        body: r.body,
    };
}

async function tlsRequest(url, { method, headers, body, signal }) {
    const session = await getTlsSession();
    // node-tls-client mirrors fetch(), not undici - it returns a Response.
    const init = { method, headers };
    if (body != null) init.body = body;
    if (signal) init.signal = signal;
    const response = await session.fetch(url, init);
    // Convert fetch Response into our normalised shape. Headers come back
    // as a Headers instance; flatten to plain object so the proxy can
    // iterate them the same way as undici's.
    const headersOut = {};
    for (const [k, v] of response.headers.entries()) {
        headersOut[k.toLowerCase()] = v;
    }
    // Response.body is a Web ReadableStream; we want a Node stream.
    const { Readable } = await import('node:stream');
    const nodeBody = response.body
        ? Readable.fromWeb(response.body)
        : Readable.from([]);
    return {
        statusCode: response.status,
        headers: headersOut,
        body: nodeBody,
    };
}

export function tlsImpersonationEnabled() {
    return TLS_IMPERSONATE_ENABLED;
}

export function upstreamProxy() {
    return UPSTREAM_PROXY;
}
