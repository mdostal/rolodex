import { describe, expect, it } from "vitest";
import { Store } from "../lib/store.js";
import { LocalMemoryAdapter } from "./local-adapter.js";
import { MnemosyneMemoryAdapter } from "./mnemosyne-adapter.js";
import { loadBenchSuite, runBenchmark, seedBenchStore } from "./bench.js";
import { renderMarkdown } from "./records.js";

interface Call {
  method: string;
  path: string;
  body: any;
  auth?: string;
}

/**
 * A stand-in for Mnemosyne's HTTP API (src/server.mjs on mnemosyne dev):
 * /remember appends text to a scope (prefixed with the flight-status header
 * the real engine writes), /recall returns texts sharing a word with the
 * query, /scopes and /lanes manage the scope list.
 */
function fakeMnemosyne(opts: { scopes?: string[] } = {}) {
  const docs = new Map<string, string[]>();
  const scopes = new Set(opts.scopes ?? []);
  const calls: Call[] = [];
  const extra: Record<string, string[]> = {};
  const fetchFn = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ method: init?.method ?? "GET", path: u.pathname, body, auth: headers.authorization });
    const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status });
    if (u.pathname === "/scopes") return json(200, { scopes: Object.fromEntries([...scopes].map((s) => [s, {}])) });
    if (u.pathname === "/lanes") {
      scopes.add(body.name);
      return json(200, { added: body.name });
    }
    if (u.pathname === "/remember") {
      const list = docs.get(body.scope) ?? [];
      list.push(`<!-- status=${body.status} branch=${body.source_ref.branch} -->\n${body.text}`);
      docs.set(body.scope, list);
      return json(200, { remembered: true });
    }
    if (u.pathname === "/recall") {
      const words = String(body.query).toLowerCase().split(/\W+/).filter((w: string) => w.length > 2);
      const texts = [...(docs.get(body.scope) ?? []), ...(extra[body.scope] ?? [])];
      const hits = texts
        .filter((t) => words.some((w: string) => t.toLowerCase().includes(w)))
        .map((text, i) => ({ text, score: 0.9 - i * 0.01, ref: `mnemosyne://note/${i}` }));
      return json(200, { total_hits: hits.length, scopes: [{ scope: body.scope, hits }] });
    }
    return json(404, { error: "not found" });
  }) as typeof fetch;
  return { fetchFn, calls, docs, scopes, extra };
}

function setup(m = fakeMnemosyne(), adapterOpts: { fallback?: boolean } = {}) {
  const store = new Store(":memory:");
  const scope = seedBenchStore(store, loadBenchSuite().seed);
  const local = new LocalMemoryAdapter(store.scoped({ read: [scope], write: scope }));
  const adapter = new MnemosyneMemoryAdapter({ baseUrl: "http://mnemo.test/", adminToken: "t0ken", apiToken: "read-only", local, fetch: m.fetchFn, ...adapterOpts });
  return { m, local, adapter, store };
}

describe("MnemosyneMemoryAdapter", () => {
  it("writes locally first, then mirrors each record into the layer's own scope with explicit flight status", async () => {
    const { m, adapter, local } = setup();
    const res = await adapter.remember({ layer: "rolodex:relationship-history", contactId: "dev", trustTier: "warm-peer" });
    expect(local.store.getMemory("dev")?.trustTier).toBe("warm-peer");
    expect(res.mirror).toEqual({ mirrored: 1, failed: 0, errors: [] });
    const call = m.calls.find((c) => c.path === "/remember")!;
    expect(call.body).toMatchObject({
      scope: "rolodex-relationship-history",
      tag: "rolodex:relationship-history",
      status: "confirmed",
      source_ref: { branch: "rolodex" },
    });
    expect(call.body.text).toContain("rolodex_record: history:dev");
    expect(call.auth).toBe("Bearer t0ken");
  });

  it("keeps the local write when mirroring fails", async () => {
    const down = (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch;
    const { adapter, local } = setup({ ...fakeMnemosyne(), fetchFn: down } as ReturnType<typeof fakeMnemosyne>);
    const res = await adapter.remember({ layer: "rolodex:relationship-history", contactId: "dev", trustTier: "partner" });
    expect(res.mirror?.failed).toBe(1);
    expect(local.store.getMemory("dev")?.trustTier).toBe("partner");
  });

  it("recalls records from Mnemosyne, newest version per record, redacted for the consumer", async () => {
    const { m, adapter } = setup();
    await adapter.mirrorAll();
    await adapter.remember({ layer: "rolodex:relationship-history", contactId: "dev", trustTier: "partner" });
    const r = await adapter.recall({ query: "Dev Patel relationship", layers: ["rolodex:relationship-history"], consumer: "cardea" });
    expect(r.backend).toBe("mnemosyne");
    expect(r.fallback).toBeUndefined();
    const dev = r.hits.filter((h) => h.record.id === "history:dev");
    expect(dev).toHaveLength(1);
    expect(dev[0]!.record.facts).toEqual({ contactId: "dev", trustTier: "partner", bookingTier: 2 });
    expect(dev[0]!.record.provenance.backend).toBe("mnemosyne");
    // One token on every call: the admin token when held (Mnemosyne's convention).
    expect(m.calls.every((c) => c.auth === "Bearer t0ken")).toBe(true);
  });

  it("drops (and reports) records from other Rolodex scopes or other apps' layers that come back from Mnemosyne", async () => {
    const { m, adapter, local } = setup();
    const ava = local.records("rolodex:contact-profiles", ["ava"])[0]!;
    m.extra["rolodex-contact-profiles"] = [
      renderMarkdown(ava),
      renderMarkdown({ ...ava, id: "profile:mia", scope: "client:acme", title: "Ava twin in Acme" }),
      renderMarkdown({ ...ava, id: "cal:1", layer: "cardea:personal-calendar" as never, title: "Ava calendar" }),
      "plain note about Ava with no frontmatter",
    ];
    const r = await adapter.recall({ query: "Ava", layers: ["rolodex:contact-profiles"] });
    expect(r.hits.map((h) => h.record.id)).toEqual(["profile:ava"]);
    expect(r.isolation.violations.map((v) => v.code).sort()).toEqual(["foreign-record", "scope-not-readable"]);
  });

  it("falls back to the local store when Mnemosyne is unreachable, and says so", async () => {
    const down = (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch;
    const { adapter } = setup({ ...fakeMnemosyne(), fetchFn: down } as ReturnType<typeof fakeMnemosyne>);
    const r = await adapter.recall({ query: "ava.chen@northwind.example", layers: ["rolodex:relationship-history"] });
    expect(r.backend).toBe("local");
    expect(r.fallback?.from).toBe("mnemosyne");
    expect(r.hits[0]!.record.facts.trustTier).toBe("insider");
  });

  it("sends the API token on reads when it holds no admin token", async () => {
    const m = fakeMnemosyne();
    const store = new Store(":memory:");
    const local = new LocalMemoryAdapter(store.scoped({ read: ["user:local"], write: "user:local" }));
    const adapter = new MnemosyneMemoryAdapter({ baseUrl: "http://mnemo.test", apiToken: "read-only", local, fetch: m.fetchFn });
    await adapter.recall({ query: "anything", layers: ["rolodex:contact-profiles"] });
    expect(m.calls.map((c) => c.auth)).toEqual(["Bearer read-only"]);
  });

  it("throws instead of falling back when fallback is off (benchmarks)", async () => {
    const m = fakeMnemosyne();
    const failing = (async () => new Response("boom", { status: 500 })) as typeof fetch;
    const { adapter } = setup({ ...m, fetchFn: failing } as ReturnType<typeof fakeMnemosyne>, { fallback: false });
    await expect(adapter.recall({ query: "ava", layers: ["rolodex:contact-profiles"] })).rejects.toThrow(/HTTP 500/);
  });

  it("reports and registers the layer scopes Mnemosyne is missing", async () => {
    const { m, adapter } = setup(fakeMnemosyne({ scopes: ["rolodex-contact-profiles"] }));
    const st = await adapter.status();
    expect(st.reachable).toBe(true);
    expect(st.scopes["rolodex-contact-profiles"]).toBe(true);
    expect(st.scopes["rolodex-warm-intro-paths"]).toBe(false);
    const reg = await adapter.registerScopes();
    expect(reg.existing).toEqual(["rolodex-contact-profiles"]);
    expect(reg.added.sort()).toEqual(["rolodex-referral-agreements", "rolodex-relationship-history", "rolodex-warm-intro-paths"]);
    expect(m.calls.filter((c) => c.path === "/lanes").every((c) => c.auth === "Bearer t0ken")).toBe(true);
  });

  it("runs the benchmark end to end against the mirrored seed with no isolation leaks", async () => {
    const { adapter } = setup();
    await adapter.mirrorAll();
    const card = await runBenchmark(adapter, loadBenchSuite().queries, { useParams: false });
    expect(card.backend).toBe("mnemosyne");
    expect(card.queries.every((q) => q.backend === "mnemosyne" && !q.error)).toBe(true);
    expect(card.overall.leaks).toBe(0);
  });
});
