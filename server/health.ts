const socket = process.env.TAILNET_SOCKET ?? "";
const url = socket === "" ? `http://127.0.0.1:${process.env.PORT ?? "8787"}/v1/health` : "http://localhost/v1/health";
const ok = await fetch(url, socket === "" ? { signal: AbortSignal.timeout(4000) } : { unix: socket, signal: AbortSignal.timeout(4000) }).then(res => res.ok, () => false);
process.exit(ok ? 0 : 1);
