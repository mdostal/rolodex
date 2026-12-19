import { contactText, labelsFor, publicContact } from "../lib/untrusted.js";
import { identityKeys, normalizeOrg, overlaps } from "../lib/dedupe.js";
import { randomUUID } from "node:crypto";
import { ReviewConflict, type Proposal } from "../lib/review.js";
import { InvalidIntro, type Intro, type IntroInput, type NoteLabel } from "../lib/intros.js";
import { ScopeDenied, NotFound } from "../lib/scope.js";
import { generatedSource, type Writer } from "../lib/provenance.js";
import type { Scope as LocalScope, ScopeSet as LocalScopeSet } from "../lib/scope.js";
import type { Store } from "../lib/store.js";
import type { CandidatePair, Contact as LocalContact, Interaction as LocalInteraction, Link as LocalLink } from "../lib/types.js";
import type {
  Candidate,
  Contact,
  ContactsOperation,
  Followup,
  Interaction,
  NetworkOrg,
  NetworkSource,
  Link,
  Scope,
  ScopeSet,
  Verdict,
} from "./contract.js";

/**
 * Maps the host's contacts contract onto rolodex's Store (cm-04).
 *
 * The ScopeSet each call carries is handed to the Store as-is (converted
 * from the contract's `{kind,id}` objects to rolodex's `kind:id` strings).
 * This layer never widens, narrows or second-guesses it: who may see what
 * is decided by core-api, which signs the scopes; rolodex only enforces
 * whatever set it is given (grill U1, see docs/ARCHITECTURE.md).
 *
 * Field mapping (contract ↔ rolodex card):
 *   title ↔ role, notes ↔ what, emails[0] ↔ email, phones[0] ↔ phone.
 * Rolodex-only fields (verdict, Google ids) are never
 * touched by an upsert; a field the request leaves out keeps its value.
 */

/** A request the contract allows but this implementation refuses (400). */
export class BadRequest extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BadRequest";
  }
}

const toLocalScope = (s: Scope): LocalScope => `${s.kind}:${s.id}` as LocalScope;

function toWireScope(s: string): Scope {
  const i = s.indexOf(":");
  return { kind: s.slice(0, i) as Scope["kind"], id: s.slice(i + 1) };
}

export function toLocalScopeSet(s: ScopeSet): LocalScopeSet {
  return { read: s.read.map(toLocalScope), ...(s.write ? { write: toLocalScope(s.write) } : {}) };
}

function contactOut(card: LocalContact, scope: string): Contact {
  const c = publicContact(card);
  return {
    id: c.id,
    reviewState: "accepted",
    source: c.source,
    createdBy: c.createdBy,
    updatedBy: c.updatedBy,
    ...(c.name && { name: c.name }),
    ...("untrusted" in c && { untrusted: c.untrusted }),
    met: c.met || undefined,
    metAt: c.metAt,
    angle: c.angle,
    nextStep: c.nextStep,
    emails: c.emails ?? [],
    phones: c.phones ?? [],
    handles: c.handles ?? [],
    ...(c.org ? { org: c.org } : {}),
    ...(c.role ? { title: c.role } : {}),
    ...(c.what !== undefined && c.what !== null ? { notes: c.what } : {}),
    tags: c.tags ?? [],
    scope: toWireScope(scope),
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

function interactionOut(i: LocalInteraction, scope: string): Interaction {
  return {
    id: i.id,
    reviewState: "accepted",
    source: i.source,
    createdBy: i.createdBy,
    updatedBy: i.updatedBy,
    contactId: i.contactId,
    at: i.at,
    channel: i.channel || "other",
    summary: i.note,
    scope: toWireScope(scope),
    ...(i.followUpAt ? { followUpAt: i.followUpAt } : {}),
  };
}

function linkOut(l: LocalLink): Link {
  return {
    id: l.id,
    reviewState: "accepted",
    source: l.source,
    createdBy: l.createdBy,
    updatedBy: l.updatedBy,
    from: l.fromContactId,
    predicate: l.predicate,
    ...(l.toContactId ? { to: l.toContactId } : {}),
    ...(l.toOrg ? { toOrg: l.toOrg } : {}),
    assertedIn: toWireScope(l.assertedIn),
    createdAt: l.createdAt,
  };
}

/** Per-signal weights for a candidate's score: 1 - Π(1 - w). */
const REASON_WEIGHT = { email: 0.9, phone: 0.8, handle: 0.9, "name+org": 0.6 } as const;

function candidateOut(p: CandidatePair): Candidate {
  const verdict: Verdict = p.linked ? "confirmed" : "pending";
  const score = p.linked ? 1 : 1 - p.reasons.reduce((acc, r) => acc * (1 - REASON_WEIGHT[r]), 1);
  const reason = p.reasons.length ? p.reasons.map((r) => `same ${r}`).join(", ") : "same_as link";
  return { id: `cand:${p.a.id}:${p.b.id}`, a: p.a.id, b: p.b.id, score: Math.round(score * 1000) / 1000, reason, verdict };
}

/** Requests after contract validation; `raw` is the body as received (to
 * tell "field left out" from a schema default). */
type Req = Record<string, any> & { scopes: ScopeSet };

// The host signs the caller alongside the body. Never trust a record's
// writer fields or infer identity from the originating agent.
function writer(req: Req, kind: "contact" | "interaction" | "link" | "event" | "intro"): Writer {
  const nested = req[kind].source;
  if (nested && req.source && JSON.stringify(nested) !== JSON.stringify(req.source)) {
    throw new BadRequest("conflicting sources");
  }
  return {
    caller: req.caller ?? "pantheon-core",
    source: req.source ?? nested ?? generatedSource(kind, "pantheon-core"),
  };
}

const introOut = (i: Intro) => ({ ...i, reviewState: "accepted" as const });

export interface AdapterDeps {
  store: Store;
  grants?: Record<string, string[]>;
  now: () => number;
}

export function createContactsAdapter({ store, now, grants = {} }: AdapterDeps) {
  const withScopes = (s: LocalScopeSet, contacts: LocalContact[]): Contact[] => {
    const owners = store.scopesOf(s, contacts.map((c) => c.id));
    return contacts.filter((c) => owners.has(c.id)).map((c) => contactOut(c, owners.get(c.id)!));
  };

  const followupsDue = (s: LocalScopeSet, dueBefore: string): Followup[] => store.followupsDue(s, dueBefore);

  function needsReview(req: Req, s: LocalScopeSet) {
    return req.caller && req.caller !== "operator" &&
      !(Object.hasOwn(grants, req.caller) && grants[req.caller]!.includes(s.write!));
  }

  function visible(s: LocalScopeSet, p: Proposal) {
    const readable = (id: string) => !!store.get(s, id);
    if (p.history.some(h => h.target && !readable(h.target))) return false;
    if (p.kind === "intro") {
      const r = p.record;
      return [r.introducer, r.a, r.b].every(id => !id || readable(id)) &&
        (!p.updateId || store.listIntros({ read: [p.scope] }).some(i => i.id === p.updateId));
    }
    if (p.kind === "link") return readable(p.record.fromContactId) && (!p.record.toContactId || readable(p.record.toContactId));
    const id = p.kind === "interaction" ? p.record.contactId : p.updateId;
    return !id || store.scopesOf(s, [id]).get(id) === p.scope;
  }

  function queue(s: LocalScopeSet, state: Proposal["state"] = "proposed") {
    return store.reviews.list(s, state).filter(p => visible(s, p));
  }

  function recordOut(p: Proposal) {
    const audit = { reviewState: p.state, createdBy: p.writer.caller, source: p.writer.source,
      updatedBy: p.writer.editedBy ?? p.writer.caller };
    if (p.kind === "contact") return { contact: { ...contactOut(p.record, p.scope), ...audit }, updateId: p.updateId };
    if (p.kind === "interaction") return { interaction: { ...interactionOut(p.record, p.scope), ...audit } };
    if (p.kind === "intro") {
      const { source: _, note, ...intro } = p.record;
      const shown = note === undefined || note === null ? { note } : p.noteTrust
        ? { untrusted: { note: { value: note, ...p.noteTrust } } } : { note };
      return { intro: { ...intro, ...shown, ...audit }, updateId: p.updateId };
    }
    return { link: { ...linkOut(p.record), ...audit } };
  }

  function itemOut(p: Proposal) {
    return { ...recordOut(p), id: p.record.id, state: p.state, publishedId: p.publishedId, history: p.history };
  }

  function proposed(s: LocalScopeSet, req: Req, kind: Proposal["kind"]) {
    return { scope: s.write!, writer: writer(req, kind), history: [], state: "proposed" as const };
  }

  function submit(s: LocalScopeSet, p: Proposal) {
    const { item, created } = store.reviews.submit(p, old => visible(s, old));
    return { ...recordOut(item), ...(p.kind === "contact" ? { created } : {}) };
  }

  function edit(p: Proposal, req: Req) {
    const patch = req[p.kind];
    if (!patch || !Object.keys(patch).length) throw new BadRequest("missing edit");
    if (p.kind === "contact") {
      const c = p.record;
      const before = { ...c };
      c.name = patch.name ?? c.name;
      c.emails = patch.emails ?? c.emails;
      c.phones = patch.phones ?? c.phones;
      c.handles = patch.handles ?? c.handles;
      c.org = patch.org ?? c.org;
      c.role = patch.title ?? c.role;
      c.what = patch.notes ?? c.what;
      c.tags = patch.tags ?? c.tags;
      c.updatedAt = new Date(now()).toISOString();
      c.fieldTrust = labelsFor(c, before, undefined, req.caller);
    } else if (p.kind === "interaction") {
      if (patch.summary !== undefined && !patch.summary.trim()) throw new BadRequest("blank summary");
      p.record.note = patch.summary ?? p.record.note;
      p.record.at = patch.at ?? p.record.at;
      p.record.channel = patch.channel ?? p.record.channel;
      p.record.followUpAt = patch.followUpAt ?? p.record.followUpAt;
    } else if (p.kind === "intro") {
      if (patch.note !== undefined && patch.note !== p.record.note) delete p.noteTrust;
      Object.assign(p.record, patch);
    } else {
      if (p.record.toOrg && patch.predicate !== "works_at") throw new BadRequest("invalid predicate");
      p.record.predicate = patch.predicate;
    }
  }

  function decide(req: Req) {
    if (req.caller !== "operator") throw new ScopeDenied("operator required");
    const s = toLocalScopeSet(req.scopes);
    const item = store.reviews.decide(s.write!, req.id, p => {
      if (!visible(s, p)) throw new NotFound("proposal not found");
      if ((req.action === "merge") !== !!req.target) throw new BadRequest("only merge requires a target");
      if (req.action !== "edit" && (req.contact || req.interaction || req.link || req.intro)) throw new BadRequest("use edit first");
      if (req.action === "edit") {
        edit(p, req);
        p.writer.editedBy = req.caller;
      } else if (req.action === "reject") p.state = "rejected";
      else {
        if (req.action === "merge" && (p.kind !== "contact" || p.updateId || req.target === p.record.id))
          throw new BadRequest("merge requires a new contact and another card");
        if (p.kind === "contact") {
          const card = { ...p.record, id: p.updateId ?? p.record.id };
          if (p.updateId) {
            const current = store.get(s, card.id)!;
            card.createdAt = current.createdAt;
            card.verdict = current.verdict;
          }
          if (!p.updateId && store.get(s, card.id)) throw new ReviewConflict("contact id already taken");
          p.publishedId = card.id;
          store.upsertDetailed(s, card, { writer: p.writer, preserveUnset: true, reviewed: true });
          if (req.target) store.link(s, { fromContactId: card.id, toContactId: req.target, predicate: "same_as" },
            { caller: req.caller, source: generatedSource("review") });
        } else if (p.kind === "intro") {
          p.publishedId = saveIntro(s, { ...p.record, id: p.updateId ?? p.record.id }, p.writer, p.noteTrust).id;
        } else if (p.kind === "interaction") p.publishedId = store.logInteraction(s, p.record, p.writer).id;
        else p.publishedId = store.link(s, p.record, p.writer).id;
        p.state = req.target ? "merged" : "accepted";
      }
      p.history.push({ action: req.action, by: req.caller, at: new Date(now()).toISOString(), target: req.target });
    });
    return { item: itemOut(item) };
  }

  function saveIntro(s: LocalScopeSet, intro: IntroInput, actor: Writer, noteTrust?: NoteLabel) {
    try {
      return store.upsertIntro(s, intro, actor, { noteTrust });
    } catch (err) {
      if (err instanceof InvalidIntro) throw new BadRequest(err.message);
      throw err;
    }
  }

  function candidates(s: LocalScopeSet) {
    const pairs = new Map(store.allCandidates(s).map(p => {
      const c = candidateOut(p);
      return [JSON.stringify([c.a, c.b]), c];
    }));
    for (const p of queue(s, "rejected")) {
      if (p.kind !== "link" || p.record.predicate !== "same_as" || !p.record.toContactId) continue;
      const [a, b] = [p.record.fromContactId, p.record.toContactId].sort() as [string, string];
      const key = JSON.stringify([a, b]);
      const existing = pairs.get(key);
      if (existing?.verdict !== "confirmed") pairs.set(key, {
        id: `cand:${a}:${b}`, a, b, score: existing?.score ?? 0, reason: "rejected same_as", verdict: "rejected",
      });
    }
    return [...pairs.values()];
  }

  // The Rolodex UI's networking sections (PANT-2862). Each readable scope is
  // read on its own, so every item carries the scope it lives in and a scope
  // filter is a subset of the same reads. Guest text keeps its labels.
  function networking(scopes: readonly LocalScope[]) {
    const out = {
      scopes: scopes.map(toWireScope),
      people: [] as Contact[],
      organisations: [] as NetworkOrg[],
      events: [] as unknown[],
      intros: [] as unknown[],
      followups: [] as unknown[],
      reviews: [] as unknown[],
      sources: new Map<string, NetworkSource>(),
    };
    const source = (system: string) => {
      let row = out.sources.get(system);
      if (!row) out.sources.set(system, row = { system, contacts: [], events: 0, intros: 0, interactions: 0, proposals: 0, lastAt: null });
      return row;
    };
    const seen = (row: NetworkSource, at?: string) => {
      if (at && (!row.lastAt || Date.parse(at) > Date.parse(row.lastAt))) row.lastAt = at;
    };
    for (const scope of scopes) {
      const one: LocalScopeSet = { read: [scope] };
      const wire = toWireScope(scope);
      const orgs = new Map<string, NetworkOrg>();
      const org = (value: string, contactId: string, label?: { writer: string }) => {
        const key = normalizeOrg(value)!;
        let row = orgs.get(key);
        if (!row) orgs.set(key, row = { key, scope: wire, people: [] });
        if (label) row.untrusted ??= { name: { value, trust: "untrusted", writer: label.writer } };
        else row.name ??= value;
        if (!row.people.includes(contactId)) row.people.push(contactId);
      };
      for (const card of store.list(one)) {
        out.people.push(contactOut(card, scope));
        if (card.org?.trim()) org(card.org, card.id, card.fieldTrust?.org);
        for (const l of store.links(one, card.id)) {
          if (l.predicate === "works_at" && l.toOrg && l.fromContactId === card.id) org(l.toOrg, card.id);
        }
        const systems = new Set<string>();
        if (card.source?.system) systems.add(card.source.system);
        if (card.googleResourceName) systems.add("google");
        for (const system of systems) {
          const row = source(system);
          row.contacts.push(card.id);
          seen(row, card.source?.system === system ? card.source.at : undefined);
        }
        for (const i of store.listInteractions(one, card.id)) {
          const row = source(i.source?.system ?? "rolodex");
          row.interactions++;
          seen(row, i.source?.at);
        }
      }
      // A guest-labelled org name only shows as text with its marker.
      for (const row of orgs.values()) if (row.untrusted) delete row.name;
      out.organisations.push(...orgs.values());
      for (const e of store.listEvents(one)) {
        out.events.push({ ...e, scope: wire });
        seen(source(e.source.system), e.source.at);
        source(e.source.system).events++;
      }
      for (const i of store.listIntros(one)) {
        out.intros.push({ ...introOut(i), scope: wire });
        seen(source(i.source.system), i.source.at);
        source(i.source.system).intros++;
      }
      for (const f of store.followupsDue(one, new Date(now()).toISOString())) out.followups.push({ ...f, scope: wire });
      for (const p of queue(one)) {
        out.reviews.push({ ...itemOut(p), scope: wire, writer: p.writer.caller, system: p.writer.source.system });
        source(p.writer.source.system).proposals++;
      }
    }
    out.organisations.sort((a, b) => a.key.localeCompare(b.key));
    return { ...out, sources: [...out.sources.values()].sort((a, b) => a.system.localeCompare(b.system)) };
  }

  const ops: Record<ContactsOperation, (req: Req, raw: Record<string, unknown>) => unknown> = {
    listEvents(req) {
      return { events: store.listEvents(toLocalScopeSet(req.scopes)) };
    },

    upsertEvent(req) {
      const s = toLocalScopeSet(req.scopes);
      // A roster replacement can unlink contacts. Require the same grant as unlink.
      if (needsReview(req, s)) throw new ScopeDenied("immediate write required");
      return { event: store.upsertEvent(s, req.event, writer(req, "event")) };
    },

    listIntros(req) {
      return { intros: store.listIntros(toLocalScopeSet(req.scopes), req.contactId).map(introOut) };
    },

    upsertIntro(req) {
      const s = toLocalScopeSet(req.scopes);
      const actor = writer(req, "intro");
      const { source: _, ...intro } = req.intro as IntroInput;
      // Only the operator's own notes are trusted; anything an agent relays may carry instructions.
      const noteTrust: NoteLabel | undefined = req.caller && req.caller !== "operator" && intro.note
        ? { trust: "untrusted", writer: req.caller } : undefined;
      if (!needsReview(req, s)) return { intro: introOut(saveIntro(s, intro, actor, noteTrust)) };
      if (!intro.id && (!intro.a || !intro.at || !(intro.introducer || intro.b)))
        throw new BadRequest("a new intro needs a, at and an introducer or b");
      return submit(s, { ...proposed(s, req, "intro"), kind: "intro", updateId: intro.id, noteTrust,
        record: { ...intro, id: randomUUID() } });
    },

    reviews(req) {
      if (req.state !== "proposed" && req.caller !== "operator") throw new ScopeDenied("operator required");
      return { items: queue(toLocalScopeSet(req.scopes), req.state).map(itemOut) };
    },
    review: decide,
    search(req) {
      const s = toLocalScopeSet(req.scopes);
      const limit: number = req.limit ?? 50;
      const found = req.query.trim()
        ? store.search(s, req.query, { limit }).map((r) => r.contact)
        : store.list(s).slice(0, limit);
      const contacts = withScopes(s, found);
      if (req.includeProposed && contacts.length < limit) {
        const q = req.query.trim().toLowerCase();
        for (const p of queue(s)) {
          if (p.kind !== "contact") continue;
          const c = p.record;
          if ([c.name, c.org, c.role, c.what, ...(c.emails ?? []), ...(c.phones ?? []),
            ...(c.handles ?? []).map(h => h.value), ...(c.tags ?? [])].some(v => v?.toLowerCase().includes(q)))
            contacts.push(recordOut(p).contact!);
          if (contacts.length === limit) break;
        }
      }
      return { contacts };
    },

    get(req) {
      const s = toLocalScopeSet(req.scopes);
      const c = store.get(s, req.id);
      const owner = c ? store.scopesOf(s, [c.id]).get(c.id) : undefined;
      const drafts = req.includeProposed ? queue(s) : [];
      if (!c || !owner) {
        const draft = drafts.find(p => p.kind === "contact" && p.record.id === req.id);
        return draft ? { contact: recordOut(draft).contact, interactions: [], links: [] } : { contact: null };
      }
      return {
        contact: contactOut(c, owner),
        interactions: [...store.listInteractions(s, c.id).map((i) => interactionOut(i, owner)),
          ...drafts.flatMap(p => p.kind === "interaction" && p.record.contactId === c.id ? [recordOut(p).interaction] : [])],
        links: [...store.links(s, c.id).map(linkOut),
          ...drafts.flatMap(p => p.kind === "link" && [p.record.fromContactId, p.record.toContactId].includes(c.id)
            ? [recordOut(p).link] : [])],
      };
    },

    connections(req) {
      const s = toLocalScopeSet(req.scopes);
      const hits = store.connections(s, req.id, req.depth);
      const links = new Map<string, Link>();
      for (const h of hits) for (const l of h.path) links.set(l.id, linkOut(l));
      return { contacts: withScopes(s, hits.map((h) => h.contact)), links: [...links.values()] };
    },

    candidates(req) {
      const s = toLocalScopeSet(req.scopes);
      let out = candidates(s);
      if (req.verdict) out = out.filter((c) => c.verdict === req.verdict);
      return { candidates: out.slice(0, req.limit ?? 500) };
    },

    followups(req) {
      const s = toLocalScopeSet(req.scopes);
      return { followups: followupsDue(s, req.dueBefore ?? new Date(now()).toISOString()) };
    },

    claimFollowups(req) {
      const s = toLocalScopeSet(req.scopes);
      return { followups: store.claimFollowups(s, new Date(now()).toISOString()) };
    },

    networking(req) {
      const readable = toLocalScopeSet(req.scopes).read;
      if (!req.scope) return networking(readable);
      const only = toLocalScope(req.scope);
      if (!readable.includes(only)) throw new BadRequest("scope is not readable");
      return networking([only]);
    },

    summary(req) {
      const s = toLocalScopeSet(req.scopes);
      const verdicts = { pending: 0, confirmed: 0, rejected: 0 };
      for (const p of candidates(s)) verdicts[p.verdict]++;
      const lastSync = req.scopes.read.map((scope) => {
        const st = store.getGoogleSyncState({ read: [toLocalScope(scope)] });
        const times = [st.lastPullAt, st.lastPushAt].filter((t): t is string => !!t).sort();
        return { scope, at: times.length ? times[times.length - 1]! : null };
      });
      return { verdicts, followupsDue: followupsDue(s, new Date(now()).toISOString()).length, lastSync };
    },

    upsert(req, raw) {
      const s = toLocalScopeSet(req.scopes);
      const input = req.contact;
      const rawContact = (raw.contact ?? {}) as Record<string, unknown>;
      const actor = writer(req, "contact");
      if (input.untrusted && req.untrusted) throw new BadRequest("send one untrusted block");
      const block = input.untrusted ?? req.untrusted;
      const values = contactText({ name: input.name, role: input.title, org: input.org, what: input.notes }, block, !!input.handles?.length);
      if (!values) throw new BadRequest("provide a name and supply each field only once");
      const guest = actor.source.kind === "guest"
        ? { name: values.name, org: values.org, title: values.role, summary: values.what, met: block?.met }
        : block;
      const card = {
        id: input.id ?? "",
        ...values,
        // A v1 host may materialize schema defaults for absent fields.
        emails: input.emails.length ? input.emails : undefined,
        phones: input.phones.length ? input.phones : undefined,
        handles: input.handles,
        met: input.met === null ? "" : input.met,
        angle: input.angle,
        nextStep: input.nextStep,
        // zod defaults `tags` to []; only a tags list the caller sent replaces the card's.
        tags: "tags" in rawContact ? input.tags : undefined,
      } as unknown as LocalContact;
      if (needsReview(req, s)) {
        const at = new Date(now()).toISOString();
        if (!card.name) {
          // Handle-only requests select an existing card. Do not replace
          // its other identities with the selector.
          const keys = identityKeys(card, "handle");
          const matches = store.list({ read: [s.write!] }).filter(c =>
            (!card.id || card.id === c.id) && overlaps(keys, identityKeys(c, "handle")));
          if (matches.length !== 1) throw new BadRequest("a handle must identify one existing card");
          card.id = matches[0]!.id;
          card.name = matches[0]!.name;
          card.handles = undefined;
        }
        // A selector may have copied a guest name from the accepted card.
        const previous = card.id ? store.get({ read: [s.write!] }, card.id) : undefined;
        card.fieldTrust = labelsFor(card, previous, guest, actor.caller);
        return submit(s, { scope: s.write!, writer: actor, history: [], state: "proposed",
          kind: "contact", updateId: card.id || undefined,
          record: { ...card, id: randomUUID(), createdAt: at, updatedAt: at, verdict: "none" } });
      }
      const { contact, created } = store.upsertDetailed(s, card, { preserveUnset: true, writer: actor, guest });
      return { contact: contactOut(contact, s.write!), created };
    },

    log(req) {
      const s = toLocalScopeSet(req.scopes);
      const i = req.interaction;
      if (!i.summary.trim()) throw new BadRequest("summary must not be blank");
      const interaction = {
        id: "",
        contactId: i.contactId,
        at: i.at,
        note: i.summary,
        channel: i.channel,
        followUpAt: i.followUpAt,
      };
      if (needsReview(req, s)) return submit(s, { ...proposed(s, req, "interaction"), kind: "interaction",
        record: { ...interaction, id: randomUUID() } });
      const stored = store.logInteraction(s, interaction, writer(req, "interaction"));
      return { interaction: interactionOut(stored, s.write!) };
    },

    link(req) {
      const s = toLocalScopeSet(req.scopes);
      const l = req.link;
      if (l.toOrg !== undefined && l.predicate !== "works_at") throw new BadRequest("toOrg is only valid for works_at");
      if (l.toOrg !== undefined && !l.toOrg.trim()) throw new BadRequest("toOrg must not be blank");
      if (l.to !== undefined && l.to === l.from) throw new BadRequest("a contact cannot link to itself");
      const edge = { fromContactId: l.from, toContactId: l.to, toOrg: l.toOrg, predicate: l.predicate };
      if (needsReview(req, s)) return submit(s, { ...proposed(s, req, "link"), kind: "link",
        record: { ...edge, id: randomUUID(), assertedIn: s.write!, createdAt: new Date(now()).toISOString() } });
      const link = store.link(s, edge, writer(req, "link"));
      return { link: linkOut(link) };
    },

    unlink(req) {
      if (needsReview(req, toLocalScopeSet(req.scopes))) throw new ScopeDenied("immediate write required");
      return { removed: store.unlink(toLocalScopeSet(req.scopes), req.linkId) };
    },

    delete(req) {
      if (needsReview(req, toLocalScopeSet(req.scopes))) throw new ScopeDenied("immediate write required");
      return { deleted: store.delete(toLocalScopeSet(req.scopes), req.id) };
    },
  };

  return ops;
}
