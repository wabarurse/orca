# orca sync server

Keeps bubbles (memory, notebook pages, behavior lines, plugin switches, bubble names), your user-level behavior lines
and `~/.orca/system-prompt.md` in sync between your devices, plus approved plugin code as `name@hash` tarballs.
Plugin data never leaves a device. Each item is merged on its own and the later write wins (hybrid clock stamps;
deletes are tombstones). Client: `orca sync` (see `orca help`).

```
orca (laptop, desktop) ──Tailscale──▶ tailscale serve ──▶ 127.0.0.1:8787 orca-sync ──dokploy-network──▶ infra-postgres:5432
```

Storage is the shared `infra-postgres` (repo `0x2e82a-infra`): its own `orca` role and database. Plugin tarballs are
kept in Postgres too (`bytea`, 50 MiB cap each), so no MinIO bucket is needed. At startup the server applies
the plain SQL files in `server/migrations/` (`0001_init.sql`, ...) in filename order, each unapplied one in its own
transaction, and records it in `schema_migrations`. Add a schema change as the next numbered file; never edit an
applied one.

## Deploy on 0x2e82a (Dokploy)

1. Database, from the `0x2e82a-infra` checkout on the server: `./scripts/create-app-db.sh orca` (it prompts for the
   password, or reads `$APP_DB_PASSWORD`). The URL is `postgres://orca:<pw>@infra-postgres:5432/orca?sslmode=disable`.
2. Dokploy: new Compose service `orca-sync` (Docker Compose, not Stack) from this repository, compose path
   `./server/docker-compose.yml`. Environment tab: `DATABASE_URL=<the URL above>`. No domain: it binds
   `127.0.0.1:8787` only and joins `dokploy-network`.
3. Tailscale, on the server: `sudo tailscale serve --bg --https 8787 http://127.0.0.1:8787`. The URL for devices is
   `https://0x2e82a.tailc92ff8.ts.net:8787`. Nothing is exposed to the internet.
4. Pair each device. On the server: `docker exec <orca-sync container> bun server/main.ts device add laptop` prints a
   code valid for 10 minutes. On the device: `orca sync login https://0x2e82a.tailc92ff8.ts.net:8787` and type the
   code. The token is saved in `~/.orca/sync.json` (mode 0600); the server keeps only its sha256.
5. `orca sync` on each device. After that, a chat's daemon syncs its bubble by itself after 5 idle minutes.

Other commands (inside the container): `bun server/main.ts device list`, `device revoke <name>`, `cleanup`.

## Backups and cleanup

The data is in `infra-postgres`, so its nightly `pg_dump` (14-day retention) backs it up. Every night at
`CLEANUP_HOUR` (UTC, default 4) the server first writes a snapshot row (`snapshots` table, the rows it is about to
remove, kept 14 days), then purges tombstones and deleted bubbles older than 30 days and plugin tarballs replaced more
than 30 days ago. A device offline longer than that does a full resync on its next sync.

## Rollback

Stop the Dokploy service; devices report "server unreachable" and keep their local changes for the next sync.
`orca sync logout` on a device stops it syncing. To remove everything: drop the `orca` database.
