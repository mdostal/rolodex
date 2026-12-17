// Benchmark harness for the Rolodex memory layers (mdostal/mnemosyne#80).
//
// A suite is a synthetic seed (bench/rolodex-memory/seed.json) plus a query
// set (queries.json). seedBenchStore() loads the seed into a Store; then
// runBenchmark() runs every query through any MemoryAdapter and scores it:
// recall@k, precision@k, exact fact match (which deterministic layers must
// get 100% right), negative/isolation queries (expected to return nothing),
// and latency percentiles. The same seed exports to the Markdown corpus
// (Backend A) and mirrors into Mnemosyne (Backends B/C), so every backend
// answers the same questions over the same facts.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { Store } from "../lib/store.js";
import { isScope, type Scope } from "../lib/scope.js";
import { INTRO_OUTCOMES, REFERRAL_STATUSES, TRUST_TIERS, type Contact } from "../lib/types.js";
import type { MemoryAdapter, RecallQuery } from "./adapter.js";
import { LAYER_IDS, type LayerId } from "./layers.js";

export const DEFAULT_BENCH_DIR = fileURLToPath(new URL("../../bench/rolodex-memory/", import.meta.url));

const ScopeString = z.string().refine(isScope, "expected kind:id");
const Iso = z.string().datetime({ offset: true });

export const BenchSeedSchema = z
  .object({
    schema: z.literal("rolodex.bench-seed/1"),
    /** The scope the benchmark reads and writes (others exist only to prove isolation). */
    scope: ScopeString,
    contacts: z.array(
      z
        .object({
          id: z.string().min(1),
          scope: ScopeString.optional(),
          name: z.string().min(1),
          org: z.string().optional(),
          role: z.string().optional(),
          email: z.string().optional(),
          phone: z.string().optional(),
          what: z.string().optional(),
          tags: z.array(z.string()).optional(),
          createdAt: Iso,
          trustTier: z.enum(TRUST_TIERS).optional(),
          overlapFlags: z.array(z.string()).optional(),
          sources: z.array(z.string()).default(["manual"]),
        })
        .strict(),
    ),
    links: z.array(
      z
        .object({
          from: z.string(),
          to: z.string().optional(),
          toOrg: z.string().optional(),
          predicate: z.enum(["same_as", "knows", "introduced", "works_at", "reports_to", "colleague"]),
          note: z.string().optional(),
        })
        .strict(),
    ),
    interactions: z.array(
      z
        .object({
          contact: z.string(),
          at: Iso,
          note: z.string(),
          channel: z.enum(["call", "email", "dm", "meeting", "other"]).optional(),
          sentiment: z.enum(["positive", "neutral", "negative"]).optional(),
          favor: z.enum(["given", "received"]).optional(),
        })
        .strict(),
    ),
    referrals: z.array(
      z
        .object({
          id: z.string(),
          partner: z.string(),
          feePctMin: z.number().optional(),
          feePctMax: z.number().optional(),
          exclusive: z.boolean().default(false),
          specialties: z.array(z.string()).default([]),
          terms: z.string().optional(),
          status: z.enum(REFERRAL_STATUSES).default("active"),
          intros: z
            .array(
              z
                .object({
                  id: z.string(),
                  introduced: z.string().optional(),
                  outcome: z.enum(INTRO_OUTCOMES),
                  at: Iso,
                  feeAmount: z.number().optional(),
                })
                .strict(),
            )
            .default([]),
        })
        .strict(),
    ),
  })
  .strict();
export type BenchSeed = z.infer<typeof BenchSeedSchema>;

export const BenchQuerySchema = z
  .object({
    id: z.string().min(1),
    layer: z.enum(LAYER_IDS),
    /** What the query exercises, for grouping in reports. */
    kind: z.enum(["trust-tier", "warm-intro", "profile", "referral", "history", "isolation"]),
    query: z.string().min(1),
    params: z
      .object({ email: z.string(), phone: z.string(), contactId: z.string(), target: z.string() })
      .partial()
      .strict()
      .optional(),
    /** Hops the expected answer needs (warm-intro); multi-hop = 2. */
    hops: z.number().int().min(0).max(2).optional(),
    expect: z
      .object({
        /** Record ids that must be in the top k. Empty = expect no hits. */
        ids: z.array(z.string()),
        /** Record ids that must NOT appear at all. */
        excludeIds: z.array(z.string()).default([]),
        /** Facts the top hit must carry exactly. */
        topFacts: z.record(z.unknown()).optional(),
        k: z.number().int().min(1).default(5),
      })
      .strict(),
  })
  .strict();
export type BenchQuery = z.infer<typeof BenchQuerySchema>;

export const BenchSuiteSchema = z
  .object({ schema: z.literal("rolodex.bench-queries/1"), queries: z.array(BenchQuerySchema).min(1) })
  .strict();

export interface BenchSuite {
  seed: BenchSeed;
  queries: BenchQuery[];
}

export function loadBenchSuite(dir = DEFAULT_BENCH_DIR): BenchSuite {
  const seed = BenchSeedSchema.parse(JSON.parse(readFileSync(path.join(dir, "seed.json"), "utf8")));
  const queries = BenchSuiteSchema.parse(JSON.parse(readFileSync(path.join(dir, "queries.json"), "utf8"))).queries;
  return { seed, queries };
}

/** Loads a seed into `store`. Card and agreement ids come from the seed, so
 * expected answers can name records exactly. Returns the bench scope. */
export function seedBenchStore(store: Store, seed: BenchSeed): Scope {
  const main = seed.scope as Scope;
  const bind = (scope: Scope) => store.scoped({ read: [scope], write: scope });
  const scopeOf = new Map<string, Scope>();
  for (const c of seed.contacts) {
    const scope = (c.scope ?? main) as Scope;
    scopeOf.set(c.id, scope);
    const s = bind(scope);
    s.upsert({
      id: c.id,
      name: c.name,
      org: c.org,
      role: c.role,
      email: c.email,
      phone: c.phone,
      what: c.what,
      tags: c.tags,
      verdict: "none",
      createdAt: c.createdAt,
      updatedAt: c.createdAt,
    } as Contact);
    s.updateMemory(c.id, {
      ...(c.trustTier ? { trustTier: c.trustTier, trustTierSetBy: "operator" } : {}),
      overlapFlags: c.overlapFlags ?? [],
      addSources: c.sources,
    });
  }
  const scopeFor = (id: string) => {
    const s = scopeOf.get(id);
    if (!s) throw new Error(`seed references unknown contact ${id}`);
    return s;
  };
  for (const l of seed.links) {
    bind(scopeFor(l.from)).link({ fromContactId: l.from, toContactId: l.to, toOrg: l.toOrg, predicate: l.predicate, note: l.note });
  }
  for (const i of seed.interactions) {
    bind(scopeFor(i.contact)).logInteraction({
      id: "",
      contactId: i.contact,
      at: i.at,
      note: i.note,
      channel: i.channel,
      sentiment: i.sentiment,
      favor: i.favor,
    });
  }
  for (const r of seed.referrals) {
    const s = bind(scopeFor(r.partner));
    s.upsertReferralAgreement({
      id: r.id,
      contactId: r.partner,
      feePctMin: r.feePctMin,
      feePctMax: r.feePctMax,
      exclusive: r.exclusive,
      specialties: r.specialties,
      terms: r.terms,
      status: r.status,
    });
    for (const i of r.intros) {
      s.logReferralIntro({ id: i.id, agreementId: r.id, introducedContactId: i.introduced, outcome: i.outcome, at: i.at, feeAmount: i.feeAmount });
    }
  }
  return main;
}

export interface QueryScore {
  id: string;
  layer: LayerId;
  kind: BenchQuery["kind"];
  hops?: number;
  hitIds: string[];
  recallAtK: number;
  precisionAtK: number;
  /** Top hit carries every expected fact (undefined when none expected). */
  exact?: boolean;
  /** An excluded record appeared (an isolation or safety failure). */
  leaked: string[];
  pass: boolean;
  latencyMs: number;
  backend: string;
  fallback?: string;
  error?: string;
}

export interface LayerScore {
  queries: number;
  passRate: number;
  meanRecallAtK: number;
  meanPrecisionAtK: number;
  /** Over queries with expected facts. Deterministic layers must hit 1. */
  exactRate?: number;
  leaks: number;
  latencyMs: { p50: number; p95: number; p99: number };
}

export interface Scorecard {
  backend: string;
  ranAt: string;
  queries: QueryScore[];
  layers: Partial<Record<LayerId, LayerScore>>;
  overall: LayerScore;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[i]! * 1000) / 1000;
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function summarize(scores: QueryScore[]): LayerScore {
  const n = scores.length || 1;
  const exact = scores.filter((s) => s.exact !== undefined);
  const lat = scores.map((s) => s.latencyMs).sort((a, b) => a - b);
  return {
    queries: scores.length,
    passRate: scores.filter((s) => s.pass).length / n,
    meanRecallAtK: scores.reduce((t, s) => t + s.recallAtK, 0) / n,
    meanPrecisionAtK: scores.reduce((t, s) => t + s.precisionAtK, 0) / n,
    ...(exact.length ? { exactRate: exact.filter((s) => s.exact).length / exact.length } : {}),
    leaks: scores.reduce((t, s) => t + s.leaked.length, 0),
    latencyMs: { p50: percentile(lat, 50), p95: percentile(lat, 95), p99: percentile(lat, 99) },
  };
}

/** Runs every query through `adapter` and scores it. Never throws on a
 * failing query: the failure is recorded in its score. */
export async function runBenchmark(
  adapter: MemoryAdapter,
  queries: readonly BenchQuery[],
  opts: { consumer?: string; useParams?: boolean } = {},
): Promise<Scorecard> {
  const scores: QueryScore[] = [];
  for (const q of queries) {
    const k = q.expect.k;
    const rq: RecallQuery = {
      query: q.query,
      layers: [q.layer],
      consumer: opts.consumer ?? "mnemosyne-bench",
      limit: k,
      ...(opts.useParams !== false && q.params ? { params: q.params } : {}),
    };
    const t0 = performance.now();
    try {
      const res = await adapter.recall(rq);
      const latencyMs = performance.now() - t0;
      const top = res.hits.slice(0, k);
      const ids = top.map((h) => h.record.id);
      const allIds = new Set(res.hits.map((h) => h.record.id));
      const expected = q.expect.ids;
      const found = expected.filter((id) => ids.includes(id)).length;
      const negative = expected.length === 0;
      const recallAtK = negative ? (ids.length === 0 ? 1 : 0) : found / expected.length;
      const precisionAtK = negative ? (ids.length === 0 ? 1 : 0) : ids.length ? found / ids.length : 0;
      const exact =
        q.expect.topFacts === undefined
          ? undefined
          : Object.entries(q.expect.topFacts).every(([key, v]) => deepEqual(top[0]?.record.facts[key], v));
      const leaked = q.expect.excludeIds.filter((id) => allIds.has(id));
      scores.push({
        id: q.id,
        layer: q.layer,
        kind: q.kind,
        ...(q.hops !== undefined ? { hops: q.hops } : {}),
        hitIds: ids,
        recallAtK,
        precisionAtK,
        ...(exact !== undefined ? { exact } : {}),
        leaked,
        pass: recallAtK === 1 && exact !== false && leaked.length === 0,
        latencyMs,
        backend: res.backend,
        ...(res.fallback ? { fallback: res.fallback.reason } : {}),
      });
    } catch (err) {
      scores.push({
        id: q.id,
        layer: q.layer,
        kind: q.kind,
        hitIds: [],
        recallAtK: 0,
        precisionAtK: 0,
        leaked: [],
        pass: false,
        latencyMs: performance.now() - t0,
        backend: adapter.backend,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const layers: Partial<Record<LayerId, LayerScore>> = {};
  for (const layer of LAYER_IDS) {
    const s = scores.filter((x) => x.layer === layer);
    if (s.length) layers[layer] = summarize(s);
  }
  return { backend: adapter.backend, ranAt: new Date().toISOString(), queries: scores, layers, overall: summarize(scores) };
}

/** The scorecard as a Markdown table, for the #80 CBA report. */
export function scorecardMarkdown(card: Scorecard): string {
  const pct = (x: number | undefined) => (x === undefined ? "n/a" : `${Math.round(x * 1000) / 10}%`);
  const rows = Object.entries(card.layers).map(
    ([layer, s]) =>
      `| ${layer} | ${s!.queries} | ${pct(s!.passRate)} | ${pct(s!.meanRecallAtK)} | ${pct(s!.meanPrecisionAtK)} | ${pct(s!.exactRate)} | ${s!.leaks} | ${s!.latencyMs.p50} / ${s!.latencyMs.p95} / ${s!.latencyMs.p99} |`,
  );
  const failed = card.queries.filter((q) => !q.pass);
  return [
    `# Rolodex memory benchmark: ${card.backend}`,
    "",
    `Ran ${card.ranAt}. ${card.overall.queries} queries, ${pct(card.overall.passRate)} pass.`,
    "",
    "| layer | queries | pass | recall@k | precision@k | exact | leaks | latency ms p50 / p95 / p99 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
    failed.length
      ? `Failed: ${failed.map((q) => `${q.id}${q.error ? ` (${q.error})` : q.leaked.length ? ` (leaked ${q.leaked.join(", ")})` : ""}`).join(", ")}`
      : "No failures.",
    "",
  ].join("\n");
}
