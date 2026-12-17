import { describe, expect, it } from "vitest";
import { Store } from "../lib/store.js";
import { loadBenchSuite, seedBenchStore } from "../memory/bench.js";
import { checkProspects, exportStakeholderGraph, importStakeholderMap, type StakeholderMap } from "./gigradar.js";

function seeded() {
  const store = new Store(":memory:");
  const scope = seedBenchStore(store, loadBenchSuite().seed);
  return store.scoped({ read: [scope], write: scope });
}

describe("checkProspects", () => {
  it("suppresses cold outreach to warm, overlap-sensitive and blocked people, and routes accordingly", () => {
    const s = seeded();
    const [ben, hana, eli, kim, unknownAtGlobex, nobody] = checkProspects(s, [
      { ref: "p1", email: "ben@fabrikam.example" },
      { ref: "p2", name: "Hana Ito", org: "Umbrella Advisory" },
      { ref: "p3", email: "eli@initech-billing.example" },
      { ref: "p4", email: "kim.rossi@fabrikam.example" },
      { ref: "p5", name: "New Person", org: "Globex" },
      { ref: "p6", name: "Nobody", org: "Unknown Co" },
    ]);
    expect(ben).toMatchObject({ ref: "p1", status: "warm", suppressColdOutreach: true, recommendedAction: "route-via-relationship", trustTier: "active-client" });
    expect(hana).toMatchObject({ status: "overlap-sensitive", suppressColdOutreach: true, recommendedAction: "hold-for-review" });
    expect(hana!.overlapFlags).toEqual(["overlap:umbrella-assurance-pillar"]);
    expect(eli).toMatchObject({ status: "blocked", suppressColdOutreach: true, recommendedAction: "do-not-contact" });
    expect(kim).toMatchObject({ status: "known-cold", suppressColdOutreach: false, recommendedAction: "request-intro" });
    expect(kim!.warmIntroPaths[0]).toMatchObject({ introducerName: "Ben Ortiz", hops: 1 });
    expect(unknownAtGlobex).toMatchObject({ status: "cold", recommendedAction: "request-intro" });
    expect(unknownAtGlobex!.warmIntroPaths.map((p) => p.introducerName)).toContain("Ava Chen");
    expect(nobody).toMatchObject({ status: "cold", suppressColdOutreach: false, recommendedAction: "cold-ok", warmIntroPaths: [] });
  });

  it("flags any prospect at an org where someone carries an overlap flag", () => {
    const s = seeded();
    const [r] = checkProspects(s, [{ name: "Someone New", org: "umbrella  advisory" }]);
    expect(r).toMatchObject({ status: "overlap-sensitive", suppressColdOutreach: true });
  });

  it("does not see another scope's relationships", () => {
    const s = seeded();
    const [mia] = checkProspects(s, [{ email: "mia@acme.example", org: "Acme Corp" }]);
    expect(mia).toMatchObject({ status: "cold", warmIntroPaths: [] });
  });

  it("rejects a prospect with nothing to match on", () => {
    expect(() => checkProspects(seeded(), [{ name: "Only a name" }])).toThrow(/needs an email/);
  });
});

describe("exportStakeholderGraph", () => {
  it("carries only GigRadar's grant: no phones, notes or fee terms", () => {
    const g = exportStakeholderGraph(seeded(), { now: () => new Date("2026-12-01T00:00:00Z") });
    expect(g.schema).toBe("rolodex.stakeholder-graph/1");
    const ben = g.nodes.find((n) => n.id === "ben")!;
    expect(Object.keys(ben).sort()).toEqual(["email", "id", "name", "org", "overlapFlags", "role", "sources", "trustTier"]);
    const text = JSON.stringify(g);
    expect(text).not.toContain("555-0142");
    expect(text).not.toContain("finder's fee");
    expect(text).not.toContain("Invoice scam");
    expect(text).not.toContain("Mia");
    expect(g.orgs.find((o) => o.name === "Umbrella Advisory")!.overlapFlags).toEqual(["overlap:umbrella-assurance-pillar"]);
  });

  it("narrows to the requested orgs plus their direct connections", () => {
    const g = exportStakeholderGraph(seeded(), { orgs: ["Globex"] });
    expect(g.nodes.map((n) => n.id).sort()).toEqual(["ava", "cara", "dana", "sam"]);
    for (const e of g.edges) if (e.to) expect(g.nodes.some((n) => n.id === e.to)).toBe(true);
  });
});

describe("importStakeholderMap", () => {
  const map: StakeholderMap = {
    source: "dealframe",
    company: { name: "Globex", domain: "globex.example" },
    stakeholders: [
      { key: "ceo", name: "Rae Holt", title: "CEO" },
      { key: "vp", name: "Dana Reyes", title: "VP Partnerships", email: "dana.reyes@globex.example", reportsTo: "ceo" },
    ],
  };

  it("files stakeholders with provenance and org-chart links, deduplicating on re-import", () => {
    const s = seeded();
    s.updateMemory("dana", { trustTier: "warm-peer", trustTierSetBy: "operator" });
    const first = importStakeholderMap(s, map);
    expect(first).toMatchObject({ created: 1, updated: 1 });
    expect(first.contactIds.vp).toBe("dana");
    const again = importStakeholderMap(s, map);
    expect(again).toMatchObject({ created: 0, updated: 2, contactIds: first.contactIds });
    expect(s.getMemory("dana")).toMatchObject({ trustTier: "warm-peer", trustTierSetBy: "operator", sources: ["manual", "gigradar:dealframe"] });
    expect(s.get("dana")!.what).toBe("Owns Globex's partner and SI programme");
    const links = s.links("dana").map((l) => `${l.predicate}:${l.toContactId ?? l.toOrg}`);
    expect(links).toContain(`reports_to:${first.contactIds.ceo}`);
    expect(links.filter((l) => l === "works_at:globex")).toHaveLength(1);
  });

  it("rejects a reportsTo pointing at a key the map does not have", () => {
    const bad = { ...map, stakeholders: [{ key: "a", name: "A", reportsTo: "zz" }] };
    expect(() => importStakeholderMap(seeded(), bad)).toThrow(/unknown key zz/);
  });
});
