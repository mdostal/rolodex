// GigRadar (+ its DealFrame funnel adapter, mdostal/gigradar#459) <-> Rolodex.
//
// - checkProspects(): before GigRadar or the funnel cold-pitches anyone,
//   it asks Rolodex. A warm relationship, an overlap-sensitive contact or
//   org, or a blocked card all suppress the cold pitch; a warm intro path
//   turns it into an intro request.
// - exportStakeholderGraph(): the known stakeholder graph (cards, links,
//   orgs) redacted to GigRadar's manifest grant, for the funnel's org maps.
// - importStakeholderMap(): a DealFrame-style stakeholder map comes back in
//   as cards + works_at / reports_to links. It never touches trust tiers.

import { z } from "zod";
import type { ScopedStore } from "../lib/store.js";
import type { Contact, Link, LinkPredicate, TrustTier } from "../lib/types.js";
import { normalizeName, normalizeOrg } from "../lib/dedupe.js";
import { findByHandle } from "../memory/local-adapter.js";
import { pathScore, tierOf, warmIntroRecords } from "../memory/records.js";
import { mostRestrictive, WARM_TIERS } from "../memory/trust.js";

const MAX_PATHS = 3;

export const ProspectSchema = z
  .object({
    /** GigRadar's own id for the prospect, echoed back. */
    ref: z.string().min(1).optional(),
    name: z.string().trim().min(1).optional(),
    email: z.string().trim().optional(),
    phone: z.string().trim().optional(),
    org: z.string().trim().min(1).optional(),
    title: z.string().trim().optional(),
    linkedinUrl: z.string().trim().optional(),
  })
  .strict()
  .refine((p) => p.email || p.phone || (p.name && p.org) || p.org, {
    message: "a prospect needs an email, a phone, a name + org, or at least an org",
  });
export type Prospect = z.input<typeof ProspectSchema>;

export type ProspectStatus = "blocked" | "overlap-sensitive" | "warm" | "known-cold" | "cold";
export type ProspectAction = "do-not-contact" | "hold-for-review" | "route-via-relationship" | "request-intro" | "cold-ok";

export interface IntroPath {
  introducerId: string;
  introducerName: string;
  introducerTier: TrustTier;
  /** Hops from the introducer to the prospect (or, for a prospect not in
   * the rolodex, to the known card at the prospect's org). */
  hops: number;
  path: string[];
}

export interface ProspectCheck {
  ref?: string;
  status: ProspectStatus;
  /** True for blocked, overlap-sensitive and warm: never cold-pitch. */
  suppressColdOutreach: boolean;
  recommendedAction: ProspectAction;
  contactId?: string;
  trustTier?: TrustTier;
  /** Flags on the matched card and on anyone known at the prospect's org. */
  overlapFlags: string[];
  warmIntroPaths: IntroPath[];
}

/** Cards at an org: by the card's org field or a works_at link. */
function cardsAtOrg(store: ScopedStore, org: string): Contact[] {
  const key = normalizeOrg(org);
  if (!key) return [];
  const byId = new Map<string, Contact>();
  for (const c of store.list()) if (normalizeOrg(c.org) === key) byId.set(c.id, c);
  for (const l of store.linksToOrg(org)) {
    const c = store.get(l.fromContactId);
    if (c) byId.set(c.id, c);
  }
  return [...byId.values()];
}

function matchProspect(store: ScopedStore, p: z.output<typeof ProspectSchema>): Contact[] {
  const byHandle = findByHandle(store, { email: p.email, phone: p.phone });
  if (byHandle.length) return byHandle;
  if (!p.name || !p.org) return [];
  const name = normalizeName(p.name);
  const org = normalizeOrg(p.org);
  return store.list().filter((c) => normalizeName(c.name) === name && normalizeOrg(c.org) === org);
}

/** Checks each prospect against the rolodex. Order is preserved. */
export function checkProspects(store: ScopedStore, prospects: readonly Prospect[]): ProspectCheck[] {
  const memories = store.memories();
  const scopes = store.scopesOf(store.list().map((c) => c.id));
  return prospects.map((raw) => {
    const p = ProspectSchema.parse(raw);
    const matches = matchProspect(store, p);
    const matchIds = new Set(matches.map((c) => c.id));
    const org = p.org ?? matches[0]?.org;
    const orgCards = (org ? cardsAtOrg(store, org) : []).filter((c) => !matchIds.has(c.id));
    const flags = new Set<string>();
    for (const c of [...matches, ...orgCards]) for (const f of memories.get(c.id)?.overlapFlags ?? []) flags.add(f);
    const tier = matches.length ? mostRestrictive(matches.map((c) => tierOf(memories.get(c.id)))) : undefined;

    // Intro paths: to the prospect itself when known, else to anyone known
    // at the prospect's org. Best first, warm introducers only.
    const targets = matches.length ? matches : orgCards;
    const paths = targets
      .flatMap((t) => warmIntroRecords(store, t, memories, scopes.get(t.id)!))
      .filter((r) => WARM_TIERS.has(r.facts.introducerTier as TrustTier))
      .sort((a, b) => pathScore(b) - pathScore(a))
      .slice(0, MAX_PATHS)
      .map(
        (r): IntroPath => ({
          introducerId: String(r.facts.introducerId),
          introducerName: String(r.facts.introducerName),
          introducerTier: r.facts.introducerTier as TrustTier,
          hops: Number(r.facts.hops),
          path: r.facts.path as string[],
        }),
      );

    let status: ProspectStatus;
    let action: ProspectAction;
    if (tier === "blocked-scam") [status, action] = ["blocked", "do-not-contact"];
    else if (flags.size) [status, action] = ["overlap-sensitive", "hold-for-review"];
    else if (tier && WARM_TIERS.has(tier)) [status, action] = ["warm", "route-via-relationship"];
    else [status, action] = [matches.length ? "known-cold" : "cold", paths.length ? "request-intro" : "cold-ok"];

    return {
      ...(p.ref ? { ref: p.ref } : {}),
      status,
      suppressColdOutreach: status === "blocked" || status === "overlap-sensitive" || status === "warm",
      recommendedAction: action,
      ...(matches.length === 1 ? { contactId: matches[0]!.id } : {}),
      ...(tier ? { trustTier: tier } : {}),
      overlapFlags: [...flags].sort(),
      warmIntroPaths: paths,
    };
  });
}

export const STAKEHOLDER_GRAPH_SCHEMA = "rolodex.stakeholder-graph/1";

export interface StakeholderGraph {
  schema: typeof STAKEHOLDER_GRAPH_SCHEMA;
  generatedAt: string;
  nodes: Array<{
    id: string;
    name: string;
    org?: string;
    role?: string;
    email?: string;
    trustTier: TrustTier;
    overlapFlags: string[];
    sources: string[];
  }>;
  edges: Array<{ id: string; from: string; to?: string; toOrg?: string; predicate: LinkPredicate }>;
  orgs: Array<{ name: string; contactIds: string[]; overlapFlags: string[] }>;
}

/**
 * The stakeholder graph GigRadar may see: every readable card (or, with
 * `orgs`, the cards at those orgs plus their direct links), with only the
 * fields the manifest grants `gigradar`: no notes, phones or fee terms.
 */
export function exportStakeholderGraph(store: ScopedStore, opts: { orgs?: string[]; now?: () => Date } = {}): StakeholderGraph {
  let cards = store.list();
  if (opts.orgs?.length) {
    const seeds = new Map<string, Contact>();
    for (const org of opts.orgs) for (const c of cardsAtOrg(store, org)) seeds.set(c.id, c);
    const withNeighbours = new Map(seeds);
    for (const c of seeds.values()) {
      for (const hit of store.connections(c.id, 1)) withNeighbours.set(hit.contact.id, hit.contact);
    }
    cards = [...withNeighbours.values()];
  }
  const ids = new Set(cards.map((c) => c.id));
  const memories = store.memories([...ids]);
  const edges = new Map<string, Link>();
  for (const c of cards) {
    for (const l of store.links(c.id)) {
      if (l.toContactId && !(ids.has(l.fromContactId) && ids.has(l.toContactId))) continue;
      edges.set(l.id, l);
    }
  }
  const orgs = new Map<string, { name: string; contactIds: string[]; overlapFlags: Set<string> }>();
  for (const c of cards) {
    const key = normalizeOrg(c.org);
    if (!key) continue;
    const o = orgs.get(key) ?? { name: c.org!, contactIds: [], overlapFlags: new Set<string>() };
    o.contactIds.push(c.id);
    for (const f of memories.get(c.id)?.overlapFlags ?? []) o.overlapFlags.add(f);
    orgs.set(key, o);
  }
  return {
    schema: STAKEHOLDER_GRAPH_SCHEMA,
    generatedAt: (opts.now?.() ?? new Date()).toISOString(),
    nodes: cards
      .map((c) => {
        const m = memories.get(c.id);
        return {
          id: c.id,
          name: c.name,
          ...(c.org ? { org: c.org } : {}),
          ...(c.role ? { role: c.role } : {}),
          ...(c.email ? { email: c.email } : {}),
          trustTier: tierOf(m),
          overlapFlags: m?.overlapFlags ?? [],
          sources: m?.sources ?? [],
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name)),
    edges: [...edges.values()].map((l) => ({
      id: l.id,
      from: l.fromContactId,
      ...(l.toContactId ? { to: l.toContactId } : {}),
      ...(l.toOrg ? { toOrg: l.toOrg } : {}),
      predicate: l.predicate,
    })),
    orgs: [...orgs.values()]
      .map((o) => ({ name: o.name, contactIds: o.contactIds.sort(), overlapFlags: [...o.overlapFlags].sort() }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

export const StakeholderMapSchema = z
  .object({
    /** Which funnel produced the map, e.g. `dealframe`. */
    source: z.string().trim().regex(/^[a-z0-9][a-z0-9_-]*$/),
    company: z.object({ name: z.string().trim().min(1), domain: z.string().trim().optional() }).strict(),
    stakeholders: z
      .array(
        z
          .object({
            /** The map's own key for this person, for reportsTo. */
            key: z.string().min(1),
            name: z.string().trim().min(1),
            title: z.string().trim().optional(),
            email: z.string().trim().email().optional(),
            phone: z.string().trim().optional(),
            linkedinUrl: z.string().trim().optional(),
            reportsTo: z.string().min(1).optional(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();
export type StakeholderMap = z.input<typeof StakeholderMapSchema>;

export interface StakeholderImportResult {
  created: number;
  updated: number;
  /** Map key -> card id. */
  contactIds: Record<string, string>;
  links: number;
}

/**
 * Files a funnel's stakeholder map into the write scope: one card per
 * stakeholder (deduplicated by email/phone, then by name + org within the
 * write scope), a works_at link to the company, and reports_to links.
 * Existing cards keep everything the map does not say; tiers are untouched.
 */
export function importStakeholderMap(store: ScopedStore, input: StakeholderMap): StakeholderImportResult {
  const map = StakeholderMapSchema.parse(input);
  const keys = new Set(map.stakeholders.map((s) => s.key));
  for (const s of map.stakeholders) {
    if (s.reportsTo && !keys.has(s.reportsTo)) throw new Error(`stakeholder ${s.key} reports to unknown key ${s.reportsTo}`);
  }
  const write = store.scope.write;
  if (!write) throw new Error("importing a stakeholder map needs a write scope");
  const all = store.list();
  const owners = store.scopesOf(all.map((c) => c.id));
  const inWriteScope = all.filter((c) => owners.get(c.id) === write);
  const org = normalizeOrg(map.company.name);

  const contactIds: Record<string, string> = {};
  let created = 0;
  let updated = 0;
  for (const s of map.stakeholders) {
    const sameNameAtOrg =
      s.email || s.phone ? undefined : inWriteScope.find((c) => normalizeName(c.name) === normalizeName(s.name) && normalizeOrg(c.org) === org);
    const { contact, created: isNew } = store.upsertDetailed(
      {
        id: sameNameAtOrg?.id ?? "",
        name: s.name,
        org: map.company.name,
        role: s.title,
        email: s.email,
        phone: s.phone,
      } as Contact,
      { preserveUnset: true },
    );
    store.updateMemory(contact.id, { addSources: [`gigradar:${map.source}`] });
    contactIds[s.key] = contact.id;
    if (isNew) created++;
    else updated++;
  }
  let links = 0;
  for (const s of map.stakeholders) {
    store.link({ fromContactId: contactIds[s.key]!, toOrg: map.company.name, predicate: "works_at", createdBy: `gigradar:${map.source}` });
    links++;
    if (s.reportsTo) {
      store.link({
        fromContactId: contactIds[s.key]!,
        toContactId: contactIds[s.reportsTo]!,
        predicate: "reports_to",
        createdBy: `gigradar:${map.source}`,
      });
      links++;
    }
  }
  return { created, updated, contactIds, links };
}
