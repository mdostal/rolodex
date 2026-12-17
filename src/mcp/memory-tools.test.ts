import { describe, expect, it } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Store } from "../lib/store.js";
import { seedBenchStore, loadBenchSuite } from "../memory/bench.js";
import type { GoogleSync } from "../lib/google-sync.js";
import { createRolodexMcpServer } from "./server.js";

function payload(r: CallToolResult): any {
  const first = r.content[0]!;
  if (first.type !== "text") throw new Error("expected text");
  return JSON.parse(first.text);
}

function handlers() {
  const store = new Store(":memory:");
  seedBenchStore(store, loadBenchSuite().seed);
  return createRolodexMcpServer({ store, google: {} as GoogleSync }).handlers;
}

describe("memory MCP tools", () => {
  it("rolodex_trust_tier answers by handle", async () => {
    const h = handlers();
    expect(payload(await h.rolodex_trust_tier({ email: "ava.chen@northwind.example" }))).toMatchObject({ trustTier: "insider", bookingTier: 1 });
    const err = await h.rolodex_trust_tier({});
    expect(err.isError).toBe(true);
  });

  it("rolodex_set_trust_tier sets an operator tier and validates it", async () => {
    const h = handlers();
    expect(payload(await h.rolodex_set_trust_tier({ contactId: "dev", tier: "warm-peer", reason: "met twice" }))).toMatchObject({
      trustTier: "warm-peer",
      trustTierSetBy: "operator",
    });
    expect((await h.rolodex_set_trust_tier({ contactId: "nope", tier: "insider" })).isError).toBe(true);
  });

  it("rolodex_memory_recall searches the layers", async () => {
    const h = handlers();
    const r = payload(await h.rolodex_memory_recall({ query: "Who can introduce me to Dana Reyes?", layers: ["rolodex:warm-intro-paths"] }));
    expect(r.hits[0].record.facts.introducerName).toBe("Ava Chen");
  });

  it("rolodex_warm_intro_check flags a warm contact", async () => {
    const h = handlers();
    const [r] = payload(await h.rolodex_warm_intro_check({ prospects: [{ email: "ben@fabrikam.example" }] }));
    expect(r).toMatchObject({ status: "warm", suppressColdOutreach: true });
  });
});
