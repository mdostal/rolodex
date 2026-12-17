// Cardea <-> Rolodex sync hooks.
//
// In: Cardea receptionists file screened networking / vendor / partner
// contacts (with a proposed trust tier and a summary, no calendar burned).
// Out: trust-tier lookups, so Cardea knows whether an inbound caller is an
// insider, a client or an outsider before it offers a booking link.
//
// Trust rules, because a receptionist talks to strangers all day:
//   - Cardea can never mint `insider` or `active-client`. Proposals of
//     those are clamped to `warm-peer`; only the operator sets them.
//   - A tier already on the card (operator-set, or an earlier screening)
//     is kept. Cardea fills gaps; it does not overrule.
//   - `blocked-scam` always applies, from anyone: blocking is the safe side.
//   - Lookups match by exact email or phone only (names are spoofable) and,
//     when several cards match, answer with the most restrictive tier.

import { z } from "zod";
import type { ScopedStore } from "../lib/store.js";
import { TRUST_TIERS, type Contact, type TrustTier } from "../lib/types.js";
import { findByHandle } from "../memory/local-adapter.js";
import { tierOf } from "../memory/records.js";
import { BOOKING_POLICY, DEFAULT_TIER, mostRestrictive, type BookingTier, type CardeaVerdict } from "../memory/trust.js";

/** Tiers a Cardea screening may assign on its own. */
const CARDEA_ASSIGNABLE: ReadonlySet<TrustTier> = new Set(["warm-peer", "partner", "outsider", "blocked-scam"]);

const CARDEA_VERDICTS = ["APPROVE", "FAST_TRACK", "ROLODEX_ONLY", "CLARIFY", "HOLD_FOR_REVIEW", "DECLINE_OR_REDIRECT"] as const;
const DISPOSITIONS = ["qualified_buyer", "partner", "recruiter", "cold_pitch", "no_show"] as const;

/** What a Cardea receptionist files. Matches Cardea's vocabulary
 * (cardea/.pHive/CONTEXT.md: Verdict, Disposition). */
export const CardeaScreenedContactSchema = z
  .object({
    receptionistId: z.string().trim().min(1),
    screenedAt: z.string().datetime({ offset: true }),
    contact: z
      .object({
        name: z.string().trim().min(1),
        email: z.string().trim().email().optional(),
        phone: z.string().trim().min(7).optional(),
        org: z.string().trim().min(1).optional(),
        role: z.string().trim().min(1).optional(),
      })
      .strict(),
    category: z.enum(["networking", "vendor", "partner", "client", "recruiter", "scam", "other"]),
    proposedTier: z.enum(TRUST_TIERS),
    summary: z.string().trim().min(1),
    channel: z.enum(["call", "email", "dm", "meeting", "other"]).default("other"),
    cardeaVerdict: z.enum(CARDEA_VERDICTS).optional(),
    disposition: z.enum(DISPOSITIONS).optional(),
    /** Cardea files these without spending a calendar slot. */
    calendarBurned: z.boolean().default(false),
    followUpAt: z.string().datetime({ offset: true }).optional(),
  })
  .strict()
  .refine((r) => r.contact.email || r.contact.phone, {
    message: "a screened contact needs an email or a phone to be filed",
    path: ["contact"],
  });
export type CardeaScreenedContact = z.input<typeof CardeaScreenedContactSchema>;

export interface CardeaIngestResult {
  contactId: string;
  created: boolean;
  /** The tier on the card after the ingest. */
  trustTier: TrustTier;
  previousTier?: TrustTier;
  proposedTier: TrustTier;
  /** What happened to the proposal. */
  tierDecision: "applied" | "kept-existing" | "clamped" | "blocked";
  interactionId: string;
}

/** Files one Cardea screening into the bound scope. */
export function ingestFromCardea(store: ScopedStore, input: CardeaScreenedContact): CardeaIngestResult {
  const r = CardeaScreenedContactSchema.parse(input);
  const source = `cardea:${r.receptionistId}`;
  // preserveUnset: a screening fills in what it learned and never clears
  // what the card already has (verdict, notes, Google ids, ...).
  const { contact, created } = store.upsertDetailed({ ...r.contact } as Contact, { preserveUnset: true });
  const before = store.getMemory(contact.id);
  const previousTier = before?.trustTier;

  let decision: CardeaIngestResult["tierDecision"];
  let tier: TrustTier | undefined;
  if (r.proposedTier === "blocked-scam") {
    decision = "blocked";
    tier = "blocked-scam";
  } else if (previousTier) {
    decision = "kept-existing";
  } else if (CARDEA_ASSIGNABLE.has(r.proposedTier)) {
    decision = "applied";
    tier = r.proposedTier;
  } else {
    decision = "clamped";
    tier = "warm-peer";
  }
  store.updateMemory(contact.id, {
    addSources: [source],
    ...(tier && tier !== previousTier
      ? { trustTier: tier, trustTierSetBy: source, trustTierReason: `${r.category} screening: ${r.summary}`.slice(0, 500) }
      : {}),
  });

  const tags = [`cardea:${r.category}`, r.cardeaVerdict && `verdict:${r.cardeaVerdict}`, r.disposition && `disposition:${r.disposition}`]
    .filter(Boolean)
    .join(" ");
  const interaction = store.logInteraction({
    id: "",
    contactId: contact.id,
    at: r.screenedAt,
    channel: r.channel,
    note: `[${source}] ${r.summary} (${tags}${r.calendarBurned ? ", calendar slot used" : ", no calendar slot used"})`,
    followUpAt: r.followUpAt,
  });

  return {
    contactId: contact.id,
    created,
    trustTier: tierOf(store.getMemory(contact.id)),
    ...(previousTier ? { previousTier } : {}),
    proposedTier: r.proposedTier,
    tierDecision: decision,
    interactionId: interaction.id,
  };
}

export interface TrustTierLookup {
  /** The tier to act on. `outsider` when nobody matched. */
  trustTier: TrustTier;
  /** Whether any card matched the handle. */
  known: boolean;
  bookingTier: BookingTier;
  suggestedVerdict: CardeaVerdict;
  /** The matched card, when exactly one matched. Internal to Cardea: never
   * pass it (or `known`) into a guest-facing template. */
  contactId?: string;
}

/** Trust tier for an inbound email and/or phone number. */
export function lookupTrustTier(store: ScopedStore, handle: { email?: string; phone?: string }): TrustTierLookup {
  if (!handle.email?.trim() && !handle.phone?.trim()) throw new Error("lookupTrustTier needs an email or a phone");
  const matches = findByHandle(store, handle);
  const memories = store.memories(matches.map((c) => c.id));
  const tier = matches.length ? mostRestrictive(matches.map((c) => tierOf(memories.get(c.id)))) : DEFAULT_TIER;
  const policy = BOOKING_POLICY[tier];
  return {
    trustTier: tier,
    known: matches.length > 0,
    bookingTier: policy.bookingTier,
    suggestedVerdict: policy.suggestedVerdict,
    ...(matches.length === 1 ? { contactId: matches[0]!.id } : {}),
  };
}
