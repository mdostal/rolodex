import { describe, expect, it } from "vitest";
import { NotFound, ScopeDenied, Store, type ScopeSet } from "./store.js";
import type { Contact } from "./types.js";

const A: ScopeSet = { read: ["client:a"], write: "client:a" };
const B: ScopeSet = { read: ["client:b"], write: "client:b" };
const AB_READ: ScopeSet = { read: ["client:a", "client:b"] };

function card(store: Store, scope: ScopeSet, name: string, extra: Partial<Contact> = {}): Contact {
  return store.upsert(scope, { id: "", name, verdict: "none", createdAt: "", updatedAt: "", ...extra } as Contact);
}

describe("contact memory (trust tier, overlap flags, provenance)", () => {
  it("is empty for a readable card with nothing recorded, and undefined for an unreadable one", () => {
    const s = new Store(":memory:");
    const c = card(s, A, "Ava");
    expect(s.getMemory(A, c.id)).toEqual({ contactId: c.id, overlapFlags: [], sources: [] });
    expect(s.getMemory(B, c.id)).toBeUndefined();
    expect(s.memories(B).size).toBe(0);
  });

  it("records a tier with who set it and when, normalizes flags, and only ever appends sources", () => {
    const s = new Store(":memory:");
    const c = card(s, A, "Ava");
    s.updateMemory(A, c.id, { trustTier: "insider", trustTierSetBy: "operator", trustTierReason: "board member", addSources: ["manual"] });
    const m = s.updateMemory(A, c.id, { overlapFlags: [" Overlap:EY ", "overlap:ey", ""], addSources: ["google", "manual"] });
    expect(m).toMatchObject({
      trustTier: "insider",
      trustTierSetBy: "operator",
      trustTierReason: "board member",
      overlapFlags: ["overlap:ey"],
      sources: ["manual", "google"],
    });
    expect(m.trustTierAt).toBeTruthy();
    const cleared = s.updateMemory(A, c.id, { trustTier: null });
    expect(cleared.trustTier).toBeUndefined();
    expect(cleared.trustTierSetBy).toBeUndefined();
    expect(cleared.overlapFlags).toEqual(["overlap:ey"]);
  });

  it("refuses an unknown tier and any write outside the write scope", () => {
    const s = new Store(":memory:");
    const c = card(s, A, "Ava");
    expect(() => s.updateMemory(A, c.id, { trustTier: "vip" as never })).toThrow(/invalid trust tier/);
    expect(() => s.updateMemory(B, c.id, { trustTier: "insider" })).toThrow(ScopeDenied);
    expect(() => s.updateMemory(AB_READ, c.id, { trustTier: "insider" })).toThrow(ScopeDenied);
    expect(() => s.updateMemory(A, "missing", { trustTier: "insider" })).toThrow(ScopeDenied);
  });

  it("survives a replace-semantics upsert of the card (Google pull, edit form)", () => {
    const s = new Store(":memory:");
    const c = card(s, A, "Ava", { email: "ava@example.com" });
    s.updateMemory(A, c.id, { trustTier: "active-client", overlapFlags: ["conflict:x"] });
    s.upsert(A, { ...c, name: "Ava Chen", org: undefined });
    expect(s.getMemory(A, c.id)).toMatchObject({ trustTier: "active-client", overlapFlags: ["conflict:x"] });
  });

  it("is removed with its card", () => {
    const s = new Store(":memory:");
    const c = card(s, A, "Ava");
    s.updateMemory(A, c.id, { trustTier: "insider" });
    s.delete(A, c.id);
    const again = card(s, A, "Ava", { id: c.id });
    expect(s.getMemory(A, again.id)?.trustTier).toBeUndefined();
  });
});

describe("interaction sentiment and favors", () => {
  it("stores and reads back sentiment and favor direction", () => {
    const s = new Store(":memory:");
    const c = card(s, A, "Ava");
    s.logInteraction(A, { id: "", contactId: c.id, at: "2026-01-01T00:00:00Z", note: "intro", sentiment: "positive", favor: "received" });
    expect(s.listInteractions(A, c.id)[0]).toMatchObject({ sentiment: "positive", favor: "received" });
  });

  it("rejects an unknown sentiment or favor", () => {
    const s = new Store(":memory:");
    const c = card(s, A, "Ava");
    expect(() => s.logInteraction(A, { id: "", contactId: c.id, at: "", note: "x", sentiment: "great" as never })).toThrow(/sentiment/);
    expect(() => s.logInteraction(A, { id: "", contactId: c.id, at: "", note: "x", favor: "owed" as never })).toThrow(/favor/);
  });
});

describe("referral agreements", () => {
  it("creates, updates in place and lists agreements for readable partners only", () => {
    const s = new Store(":memory:");
    const ivy = card(s, A, "Ivy");
    const a = s.upsertReferralAgreement(A, { contactId: ivy.id, feePctMin: 10, feePctMax: 20, specialties: ["cloud", "cloud", " soc2 "] });
    expect(a).toMatchObject({ exclusive: false, status: "active", specialties: ["cloud", "soc2"], feePctMin: 10, feePctMax: 20 });
    const b = s.upsertReferralAgreement(A, { id: a.id, contactId: ivy.id, exclusive: true });
    expect(b).toMatchObject({ id: a.id, exclusive: true, feePctMin: 10, specialties: ["cloud", "soc2"], createdAt: a.createdAt });
    expect(s.referralAgreements(A)).toHaveLength(1);
    expect(s.referralAgreements(B)).toHaveLength(0);
    expect(s.referralAgreements(A, { status: "ended" })).toHaveLength(0);
  });

  it("validates fees and status", () => {
    const s = new Store(":memory:");
    const ivy = card(s, A, "Ivy");
    expect(() => s.upsertReferralAgreement(A, { contactId: ivy.id, feePctMin: 120 })).toThrow(/percentage/);
    expect(() => s.upsertReferralAgreement(A, { contactId: ivy.id, feePctMin: 20, feePctMax: 10 })).toThrow(/exceed/);
    expect(() => s.upsertReferralAgreement(A, { contactId: ivy.id, status: "maybe" as never })).toThrow(/status/);
  });

  it("refuses an agreement on, or an update to, a card outside the write scope", () => {
    const s = new Store(":memory:");
    const ivy = card(s, A, "Ivy");
    const bob = card(s, B, "Bob");
    const a = s.upsertReferralAgreement(A, { contactId: ivy.id });
    expect(() => s.upsertReferralAgreement(B, { contactId: ivy.id })).toThrow(ScopeDenied);
    expect(() => s.upsertReferralAgreement(B, { id: a.id, contactId: bob.id })).toThrow(ScopeDenied);
    expect(s.referralAgreements(A)[0]!.contactId).toBe(ivy.id);
  });

  it("omits an introduced card the caller cannot read, and NotFounds an unknown agreement", () => {
    const s = new Store(":memory:");
    const ivy = card(s, A, "Ivy");
    const dev = card(s, A, "Dev");
    const other = card(s, B, "Other");
    const a = s.upsertReferralAgreement(A, { contactId: ivy.id });
    const intro = s.logReferralIntro(A, { agreementId: a.id, introducedContactId: dev.id, outcome: "won", feeAmount: 4500 });
    expect(intro).toMatchObject({ introducedContactId: dev.id, outcome: "won", feeAmount: 4500 });
    expect(() => s.logReferralIntro(A, { agreementId: a.id, introducedContactId: other.id })).toThrow(NotFound);
    expect(() => s.logReferralIntro(A, { agreementId: "nope" })).toThrow(NotFound);
    s.delete(A, dev.id);
    expect(s.referralIntros(A, a.id)[0]!.introducedContactId).toBeUndefined();
  });

  it("goes away with its partner card", () => {
    const s = new Store(":memory:");
    const ivy = card(s, A, "Ivy");
    const a = s.upsertReferralAgreement(A, { contactId: ivy.id });
    s.logReferralIntro(A, { agreementId: a.id });
    s.delete(A, ivy.id);
    expect(s.referralAgreements(A)).toEqual([]);
  });
});

describe("linksToOrg", () => {
  it("returns visible works_at links to an org, matched case- and space-insensitively", () => {
    const s = new Store(":memory:");
    const dana = card(s, A, "Dana");
    const mia = card(s, B, "Mia");
    s.link(A, { fromContactId: dana.id, toOrg: "Globex  Corp", predicate: "works_at" });
    s.link(B, { fromContactId: mia.id, toOrg: "Globex Corp", predicate: "works_at" });
    expect(s.linksToOrg(A, "globex corp").map((l) => l.fromContactId)).toEqual([dana.id]);
    expect(s.linksToOrg(AB_READ, "GLOBEX CORP")).toHaveLength(2);
  });
});
