# 🔄 orca sync server

The sync server keeps your bubbles (memory, notebook, behavior lines, plugin switches) and your
`~/.orca/system-prompt.md` the same on every device. Approved plugins travel with them; plugin data stays on each
device. When two devices change the same item, the later edit wins.

Developer notes (storage, limits, migrations, cleanup) are in [NOTES.md](NOTES.md).

---

## 📦 What it needs

- A Dokploy **Compose** service, with isolated deployment off and no Dokploy domain on it (the compose wires its own
  networks; Dokploy would otherwise add one to `orca-sync`, which can't have its own)
- The shared `infra-postgres`, with a database `orca`
- The shared `infra-minio`, with a bucket `orca`
- A Tailscale auth key (admin console → settings → keys; reusable off, pre-approved on, tag `tag:orca-sync`). The
  compose runs its own tailscale container, so the server's own `tailscale serve` isn't used for it.
- In the tailnet policy, allow only port 443 to that tag, e.g. `{"src": ["autogroup:member"], "dst": ["tag:orca-sync:443"]}`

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
   TS_AUTHKEY=tskey-auth-...
   ```

   With a tagged key also `TS_EXTRA_ARGS=--advertise-tags=tag:orca-sync`. Optional: `TS_HOSTNAME` (default
   `orca-sync`; if that name is taken tailscale makes it `orca-sync-1`), `PLUGIN_MAX_BYTES` (default 2 GiB per
   plugin), `CLEANUP_HOUR` (default 4).

3. Deploy. The `ts` container joins your tailnet as `orca-sync` and serves `https://orca-sync.<tailnet>.ts.net`
   (port 443) to the sync server over a unix socket the two containers share. The sync server has no TCP port, so
   nothing on the server, on `dokploy-network` or on the tailnet reaches it except through that https address.
   Tagged nodes don't expire; with an untagged key, turn off key expiry for `orca-sync` in the admin console.

   If the `ts` container restarts on its own, the sync server notices within ~2-3 minutes and restarts too. After a
   manual restart of `ts`, restart `orca-sync` as well (Dokploy: redeploy, or `docker compose restart`).

### moving from the old `tailscale serve --https 8787`

the server keeps its data; only the address changes, and devices keep their tokens.

```sh
sudo tailscale serve --https=8787 off
```

then redeploy with the new compose and on each device:

```sh
orca sync setup https://orca-sync.<tailnet>.ts.net --move
```

`--move` keeps the device's token. It sends the token only after the new address proves it already holds it (it
answers a random challenge with a key derived from the token), so a wrong URL never gets it, and the old address
doesn't need to be up. If a device refuses to move, run `orca sync setup <new url>` without `--move`: it registers
again, and you can revoke the old entry with `bun server/main.ts device revoke <name>`.

---

## 💻 Connect a device

On each device:

```sh
orca sync setup https://orca-sync.<tailnet>.ts.net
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

## 🤖 bubbles in claude, chatgpt and gemini

the server can also be a custom MCP connector, so the regular claude / chatgpt / gemini apps (web, desktop, phone)
can read and write your bubbles' memory and notebook, and read their behavior lines (those stay yours to change in
orca). no bubble picked = `misc`, the one misc bubble every device shares. what an app writes shows up on your
devices on their next `orca sync`, and the other way round.

it's off until you set these four in the Environment tab:

```
MCP_PUBLIC_PORT=8788
MCP_PUBLIC_URL=https://bubbles.example.com
MCP_TAILNET_URL=https://orca-sync.<tailnet>.ts.net
OWNER_LOGIN=<your tailscale login>
```

`OWNER_LOGIN` is your login exactly as the tailscale admin console shows it (users page), e.g. `you@github`.

then:

1. redeploy. the connector listens on port 8788 of the `ts` container (`0.0.0.0` inside it), published on the host
   as `127.0.0.1:8788` and on `dokploy-network` as `orca-sync:8788`.
2. in your cloudflare tunnel, add a public hostname `bubbles.example.com` → `http://localhost:8788` (cloudflared on
   the host) or `http://orca-sync:8788` (cloudflared as a container on `dokploy-network`). there's no other port it
   could reach, the sync API has no TCP port at all.
3. in cloudflare, add a rate-limit rule on that hostname. the server has its own limits, but its per-address ones
   key on the `Cf-Connecting-Ip` header, which anything reaching 8788 without cloudflare could fake.

connect an app with the URL `https://bubbles.example.com/mcp`:

| app | where |
|---|---|
| claude | settings → connectors → add custom connector (phone uses the ones you add on web/desktop) |
| chatgpt | settings → apps & connectors → advanced → developer mode, then create → MCP server URL, OAuth |
| gemini | settings → connectors → add a custom MCP server; if it asks for a client id and secret, run `orca sync apps add gemini <the redirect URI it shows>` and paste what it prints |

the app opens a sign-in page. it sends you to the approve page on your tailnet, so the browser has to be on a device
that's on your tailnet (phone with tailscale on works). only `OWNER_LOGIN` can press allow. the page shows where the
app signs in (`claude.ai`, `chatgpt.com`, ...) and warns when it's something else; don't allow what you didn't just
add.

```sh
orca sync apps
orca sync apps revoke <id>
```

lists what's connected (created, last used) and cuts one off.

---

🔒 **Security:** only your tailnet can reach the sync server, and anyone on it can register a device. Keep the tailnet
to your own devices and never turn on Funnel for `orca-sync`. The internet reaches only the connector port (8788), and
an app gets in only after you allow it on the tailnet approve page.
