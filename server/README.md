# orca sync server

Keeps bubbles (memory, notebook pages, behavior lines, plugin switches, bubble names) and `~/.orca/system-prompt.md`
in sync between your devices, plus approved plugin code as `name@hash` bundles.
Plugin data never leaves a device. Each item is merged on its own and the later write wins (a stamp taken when the
item was edited or deleted on its device, not when it synced; deletes are tombstones). A device's first sync of an
existing bubble takes the server's value for items that differ and first saves its own in `~/.orca/sync/backups/`. Client: `orca sync setup <url>` once per device, then `orca sync` (see `orca help`).

```
orca (laptop, desktop) ──Tailscale──▶ tailscale serve ──▶ 127.0.0.1:8787 orca-sync ──dokploy-network──▶ infra-postgres:5432
                                                                                                  infra-minio:9000 (bucket orca)
```

Storage is the shared infra (repo `0x2e82a-infra`): `infra-postgres` (its own `orca` role and database) holds
everything except plugin file contents, which go to `infra-minio` (bucket `orca`, its own key). A plugin version is a
list of files in Postgres (path, sha256, size, mode, plus name, bundle hash, total size, uploading device, stamp);
each file's content is one S3 object named by its sha256, so a file shared by many versions or plugins is stored once
and a new version uploads only the files that changed. Uploads and downloads stream through the server. A bundle
leaves out `node_modules`, `.venv`, `venv`, `__pycache__`, `dist`, `build`, dotfiles and what the plugin's
`.gitignore` lists (each device rebuilds from the lockfile), and the git repos its `plugin.json` pins under `repos`
(each device clones that commit when you approve the install). `PLUGIN_MAX_BYTES` (default 2 GiB) caps one plugin
version and is enforced while each file streams in. At startup the server applies
the plain SQL files in `server/migrations/` (`0001_init.sql`, ...) in filename order, each unapplied one in its own
transaction, and records it in `schema_migrations`. Add a schema change as the next numbered file; never edit an
applied one.

## Deploy on 0x2e82a (Dokploy)

1. Database, from the `0x2e82a-infra` checkout on the server: `./scripts/create-app-db.sh orca` (it prompts for the
   password, or reads `$APP_DB_PASSWORD`). The URL is `postgres://orca:<pw>@infra-postgres:5432/orca?sslmode=disable`.
2. Bucket, same checkout: `./scripts/create-app-bucket.sh orca orca` (bucket `orca`, user `orca` = `S3_ACCESS_KEY`;
   it prompts for the secret, or reads `$APP_S3_SECRET`).
3. Dokploy: new Compose service `orca-sync` (Docker Compose, not Stack) from this repository, compose path
   `./server/docker-compose.yml`. Environment tab (see `.env.example`): `DATABASE_URL=<the URL above>`,
   `S3_ENDPOINT=http://infra-minio:9000`, `S3_BUCKET=orca`, `S3_ACCESS_KEY=orca`, `S3_SECRET_KEY=<the secret>`, and
   optionally `PLUGIN_MAX_BYTES`. No domain: it binds `127.0.0.1:8787` only and joins `dokploy-network`.
4. Tailscale, on the server: `sudo tailscale serve --bg --https 8787 http://127.0.0.1:8787`. The URL for devices is
   `https://0x2e82a.tailc92ff8.ts.net:8787`. Nothing is exposed to the internet.
5. On each device: `orca sync setup https://0x2e82a.tailc92ff8.ts.net:8787` (or `orca sync setup`, which asks for the
   URL). It checks `/v1/health`, registers the device under its hostname (`laptop`, then `laptop-2`, ... if taken) and
   saves the token in `~/.orca/sync.json` (mode 0600); the server keeps only its sha256. Running it again on a device
   that is already set up keeps its token. No pairing code.
6. `orca sync` on each device. After that, a chat's daemon syncs its bubble by itself after 5 idle minutes.

Other commands (inside the container): `bun server/main.ts device list`, `device revoke <name>`, `cleanup`.

Trust model: anyone who can reach the server can register a device (`POST /v1/register`) and then read and write every
bubble. The server is reachable only from your tailnet, so the tailnet is the boundary: keep it to your own devices (or
restrict port 8787 to them in the tailnet ACLs), and `device revoke <name>` a device you do not recognise in
`device list`.

## Backups and cleanup

The infra's nightly backups cover both: `pg_dump` of `infra-postgres` and the copy of every `infra-minio` bucket
(14-day retention). Every night at `CLEANUP_HOUR` (server time, default 4) the server first writes a snapshot row
(`snapshots` table: the rows it is about to remove, kept 14 days), then purges tombstones and deleted bubbles older
than 30 days, plugin versions replaced more than 30 days ago, and file contents no remaining version uses (from Postgres
and the bucket). A device offline longer than that does a full resync on its next sync. A deleted bubble keeps its
(item-less) row so a device that was offline cannot bring it back. File contents no version uses any more are marked
first and removed only 15 days later, so a snapshot's plugin versions can still be restored while it is kept.

## Limits and safety

JSON bodies are read with a cap (4 KiB for registering, 18 MiB for a sync batch, 8 MiB for a plugin file list) while they
stream in; file contents are capped by `PLUGIN_MAX_BYTES`. Registering is limited to 10 attempts per address and 40 in
total per 10 minutes (behind a proxy on a loopback or private address, such as `tailscale serve` or Docker's port
forward, the address is the first `X-Forwarded-For` entry). A sync reply holds at most 1000 items or 8 MiB, chosen from item sizes before any body is loaded.
A file is uploaded under its own object name and only becomes the stored copy once its sha256 checked out, so a failed
or racing upload cannot damage a good one. Devices refuse a server URL that is not `https://` (plain `http://` only
for localhost). The image is built from an explicit file list (`server/Dockerfile.dockerignore` as a second guard), so
`server/.env` never enters it.

Migration `0002_plugin_blobs_in_s3.sql` replaced plugin bytes stored in Postgres by S3 files. It stops with an error
instead of dropping bundles when the old tables hold data: back them up if you need them, run
`delete from plugins; delete from plugin_blobs;` yourself, and restart; the next `orca sync` re-uploads each plugin.

## Rollback

Stop the Dokploy service; devices report "server unreachable" and keep their local changes for the next sync.
`orca sync logout` on a device stops it syncing. To remove everything: drop the `orca` database and the `orca` bucket.
