import { describe, expect, test } from "bun:test";
import { SQL } from "bun";
import type { BlobStore } from "./blobs";
import { clientAddress, handler } from "./main";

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
