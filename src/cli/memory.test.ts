import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Store } from "../lib/store.js";
import { localStore } from "../lib/local-scope.js";
import { loadLayerManifest } from "../memory/index.js";
import { benchManifest, runMemory } from "./memory.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function cli(argv: string[], inputs: Record<string, string> = {}, store = localStore(new Store(":memory:"))) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runMemory(argv, {
    store,
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    readInput: (f) => inputs[f] ?? "",
  });
  return { code, out: out.join("\n"), err: err.join("\n"), store };
}

describe("rolodex memory", () => {
  it("lists the layers", async () => {
    const { code, out } = await cli(["layers"]);
    expect(code).toBe(0);
    expect(JSON.parse(out).map((l: { id: string }) => l.id)).toContain("rolodex:warm-intro-paths");
  });

  it("files a Cardea screening and answers the trust tier for it", async () => {
    const screening = {
      receptionistId: "desk",
      screenedAt: "2026-12-01T10:00:00Z",
      contact: { name: "Pat", email: "pat@vendor.example" },
      category: "partner",
      proposedTier: "partner",
      summary: "Co-sell partner",
    };
    const first = await cli(["cardea-ingest", "s.json"], { "s.json": JSON.stringify(screening) });
    expect(first.code).toBe(0);
    expect(JSON.parse(first.out)).toMatchObject({ trustTier: "partner", created: true });
    const tier = await cli(["cardea-tier", "--email", "pat@vendor.example"], {}, first.store);
    expect(JSON.parse(tier.out)).toMatchObject({ trustTier: "partner", bookingTier: 2, known: true });
  });

  it("checks prospects and exports Markdown layers", async () => {
    const r = await cli(["prospects", "p.json"], { "p.json": JSON.stringify([{ name: "X", org: "Y" }]) });
    expect(JSON.parse(r.out)[0]).toMatchObject({ status: "cold", recommendedAction: "cold-ok" });
    await cli(["cardea-ingest", "s.json"], {
      "s.json": JSON.stringify({ receptionistId: "d", screenedAt: "2026-12-01T10:00:00Z", contact: { name: "Q", phone: "+1 555 010 0200" }, category: "other", proposedTier: "outsider", summary: "s" }),
    }, r.store);
    const out = mkdtempSync(path.join(tmpdir(), "rolodex-memory-export-"));
    dirs.push(out);
    const e = await cli(["export", "--out", out, "--layer", "rolodex:contact-profiles"], {}, r.store);
    expect(JSON.parse(e.out)).toMatchObject({ files: 1 });
    const id = r.store.list()[0]!.id;
    expect(readFileSync(path.join(out, "contact-profiles", `profile_${id}.md`), "utf8")).toContain("rolodex_layer: rolodex:contact-profiles");
  });

  it("runs the benchmark on its own in-memory seed and prints a Markdown scorecard", async () => {
    const r = await cli(["bench", "--format", "markdown"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("19 queries, 100% pass");
    expect(r.store.list()).toEqual([]);
  });

  it("errors cleanly on bad input", async () => {
    expect((await cli(["recall"])).code).toBe(1);
    expect((await cli(["recall", "x", "--layers", "nope"])).err).toContain("unknown layer nope");
    expect((await cli(["mnemosyne", "status"])).err).toContain("not configured");
    expect((await cli(["frobnicate"])).code).toBe(2);
  });

  it("keeps the benchmark's Mnemosyne scopes apart from the real layer scopes", () => {
    const real = loadLayerManifest().layers.map((l) => l.mnemosyne.scope);
    const bench = benchManifest(loadLayerManifest()).layers.map((l) => l.mnemosyne.scope);
    expect(bench.every((s) => s.endsWith("-bench") && !real.includes(s))).toBe(true);
  });
});
