import { describe, expect, it } from "vitest";
import { Store } from "../lib/store.js";
import type { Scope } from "../lib/scope.js";
import { LocalMemoryAdapter } from "./local-adapter.js";
import { loadBenchSuite, seedBenchStore } from "./bench.js";
import { parseMarkdown } from "./records.js";
import type { MemoryRecord } from "./adapter.js";

function seeded() {
  const store = new Store(":memory:");
  const scope = seedBenchStore(store, loadBenchSuite().seed);
  return { store, scope, adapter: new LocalMemoryAdapter(store.scoped({ read: [scope], write: scope })) };
}

describe("LocalMemoryAdapter.recall", () => {
  it("answers a trust-tier lookup exactly, by email, with booking tier", async () => {
    const { adapter } = seeded();
    const r = await adapter.recall({ query: "ava.chen@northwind.example", layers: ["rolodex:relationship-history"] });
    expect(r.hits).toHaveLength(1);
    expect(r.hits[0]!.record.facts).toMatchObject({ trustTier: "insider", bookingTier: 1 });
    expect(r.backend).toBe("local");
  });

  it("redacts records to the consumer's grant: Cardea gets the tier and nothing else", async () => {
    const { adapter } = seeded();
    const r = await adapter.recall({ query: "eli@initech-billing.example", layers: ["rolodex:relationship-history"], consumer: "cardea" });
    const rec = r.hits[0]!.record;
    expect(Object.keys(rec.facts).sort()).toEqual(["bookingTier", "contactId", "trustTier"]);
    expect(rec.facts.trustTier).toBe("blocked-scam");
    expect(rec.body).toBe("");
    expect(rec.title).toBe(rec.id);
    expect(JSON.stringify(rec)).not.toContain("Invoice scam");
    expect(adapter.validateIsolation({ consumer: "cardea", layers: ["rolodex:relationship-history"], records: [rec] }).ok).toBe(true);
  });

  it("refuses a consumer a layer it may not read, and defaults to only the layers it may", async () => {
    const { adapter } = seeded();
    await expect(adapter.recall({ query: "fee", layers: ["rolodex:referral-agreements"], consumer: "cardea" })).rejects.toThrow(
      /cardea may not read/,
    );
    await expect(adapter.recall({ query: "x", consumer: "stranger" })).rejects.toThrow(/unknown consumer/);
    const r = await adapter.recall({ query: "Ivy Brooks", consumer: "cardea" });
    expect(r.layers.sort()).toEqual(["rolodex:contact-profiles", "rolodex:relationship-history"]);
  });

  it("finds multi-hop warm intro paths, best first, and never routes through a blocked card", async () => {
    const { adapter } = seeded();
    const dana = await adapter.recall({ query: "Who can introduce me to Dana Reyes?", layers: ["rolodex:warm-intro-paths"] });
    expect(dana.hits[0]!.record.facts).toMatchObject({ introducerName: "Ava Chen", hops: 1, introducerTier: "insider" });
    const cara = dana.hits.find((h) => h.record.facts.introducerName === "Cara Singh")!;
    expect(cara.record.facts).toMatchObject({ hops: 2, path: ["Cara Singh", "Sam Lee", "Dana Reyes"] });
    const hana = await adapter.recall({ query: "x", params: { target: "Hana Ito" }, layers: ["rolodex:warm-intro-paths"] });
    expect(hana.hits.map((h) => h.record.facts.introducerName)).toEqual(["Gus Hale"]);
    expect(hana.hits[0]!.record.facts.overlapFlags).toEqual(["overlap:umbrella-assurance-pillar"]);
  });

  it("never returns a card from another Rolodex scope", async () => {
    const { adapter } = seeded();
    const r = await adapter.recall({ query: "Mia Torres Acme COO" });
    expect(r.hits.filter((h) => JSON.stringify(h.record).includes("Mia"))).toEqual([]);
    expect((await adapter.recall({ query: "mia@acme.example" })).hits).toEqual([]);
  });
});

describe("LocalMemoryAdapter.remember", () => {
  it("writes each layer and returns the changed records", async () => {
    const store = new Store(":memory:");
    const scope: Scope = "user:local";
    const a = new LocalMemoryAdapter(store.scoped({ read: [scope], write: scope }));
    const p = await a.remember({ layer: "rolodex:contact-profiles", contact: { name: "Zoe", email: "zoe@example.com", org: "Zed" }, source: "manual" });
    const id = String(p.records[0]!.facts.contactId);
    expect(p.records[0]!.facts.sources).toEqual(["manual"]);
    // Same email again: deduplicated, facts preserved, provenance appended.
    const p2 = await a.remember({ layer: "rolodex:contact-profiles", contact: { name: "Zoe Z", email: "ZOE@example.com" }, source: "gigradar:dealframe" });
    expect(p2.records[0]!.facts).toMatchObject({ contactId: id, org: "Zed", sources: ["manual", "gigradar:dealframe"] });

    const h = await a.remember({
      layer: "rolodex:relationship-history",
      contactId: id,
      trustTier: "warm-peer",
      interaction: { note: "Helped with a hiring intro", favor: "given", sentiment: "positive" },
    });
    expect(h.records[0]!.facts).toMatchObject({ trustTier: "warm-peer", trustTierSetBy: "operator", favorsGiven: 1, interactionCount: 1 });

    const other = await a.remember({ layer: "rolodex:contact-profiles", contact: { name: "Yan", email: "yan@example.com" }, source: "manual" });
    const yan = String(other.records[0]!.facts.contactId);
    const w = await a.remember({ layer: "rolodex:warm-intro-paths", link: { fromContactId: id, toContactId: yan, predicate: "knows" } });
    // Zoe is warm, so: Zoe directly (0 hops), Yan -> Zoe, and Zoe -> Yan.
    expect(w.records.map((r) => r.id).sort()).toEqual([`path:${id}:${id}`, `path:${id}:${yan}`, `path:${yan}:${id}`].sort());

    const r = await a.remember({ layer: "rolodex:referral-agreements", agreement: { contactId: id, feePctMin: 10, feePctMax: 20, specialties: ["hiring"] } });
    expect(r.records[0]!.facts).toMatchObject({ partnerName: "Zoe Z", feePctMin: 10, exclusive: false });
  });

  it("refuses empty writes and writes without provenance", async () => {
    const store = new Store(":memory:");
    const a = new LocalMemoryAdapter(store.scoped({ read: ["user:local"], write: "user:local" }));
    await expect(a.remember({ layer: "rolodex:contact-profiles", contact: { name: "Zoe" }, source: " " })).rejects.toThrow(/source/);
    await expect(a.remember({ layer: "rolodex:relationship-history", contactId: "x" })).rejects.toThrow(/nothing to remember/);
    await expect(a.remember({ layer: "rolodex:warm-intro-paths" })).rejects.toThrow(/nothing to remember/);
  });
});

describe("LocalMemoryAdapter.exportLayer", () => {
  it("exports deterministic Markdown + YAML frontmatter that parses back to the same record", async () => {
    const { adapter } = seeded();
    const files = await adapter.exportLayer("rolodex:relationship-history");
    expect(files.map((f) => f.path)).toContain("relationship-history/history_ava.md");
    expect(files.some((f) => f.content.includes("Mia"))).toBe(false);
    expect(await adapter.exportLayer("rolodex:relationship-history")).toEqual(files);
    const ava = files.find((f) => f.path === "relationship-history/history_ava.md")!;
    const parsed = parseMarkdown(`<!-- some header -->\n${ava.content}`, "markdown-file")!;
    const original = adapter.records("rolodex:relationship-history", ["ava"])[0]!;
    expect(parsed).toEqual({ ...original, provenance: { ...original.provenance, backend: "markdown-file" } } satisfies MemoryRecord);
  });
});

describe("validateIsolation", () => {
  it("reports foreign records, unrequested layers, unreadable scopes and ungranted fields", () => {
    const { adapter } = seeded();
    const rec = adapter.records("rolodex:contact-profiles", ["ava"])[0]!;
    const report = adapter.validateIsolation({
      consumer: "cardea",
      layers: ["rolodex:contact-profiles"],
      records: [
        rec,
        { ...rec, id: "x", scope: "client:acme" },
        { ...rec, id: "y", layer: "cardea:personal-calendar" as never },
        { ...rec, id: "z", layer: "rolodex:referral-agreements" },
      ],
    });
    const codes = report.violations.map((v) => `${v.recordId}:${v.code}`);
    expect(report.ok).toBe(false);
    expect(codes).toContain("profile:ava:field-not-allowed");
    expect(codes).toContain("x:scope-not-readable");
    expect(codes).toContain("y:foreign-record");
    expect(codes).toContain("z:layer-not-requested");
  });
});
