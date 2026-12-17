// Builds memory-layer records from the Rolodex store, and renders/parses
// them as Markdown with YAML frontmatter (the portable export format and
// the text mirrored into Mnemosyne).

import yaml from "js-yaml";
import type { ScopedStore } from "../lib/store.js";
import type { Scope } from "../lib/scope.js";
import type { Contact, ContactMemory, Interaction, ReferralAgreement, TrustTier } from "../lib/types.js";
import { normalizeOrg } from "../lib/dedupe.js";
import type { MemoryRecord } from "./adapter.js";
import { BOOKING_POLICY, DEFAULT_TIER, WARM_TIERS } from "./trust.js";

const RECENT_NOTES = 5;

/** Drops undefined values so facts carry only what is known. */
function compact(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out;
}

function newest(...isos: Array<string | undefined>): string | undefined {
  return isos.filter((x): x is string => !!x).sort().at(-1);
}

function emptyMemory(contactId: string): ContactMemory {
  return { contactId, overlapFlags: [], sources: [] };
}

export function tierOf(memory: ContactMemory | undefined): TrustTier {
  return memory?.trustTier ?? DEFAULT_TIER;
}

// ---------------------------------------------------------------------------
// rolodex:contact-profiles
// ---------------------------------------------------------------------------

export function profileRecord(contact: Contact, memory: ContactMemory | undefined, scope: Scope): MemoryRecord {
  const m = memory ?? emptyMemory(contact.id);
  const lines = [`# ${contact.name}`];
  if (contact.role || contact.org) lines.push(`Role: ${[contact.role, contact.org].filter(Boolean).join(" at ")}`);
  if (contact.email) lines.push(`Email: ${contact.email}`);
  if (contact.phone) lines.push(`Phone: ${contact.phone}`);
  if (contact.what) lines.push(`What: ${contact.what}`);
  if (contact.tags?.length) lines.push(`Tags: ${contact.tags.join(", ")}`);
  if (m.sources.length) lines.push(`Sources: ${m.sources.join(", ")}`);
  return {
    layer: "rolodex:contact-profiles",
    id: `profile:${contact.id}`,
    scope,
    title: contact.name,
    facts: compact({
      contactId: contact.id,
      name: contact.name,
      org: contact.org,
      role: contact.role,
      email: contact.email,
      phone: contact.phone,
      what: contact.what,
      tags: contact.tags?.length ? contact.tags : undefined,
      sources: m.sources,
    }),
    body: lines.join("\n"),
    provenance: { sources: m.sources, updatedAt: newest(contact.updatedAt, m.updatedAt), backend: "local" },
  };
}

// ---------------------------------------------------------------------------
// rolodex:relationship-history
// ---------------------------------------------------------------------------

export function historyRecord(
  contact: Contact,
  memory: ContactMemory | undefined,
  interactions: Interaction[],
  scope: Scope,
): MemoryRecord {
  const m = memory ?? emptyMemory(contact.id);
  const tier = tierOf(m);
  const sentiment = { positive: 0, neutral: 0, negative: 0 };
  let favorsGiven = 0;
  let favorsReceived = 0;
  for (const i of interactions) {
    if (i.sentiment) sentiment[i.sentiment]++;
    if (i.favor === "given") favorsGiven++;
    if (i.favor === "received") favorsReceived++;
  }
  // listInteractions() is newest first.
  const recent = interactions.slice(0, RECENT_NOTES).map((i) =>
    compact({ at: i.at, channel: i.channel, note: i.note, sentiment: i.sentiment, favor: i.favor }),
  );
  const lastInteractionAt = interactions[0]?.at;
  const policy = BOOKING_POLICY[tier];
  const lines = [
    `# Relationship: ${contact.name}`,
    `Trust tier: ${tier}${m.trustTierSetBy ? ` (set by ${m.trustTierSetBy})` : " (default)"}`,
    `Booking tier: ${policy.bookingTier}`,
    `Interactions: ${interactions.length}${lastInteractionAt ? `, last ${lastInteractionAt}` : ""}`,
    `Sentiment: +${sentiment.positive} / =${sentiment.neutral} / -${sentiment.negative}`,
    `Favors: given ${favorsGiven}, received ${favorsReceived}`,
  ];
  if (m.trustTierReason) lines.push(`Tier reason: ${m.trustTierReason}`);
  for (const r of recent) lines.push(`- ${r.at}${r.channel ? ` [${r.channel}]` : ""}: ${r.note}`);
  return {
    layer: "rolodex:relationship-history",
    id: `history:${contact.id}`,
    scope,
    title: `Relationship: ${contact.name}`,
    facts: compact({
      contactId: contact.id,
      name: contact.name,
      trustTier: tier,
      trustTierSetBy: m.trustTierSetBy,
      bookingTier: policy.bookingTier,
      interactionCount: interactions.length,
      lastInteractionAt,
      sentiment,
      favorsGiven,
      favorsReceived,
      recentNotes: recent,
    }),
    body: lines.join("\n"),
    provenance: { sources: m.sources, updatedAt: newest(contact.updatedAt, m.updatedAt, lastInteractionAt), backend: "local" },
  };
}

// ---------------------------------------------------------------------------
// rolodex:warm-intro-paths
// ---------------------------------------------------------------------------

/** Cards a target string names, split by how: `byName` (the card's own
 * name) and `byOrg` (the card's org field or a works_at link). */
export function resolveTargetsDetailed(store: ScopedStore, target: string): { byName: Contact[]; byOrg: Contact[] } {
  const key = normalizeOrg(target);
  if (!key) return { byName: [], byOrg: [] };
  const byName = new Map<string, Contact>();
  const byOrg = new Map<string, Contact>();
  for (const c of store.list()) {
    if (normalizeOrg(c.name) === key) byName.set(c.id, c);
    else if (normalizeOrg(c.org) === key) byOrg.set(c.id, c);
  }
  for (const l of store.linksToOrg(target)) {
    if (byName.has(l.fromContactId)) continue;
    const c = store.get(l.fromContactId);
    if (c) byOrg.set(c.id, c);
  }
  return { byName: [...byName.values()], byOrg: [...byOrg.values()] };
}

/** Cards a target string names: by name, by org, or by a works_at link. */
export function resolveTargets(store: ScopedStore, target: string): Contact[] {
  const { byName, byOrg } = resolveTargetsDetailed(store, target);
  return [...byName, ...byOrg];
}

/**
 * Every intro path to `target` within two hops, plus a direct (0-hop) path
 * when the target is already a warm relationship. Blocked cards are never
 * offered as introducers or walked through. Each path carries the overlap
 * flags of every card on it.
 */
export function warmIntroRecords(
  store: ScopedStore,
  target: Contact,
  memories: Map<string, ContactMemory>,
  scope: Scope,
): MemoryRecord[] {
  const flagsOf = (id: string) => memories.get(id)?.overlapFlags ?? [];
  const out: MemoryRecord[] = [];
  const make = (introducer: Contact, hops: number, pathIds: string[], names: string[]): MemoryRecord => {
    const tier = tierOf(memories.get(introducer.id));
    const overlapFlags = [...new Set(pathIds.flatMap(flagsOf))].sort();
    const route = names.join(" -> ");
    const lines = [
      `# Intro to ${target.name}${target.org ? ` (${target.org})` : ""}`,
      hops === 0
        ? `Direct relationship (${tier}).`
        : `Via ${introducer.name} (${tier}), ${hops} hop${hops > 1 ? "s" : ""}: ${route}`,
      `Overlap flags: ${overlapFlags.length ? overlapFlags.join(", ") : "none"}`,
    ];
    return {
      layer: "rolodex:warm-intro-paths",
      id: `path:${target.id}:${introducer.id}`,
      scope,
      title: `Intro to ${target.name} via ${introducer.name}`,
      facts: compact({
        targetId: target.id,
        targetName: target.name,
        org: target.org,
        introducerId: introducer.id,
        introducerName: introducer.name,
        introducerTier: tier,
        hops,
        path: names,
        overlapFlags,
      }),
      body: lines.join("\n"),
      provenance: { sources: [], updatedAt: newest(target.updatedAt, introducer.updatedAt), backend: "local" },
    };
  };
  if (WARM_TIERS.has(tierOf(memories.get(target.id)))) out.push(make(target, 0, [target.id], [target.name]));
  for (const hit of store.connections(target.id, 2)) {
    // hit.path walks target -> ... -> introducer.
    const ids = [target.id];
    for (const l of hit.path) {
      const last = ids[ids.length - 1]!;
      ids.push(l.fromContactId === last ? l.toContactId! : l.fromContactId);
    }
    if (ids.slice(1).some((id) => tierOf(memories.get(id)) === "blocked-scam")) continue;
    const names = ids.map((id) => (id === target.id ? target.name : (store.get(id)?.name ?? id))).reverse();
    out.push(make(hit.contact, hit.depth, ids, names));
  }
  return out;
}

/** Ranking for a path: closer is better, a warm introducer doubles it. */
export function pathScore(record: MemoryRecord): number {
  const hops = Number(record.facts.hops ?? 2);
  const warm = WARM_TIERS.has(record.facts.introducerTier as TrustTier);
  return (warm ? 1 : 0.5) / (hops + 1);
}

// ---------------------------------------------------------------------------
// rolodex:referral-agreements
// ---------------------------------------------------------------------------

function feeText(a: ReferralAgreement): string {
  const { feePctMin: lo, feePctMax: hi } = a;
  if (lo === undefined && hi === undefined) return "unspecified";
  if (lo === undefined || hi === undefined || lo === hi) return `${lo ?? hi}%`;
  return `${lo}-${hi}%`;
}

export function referralRecord(store: ScopedStore, agreement: ReferralAgreement, scope: Scope): MemoryRecord {
  const partnerName = store.get(agreement.contactId)?.name ?? agreement.contactId;
  const intros = store.referralIntros(agreement.id).map((i) =>
    compact({
      outcome: i.outcome,
      at: i.at,
      introducedName: i.introducedContactId ? store.get(i.introducedContactId)?.name : undefined,
      feeAmount: i.feeAmount,
    }),
  );
  const lines = [
    `# Referral agreement: ${partnerName}`,
    `Status: ${agreement.status}; ${agreement.exclusive ? "exclusive" : "non-exclusive"}; fee ${feeText(agreement)}`,
    `Specialties: ${agreement.specialties.join(", ") || "none listed"}`,
  ];
  if (agreement.terms) lines.push(`Terms: ${agreement.terms}`);
  for (const i of intros) lines.push(`- ${i.at}: ${i.introducedName ?? "intro"} -> ${i.outcome}`);
  return {
    layer: "rolodex:referral-agreements",
    id: `referral:${agreement.id}`,
    scope,
    title: `Referral agreement: ${partnerName}`,
    facts: compact({
      agreementId: agreement.id,
      partnerId: agreement.contactId,
      partnerName,
      feePctMin: agreement.feePctMin,
      feePctMax: agreement.feePctMax,
      exclusive: agreement.exclusive,
      specialties: agreement.specialties,
      terms: agreement.terms,
      status: agreement.status,
      intros,
    }),
    body: lines.join("\n"),
    provenance: { sources: [], updatedAt: agreement.updatedAt, backend: "local" },
  };
}

// ---------------------------------------------------------------------------
// Markdown + YAML frontmatter
// ---------------------------------------------------------------------------

/** The record as a Markdown file with YAML frontmatter. Deterministic for a
 * given record (key order is fixed). */
export function renderMarkdown(record: MemoryRecord): string {
  const front = {
    rolodex_record: record.id,
    rolodex_layer: record.layer,
    rolodex_scope: record.scope,
    ...(record.provenance.updatedAt ? { rolodex_updated_at: record.provenance.updatedAt } : {}),
    title: record.title,
    sources: record.provenance.sources,
    facts: record.facts,
  };
  return `---\n${yaml.dump(front, { lineWidth: -1, noRefs: true })}---\n${record.body}\n`;
}

const FRONTMATTER = /(?:^|\n)---\n([\s\S]*?)\n---(?:\n|$)/;

/**
 * Parses a record back out of Markdown (an exported file, or a Mnemosyne
 * hit whose text may carry Mnemosyne's own header before the frontmatter).
 * Undefined when the text is not a Rolodex record. The layer is NOT
 * narrowed to a Rolodex layer here: a foreign record must reach
 * validateIsolation() and be reported, not silently vanish.
 */
export function parseMarkdown(text: string, backend: string, ref?: string): MemoryRecord | undefined {
  const m = text.match(FRONTMATTER);
  if (!m || m.index === undefined) return undefined;
  let front: unknown;
  try {
    // JSON_SCHEMA keeps ISO timestamps as strings instead of Dates.
    front = yaml.load(m[1]!, { schema: yaml.JSON_SCHEMA });
  } catch {
    return undefined;
  }
  if (!front || typeof front !== "object") return undefined;
  const f = front as Record<string, unknown>;
  if (typeof f.rolodex_record !== "string" || typeof f.rolodex_scope !== "string" || typeof f.rolodex_layer !== "string") {
    return undefined;
  }
  return {
    layer: f.rolodex_layer as MemoryRecord["layer"],
    id: f.rolodex_record,
    scope: f.rolodex_scope as Scope,
    title: typeof f.title === "string" ? f.title : f.rolodex_record,
    facts: f.facts && typeof f.facts === "object" ? (f.facts as Record<string, unknown>) : {},
    body: text.slice(m.index + m[0].length).trim(),
    provenance: {
      sources: Array.isArray(f.sources) ? f.sources.map(String) : [],
      updatedAt: typeof f.rolodex_updated_at === "string" ? f.rolodex_updated_at : undefined,
      backend,
      ...(ref ? { ref } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Text scoring (the local backend's free-text recall)
// ---------------------------------------------------------------------------

const STOPWORDS = new Set(
  "a an and any are at by can do does for from has have how i in into is it know me my of on or our the their them there this to was what when where which who whom why with you your".split(
    " ",
  ),
);

export function queryTokens(query: string): string[] {
  return [
    ...new Set(
      query
        .toLowerCase()
        .split(/[^a-z0-9@.+_-]+/)
        .map((t) => t.replace(/^[._-]+|[._-]+$/g, ""))
        .filter((t) => t.length > 1 && !STOPWORDS.has(t)),
    ),
  ];
}

/** Share of query tokens found in the record's text (0..1). */
export function textScore(tokens: readonly string[], record: MemoryRecord): number {
  if (tokens.length === 0) return 0;
  const hay = `${record.title}\n${record.body}\n${JSON.stringify(record.facts)}`.toLowerCase();
  let n = 0;
  for (const t of tokens) if (hay.includes(t)) n++;
  return n / tokens.length;
}
