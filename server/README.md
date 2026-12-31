# 🔄 orca sync server

The sync server keeps your bubbles (memory, notebook, behavior lines, plugin switches) and your
`~/.orca/system-prompt.md` the same on every device. Approved plugins travel with them; plugin data stays on each
device. When two devices change the same item, the later edit wins. Deletions sync too.

Developer notes (storage, limits, migrations, cleanup) are in [NOTES.md](NOTES.md).

---

## 📦 What it needs

- A Dokploy **Compose** service, isolated deployment off
- The shared `infra-postgres`, with a database `orca`
- The shared `infra-minio`, with a bucket `orca`
- `tailscale serve` on the host, already pointing at the sync server:

  ```sh
  sudo tailscale serve --bg --https 8787 http://127.0.0.1:8787
  ```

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

   Optional: `PLUGIN_MAX_BYTES` (default 2 GiB per plugin), `CLEANUP_HOUR` (default 4).

3. Deploy. The sync API is published as `127.0.0.1:8787` on the host, and `tailscale serve` makes it
   `https://<server>.<tailnet>.ts.net:8787` on your tailnet.

### coming from the tailscale sidecar

if you ran the compose with its own `ts` container: turn the host's serve back on (above), redeploy, then on each
device

```sh
orca sync setup https://<server>.<tailnet>.ts.net:8787 --move
```

`--move` keeps the device's token and sends it only after the new address proves it already holds it. then delete
the old `orca-sync` node in the tailscale admin console.

---

## 💻 Connect a device

On each device:

```sh
orca sync setup https://<server>.<tailnet>.ts.net:8787
orca sync
```

`setup` registers the device under its hostname and saves its token in `~/.orca/sync.json`; running it again keeps
the token. After the first `orca sync`, each chat syncs its bubble by itself after 5 idle minutes.

While it runs, `orca sync` shows the server, each bubble with what it pushes and pulls, plugin uploads and downloads
with a byte counter, and the total time. If the server does not answer, it says what it was doing and how long it
waited.

---

## 🧹 Deleting things

You only ever delete on your own device. The next sync carries it, and the last write wins.

| you do | what happens |
|---|---|
| delete a plugin's folder in `~/.orca/plugins` | the next sync deletes it on the server, then on your other devices |
| delete a bubble (`d` on the page, or `orca bubble remove <name>`) | same. a device whose chats use it keeps it, and the next edit there (its chats saving memory counts) brings it back everywhere |
| edit it, or reinstall the plugin, after the deletion | it comes back everywhere |
| `orca bubble remove <name> --here` | only this device drops it |

Sync doesn't ask about deletions. Every device keeps a copy of what it removes in `~/.orca/sync/backups`, and
`orca clean` drops those after 30 days. Automatic syncs wait an hour before they believe a folder is really gone.

To get a bubble back, move its copy to `~/.orca/bubbles/<id>` after `orca sync off <id>`.

---

## 🔁 Update

Redeploy the `orca-sync` service in Dokploy first, then `orca pull` on each device. Database changes apply when the
server starts.

---

## 🗑️ Remove a device

Open a terminal in the `orca-sync` container (Dokploy → the service → Terminal):

```sh
bun server/main.ts device list
bun server/main.ts device revoke <name>
```

On the device itself, `orca sync logout` forgets the token.

---

## 🤖 bubbles in claude, chatgpt and gemini

the server can also be a custom MCP connector, so the regular claude / chatgpt / gemini apps (web, desktop, phone)
can read and write your bubbles' memory and notebook, and read their behavior lines (those stay yours to change in
orca). no bubble picked = `misc`, the one misc bubble every device shares. what an app writes shows up on your
devices on their next `orca sync`, and the other way round.

it's always on, on port 8788 inside the container (not published on the host). to reach it from the internet:

1. in Dokploy, on the `orca-sync` compose → Domains, add one: host e.g. `bubbles.example.com`, service `orca-sync`,
   port `8788`, https off (cloudflare does TLS; the wildcard tunnel already sends `*.example.com` to traefik).
2. redeploy.
3. in cloudflare, add a rate-limit rule on that hostname. the server has its own limits, but its per-address ones key
   on the `Cf-Connecting-Ip` header, which anything reaching 8788 without cloudflare could fake.

the server takes its public address from each request's host (always https), so there's nothing to configure. it
learns its tailnet address from the first device that syncs; until then, connecting an app shows a page saying to run
`orca sync` on a device first. (`MCP_PUBLIC_URL` and `MCP_TAILNET_URL` pin either address if you ever need to.)

connect an app with the URL `https://bubbles.example.com/mcp`:

| app | where |
|---|---|
| claude | settings → connectors → add custom connector (phone uses the ones you add on web/desktop) |
| chatgpt | settings → apps & connectors → advanced → developer mode, then create → MCP server URL, OAuth |
| gemini | settings → connectors → add a custom MCP server; if it asks for a client id and secret, run `orca sync apps add gemini <the redirect URI it shows>` and paste what it prints |

the app opens a sign-in page. it sends you to the approve page on your tailnet, so the browser has to be on a device
that's on your tailnet (phone with tailscale on works). anyone who can open that page can press allow, so keep the
tailnet yours. the page shows where the app signs in (`claude.ai`, `chatgpt.com`, ...) and warns when it's something else; don't allow what you didn't just
add.

```sh
orca sync apps
orca sync apps revoke <id>
```

lists what's connected (created, last used) and cuts one off.

---

🔒 **Security:** only your tailnet reaches the sync API, and anyone on it can register a device or approve an app.
Keep the tailnet to your own devices and never turn on Funnel for 8787. Containers on `dokploy-network` can reach
`orca-sync:8787` too, same as before; that's the accepted risk. The internet reaches only the connector (8788), and an
app gets in only after you allow it on the tailnet approve page.
