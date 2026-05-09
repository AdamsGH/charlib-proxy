// charlib-proxy
//
// Passthrough proxy for the SillyTavern CharacterLibrary extension's
// online providers. Handles three sites:
//
//   /v1/chub       -> https://api.chub.ai
//   /v1/chub-gw    -> https://gateway.chub.ai
//   /v1/chub-av    -> https://avatars.charhub.io
//   /v1/ct         -> https://character-tavern.com/api
//   /v1/ct-site    -> https://character-tavern.com
//   /v1/ct-cdn     -> https://cards.character-tavern.com
//   /v1/cv         -> https://charavault.net/api
//   /v1/cv-cdn     -> https://charavault.net
//
// The path prefixes match the conventions baked into the extension's
// gateway-base-url helper, so a user only needs to set one base URL
// per provider in the SillyTavern settings.
//
// The proxy is intentionally tiny: it forwards a small whitelist of
// headers, replaces them with browser-shaped values, optionally rewrites
// auth tokens (X-Chub-Token -> Authorization, etc.), and streams the
// response body back unchanged.

import express from 'express';
import morgan from 'morgan';
import { doRequest, tlsImpersonationEnabled, upstreamProxy } from './client.js';

const PORT = parseInt(process.env.PORT || '8080', 10);
const PROXY_KEY = process.env.PROXY_KEY || '';
const REQUEST_TIMEOUT_MS = parseInt(process.env.REQUEST_TIMEOUT_MS || '30000', 10);
const RETRY_ATTEMPTS = parseInt(process.env.RETRY_ATTEMPTS || '3', 10);
const RETRY_BACKOFF_MS = parseInt(process.env.RETRY_BACKOFF_MS || '400', 10);

const BROWSER_UA =
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// Hop-by-hop response headers we never forward back to the browser.
const HIDE_RESPONSE_HEADERS = new Set([
    'connection',
    'transfer-encoding',
    'content-encoding',
    'content-length',
    'keep-alive',
    'set-cookie',
    'server',
]);

// Per-route configuration. Each entry maps a /v1/<prefix> path to an
// upstream base URL and tells the proxy how to shape the request.
//
//   upstream:        target base URL
//   forward:         additional request-header names accepted from the
//                    caller (lowercased). Accept, Content-Type are always
//                    forwarded; Authorization is consumed by this proxy
//                    and never passed through.
//   rewriteAuthFrom: when set, the named caller header is re-emitted
//                    upstream as `Authorization: Bearer <value>`.
//   referer:         optional Referer header to send to the upstream.
//                    Some sites reject API calls without a matching
//                    Referer.
//   requireKey:      whether the proxy's own PROXY_KEY check applies.
//                    Default true. CDN-style endpoints set false so
//                    <img src> can fetch them without an Authorization
//                    header (browsers can't attach one to plain img).
//   retries:         override default retry count for flaky upstreams.

const ROUTES = {
    'chub': {
        upstream: 'https://api.chub.ai',
        forward: ['x-chub-token'],
        rewriteAuthFrom: 'x-chub-token',
        referer: 'https://www.chub.ai/',
    },
    'chub-gw': {
        upstream: 'https://gateway.chub.ai',
        forward: ['x-chub-token'],
        rewriteAuthFrom: 'x-chub-token',
        referer: 'https://www.chub.ai/',
    },
    'chub-av': {
        upstream: 'https://avatars.charhub.io',
        forward: [],
        requireKey: false,
    },
    'ct': {
        upstream: 'https://character-tavern.com/api',
        forward: ['x-ct-cookie'],
        referer: 'https://character-tavern.com/',
    },
    'ct-site': {
        upstream: 'https://character-tavern.com',
        forward: ['x-ct-cookie'],
        requireKey: false,
    },
    'ct-cdn': {
        upstream: 'https://cards.character-tavern.com',
        forward: [],
        requireKey: false,
    },
    'cv': {
        upstream: 'https://charavault.net/api',
        forward: ['x-app-password'],
        rewriteAuthFrom: 'x-app-password',
        referer: 'https://charavault.net/',
        retries: 3,
    },
    'cv-cdn': {
        upstream: 'https://charavault.net',
        forward: [],
        requireKey: false,
    },
};

function parseHeader(req, name) {
    const v = req.headers[name.toLowerCase()];
    if (Array.isArray(v)) return v[0];
    return v || '';
}

function bearerKeyFromRequest(req) {
    const auth = parseHeader(req, 'authorization');
    if (!auth.toLowerCase().startsWith('bearer ')) return '';
    return auth.slice(7).trim();
}

// Build the outgoing header set for a single forwarded request.
function buildUpstreamHeaders(req, route) {
    const headers = {
        'User-Agent': BROWSER_UA,
        'Accept': 'application/json,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
    };
    if (route.referer) {
        headers['Referer'] = route.referer;
    }
    const accept = parseHeader(req, 'accept');
    if (accept) headers['Accept'] = accept;
    const contentType = parseHeader(req, 'content-type');
    if (contentType) headers['Content-Type'] = contentType;
    for (const name of route.forward) {
        const value = parseHeader(req, name);
        if (value) headers[name] = value;
    }
    if (route.rewriteAuthFrom) {
        const token = parseHeader(req, route.rewriteAuthFrom);
        if (token) headers['Authorization'] = `Bearer ${token}`;
    }
    return headers;
}

async function proxy(req, res, route, tail) {
    const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    const upstreamUrl = `${route.upstream.replace(/\/+$/, '')}/${tail.replace(/^\/+/, '')}${qs}`;
    const headers = buildUpstreamHeaders(req, route);

    let body;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        body = Buffer.concat(chunks);
    }

    const attempts = route.retries ?? RETRY_ATTEMPTS;
    let lastErr;
    for (let i = 1; i <= attempts; i++) {
        try {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
            const response = await doRequest(upstreamUrl, {
                method: req.method,
                headers,
                body,
                signal: ctrl.signal,
            });
            clearTimeout(timer);
            // Forward status + headers (minus hop-by-hop).
            res.status(response.statusCode);
            for (const [k, v] of Object.entries(response.headers)) {
                if (HIDE_RESPONSE_HEADERS.has(k.toLowerCase())) continue;
                if (v == null) continue;
                res.setHeader(k, v);
            }
            // Stream body to client.
            response.body.pipe(res);
            return;
        } catch (err) {
            lastErr = err;
            if (i < attempts) {
                await new Promise(r => setTimeout(r, RETRY_BACKOFF_MS * i));
            }
        }
    }
    res.status(502).type('application/json').send(JSON.stringify({
        error: 'upstream_error',
        detail: lastErr ? `${lastErr.name}: ${lastErr.message}` : 'unknown',
        upstream: upstreamUrl,
    }));
}

function checkProxyKey(req, route) {
    if (!PROXY_KEY) return true;
    if (!(route.requireKey ?? true)) return true;
    return bearerKeyFromRequest(req) === PROXY_KEY;
}

const app = express();
app.disable('x-powered-by');
app.use(morgan('combined'));

// CORS - the SillyTavern frontend is on a different origin than the proxy.
// Browsers will fail any cross-origin fetch without these. Keep it permissive
// since the proxy itself is gated by PROXY_KEY (when set).
app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,PATCH,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers',
        'Authorization,Content-Type,X-Chub-Token,X-CT-Cookie,X-App-Password');
    res.setHeader('Access-Control-Max-Age', '86400');
    if (req.method === 'OPTIONS') {
        res.sendStatus(204);
        return;
    }
    next();
});

app.get('/healthz', (req, res) => {
    res.json({ status: 'ok', routes: Object.keys(ROUTES) });
});

// Single dispatch route covering every prefix in ROUTES.
app.all('/v1/:prefix/*', async (req, res) => {
    const route = ROUTES[req.params.prefix];
    if (!route) {
        res.status(404).json({ error: 'unknown_route', prefix: req.params.prefix });
        return;
    }
    if (!checkProxyKey(req, route)) {
        res.status(401).json({ error: 'unauthorized' });
        return;
    }
    const tail = req.params[0] || '';
    try {
        await proxy(req, res, route, tail);
    } catch (err) {
        if (!res.headersSent) {
            res.status(500).json({ error: 'proxy_error', detail: String(err) });
        }
    }
});

app.use((req, res) => {
    res.status(404).json({ error: 'not_found' });
});

app.listen(PORT, '0.0.0.0', () => {
    console.log(`[charlib-proxy] listening on :${PORT}`);
    console.log(`[charlib-proxy] auth: ${PROXY_KEY ? 'PROXY_KEY required' : 'open (no key set)'}`);
    console.log(`[charlib-proxy] tls impersonation: ${tlsImpersonationEnabled() ? 'on' : 'off'}`);
    console.log(`[charlib-proxy] upstream proxy: ${upstreamProxy() || 'none'}`);
});
