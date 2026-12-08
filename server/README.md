# orca sync server

Keeps bubbles (memory, notebook pages, behavior lines, plugin switches, bubble names), your user-level behavior lines
and `~/.orca/system-prompt.md` in sync between your devices, plus approved plugin code as `name@hash` bundles.
Plugin data never leaves a device. Each item is merged on its own and the later write wins (hybrid clock stamps;
deletes are tombstones). Client: `orca sync` (see `orca help`).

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
5. Pair each device. On the server: `docker exec <orca-sync container> bun server/main.ts device add laptop` prints a
   code valid for 10 minutes. On the device: `orca sync login https://0x2e82a.tailc92ff8.ts.net:8787` and type the
   code. The token is saved in `~/.orca/sync.json` (mode 0600); the server keeps only its sha256.
6. `orca sync` on each device. After that, a chat's daemon syncs its bubble by itself after 5 idle minutes.

Other commands (inside the container): `bun server/main.ts device list`, `device revoke <name>`, `cleanup`.

## Backups and cleanup

The infra's nightly backups cover both: `pg_dump` of `infra-postgres` and the copy of every `infra-minio` bucket
(14-day retention). Every night at `CLEANUP_HOUR` (server time, default 4) the server first writes a snapshot row
(`snapshots` table: the rows it is about to remove, kept 14 days), then purges tombstones and deleted bubbles older
than 30 days, plugin versions replaced more than 30 days ago, and file contents no remaining version uses (from Postgres
and the bucket). A device offline longer than that does a full resync on its next sync.

## Rollback

Stop the Dokploy service; devices report "server unreachable" and keep their local changes for the next sync.
`orca sync logout` on a device stops it syncing. To remove everything: drop the `orca` database and the `orca` bucket.
