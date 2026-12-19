import { describe, expect, test } from "bun:test";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { paths } from "../../config";
import { runSync } from "../../cli/sync";
import { tempHome } from "../../test/home";
import { setup } from "./client";
import { deviceName } from "./items";
import { readSettings, saveSettings } from "./transport";

type Fake = { url: string; registered: string[]; tokensSeen: string[]; stop: () => void };

function registerFake(body: unknown, registered: string[], tokens: Map<string, { device: string; name: string }>): Response {
  const name = typeof body === "object" && body !== null && "name" in body && typeof body.name === "string" ? body.name : "";
  const device = `d-${String(registered.length + 1).padStart(8, "0")}`, token = `token-${device}`;
  registered.push(name);
  tokens.set(token, { device, name });
  return Response.json({ device, name, token });
}

function fakeServer(healthy: boolean): Fake {
  const registered: string[] = [], tokensSeen: string[] = [], tokens = new Map<string, { device: string; name: string }>(), id = `s-${crypto.randomUUID()}`;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async req => {
    const path = new URL(req.url).pathname;
    const auth = req.headers.get("authorization");
    if (auth !== null) tokensSeen.push(auth);
    if (path === "/v1/health") return healthy ? Response.json({ ok: true }) : new Response("not found", { status: 404 });
    if (path === "/v1/server") return Response.json({ id });
    if (path === "/v1/register" && req.method === "POST") return registerFake(await req.json(), registered, tokens);
    const known = tokens.get(/^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "");
    if (path === "/v1/device" && known !== undefined) return Response.json(known);
    return new Response("unauthorized", { status: 401 });
  } });
  return { url: `http://127.0.0.1:${server.port}`, registered, tokensSeen, stop: () => { void server.stop(true); } };
}

describe("orca sync setup", () => {
  tempHome("sync-setup");

  test("registers this device with no code, saves the token 0600, and a second setup keeps it", async () => {
    const fake = fakeServer(true);
    try {
      const first = await setup(`${fake.url}/`, "laptop", false);
      expect(first.ok && first.data.registered).toBe(true);
      const saved = await readSettings();
      expect(saved).toMatchObject({ server: fake.url, device: "d-00000001", name: "laptop", token: "token-d-00000001" });
      expect((await stat(join(paths.root, "sync.json"))).mode & 0o777).toBe(0o600);
      const again = await setup(fake.url, "laptop", false);
      expect(again.ok && !again.data.registered).toBe(true);
      expect(fake.registered).toEqual(["laptop"]);
    } finally { fake.stop(); }
  });

  test("registers again when the saved token no longer works", async () => {
    const first = fakeServer(true), second = fakeServer(true);
    try {
      expect((await setup(first.url, "desk", false)).ok).toBe(true);
      const moved = await setup(second.url, "desk", false);
      expect(moved.ok && moved.data.registered).toBe(true);
      expect((await readSettings())?.server).toBe(second.url);
    } finally { first.stop(); second.stop(); }
  });

  test("--move keeps the device's token when the same server answers at a new address, and refuses a server that does not know it", async () => {
    const fake = fakeServer(true), other = fakeServer(true);
    try {
      expect((await setup(fake.url, "desk", false)).ok).toBe(true);
      const before = await readSettings();
      const newAddress = fake.url.replace("127.0.0.1", "localhost");
      const moved = await setup(newAddress, "desk", true);
      expect(moved.ok && !moved.data.registered).toBe(true);
      expect(await readSettings()).toEqual(before === null ? null : { ...before, server: newAddress });
      expect(before?.serverId?.startsWith("s-")).toBe(true);
      expect(fake.registered).toEqual(["desk"]);
      const refused = await setup(other.url, "desk", true);
      expect(refused.ok ? "" : refused.error.message).toContain("different server");
      expect([other.registered, other.tokensSeen]).toEqual([[], []]);
      expect((await readSettings())?.server).toBe(newAddress);
      const current = await readSettings();
      if (current !== null) await saveSettings({ ...current, serverId: null });
      const learned = await setup(fake.url, "desk", true);
      expect(learned.ok && learned.data.settings.serverId).toBe(before?.serverId ?? "");
    } finally { fake.stop(); other.stop(); }
  });

  test("a URL that is not a sync server saves nothing", async () => {
    const before = await readSettings(), fake = fakeServer(false);
    try {
      const done = await setup(fake.url, "laptop", false);
      expect(done.ok).toBe(false);
      expect(fake.registered).toEqual([]);
      expect(await readSettings()).toEqual(before);
    } finally { fake.stop(); }
  });

  test("the CLI refuses plain http to a remote host, a missing URL and the old login", async () => {
    const run = async (args: string[]): Promise<{ code: number; error: string }> => {
      let error = "";
      const code = await runSync(args, () => {}, text => { error += text; }, async () => false, false, null);
      return { code, error };
    };
    const remote = await run(["setup", "http://sync.example.com"]), missing = await run(["setup"]), old = await run(["login", "https://sync.example.com"]);
    expect([remote.code, missing.code, old.code]).toEqual([2, 2, 2]);
    expect(remote.error).toContain("https://");
    expect(missing.error).toContain("needs the server URL");
    expect(old.error).toContain("orca sync setup");
  });

  test("the device name comes from the hostname, lowercased and safe", () => {
    expect(deviceName("Richards-MacBook-Pro.local")).toBe("richards-macbook-pro");
    expect(deviceName("my_box")).toBe("my-box");
    expect(deviceName("...")).toBe("device");
  });
});
