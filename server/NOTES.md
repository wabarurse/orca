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
