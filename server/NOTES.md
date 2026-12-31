# Sync server: developer notes

How the server stores data and protects itself. For deploying and using it, see [README.md](README.md); for the client
side (`src/core/sync/`, `src/cli/sync.ts`), see the sync paragraph of the root `CLAUDE.md`.

## Storage

```
orca (laptop, desktop) ──Tailscale──▶ host tailscale serve :8787 ──▶ 127.0.0.1:8787 orca-sync ──dokploy-network──▶ infra-postgres:5432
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

## Deletions

One rule for bubbles, plugins and items: the later stamp wins, deletion or edit. Migration 0008 adds
`bubbles.deleted_stamp` (bubbles deleted before it get the migration's time, so only an edit made after the deploy
revives one) and `plugin_deletions` (name, last hash, stamp,
device). Neither is ever purged; a deleted plugin's versions count as replaced and go with the cleanup.

- A bubble's deletion is a change with the key `bubble:deleted` in its normal sync call. It is accepted when its stamp
  is later than every item's; otherwise the bubble lives on and the deleting device pulls it back.
- A sync call for a deleted bubble gets 410 unless it carries `restores`, the stamp of an edit later than the deletion.
  That revives the bubble, and the device sends its whole copy with the original stamps (so `restores` also allows
  stamps of other devices), which fills in what the cleanup purged. An old copy has no later stamp and revives nothing.
- `GET /v1/bubbles` returns `stamp`; a server without it is an older one, and the client then holds its deletions back.
- `DELETE /v1/plugins/<name>` with `{ stamp }` answers `deleted`, or `older` when the live version is later.
  `GET /v1/plugins/deleted` lists deletions; `GET /v1/plugins` still lists live plugins only. A server without them
  answers 404 `no such route`.
- An upload over a plugin deletion must carry `revives: <the deletion's stamp>`. Uploads are stamped when they sync, so
  without it (an older client, or one that has not seen the deletion) an old copy would win; it answers `older`.
- `DELETE /v1/bubbles/<id>` stays for older clients and the misc migration; the server stamps it on arrival.

Locks: every write to a bubble's items first takes its `bubbles` row `for update`, one bubble per transaction. The
cleanup takes the plugin lock, then the rows of the long-deleted bubbles, so a bubble revived meanwhile is left out and
a revive that comes later waits until the purge is done.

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
offline longer than that does a full resync on its next sync. A deleted bubble keeps its (item-less) row and stamp, so an
old copy cannot bring it back. Unused file contents are marked first and removed only 15 days later, so a
snapshot's plugin versions can still be restored while it is kept. `bun server/main.ts cleanup` runs it by hand.

## Rollback

Stop the Dokploy service: devices report the server unreachable and keep their local changes for the next sync. To
remove everything, drop the `orca` database and the `orca` bucket.

## MCP connector

One process, two listeners (`main.ts`), on `dokploy-network`:

```
claude / chatgpt / gemini ──internet──▶ cloudflare tunnel ──▶ traefik (Dokploy domain) ──▶ orca-sync:8788  public: /mcp, OAuth (public.ts)
devices, your browser ──tailnet──▶ host tailscale serve https :8787 ──▶ 127.0.0.1:8787  sync API + /mcp-auth/approve
```

The tailnet listener is `HOST:PORT` (compose: `0.0.0.0:8787`, published only as `127.0.0.1:8787` on the host). The
public one is `MCP_PUBLIC_HOST:MCP_PUBLIC_PORT` (default `0.0.0.0:8788`), always on, not published; Traefik reaches it
through the Dokploy domain. Accepted risk: any container on `dokploy-network` can reach `orca-sync:8787` (register a
device, open the approve page with a forged `Host`), as it always could register a device. `TAILNET_SOCKET` (a unix
socket instead of TCP) still works but the compose doesn't use it.

Addresses, no config needed (`origins.ts`):

- Public origin: from each public request, `X-Forwarded-Host` (Traefik sets it to the incoming `Host`) else `Host`,
  checked against a hostname pattern (400 otherwise), always `https` except for `localhost`/`127.0.0.1`. Issuer,
  endpoints, `resource` and the `WWW-Authenticate` metadata URL all use it, so each host gets one consistent set.
  Tokens and codes are opaque rows, not bound to a host. `/authorize` stores it with the pending request and the
  approve step sends exactly that back as `iss`; nothing in the approve link can change it. `MCP_PUBLIC_URL` pins it (then `orca sync apps add` can print the URL; without it, it prints a placeholder).
- Tailnet origin: learned. Every tailnet request whose host (`X-Forwarded-Host`, else `Host`) is `*.ts.net` sets it
  (`https://<host>`, port kept), cached in memory and saved in `server_origins` (migration 0007) when it changes.
  serve sets those headers itself in https mode and drops client-sent ones; a container calling `orca-sync:8787` has
  a non-`ts.net` host and teaches nothing. Until it is known, `/authorize` answers 503 with "run `orca sync` on a
  device first". `MCP_TAILNET_URL` pins it.

`orca sync setup <url> --move` never sends the device token to a URL that has not shown it holds it: the device posts
its id and a random 32-byte nonce to `POST /v1/proof` (tailnet listener, no token, register limits), the server
answers `HMAC-SHA256(key = the stored sha256 of the token, nonce)` (`tokenProof`, `items.ts`), the device computes the
same from its own token and only then calls `GET /v1/device` with it and saves the new URL. A server that does not
know the device (404) or answers wrong is refused with a hint to run plain `orca sync setup <url>`. The database
watchdog races each `select 1` against 5 s every 30 s and exits after 4 failures, so the restart policy recovers.

The public listener serves only `/mcp`, `/register`, `/authorize`, `/token`, `/revoke` and the two `/.well-known`
documents (also with a `/mcp` suffix); everything else is 404, and every `Tailscale-*` header is dropped before
routing (`withoutTailscale`). Errors from either listener are a plain `internal error` 500; the message goes to the
log only.

OAuth 2.1 subset (`oauth.ts`, RFC 7591 / 7636 / 7009 / 8414 / 9728), no signing keys: every code and token is 32
random bytes, only its sha256 is in Postgres (migration `0006_mcp_oauth.sql`; redirect URIs are a text column,
see the Bun `::jsonb` note below).

- `/register`: dynamic client registration; redirect URIs must be https (http only for loopback). A client asking for
  `client_secret_post`/`client_secret_basic` gets a secret (stored as sha256), others are public (`none`). `orca sync
  apps add` (`POST /v1/apps`, device token) makes a client with a secret by hand, for apps that ask for one.
- `/authorize` checks client, redirect URI, `response_type=code`, PKCE S256 and `resource` (`<public>/mcp`), then
  stores a pending request (10 min: sha256 of a random id, client, redirect URI, challenge, state, issuer) and 302s
  (no-store) to `<tailnet>/mcp-auth/approve?request=<id>`, nothing else. Every refusal is a plain 400 (503
  before the tailnet address is known): nothing redirects to a client's URI before the owner acted, so the domain is
  no open redirect.
- `/mcp-auth/approve` (tailnet only): no login check (the tailnet is the user's alone; friends' ACL allows only other
  ports), but GET and POST must arrive with the learned tailnet host, else 403. Everything comes from the stored
  request; other query params are ignored, an unknown id is a 400. GET sets a fresh form token on the request (sha256
  stored; the id itself is known to whoever called `/authorize`, so it can't be the CSRF token) and renders allow/deny
  with the redirect host as the headline and a warning when it is not claude.ai, chatgpt.com or gemini.google.com (the client name is the app's own
  claim); the POST needs the id and that form token (single use) and must come from the learned
  tailnet origin if it has an `Origin`. Allow makes a code: 60 s, single use, bound to client, redirect URI and challenge;
  deny redirects with `access_denied`.
- `/token`: `authorization_code` (verifier checked against the challenge) and `refresh_token`. Access tokens live 1 h,
  refresh tokens 30 days and rotate on every use. A code used twice revokes the whole grant; a rotated refresh token
  presented again within 10 s (a client's retry) gets a fresh pair, later it revokes the grant.
- `/mcp` takes `Authorization: Bearer`; a missing, unknown, expired or revoked token (or a revoked client) gets 401
  with `WWW-Authenticate: Bearer resource_metadata=...`. Each request runs a fresh stateless SDK `Server` over
  `WebStandardStreamableHTTPServerTransport` with JSON replies (`mcp.ts`); GET/DELETE are 405.
- Limits per 10 min: register 10 per address / 40 total, authorize 30 / 500, token and revoke 60 / 3000 plus 60 per
  client id, approve 60 / 200, `/mcp` 1200 per client and 60 refused bearer tokens per address. The per-address key
  is `Cf-Connecting-Ip` when the peer is a loopback/private address (cloudflared reaches the public port from one),
  else the first `X-Forwarded-For` entry. Anything else on `dokploy-network` that reaches 8788 directly
  can set those headers and so pick its own key; that only weakens the per-address limits (the totals and per-client
  limits still hold), so add a Cloudflare rate-limit rule for real flood protection.
- Cleanup (nightly, with the rest) drops expired requests, codes and tokens a day after they lapse, clients nobody
  approved after a day (not the hand-made ones) and revoked clients after 30 days.

Tools (`tools.ts`, `store.ts`) mirror orca's `memory` and `notebook` tools on the server's items, with the same keys
and bodies as `src/core/sync/local.ts` (`mem:<node>#head`, `mem:<node>#e:<memoryEntryKey>`, `page:<id>` with
`pageItemHash`), so a device applies them like any other device's push. `behavior` is list-only: behavior lines go
into the system prompt of shell-capable agents, so an app (or a stolen token, or a prompt-injected chat) must not
write them. `bubbles` lists only `bubble-*` scopes (never `user`). Notebook `query` is plain text (no model-made
regex on the server thread); a bubble takes at most 200 pages and 256 MiB over MCP. A write takes the bubble row
lock, reads the items under its prefix, plans the change and stores it through `writeChanges` as device
`SERVER_DEVICE` (`d-00000000`) with `editStamp(now, …, the item's stamp)`, so it is always later than what it read and
the rev counter moves like a push. Node revision = highest item rev of the node. Entry author is the app's client name.

The misc bubble has the fixed id `MISC_ID` (`bubble-00000000`, `items.ts`) everywhere. The server creates it (with a
`meta:name` item) on the first write and refuses to delete it. On a device, `miscBubble()` moves an older per-home
misc (random id in `bubbles/misc.json`) to that id: the folder is renamed (a local copy of the shared id pulled
before is set aside under `.runtime/replaced-misc/` and its manifest dropped), chats are re-pointed, and the old id
is listed under `retired`. The next sync (`retireOldMisc`, also in auto-sync) deletes the old id on the server, which
removes the copies other devices pulled, then does a first sync of the shared id: items only here are pushed, the
server's are taken (local values backed up as usual), so two devices' old miscs end up merged.

Bun's SQL sends a parameter cast to `jsonb` JSON-encoded again when statements are prepared (the default), so it
lands as a jsonb string; the OAuth tables avoid jsonb parameters for that reason. The tests (`mcp.test.ts`) run on
PGlite over `@electric-sql/pglite-socket` with prepared statements on, like production.
