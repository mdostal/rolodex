// Isolation enforcement for the memory layers: the manifest's `consumers`
// grants and the Rolodex scope model, applied to every record before it
// leaves Rolodex, whatever backend produced it.

import type { Scope } from "../lib/scope.js";
import type { IsolationCheck, IsolationReport, IsolationViolation, MemoryRecord } from "./adapter.js";
import { isLayerId, type LayerId, type LayerManifest } from "./layers.js";

/** Layers a consumer may read at all. */
export function readableLayers(manifest: LayerManifest, consumer: string): LayerId[] {
  return manifest.layers.filter((l) => consumer in l.consumers).map((l) => l.id);
}

/** The fields a consumer gets from a layer: "*" (everything), a list, or
 * undefined when the consumer may not read the layer. */
export function grantFor(manifest: LayerManifest, consumer: string, layer: LayerId): "*" | readonly string[] | undefined {
  return manifest.layers.find((l) => l.id === layer)?.consumers[consumer];
}

/**
 * Checks a delivery: the consumer may read every requested layer, and each
 * record is a Rolodex record, from a requested layer, in a readable Rolodex
 * scope, carrying only fields the consumer is granted. Run on records as
 * they are about to be returned (i.e. after redact()).
 */
export function validateIsolation(
  manifest: LayerManifest,
  readableScopes: readonly Scope[],
  check: IsolationCheck,
): IsolationReport {
  const violations: IsolationViolation[] = [];
  if (!(check.consumer in manifest.consumers)) {
    violations.push({ code: "consumer-not-allowed", detail: `unknown consumer ${check.consumer}` });
  }
  for (const layer of check.layers) {
    if (!grantFor(manifest, check.consumer, layer)) {
      violations.push({ code: "consumer-not-allowed", layer, detail: `${check.consumer} may not read ${layer}` });
    }
  }
  const scopes = new Set<string>(readableScopes);
  const requested = new Set<string>(check.layers);
  for (const r of check.records ?? []) {
    if (!isLayerId(r.layer)) {
      violations.push({ code: "foreign-record", layer: r.layer, recordId: r.id, detail: `${r.layer} is not a Rolodex layer` });
      continue;
    }
    if (!requested.has(r.layer)) {
      violations.push({ code: "layer-not-requested", layer: r.layer, recordId: r.id, detail: `${r.layer} was not requested` });
    }
    if (!scopes.has(r.scope)) {
      violations.push({ code: "scope-not-readable", layer: r.layer, recordId: r.id, detail: `scope ${r.scope} is not readable` });
    }
    const grant = grantFor(manifest, check.consumer, r.layer);
    if (grant && grant !== "*") {
      const allowed = new Set(grant);
      for (const key of Object.keys(r.facts)) {
        if (!allowed.has(key)) {
          violations.push({ code: "field-not-allowed", layer: r.layer, recordId: r.id, detail: `${check.consumer} may not see ${key}` });
        }
      }
      if (r.body) {
        violations.push({ code: "field-not-allowed", layer: r.layer, recordId: r.id, detail: `${check.consumer} may not see the full body` });
      }
    }
  }
  return { ok: violations.length === 0, violations };
}

/** A copy of `record` carrying only what `consumer` is granted. Throws when
 * the consumer may not read the record's layer at all. */
export function redact(manifest: LayerManifest, consumer: string, record: MemoryRecord): MemoryRecord {
  const grant = grantFor(manifest, consumer, record.layer);
  if (!grant) throw new Error(`${consumer} may not read ${record.layer}`);
  if (grant === "*") return record;
  const allowed = new Set(grant);
  const facts: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record.facts)) if (allowed.has(k)) facts[k] = v;
  const named = facts.name ?? facts.targetName ?? facts.partnerName;
  return {
    ...record,
    title: typeof named === "string" ? named : record.id,
    facts,
    body: "",
    provenance: {
      ...record.provenance,
      sources: allowed.has("sources") ? record.provenance.sources : [],
    },
  };
}

/**
 * Splits raw records (from any backend) into those that may be delivered
 * and the violations that removed the rest, then redacts the keepers. The
 * returned report lists what was dropped; delivered records always pass
 * validateIsolation().
 */
export function enforce(
  manifest: LayerManifest,
  readableScopes: readonly Scope[],
  consumer: string,
  layers: LayerId[],
  records: MemoryRecord[],
): { records: MemoryRecord[]; report: IsolationReport } {
  const keep: MemoryRecord[] = [];
  const violations: IsolationViolation[] = [];
  for (const r of records) {
    const v = validateIsolation(manifest, readableScopes, { consumer, layers, records: [{ ...r, facts: {}, body: "" }] }).violations;
    // Field violations are fixed by redaction; anything else drops the record.
    const fatal = v.filter((x) => x.recordId !== undefined);
    if (fatal.length) violations.push(...fatal);
    else keep.push(redact(manifest, consumer, r));
  }
  return { records: keep, report: { ok: violations.length === 0, violations } };
}
