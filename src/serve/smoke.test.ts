import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Store } from "../lib/store.js";
import { createServeServer, type ServeServer } from "./server.js";
import { runSmokeCheck, SMOKE_CHECKS } from "./smoke.js";

/**
 * The deploy smoke checks (PANT-1629): each passes against a healthy server
 * and fails when the server is broken, and none prints the token.
 */

const TOKEN = "smoke-test-service-token-0123456789";

let tmp: string;
let store: Store;
let server: ServeServer;
let base: string;

beforeEach(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "rolodex-smoke-"));
  store = new Store(path.join(tmp, "smoke.db"));
  server = createServeServer({ store, token: TOKEN, version: "9.9.9", log: () => {} });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(tmp, { recursive: true, force: true });
});

async function stub(handler: (status: (code: number, body: string) => void) => void): Promise<{ url: string; close: () => Promise<void> }> {
  const s: Server = createServer((_req, res) => {
    handler((code, body) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(body);
    });
  });
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => s.close(() => resolve())),
  };
}

describe("smoke checks against a healthy server", () => {
  it.each(SMOKE_CHECKS)("%s passes", async (check) => {
    const r = await runSmokeCheck(check, { baseUrl: base, token: () => TOKEN });
    expect(r).toMatchObject({ ok: true });
    expect(r.message).not.toContain(TOKEN);
  });
});

describe("smoke checks against a broken server", () => {
  it.each(SMOKE_CHECKS)("%s fails when the service is down", async (check) => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const r = await runSmokeCheck(check, { baseUrl: base, token: () => TOKEN });
    expect(r.ok).toBe(false);
    // Restart so afterEach can close it.
    server = createServeServer({ store, token: TOKEN, version: "9.9.9", log: () => {} });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });

  it("signed-read fails with the wrong token, without printing either token", async () => {
    const wrong = "wrong-token-abcdefghijklmnop";
    const r = await runSmokeCheck("signed-read", { baseUrl: base, token: () => wrong });
    expect(r).toEqual({ ok: false, message: "signed POST /v1/search: HTTP 401, expected 200" });
    expect(r.message).not.toContain(wrong);
    expect(r.message).not.toContain(TOKEN);
  });

  it("signed-read fails when the store is broken (500)", async () => {
    // Close the SQLite handle under the running server: every query now throws.
    (store as unknown as { db: { close(): void } }).db.close();
    const r = await runSmokeCheck("signed-read", { baseUrl: base, token: () => TOKEN });
    expect(r.ok).toBe(false);
    expect(r.message).toContain("HTTP 500");
    store = new Store(path.join(tmp, "smoke.db"));
  });

  it("health fails on a non-200 or a body without ok:true", async () => {
    const s503 = await stub((send) => send(503, "{}"));
    expect(await runSmokeCheck("health", { baseUrl: s503.url, token: () => TOKEN })).toMatchObject({ ok: false });
    await s503.close();
    const notOk = await stub((send) => send(200, '{"ok":false}'));
    expect(await runSmokeCheck("health", { baseUrl: notOk.url, token: () => TOKEN })).toMatchObject({ ok: false });
    await notOk.close();
  });

  it("auth-gate fails when an unsigned call is let through", async () => {
    const open = await stub((send) => send(200, '{"contacts":[]}'));
    expect(await runSmokeCheck("auth-gate", { baseUrl: open.url, token: () => TOKEN })).toMatchObject({ ok: false });
    await open.close();
  });

  it("an unknown check fails", async () => {
    expect(await runSmokeCheck("nope", { baseUrl: base, token: () => TOKEN })).toMatchObject({ ok: false });
  });

  it("a token that cannot be loaded fails signed-read with the loader's message", async () => {
    const r = await runSmokeCheck("signed-read", {
      baseUrl: base,
      token: () => {
        throw new Error("cannot read the service token file /x (ENOENT)");
      },
    });
    expect(r).toEqual({ ok: false, message: "signed-read: cannot read the service token file /x (ENOENT)" });
  });
});
