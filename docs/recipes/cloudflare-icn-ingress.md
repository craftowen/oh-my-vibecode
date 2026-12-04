# Korea / KT `ICN` ingress via `*.pages.dev`

Use this when serving users in South Korea — especially on KT (`AS4766`) — and
low TTFB or real-time responsiveness matters.

## Why custom domains and `*.workers.dev` are slow on KT

Cloudflare Anycast IP pools carry different BGP community tiers:

| Entry point | Typical IP range | BGP community | KT (`AS4766`) POP | Observed TTFB (KT) |
|---|---|---|---|---|
| Free-zone custom domain, `*.workers.dev` | `104.21.x`, `172.67.x` | `13335:20030` | `LAX` (US West detour) | ~430–480 ms |
| `*.pages.dev` | `172.66.x`, `104.16–18.x` | `13335:20000` | `ICN` (Seoul direct) | ~49 ms (~19 ms TCP) |

SKB and LGU+ typically reach `ICN` either way, but KT routes the `13335:20030`
pool across the Pacific to `LAX` before your Worker runs (~9–10× slower TTFB).

## 1. Diagnose Layer 0 first

Before tuning Worker code or D1 queries, check which POP actually terminates
the connection from a KT network:

```bash
curl -sS -w "\nconnect=%{time_connect}s ttfb=%{time_starttransfer}s\n" \
  https://your-domain.example.com/cdn-cgi/trace | grep -E '^(colo|ip|connect)='
```

If `colo=LAX`, `SEA`, or `SJC` shows up from Korea, the bottleneck is ISP
ingress routing (Layer 0), not application code.

### What does **not** fix KT's `LAX` detour

- **Smart Placement** — moves Worker execution near D1 *after* edge ingress;
  it does not change which POP terminates the client's TCP/TLS connection.
- **Argo Smart Routing** or **Cloudflare Tunnel**.
- **Pro / Business plan upgrades** — overseas detours on KT still occur.
- **IPv6** or **`*.workers.dev`**.
- **Attaching a custom domain to Pages** — re-assigns the hostname to
  `172.67.x` (`13335:20030`), sending KT back to `LAX`.

## 2. Put a `*.pages.dev` Service Binding proxy in front of the Worker

Keep the real app (`apps/web` or an API Worker with D1 / Durable Objects) as a
standard Worker. Deploy a minimal Cloudflare Pages project whose catch-all
Pages Function forwards directly to the Worker over a **Service Binding**
(internal dispatch on Cloudflare's network — zero extra network hop).

```text
Client (KT AS4766)
  → https://<project>.pages.dev (ICN POP, 172.66.x)
    → Pages Function (Service Binding: env.APP)
      → apps/web Worker (Smart Placement + APAC D1)
```

Create a lightweight Pages proxy (for example `apps/edge-proxy/`, or a separate
directory deployed with `wrangler pages deploy`):

```jsonc
// apps/edge-proxy/wrangler.jsonc
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "oh-my-vibecode-edge",
  "compatibility_date": "2026-08-15",
  "pages_build_output_dir": "./public",
  "services": [
    {
      "binding": "APP",
      "service": "oh-my-vibecode"
    }
  ]
}
```

```ts
// apps/edge-proxy/functions/[[path]].ts
interface Env {
  APP: Fetcher;
}

export const onRequest: PagesFunction<Env> = ({ request, env }) => {
  return env.APP.fetch(request);
};
```

Leave `apps/edge-proxy/public/` as an empty directory (or place a `.keep` file
that is never served because `[[path]].ts` handles all paths) and deploy:

```bash
bunx wrangler pages project create oh-my-vibecode-edge --production-branch main
bunx wrangler pages deploy --cwd apps/edge-proxy
```

Do **not** attach a custom domain to this Pages project — traffic must hit
`https://<project>.pages.dev` to stay on the `172.66.x` (`ICN`) pool.

## 3. Pick an entry-point architecture

| Pattern | When to use | Auth & security notes |
|---|---|---|
| **A. Whole app on `*.pages.dev`** | Internal tools, prototypes, Korea-first apps that do not need a branded domain | Set `BETTER_AUTH_URL=https://<project>.pages.dev`. Cookies, same-origin checks and `connect-src 'self'` in `apps/web/server.ts` work with no code changes. |
| **B. Split entry point** (custom domain web + `*.pages.dev` API/WebSocket) | Public products that need a branded domain for landing/SEO, OAuth callbacks and webhooks, plus fast in-app APIs or real-time streams | Keep public web/OAuth/webhooks on the custom domain; point latency-sensitive API/WebSocket calls at `https://<project>.pages.dev`. |

### Extra requirements for Pattern B (split entry point)

1. **Token-based auth instead of cross-site cookies.** Authenticate requests
   from the custom-domain frontend to `*.pages.dev` with `Authorization: Bearer`
   JWTs (and short-lived single-use tickets for WebSocket upgrades).
2. **CORS and CSP.** Return explicit `Access-Control-Allow-Origin` for your
   custom domain on API routes, and add `https://<project>.pages.dev` (plus
   `wss://<project>.pages.dev` if using WebSockets) to `connect-src` in
   `apps/web/server.ts`.
3. **Keep CSRF protection intact.** `apps/web/server.ts` rejects cross-origin
   mutations by default. Only exempt token-authenticated API prefixes (never
   cookie-authenticated form routes or `/api/auth/*`).

## 4. Pin data to APAC

Entering at `ICN` does not help if every query still crosses the Pacific to a
US database:

- **D1**: create the database with an APAC location hint:

  ```bash
  bunx wrangler d1 create oh-my-vibecode-db --location=apac
  ```

- **Smart Placement**: keep `"placement": { "mode": "smart" }` in
  `apps/web/wrangler.jsonc` (and in the `CLOUDFLARE_WRANGLER_CONFIG` secret).
- **Durable Objects** (if added): pass `{ locationHint: "apac" }` when getting
  or creating stubs.

## 5. Rules and caveats

- **Never hardcode `172.66.x.x` IPs in external DNS `A` records.** Cloudflare
  rotates Anycast IPs without notice; hardcoded records will break without
  warning.
- **Not an SLA guarantee.** `*.pages.dev` hitting `ICN` on KT depends on
  current Cloudflare BGP community assignment and ISP peering. Keep the
  `*.pages.dev` base URL in an environment variable so you can swap endpoints
  by config if routing changes.
- **Verify on a real KT connection after deploy.** Re-run the `/cdn-cgi/trace`
  check against `https://<project>.pages.dev/cdn-cgi/trace` and confirm
  `colo=ICN` along with end-to-end TTFB across 5+ runs.
