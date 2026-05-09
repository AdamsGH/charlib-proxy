# charlib-proxy

A tiny standalone passthrough proxy for the
[SillyTavern-CharacterLibrary](https://github.com/Hakaty/SillyTavern-CharacterLibrary)
extension's online providers.

## Why?

The CharacterLibrary "Online" tab pulls cards from sites like ChubAI,
CharacterTavern and CharaVault. Several of those upstreams misbehave when
hit straight from a browser:

- **chub.ai** rejects requests whose `Origin` is not its own domain, and
  also fingerprints the TLS hello to bounce non-browser clients.
- **character-tavern.com** does not send CORS headers, so the browser
  refuses cross-origin fetches from `st.example.com`.
- **charavault.net** returns 451 from RU IPs and bans datacenter ranges.

This proxy sits between SillyTavern and the upstreams, rewrites a few
headers, optionally impersonates a real browser TLS fingerprint, and
serves permissive CORS so the frontend can talk to it cleanly.

It is intentionally tiny: ~250 lines of JavaScript and a handful of
config files. If you just need direct access to a single site you can
crib the relevant route out of `src/index.js` and ignore the rest.

## What it proxies

| Path prefix       | Upstream                                     | Notes                                  |
| ----------------- | -------------------------------------------- | -------------------------------------- |
| `/v1/chub`        | `https://api.chub.ai`                        | ChubAI REST                            |
| `/v1/chub-gw`     | `https://gateway.chub.ai`                    | ChubAI GraphQL gateway / favorites     |
| `/v1/chub-av`     | `https://avatars.charhub.io`                 | ChubAI public CDN, no auth             |
| `/v1/ct`          | `https://character-tavern.com/api`           | CharacterTavern REST                   |
| `/v1/ct-site`     | `https://character-tavern.com`               | favicon, og:images                     |
| `/v1/ct-cdn`      | `https://cards.character-tavern.com`         | CT card PNGs, no auth                  |
| `/v1/cv`          | `https://charavault.net/api`                 | CharaVault REST                        |
| `/v1/cv-cdn`      | `https://charavault.net`                     | CharaVault thumbnails, favicon         |

The path conventions match the gateway-base-url helper baked into the
extension. Once your proxy is reachable at `https://proxy.example.com`,
configuring **one** field per provider is enough:

| Provider in CharacterLibrary | Field            | Value                          |
| ---------------------------- | ---------------- | ------------------------------ |
| ChubAI                       | Gateway Base URL | `https://proxy.example.com`    |
| CharacterTavern              | Gateway Base URL | `https://proxy.example.com`    |
| CharaVault                   | Gateway URL      | `https://proxy.example.com/v1/cv` |

If you set a `PROXY_KEY` (recommended on a public deployment), put the
same value into each provider's "Gateway Key" / "Bearer Key" field.

> CharaVault's UI uses one full URL field rather than a Base URL +
> auto-mapping. Point it directly at `<base>/v1/cv`.

## Quick start (docker compose)

```bash
git clone https://github.com/<you>/charlib-proxy
cd charlib-proxy

# 1. drop a TLS cert into nginx/certs/ (Let's Encrypt, mkcert, ...)
mkdir -p nginx/certs
cp /etc/letsencrypt/live/proxy.example.com/fullchain.pem nginx/certs/
cp /etc/letsencrypt/live/proxy.example.com/privkey.pem   nginx/certs/

# 2. configure
cat > .env <<EOF
PROXY_KEY=$(openssl rand -hex 24)
PUBLIC_PORT=8443
TLS_IMPERSONATE=0
EOF

# 3. up
docker compose up -d --build
```

Smoke test:

```bash
# Healthcheck (open even when PROXY_KEY is set)
curl https://proxy.example.com:8443/healthz

# Proxied call (replace KEY)
curl -H "Authorization: Bearer KEY" \
  "https://proxy.example.com:8443/v1/cv/cards?limit=1"
```

## Configuration

All configuration is via environment variables. Defaults in parentheses.

| Variable                  | Purpose                                                                                                                                          |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PORT` (`8080`)           | Internal listen port. The compose file maps nginx :443 to this.                                                                                  |
| `PROXY_KEY` (empty)       | If set, every authenticated route requires `Authorization: Bearer <key>`. Public CDN routes (avatars, card PNGs) stay open so `<img>` tags work. |
| `REQUEST_TIMEOUT_MS` (`30000`) | Per-attempt upstream timeout.                                                                                                              |
| `RETRY_ATTEMPTS` (`3`)    | How many times to retry on network errors / aborts. Some upstreams (CharaVault `/api/tags`) are flaky.                                           |
| `RETRY_BACKOFF_MS` (`400`)| Linear backoff between retries (multiplied by attempt number).                                                                                   |
| `TLS_IMPERSONATE` (`0`)   | Set to `1` to load `node-tls-client` and impersonate a real browser TLS fingerprint. Needs the optional dependency to be installed (see below).  |
| `TLS_IMPERSONATE_PROFILE` (`chrome_120`) | Which client identifier to impersonate. See node-tls-client docs for the full list.                                                |
| `UPSTREAM_PROXY` (empty)  | HTTP CONNECT proxy URL. When set, every upstream call is routed through it. Use this to lift geo-blocks (CharaVault returns 451 from RU IPs) or datacenter-IP detection. Example: `http://host.docker.internal:8580` to route through a mihomo / clash instance running on the host. |
| `LOCAL_PORT` (`8090`)     | Host port where the bundled compose mapping exposes the proxy on `127.0.0.1`. Used for smoke tests; disable it in production.                          |

### TLS impersonation

By default the proxy uses Node's built-in HTTP stack (undici). For most
people that is fine.

Some upstreams - chub.ai is the well-known one - sit behind Cloudflare
and reject Node's default JA3 fingerprint with 403 even when the IP and
headers are correct. If you see those 403s in the proxy logs, rebuild
with TLS impersonation:

```bash
TLS_IMPERSONATE=1 docker compose build proxy
docker compose up -d proxy
```

This pulls [`node-tls-client`](https://github.com/Sahil1337/node-tls-client),
a Node binding around the bogdanfinn `tls-client` Go library. It adds
~100MB to the image (a per-platform native `.so`), so it stays opt-in.

You can also flip the flag at runtime without rebuilding, *if* the
optional dependency was installed. The image built with `TLS_IMPERSONATE=1`
contains both stacks; setting `TLS_IMPERSONATE=0` in the env falls back
to undici.

## Reverse-proxy alternatives

The bundled nginx sidecar is one option. Drop it from `docker-compose.yml`
and use one of the snippets below if you already run another proxy.

### Traefik

```yaml
services:
  proxy:
    # ... rest unchanged
    labels:
      - traefik.enable=true
      - traefik.http.routers.charlib-proxy.rule=Host(`proxy.example.com`)
      - traefik.http.routers.charlib-proxy.tls=true
      - traefik.http.services.charlib-proxy.loadbalancer.server.port=8080
      # CORS preflight - traefik handles it cleanly with a middleware:
      - traefik.http.middlewares.charlib-cors.headers.accessControlAllowOriginList=*
      - traefik.http.middlewares.charlib-cors.headers.accessControlAllowMethods=GET,POST,PUT,DELETE,PATCH,OPTIONS
      - traefik.http.middlewares.charlib-cors.headers.accessControlAllowHeaders=Authorization,Content-Type,X-Chub-Token,X-CT-Cookie,X-App-Password
      - traefik.http.routers.charlib-proxy.middlewares=charlib-cors
```

### Caddy

```caddyfile
proxy.example.com {
    @options method OPTIONS
    handle @options {
        header {
            Access-Control-Allow-Origin "*"
            Access-Control-Allow-Methods "GET, POST, PUT, DELETE, PATCH, OPTIONS"
            Access-Control-Allow-Headers "Authorization, Content-Type, X-Chub-Token, X-CT-Cookie, X-App-Password"
            Access-Control-Max-Age 86400
        }
        respond 204
    }
    header Access-Control-Allow-Origin "*"
    reverse_proxy proxy:8080
}
```

## Troubleshooting

**`401 unauthorized`**
The proxy accepted the request but `PROXY_KEY` did not match. The
request `Authorization` header must be `Bearer <PROXY_KEY>`.

**`502 upstream_error` from `/v1/chub*`**
Chub bounced the request. Try `TLS_IMPERSONATE=1` and rebuild. If that
does not help, your exit IP is on a known-bad list - try a different VPS
or route through a residential proxy.

**`451` from `/v1/cv*` (or any geo-blocked path)**
The upstream's edge geo-blocks your exit IP. Set `UPSTREAM_PROXY` to a
proxy whose exit IP is in an allowed region. A local mihomo / clash /
shadowsocks instance with `host.docker.internal:8580` exposed works
well.

**`502 upstream_error` from `/v1/cv/api/tags`**
CharaVault's tags endpoint is large and frequently times out. The proxy
already retries three times; if it still fails, the upstream is just
having a moment - retry from the SillyTavern UI a minute later.

**Browser shows CORS error in the devtools console**
Your reverse proxy (or the bundled nginx) is not adding
`Access-Control-Allow-Origin`. The Node service does add the headers
itself, but only for paths it serves; OPTIONS preflights to `/` still
need the front proxy to play along.

