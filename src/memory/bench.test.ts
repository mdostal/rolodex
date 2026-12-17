import { describe, expect, it } from "vitest";
import { Store } from "../lib/store.js";
import { LocalMemoryAdapter } from "./local-adapter.js";
import { loadBenchSuite, runBenchmark, scorecardMarkdown, seedBenchStore } from "./bench.js";
import type { MemoryAdapter } from "./adapter.js";

function localAdapter() {
  const store = new Store(":memory:");
  const scope = seedBenchStore(store, loadBenchSuite().seed);
  return new LocalMemoryAdapter(store.scoped({ read: [scope], write: scope }));
}

describe("benchmark fixtures", () => {
  it("cover warm-intro (incl. multi-hop), trust-tier, isolation, profile, referral and history queries", () => {
    const { queries } = loadBenchSuite();
    const kinds = new Set(queries.map((q) => q.kind));
    expect([...kinds].sort()).toEqual(["history", "isolation", "profile", "referral", "trust-tier", "warm-intro"]);
    expect(queries.some((q) => q.kind === "warm-intro" && q.hops === 2)).toBe(true);
    expect(new Set(queries.map((q) => q.id)).size).toBe(queries.length);
  });
});

describe("runBenchmark against the local backend", () => {
  it("passes every query with structured params, deterministic layers exactly", async () => {
    const card = await runBenchmark(localAdapter(), loadBenchSuite().queries);
    expect(card.queries.filter((q) => !q.pass)).toEqual([]);
    expect(card.layers["rolodex:relationship-history"]!.exactRate).toBe(1);
    expect(card.overall.leaks).toBe(0);
  });

  it("passes every query from the text alone", async () => {
    const card = await runBenchmark(localAdapter(), loadBenchSuite().queries, { useParams: false });
    expect(card.queries.filter((q) => !q.pass).map((q) => [q.id, q.hitIds])).toEqual([]);
  });

  it("scores a backend that leaks or errs as failing, without throwing", async () => {
    const local = localAdapter();
    const leaky: MemoryAdapter = {
      ...local,
      backend: "leaky",
      listLayers: () => local.listLayers(),
      validateIsolation: (c) => local.validateIsolation(c),
      exportLayer: (l) => local.exportLayer(l),
      remember: (i) => local.remember(i),
      recall: async (q) => {
        if (q.query.includes("Hana")) throw new Error("backend down");
        const r = await local.recall(q);
        const extra = { record: { ...local.records("rolodex:relationship-history", ["eli"])[0]!, id: "history:mia" }, score: 1 };
        return { ...r, hits: [...r.hits, extra] };
      },
    };
    const card = await runBenchmark(leaky, loadBenchSuite().queries);
    const iso = card.queries.find((q) => q.id === "iso-01")!;
    expect(iso.pass).toBe(false);
    expect(iso.leaked).toEqual(["history:mia"]);
    expect(card.queries.find((q) => q.id === "wi-05")!.error).toBe("backend down");
    expect(scorecardMarkdown(card)).toContain("iso-01 (leaked history:mia)");
  });
});
