import { describe, expect, test } from "bun:test";
import { SQL } from "bun";
import type { BlobStore } from "./blobs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UNIX_PEER } from "./limits";
import { clientAddress, databaseAnswers, Env, handler, listenTailnet } from "./main";

const blobs: BlobStore = { put: async () => { throw new Error("unused"); }, stream: () => new ReadableStream(), remove: async () => undefined };
const unreachableDb = (): SQL => new SQL("postgres://orca:x@127.0.0.1:1/orca?sslmode=disable");
const register = (body: unknown, headers: Record<string, string> = {}): Request =>
  new Request("http://orca.test/v1/register", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("register route", () => {
  test("refuses a device name that is not lowercase letters, digits and dashes before touching the database", async () => {
    const handle = handler(unreachableDb(), blobs, 1024);
    for (const name of ["", "Laptop", "a_b", "a%", "x".repeat(41)]) expect((await handle(register({ name }), "10.0.0.1")).status).toBe(400);
    expect((await handle(register({ code: "abc" }), "10.0.0.1")).status).toBe(400);
  });

  test("limits attempts per address (behind a local proxy: the forwarded address) and in total", async () => {
    const handle = handler(unreachableDb(), blobs, 1024);
    const statuses = async (peer: string, headers: Record<string, string>, count: number): Promise<number[]> => {
      const out: number[] = [];
      for (let n = 0; n < count; n++) out.push((await handle(register({ name: "Bad" }, headers), peer)).status);
      return out;
    };
    expect(await statuses("100.64.0.1", { "x-forwarded-for": "100.64.0.8" }, 11)).toEqual([...Array<number>(10).fill(400), 429]);
    expect(await statuses("127.0.0.1", { "x-forwarded-for": "100.64.0.2" }, 10)).toEqual(Array<number>(10).fill(400));
    expect(await statuses("127.0.0.1", { "x-forwarded-for": "100.64.0.2" }, 1)).toEqual([429]);
    expect(await statuses("127.0.0.1", { "x-forwarded-for": "100.64.0.3" }, 10)).toEqual(Array<number>(10).fill(400));
    expect(await statuses("100.64.0.4", {}, 10)).toEqual([...Array<number>(10).fill(400)]);
    expect(await statuses("100.64.0.5", {}, 1)).toEqual([429]);
  });

  test("the forwarded address counts only from a loopback or private (proxy) peer", () => {
    const req = new Request("http://orca.test/", { headers: { "x-forwarded-for": "100.64.0.9, 10.0.0.1" } });
    expect(clientAddress(req, "127.0.0.1")).toBe("100.64.0.9");
    expect(clientAddress(req, "::ffff:127.0.0.1")).toBe("100.64.0.9");
    expect(clientAddress(req, "172.18.0.1")).toBe("100.64.0.9");
    expect(clientAddress(req, "100.64.0.7")).toBe("100.64.0.7");
    expect(clientAddress(req, "172.32.0.1")).toBe("172.32.0.1");
    expect(clientAddress(new Request("http://orca.test/"), "127.0.0.1")).toBe("127.0.0.1");
  });

  test("the old pairing route is gone and other routes still need a token", async () => {
    const handle = handler(unreachableDb(), blobs, 1024);
    expect((await handle(new Request("http://orca.test/v1/health"), "10.0.0.1")).status).toBe(200);
    const paired = await handle(new Request("http://orca.test/v1/pair", { method: "POST", body: "{}" }), "10.0.0.1");
    expect(paired.status).toBe(401);
  });
});

describe("the tailnet listener on a unix socket", () => {
  test("answers on the socket only: no TCP port takes the approve route, and the container healthcheck passes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orca-sock-")), socket = join(dir, "sync.sock"), port = 40_000 + Math.floor(Math.random() * 20_000);
    const handle = handler(unreachableDb(), blobs, 1024);
    const listening = await listenTailnet({ HOST: "127.0.0.1", PORT: port, TAILNET_SOCKET: socket, PLUGIN_MAX_BYTES: 1024 }, handle, () => undefined);
    try {
      expect((await fetch("http://localhost/v1/health", { unix: socket })).status).toBe(200);
      const tcp = await fetch(`http://127.0.0.1:${port}/mcp-auth/approve`, { headers: { "tailscale-user-login": "owner@github" } }).then(res => res.status, () => "refused");
      expect(tcp).toBe("refused");
      const health = Bun.spawn(["bun", join(import.meta.dir, "health.ts")], { env: { ...process.env, TAILNET_SOCKET: socket }, stdout: "ignore", stderr: "ignore" });
      expect(await health.exited).toBe(0);
      const down = Bun.spawn(["bun", join(import.meta.dir, "health.ts")], { env: { ...process.env, TAILNET_SOCKET: join(dir, "nope.sock") }, stdout: "ignore", stderr: "ignore" });
      expect(await down.exited).toBe(1);
    } finally {
      await listening.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a request that stays silent for over 10 s still gets its answer over the socket", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orca-sock-")), socket = join(dir, "slow.sock");
    const slow = async (): Promise<Response> => { await Bun.sleep(10_500); return new Response("done"); };
    const listening = await listenTailnet({ HOST: "127.0.0.1", PORT: 0, TAILNET_SOCKET: socket, PLUGIN_MAX_BYTES: 1024 }, slow, () => undefined);
    try {
      expect(await fetch("http://localhost/slow", { unix: socket }).then(res => res.text(), (error: unknown) => String(error))).toBe("done");
    } finally {
      await listening.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("on the socket the rate-limit address is serve's X-Forwarded-For, never a client-sent Cf-Connecting-Ip", () => {
    const req = new Request("http://orca.test/", { headers: { "x-forwarded-for": "100.64.0.9", "cf-connecting-ip": "1.2.3.4" } });
    expect(clientAddress(req, UNIX_PEER)).toBe("100.64.0.9");
  });

  test("the database check gives up after its timeout when the database never answers", async () => {
    const silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });
    const sql = new SQL(`postgres://orca:x@127.0.0.1:${silent.port}/orca?sslmode=disable`);
    const started = Date.now();
    expect(await databaseAnswers(sql, 300)).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
    silent.stop(true);
  });

  test("the code default binds the TCP listener to loopback only", () => {
    expect(Env.shape.HOST.parse(undefined)).toBe("127.0.0.1");
  });
});
