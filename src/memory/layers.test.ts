import { readFileSync } from "node:fs";
import yaml from "js-yaml";
import { describe, expect, it } from "vitest";
import { DEFAULT_MANIFEST_PATH, LAYER_IDS, getLayer, loadLayerManifest, mnemosyneScopeFor, parseLayerManifest } from "./layers.js";

const raw = () => yaml.load(readFileSync(DEFAULT_MANIFEST_PATH, "utf8")) as { layers: Array<Record<string, any>>; [k: string]: unknown };

describe("mnemosyne.layers.yaml", () => {
  it("loads and declares exactly the four Rolodex layers, each readable by the operator", () => {
    const m = loadLayerManifest();
    expect(m.layers.map((l) => l.id).sort()).toEqual([...LAYER_IDS].sort());
    for (const l of m.layers) {
      expect(l.owner).toBe("rolodex");
      expect(l.consumers.operator).toBe("*");
    }
    // One Mnemosyne scope per layer, so layers never share a collection.
    expect(new Set(m.layers.map((l) => l.mnemosyne.scope)).size).toBe(m.layers.length);
  });

  it("keeps Cardea to the trust-tier fields and away from referral terms and intro paths", () => {
    const m = loadLayerManifest();
    expect(getLayer(m, "rolodex:relationship-history").consumers.cardea).toEqual(["contactId", "trustTier", "bookingTier"]);
    expect(getLayer(m, "rolodex:referral-agreements").consumers.cardea).toBeUndefined();
    expect(getLayer(m, "rolodex:warm-intro-paths").consumers.cardea).toBeUndefined();
    const gig = getLayer(m, "rolodex:referral-agreements").consumers.gigradar;
    expect(gig).not.toContain("feePctMin");
    expect(gig).not.toContain("terms");
  });

  it("marks the trust-tier and referral layers deterministic", () => {
    const m = loadLayerManifest();
    expect(getLayer(m, "rolodex:relationship-history").deterministic).toBe(true);
    expect(getLayer(m, "rolodex:referral-agreements").deterministic).toBe(true);
  });

  it("rejects a consumer granted a field its layer does not declare", () => {
    const r = raw();
    r.layers[0]!.consumers.cardea = ["contactId", "salary"];
    expect(() => parseLayerManifest(r)).toThrow(/salary/);
  });

  it("rejects an unknown consumer, a missing layer, and a duplicate layer", () => {
    const r1 = raw();
    r1.layers[0]!.consumers.stranger = "*";
    expect(() => parseLayerManifest(r1)).toThrow(/unknown consumer stranger/);
    const r2 = raw();
    r2.layers.pop();
    expect(() => parseLayerManifest(r2)).toThrow(/missing layer/);
    const r3 = raw();
    r3.layers.push(r3.layers[0]!);
    expect(() => parseLayerManifest(r3)).toThrow(/duplicate layer/);
  });

  it("rejects unknown keys (a typo must not be silently ignored)", () => {
    const r = raw();
    r.layers[0]!.consumer = { operator: "*" };
    expect(() => parseLayerManifest(r)).toThrow();
  });

  it("maps a layer to its Mnemosyne scope, with optional per-Rolodex-scope templating", () => {
    const m = loadLayerManifest();
    const layer = getLayer(m, "rolodex:contact-profiles");
    expect(mnemosyneScopeFor(layer, "client:firefly-events")).toBe("rolodex-contact-profiles");
    const templated = { ...layer, mnemosyne: { ...layer.mnemosyne, scope: "rolodex-profiles-{scopeKind}-{scopeId}" } };
    expect(mnemosyneScopeFor(templated, "client:Firefly Events!")).toBe("rolodex-profiles-client-firefly-events");
  });
});
