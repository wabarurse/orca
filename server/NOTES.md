# Sync server: developer notes

How the server stores data and protects itself. For deploying and using it, see [README.md](README.md); for the client
side (`src/core/sync/`, `src/cli/sync.ts`), see the sync paragraph of the root `CLAUDE.md`.

## Storage

```
orca (laptop, desktop) ──Tailscale──▶ tailscale serve ──▶ 127.0.0.1:8787 orca-sync ──dokploy-network──▶ infra-postgres:5432
                                                                                                  infra-minio:9000 (bucket orca)
```

`infra-postgres` (its own `orca` role and database) holds everything except plugin file contents, which go to
`infra-minio` (bucket `orca`, its own key). A plugin version is a list of files in Postgres (path, sha256, size, mode,
plus name, bundle hash, total size, uploading device, stamp); each file's content is one S3 object named by its sha256,
so a file shared by many versions or plugins is stored once and a new version uploads only the files that changed.
Uploads and downloads stream through the server. A file is uploaded under its own object name and only becomes the
stored copy once its sha256 checked out, so a failed or racing upload cannot damage a good one.

A bundle leaves out `node_modules`, `.venv`, `venv`, `__pycache__`, `dist`, `build`, dotfiles, what the plugin's
`.gitignore` lists (each device rebuilds from the lockfile) and the git repos its `plugin.json` pins under `repos`
(each device clones that commit when you approve the install).

## Migrations

At startup the server applies the plain SQL files in `server/migrations/` (`0001_init.sql`, ...) in filename order,
each unapplied one in its own transaction, and records it in `schema_migrations`. Add a schema change as the next
numbered file; never edit an applied one.

## Limits

- JSON bodies are read with a cap while they stream in: 4 KiB for registering, 18 MiB for a sync batch, 8 MiB for a
  plugin file list. File contents are capped by `PLUGIN_MAX_BYTES` (one plugin version, default 2 GiB).
- A sync reply holds at most 1000 items or 8 MiB, chosen from item sizes before any body is loaded.
- Registering is limited to 10 attempts per address and 40 in total per 10 minutes. Behind a proxy on a loopback or
  private address (`tailscale serve`, Docker's port forward) the address is the first `X-Forwarded-For` entry.
- Devices refuse a server URL that is not `https://` (plain `http://` only for localhost).
- The client gives each request a deadline (30 s to list bubbles, 120 s per sync batch) and fails a plugin file
  transfer that moves no bytes for 60 s; errors name what it was doing.
- The image is built from an explicit file list (`server/Dockerfile.dockerignore` as a second guard), so `server/.env`
  never enters it.

## Cleanup and backups

The infra's nightly backups cover both stores: `pg_dump` of `infra-postgres` and a copy of every `infra-minio` bucket
(14-day retention). Every night at `CLEANUP_HOUR` (server time, default 4) the server first writes a snapshot row
(`snapshots` table: the rows it is about to remove, kept 14 days), then purges tombstones and deleted bubbles older
than 30 days, plugin versions replaced more than 30 days ago, and file contents no remaining version uses. A device
offline longer than that does a full resync on its next sync. A deleted bubble keeps its (item-less) row so a device
that was offline cannot bring it back. Unused file contents are marked first and removed only 15 days later, so a
snapshot's plugin versions can still be restored while it is kept. `bun server/main.ts cleanup` runs it by hand.

## Rollback

Stop the Dokploy service: devices report the server unreachable and keep their local changes for the next sync. To
remove everything, drop the `orca` database and the `orca` bucket.

## MCP connector

One process, two listeners (`main.ts`):

```
claude / chatgpt / gemini ──internet──▶ cloudflared ──▶ 127.0.0.1:8788  public: /mcp, OAuth (public.ts)
owner's browser ──tailnet──▶ tailscale serve ──▶ 127.0.0.1:8787  sync API + /mcp-auth/approve (main.ts)
```

It starts only when `MCP_PUBLIC_PORT`, `MCP_PUBLIC_URL`, `MCP_TAILNET_URL` and `OWNER_LOGIN` are all set (half a
config is a startup error). The public listener serves only `/mcp`, `/register`, `/authorize`, `/token`, `/revoke`
and the two `/.well-known` documents (also with a `/mcp` suffix); everything else is 404, and every `Tailscale-*`
header is dropped before routing (`withoutTailscale`), so the approve check never sees one from the internet.

OAuth 2.1 subset (`oauth.ts`, RFC 7591 / 7636 / 7009 / 8414 / 9728), no signing keys: every code and token is 32
random bytes, only its sha256 is in Postgres (migration `0005_mcp_oauth.sql`).

- `/register`: dynamic client registration; redirect URIs must be https (http only for loopback). A client asking for
  `client_secret_post`/`client_secret_basic` gets a secret (stored as sha256), others are public (`none`). `orca sync
  apps add` (`POST /v1/apps`, device token) makes a client with a secret by hand, for apps that ask for one.
- `/authorize` checks client, redirect URI, `response_type=code`, PKCE S256 and `resource` (`<public>/mcp`), then
  302s to `<tailnet>/mcp-auth/approve` with the same query. Errors before the redirect URI is known are a plain 400.
- `/mcp-auth/approve` (tailnet only): GET and POST need `Tailscale-User-Login` equal to `OWNER_LOGIN`, else 403. GET
  stores a pending request (10 min, sha256 of a random id) and renders allow/deny; the POST carries only that id
  (single use, so it doubles as the CSRF token) and must come from the tailnet origin if it has an `Origin`. Allow
  makes a code: 60 s, single use, bound to client, redirect URI and challenge; deny redirects with `access_denied`.
- `/token`: `authorization_code` (verifier checked against the challenge) and `refresh_token`. Access tokens live 1 h,
  refresh tokens 30 days and rotate on every use. A code used twice or a rotated refresh token presented again revokes
  the whole grant (every token that approval produced).
- `/mcp` takes `Authorization: Bearer`; a missing, unknown, expired or revoked token (or a revoked client) gets 401
  with `WWW-Authenticate: Bearer resource_metadata=...`. Each request runs a fresh stateless SDK `Server` over
  `WebStandardStreamableHTTPServerTransport` with JSON replies (`mcp.ts`); GET/DELETE are 405.
- Limits per address and in total per 10 min: register 10/40, authorize 30/200, token and revoke 60/600, approve
  60/200. Behind a loopback/private proxy the address is Cloudflare's `Cf-Connecting-Ip` (the edge sets it, a client cannot), else the first `X-Forwarded-For` entry.
- Cleanup (nightly, with the rest) drops expired requests, codes and tokens a day after they lapse, clients nobody
  approved after a day (not the hand-made ones) and revoked clients after 30 days.

Tools (`tools.ts`, `store.ts`) mirror orca's `memory`, `notebook` and `behavior` tools on the server's items, with the
same keys and bodies as `src/core/sync/local.ts` (`mem:<node>#head`, `mem:<node>#e:<memoryEntryKey>`, `page:<id>` with
`pageItemHash`, `beh:<key>`), so a device applies them like any other device's push. A write takes the bubble row
lock, reads the items under its prefix, plans the change and stores it through `writeChanges` as device
`SERVER_DEVICE` (`d-00000000`) with `editStamp(now, …, the item's stamp)`, so it is always later than what it read and
the rev counter moves like a push. Node revision = highest item rev of the node. Entry author and behavior source
are the app's client name (`mcp:<name>`); an explicit behavior line needs the user's words as `quote`.

The misc bubble has the fixed id `MISC_ID` (`bubble-00000000`, `items.ts`) everywhere. The server creates it (with a
`meta:name` item) on the first write and refuses to delete it. On a device, `miscBubble()` moves an older per-home
misc (random id in `bubbles/misc.json`) to that id: the folder is renamed (a local copy of the shared id pulled
before is set aside under `.runtime/replaced-misc/` and its manifest dropped), chats are re-pointed, and the old id
is listed under `retired`. The next sync (`retireOldMisc`, also in auto-sync) deletes the old id on the server, which
removes the copies other devices pulled, then does a first sync of the shared id: items only here are pushed, the
server's are taken (local values backed up as usual), so two devices' old miscs end up merged.

Bun's SQL sends a parameter cast to `jsonb` JSON-encoded again when statements are prepared (the default), so it
lands as a jsonb string; the OAuth tables keep redirect URIs as text for that reason. The tests (`mcp.test.ts`) run on
PGlite over `@electric-sql/pglite-socket` with prepared statements on, like production.
