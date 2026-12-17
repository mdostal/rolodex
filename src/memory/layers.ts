// The Rolodex memory-layer manifest (mnemosyne.layers.yaml, mdostal/mnemosyne#79).
//
// The YAML file is the source of truth; this module only types it, validates
// it, and loads it. Validation is strict on purpose: a typo in a consumer's
// field list must fail loudly at load time rather than silently widen (or
// silently narrow) what leaves Rolodex.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";
import { z } from "zod";

/** The four Rolodex layers. Fixed: adding one means new local recall code. */
export const LAYER_IDS = [
  "rolodex:contact-profiles",
  "rolodex:relationship-history",
  "rolodex:warm-intro-paths",
  "rolodex:referral-agreements",
] as const;
export type LayerId = (typeof LAYER_IDS)[number];

export const MANIFEST_SCHEMA = "rolodex.memory-layers/1";

/** mnemosyne#80's four backends, plus the local store's own. */
export const BACKENDS = ["markdown-file", "vector", "graphify", "hybrid", "fine-tuned-model"] as const;

const NonEmpty = z.string().trim().min(1);

const LayerSchema = z
  .object({
    id: z.enum(LAYER_IDS),
    owner: z.literal("rolodex"),
    description: NonEmpty,
    isolationBoundary: z
      .object({
        boundary: NonEmpty,
        scopeIsolation: z.literal("per-rolodex-scope"),
        neverJoinWith: z.array(NonEmpty).default([]),
      })
      .strict(),
    whenToUse: z.object({ read: z.array(NonEmpty).min(1), write: z.array(NonEmpty).min(1) }).strict(),
    backend: z
      .object({
        local: z.enum(["sqlite", "sqlite-graph"]),
        preferred: z.enum(BACKENDS),
        candidates: z.array(z.enum(BACKENDS)).min(1),
      })
      .strict(),
    exportable: z
      .object({
        format: z.literal("markdown-yaml-frontmatter"),
        path: NonEmpty.refine((p) => p.includes("{id}"), "exportable.path must contain {id}"),
        importInto: z.array(NonEmpty).default([]),
      })
      .strict(),
    mnemosyne: z
      .object({
        scope: NonEmpty.regex(/^[a-z0-9][a-z0-9._{}-]*$/, "mnemosyne.scope must be lowercase [a-z0-9._-] (plus {scopeKind}/{scopeId})"),
        tag: NonEmpty,
      })
      .strict(),
    deterministic: z.boolean(),
    fields: z.array(NonEmpty).min(1),
    consumers: z.record(z.union([z.literal("*"), z.array(NonEmpty)])),
  })
  .strict();

const ManifestSchema = z
  .object({
    schema: z.literal(MANIFEST_SCHEMA),
    owner: z.literal("rolodex"),
    consumers: z.record(NonEmpty),
    layers: z.array(LayerSchema).min(1),
  })
  .strict()
  .superRefine((m, ctx) => {
    const seen = new Set<string>();
    m.layers.forEach((layer, i) => {
      if (seen.has(layer.id)) ctx.addIssue({ code: "custom", path: ["layers", i, "id"], message: `duplicate layer ${layer.id}` });
      seen.add(layer.id);
      if (!layer.backend.candidates.includes(layer.backend.preferred)) {
        ctx.addIssue({ code: "custom", path: ["layers", i, "backend"], message: "backend.preferred must be one of backend.candidates" });
      }
      const fields = new Set(layer.fields);
      for (const [consumer, allowed] of Object.entries(layer.consumers)) {
        if (!(consumer in m.consumers)) {
          ctx.addIssue({ code: "custom", path: ["layers", i, "consumers", consumer], message: `unknown consumer ${consumer}` });
        }
        if (allowed === "*") continue;
        for (const f of allowed) {
          if (!fields.has(f)) {
            ctx.addIssue({
              code: "custom",
              path: ["layers", i, "consumers", consumer],
              message: `${consumer} is granted field ${f}, which ${layer.id} does not declare`,
            });
          }
        }
      }
      if (!("operator" in layer.consumers)) {
        ctx.addIssue({ code: "custom", path: ["layers", i, "consumers"], message: "every layer must be readable by operator" });
      }
    });
    for (const id of LAYER_IDS) {
      if (!seen.has(id)) ctx.addIssue({ code: "custom", path: ["layers"], message: `missing layer ${id}` });
    }
  });

export type LayerDefinition = z.infer<typeof LayerSchema>;
export type LayerManifest = z.infer<typeof ManifestSchema>;

/** Where the manifest ships: the package root, two levels above this file
 * in both src/memory/ and dist/memory/. */
export const DEFAULT_MANIFEST_PATH = fileURLToPath(new URL("../../mnemosyne.layers.yaml", import.meta.url));

/** Validates an already-parsed manifest object. Throws with every problem. */
export function parseLayerManifest(raw: unknown): LayerManifest {
  const r = ManifestSchema.safeParse(raw);
  if (!r.success) {
    const problems = r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new Error(`invalid mnemosyne.layers.yaml:\n  ${problems.join("\n  ")}`);
  }
  return r.data;
}

const cache = new Map<string, LayerManifest>();

/** Reads and validates the manifest (cached per path). */
export function loadLayerManifest(path = DEFAULT_MANIFEST_PATH): LayerManifest {
  const hit = cache.get(path);
  if (hit) return hit;
  const manifest = parseLayerManifest(yaml.load(readFileSync(path, "utf8")));
  cache.set(path, manifest);
  return manifest;
}

export function isLayerId(value: unknown): value is LayerId {
  return typeof value === "string" && (LAYER_IDS as readonly string[]).includes(value);
}

export function getLayer(manifest: LayerManifest, id: LayerId): LayerDefinition {
  const layer = manifest.layers.find((l) => l.id === id);
  if (!layer) throw new Error(`layer ${id} is not in the manifest`);
  return layer;
}

/** The Mnemosyne scope a layer mirrors into for one Rolodex scope. The
 * Rolodex scope's id is reduced to [a-z0-9-] so it is a legal scope name. */
export function mnemosyneScopeFor(layer: LayerDefinition, rolodexScope: string): string {
  const i = rolodexScope.indexOf(":");
  const kind = rolodexScope.slice(0, i);
  const id = rolodexScope
    .slice(i + 1)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return layer.mnemosyne.scope.replaceAll("{scopeKind}", kind).replaceAll("{scopeId}", id);
}
