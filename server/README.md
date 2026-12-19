# 🔄 orca sync server

The sync server keeps your bubbles (memory, notebook, behavior lines, plugin switches) and your
`~/.orca/system-prompt.md` the same on every device. Approved plugins travel with them; plugin data stays on each
device. When two devices change the same item, the later edit wins.

Developer notes (storage, limits, migrations, cleanup) are in [NOTES.md](NOTES.md).

---

## 📦 What it needs

- A Dokploy **Compose** service on `dokploy-network`
- The shared `infra-postgres`, with a database `orca`
- The shared `infra-minio`, with a bucket `orca`
- Tailscale on the server (the sync server is never on the internet)

Make the database and the bucket once, from the `0x2e82a-infra` checkout on the server:

```sh
./scripts/create-app-db.sh orca
./scripts/create-app-bucket.sh orca orca
```

Each asks for a password or secret; keep them for the next step.

---

## 🚀 Deploy

1. In Dokploy, add a Compose service `orca-sync` from this repository, with the compose path:

   ```
   ./server/docker-compose.yml
   ```

2. In its Environment tab, set (see `.env.example`):

   ```
   DATABASE_URL=postgres://orca:<pw>@infra-postgres:5432/orca?sslmode=disable
   S3_ENDPOINT=http://infra-minio:9000
   S3_BUCKET=orca
   S3_ACCESS_KEY=orca
   S3_SECRET_KEY=<the bucket secret>
   ```

   Optional: `PLUGIN_MAX_BYTES` (default 2 GiB per plugin) and `CLEANUP_HOUR` (default 4).

3. Deploy. The server listens on `127.0.0.1:8787` only.

4. Share it on your tailnet, on the server:

   ```sh
   sudo tailscale serve --bg --https 8787 http://127.0.0.1:8787
   ```

---

## 💻 Connect a device

On each device:

```sh
orca sync setup https://0x2e82a.tailc92ff8.ts.net:8787
orca sync
```

`setup` registers the device under its hostname and saves its token in `~/.orca/sync.json`; running it again keeps
the token. After the first `orca sync`, each chat syncs its bubble by itself after 5 idle minutes.

While it runs, `orca sync` shows the server, each bubble with what it pushes and pulls, plugin uploads and downloads
with a byte counter, and the total time. If the server does not answer, it says what it was doing and how long it
waited.

---

## 🔁 Update

Redeploy the `orca-sync` service in Dokploy. Database changes apply when it starts.

---

## 🗑️ Remove a device

Open a terminal in the `orca-sync` container (Dokploy → the service → Terminal):

```sh
bun server/main.ts device list
bun server/main.ts device revoke <name>
```

On the device itself, `orca sync logout` forgets the token.

---

🔒 **Security:** only your tailnet can reach the server, and anyone on it can register a device. Keep the tailnet to
your own devices.
