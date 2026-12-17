import { describe, expect, it } from "vitest";
import { Store } from "../lib/store.js";
import type { Contact } from "../lib/types.js";
import { ingestFromCardea, lookupTrustTier, type CardeaScreenedContact } from "./cardea.js";

const LOCAL = { read: ["user:local" as const], write: "user:local" as const };

function screening(over: Partial<CardeaScreenedContact> = {}): CardeaScreenedContact {
  return {
    receptionistId: "front-desk",
    screenedAt: "2026-12-01T10:00:00Z",
    contact: { name: "Pat Quinn", email: "pat@vendor.example", org: "Vendorly" },
    category: "vendor",
    proposedTier: "outsider",
    summary: "Pitched a payroll integration; asked for a 15-minute intro",
    ...over,
  };
}

describe("ingestFromCardea", () => {
  it("files a new screened contact with its tier, provenance and an interaction, burning no calendar", () => {
    const s = new Store(":memory:").scoped(LOCAL);
    const r = ingestFromCardea(s, screening({ proposedTier: "warm-peer", cardeaVerdict: "ROLODEX_ONLY" }));
    expect(r).toMatchObject({ created: true, trustTier: "warm-peer", tierDecision: "applied", proposedTier: "warm-peer" });
    expect(s.getMemory(r.contactId)).toMatchObject({ trustTierSetBy: "cardea:front-desk", sources: ["cardea:front-desk"] });
    const [i] = s.listInteractions(r.contactId);
    expect(i!.note).toContain("[cardea:front-desk] Pitched a payroll integration");
    expect(i!.note).toContain("verdict:ROLODEX_ONLY");
    expect(i!.note).toContain("no calendar slot used");
  });

  it("never lets a receptionist mint insider or active-client", () => {
    const s = new Store(":memory:").scoped(LOCAL);
    const r = ingestFromCardea(s, screening({ proposedTier: "insider" }));
    expect(r).toMatchObject({ trustTier: "warm-peer", tierDecision: "clamped" });
  });

  it("keeps a tier already on the card, and does not wipe the card's other fields", () => {
    const s = new Store(":memory:").scoped(LOCAL);
    const c = s.upsert({ id: "", name: "Pat Quinn", email: "PAT@vendor.example", verdict: "strong", angle: "payroll partner", createdAt: "", updatedAt: "" } as Contact);
    s.updateMemory(c.id, { trustTier: "active-client", trustTierSetBy: "operator" });
    const r = ingestFromCardea(s, screening({ proposedTier: "outsider" }));
    expect(r).toMatchObject({ contactId: c.id, created: false, trustTier: "active-client", previousTier: "active-client", tierDecision: "kept-existing" });
    expect(s.get(c.id)).toMatchObject({ verdict: "strong", angle: "payroll partner", org: "Vendorly" });
  });

  it("always applies blocked-scam, even over an operator tier", () => {
    const s = new Store(":memory:").scoped(LOCAL);
    const first = ingestFromCardea(s, screening({ proposedTier: "partner" }));
    const r = ingestFromCardea(s, screening({ proposedTier: "blocked-scam", category: "scam", summary: "Asked for gift cards" }));
    expect(r).toMatchObject({ contactId: first.contactId, trustTier: "blocked-scam", previousTier: "partner", tierDecision: "blocked" });
  });

  it("rejects a screening with no email or phone, or with unknown fields", () => {
    const s = new Store(":memory:").scoped(LOCAL);
    expect(() => ingestFromCardea(s, screening({ contact: { name: "Anon" } }))).toThrow(/email or a phone/);
    expect(() => ingestFromCardea(s, { ...screening(), calendarSlot: "x" } as never)).toThrow();
  });

  it("files into the bound write scope only", () => {
    const store = new Store(":memory:");
    const a = store.scoped({ read: ["client:a"], write: "client:a" });
    const b = store.scoped({ read: ["client:b"], write: "client:b" });
    ingestFromCardea(a, screening());
    expect(b.list()).toEqual([]);
    expect(lookupTrustTier(b, { email: "pat@vendor.example" }).known).toBe(false);
  });
});

describe("lookupTrustTier", () => {
  it("answers outsider / screen-first for an unknown handle", () => {
    const s = new Store(":memory:").scoped(LOCAL);
    expect(lookupTrustTier(s, { email: "who@nowhere.example" })).toEqual({
      trustTier: "outsider",
      known: false,
      bookingTier: 3,
      suggestedVerdict: "CLARIFY",
    });
  });

  it("matches email case-insensitively and phone by digits, never by name", () => {
    const s = new Store(":memory:").scoped(LOCAL);
    const c = s.upsert({ id: "", name: "Ben", email: "ben@fabrikam.example", phone: "+1 (312) 555-0142", verdict: "none", createdAt: "", updatedAt: "" } as Contact);
    s.updateMemory(c.id, { trustTier: "insider" });
    expect(lookupTrustTier(s, { email: " BEN@fabrikam.example " })).toMatchObject({ trustTier: "insider", bookingTier: 1, contactId: c.id });
    expect(lookupTrustTier(s, { phone: "13125550142" })).toMatchObject({ trustTier: "insider", suggestedVerdict: "FAST_TRACK" });
    expect(() => lookupTrustTier(s, {})).toThrow(/email or a phone/);
  });

  it("answers the most restrictive tier when several cards share a handle", () => {
    const s = new Store(":memory:").scoped(LOCAL);
    const a = s.upsert({ id: "", name: "Real", email: "shared@example.com", verdict: "none", createdAt: "", updatedAt: "" } as Contact);
    // A second card with the same phone (dedupe is by email first, so give it a different email).
    s.updateMemory(a.id, { trustTier: "insider" });
    const b = s.upsert({ id: "", name: "Spoof", email: "spoof@example.com", phone: "+44 20 7946 0000", verdict: "none", createdAt: "", updatedAt: "" } as Contact);
    s.updateMemory(b.id, { trustTier: "blocked-scam" });
    s.upsert({ ...s.get(a.id)!, phone: "+44 20 7946 0000" });
    const r = lookupTrustTier(s, { email: "shared@example.com", phone: "+442079460000" });
    expect(r).toMatchObject({ trustTier: "blocked-scam", bookingTier: "deny", known: true });
    expect(r.contactId).toBeUndefined();
  });
});
