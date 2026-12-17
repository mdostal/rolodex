// The standalone memory backend: every layer answered from Rolodex's own
// SQLite store, through a ScopedStore, so the Rolodex scope model applies
// before the manifest's consumer grants do.

import type { ScopedStore } from "../lib/store.js";
import { formatScope, resolveScopeSet, type Scope } from "../lib/scope.js";
import type { Contact } from "../lib/types.js";
import { normalizeEmail, normalizePhone } from "../lib/dedupe.js";
import type {
  ExportedFile,
  IsolationCheck,
  IsolationReport,
  MemoryAdapter,
  MemoryRecord,
  RecallHit,
  RecallQuery,
  RecallResult,
  RememberInput,
  RememberResult,
} from "./adapter.js";
import { enforce, readableLayers, validateIsolation, grantFor } from "./isolation.js";
import { getLayer, loadLayerManifest, type LayerDefinition, type LayerId, type LayerManifest } from "./layers.js";
import {
  historyRecord,
  pathScore,
  profileRecord,
  queryTokens,
  referralRecord,
  renderMarkdown,
  resolveTargets,
  resolveTargetsDetailed,
  textScore,
  warmIntroRecords,
} from "./records.js";

const DEFAULT_LIMIT = 10;

/** Cards whose normalized email or phone equals the given handle. Exact
 * only: a name is too easy to spoof to gate anything on. */
export function findByHandle(store: ScopedStore, handle: { email?: string; phone?: string }): Contact[] {
  const email = normalizeEmail(handle.email);
  const phone = normalizePhone(handle.phone);
  if (!email && !phone) return [];
  return store
    .list()
    .filter((c) => (email !== undefined && normalizeEmail(c.email) === email) || (phone !== undefined && normalizePhone(c.phone) === phone));
}

/** An email or phone number the query is, if it is one. */
function handleIn(q: RecallQuery): { email?: string; phone?: string } | undefined {
  if (q.params?.email || q.params?.phone) return { email: q.params.email, phone: q.params.phone };
  const trimmed = q.query.trim();
  if (/^\S+@\S+\.\S+$/.test(trimmed)) return { email: trimmed };
  if (/^[+\d][\d\s().-]{6,}$/.test(trimmed) && normalizePhone(trimmed)) return { phone: trimmed };
  return undefined;
}

/** Word n-grams of the query (3, 2, then 1 words), for naming a target. */
function ngrams(query: string): string[] {
  const words = query.split(/[^\p{L}\p{N}&.'-]+/u).filter(Boolean);
  const out: string[] = [];
  for (const n of [3, 2, 1]) {
    for (let i = 0; i + n <= words.length; i++) out.push(words.slice(i, i + n).join(" "));
  }
  return out;
}

export class LocalMemoryAdapter implements MemoryAdapter {
  readonly backend = "local";

  constructor(
    readonly store: ScopedStore,
    readonly manifest: LayerManifest = loadLayerManifest(),
  ) {}

  /** The Rolodex scopes this adapter's binding can read. */
  readableScopes(): Scope[] {
    return resolveScopeSet(this.store.scope).readable.map((p) => formatScope(p.kind, p.id));
  }

  listLayers(): LayerDefinition[] {
    return this.manifest.layers;
  }

  validateIsolation(check: IsolationCheck): IsolationReport {
    return validateIsolation(this.manifest, this.readableScopes(), check);
  }

  /** The layers a query targets, refusing a consumer that may not read one
   * it names explicitly. */
  resolveLayers(q: RecallQuery): { consumer: string; layers: LayerId[] } {
    const consumer = q.consumer ?? "operator";
    if (!(consumer in this.manifest.consumers)) throw new Error(`unknown consumer ${consumer}`);
    const layers = q.layers ?? readableLayers(this.manifest, consumer);
    for (const layer of layers) {
      getLayer(this.manifest, layer);
      if (!grantFor(this.manifest, consumer, layer)) throw new Error(`${consumer} may not read ${layer}`);
    }
    return { consumer, layers };
  }

  async recall(q: RecallQuery): Promise<RecallResult> {
    const t0 = performance.now();
    const { consumer, layers } = this.resolveLayers(q);
    const raw = layers.flatMap((layer) => this.rawRecall(layer, q));
    const scores = new Map(raw.map((h) => [`${h.record.layer}\u0000${h.record.id}`, h.score]));
    const { records, report } = enforce(this.manifest, this.readableScopes(), consumer, layers, raw.map((h) => h.record));
    const hits = records
      .map((record) => ({ record, score: scores.get(`${record.layer}\u0000${record.id}`) ?? 0 }))
      .sort((a, b) => b.score - a.score);
    return { query: q.query, consumer, layers, hits, backend: this.backend, isolation: report, tookMs: performance.now() - t0 };
  }

  /** Unredacted hits for one layer, best first. Callers must run them
   * through enforce() before they leave Rolodex. */
  rawRecall(layer: LayerId, q: RecallQuery): RecallHit[] {
    const limit = q.limit ?? DEFAULT_LIMIT;
    const rank = (records: MemoryRecord[], score: (r: MemoryRecord) => number): RecallHit[] =>
      records
        .map((record) => ({ record, score: score(record) }))
        .filter((h) => h.score > 0)
        .sort((a, b) => b.score - a.score || a.record.title.localeCompare(b.record.title))
        .slice(0, limit);

    const handle = handleIn(q);
    const exactIds = q.params?.contactId
      ? [q.params.contactId]
      : handle
        ? findByHandle(this.store, handle).map((c) => c.id)
        : undefined;

    switch (layer) {
      case "rolodex:contact-profiles":
      case "rolodex:relationship-history": {
        // Deterministic path: an email, phone or id names exactly the cards.
        if (exactIds) return rank(this.records(layer, exactIds), () => 1);
        const tokens = queryTokens(q.query);
        return rank(this.records(layer), (r) => textScore(tokens, r));
      }
      case "rolodex:warm-intro-paths": {
        const targets = new Map<string, Contact>();
        if (exactIds) {
          for (const id of exactIds) {
            const c = this.store.get(id);
            if (c) targets.set(c.id, c);
          }
        } else if (q.params?.target) {
          for (const c of resolveTargets(this.store, q.params.target)) targets.set(c.id, c);
        } else {
          // Free text: a person named in the query is the target; an org
          // mentioned alongside ("Leo Grant at Contoso") only narrows it.
          // With no person named, everyone known at the named org is.
          const byName = new Map<string, Contact>();
          const byOrg = new Map<string, Contact>();
          for (const phrase of ngrams(q.query)) {
            const r = resolveTargetsDetailed(this.store, phrase);
            for (const c of r.byName) byName.set(c.id, c);
            for (const c of r.byOrg) byOrg.set(c.id, c);
          }
          for (const [id, c] of byName.size ? byName : byOrg) targets.set(id, c);
        }
        return rank(this.pathRecords([...targets.values()]), pathScore);
      }
      case "rolodex:referral-agreements": {
        if (exactIds) {
          const ids = new Set(exactIds);
          return rank(this.records(layer).filter((r) => ids.has(String(r.facts.partnerId))), () => 1);
        }
        const tokens = queryTokens(q.query);
        return rank(this.records(layer), (r) => textScore(tokens, r));
      }
    }
  }

  /** Every record in a layer, or only those about the given card ids
   * (agreement ids for referral-agreements). Unredacted. */
  records(layer: LayerId, ids?: readonly string[]): MemoryRecord[] {
    if (layer === "rolodex:referral-agreements") {
      const agreements = this.store.referralAgreements().filter((a) => !ids || ids.includes(a.id));
      const scopes = this.store.scopesOf(agreements.map((a) => a.contactId));
      return agreements.map((a) => referralRecord(this.store, a, scopes.get(a.contactId)!));
    }
    const cards = ids ? ids.map((id) => this.store.get(id)).filter((c): c is Contact => !!c) : this.store.list();
    if (layer === "rolodex:warm-intro-paths") return this.pathRecords(cards);
    const memories = this.store.memories(cards.map((c) => c.id));
    const scopes = this.store.scopesOf(cards.map((c) => c.id));
    return cards.map((c) =>
      layer === "rolodex:contact-profiles"
        ? profileRecord(c, memories.get(c.id), scopes.get(c.id)!)
        : historyRecord(c, memories.get(c.id), this.store.listInteractions(c.id), scopes.get(c.id)!),
    );
  }

  /** Intro paths to each target card. */
  private pathRecords(targets: Contact[]): MemoryRecord[] {
    if (targets.length === 0) return [];
    const memories = this.store.memories();
    const scopes = this.store.scopesOf(targets.map((c) => c.id));
    return targets.flatMap((t) => warmIntroRecords(this.store, t, memories, scopes.get(t.id)!));
  }

  async remember(input: RememberInput): Promise<RememberResult> {
    const s = this.store;
    switch (input.layer) {
      case "rolodex:contact-profiles": {
        const source = input.source?.trim();
        if (!source) throw new Error("contact-profiles writes need a source (provenance)");
        const { contact } = s.upsertDetailed({ ...input.contact } as Contact, { preserveUnset: true });
        s.updateMemory(contact.id, { addSources: [source] });
        return { layer: input.layer, records: this.records(input.layer, [contact.id]) };
      }
      case "rolodex:relationship-history": {
        if (!input.trustTier && !input.interaction) throw new Error("nothing to remember: give a trustTier and/or an interaction");
        if (!s.get(input.contactId)) throw new Error("contact not found");
        if (input.interaction) s.logInteraction({ id: "", contactId: input.contactId, at: "", ...input.interaction });
        if (input.trustTier) {
          s.updateMemory(input.contactId, {
            trustTier: input.trustTier,
            trustTierSetBy: input.setBy ?? "operator",
            trustTierReason: input.reason,
          });
        }
        return { layer: input.layer, records: this.records(input.layer, [input.contactId]) };
      }
      case "rolodex:warm-intro-paths": {
        if (!input.link && !input.overlap) throw new Error("nothing to remember: give a link and/or overlap flags");
        const touched = new Set<string>();
        if (input.link) {
          const l = s.link(input.link);
          touched.add(l.fromContactId);
          if (l.toContactId) touched.add(l.toContactId);
        }
        if (input.overlap) {
          s.updateMemory(input.overlap.contactId, { overlapFlags: input.overlap.flags });
          touched.add(input.overlap.contactId);
        }
        return { layer: input.layer, records: this.records(input.layer, [...touched]) };
      }
      case "rolodex:referral-agreements": {
        if (!input.agreement && !input.intro) throw new Error("nothing to remember: give an agreement and/or an intro");
        let agreementId: string | undefined;
        if (input.agreement) agreementId = s.upsertReferralAgreement(input.agreement).id;
        if (input.intro) {
          const intro = s.logReferralIntro({ ...input.intro, agreementId: input.intro.agreementId || agreementId! });
          agreementId = intro.agreementId;
        }
        return { layer: input.layer, records: this.records(input.layer, [agreementId!]) };
      }
    }
  }

  async exportLayer(layer: LayerId): Promise<ExportedFile[]> {
    const def = getLayer(this.manifest, layer);
    return this.records(layer)
      .map((r) => ({
        path: def.exportable.path.replaceAll("{id}", r.id.replace(/[^A-Za-z0-9._-]+/g, "_")),
        content: renderMarkdown(r),
      }))
      .sort((a, b) => a.path.localeCompare(b.path));
  }
}
