// Trust tiers and what they mean for Cardea's booking links.
//
// Cardea enforces three booking-link tiers plus a hard block. Rolodex owns
// the tier itself (relationship-history layer); this table is the single
// place the tier becomes a booking decision, so Cardea and Rolodex can never
// disagree about what `warm-peer` allows.

import { TRUST_TIERS, type TrustTier } from "../lib/types.js";

/** Cardea's booking-link tiers: 1 = instant link, 2 = screened link,
 * 3 = screen before any link, `deny` = no link, polite redirect. */
export type BookingTier = 1 | 2 | 3 | "deny";

/** The Cardea verdict a tier suggests (Cardea's own vocabulary, see
 * cardea/.pHive/CONTEXT.md "Verdict"). Cardea still decides. */
export type CardeaVerdict = "FAST_TRACK" | "APPROVE" | "CLARIFY" | "DECLINE_OR_REDIRECT";

export interface BookingPolicy {
  bookingTier: BookingTier;
  suggestedVerdict: CardeaVerdict;
}

export const BOOKING_POLICY: Readonly<Record<TrustTier, BookingPolicy>> = Object.freeze({
  insider: { bookingTier: 1, suggestedVerdict: "FAST_TRACK" },
  "active-client": { bookingTier: 1, suggestedVerdict: "FAST_TRACK" },
  "warm-peer": { bookingTier: 2, suggestedVerdict: "APPROVE" },
  partner: { bookingTier: 2, suggestedVerdict: "APPROVE" },
  outsider: { bookingTier: 3, suggestedVerdict: "CLARIFY" },
  "blocked-scam": { bookingTier: "deny", suggestedVerdict: "DECLINE_OR_REDIRECT" },
});

/** Tiers that count as an existing warm relationship: never cold-pitch them. */
export const WARM_TIERS: ReadonlySet<TrustTier> = new Set(["insider", "active-client", "warm-peer", "partner"]);

/** A card with no tier recorded is an outsider. */
export const DEFAULT_TIER: TrustTier = "outsider";

/** 0 = most trusted. Used to pick the most restrictive of several matches. */
export function tierRank(tier: TrustTier): number {
  return TRUST_TIERS.indexOf(tier);
}

/** The most restrictive tier of several (blocked-scam beats everything).
 * No tiers at all means no relationship: DEFAULT_TIER, never `insider`. */
export function mostRestrictive(tiers: readonly TrustTier[]): TrustTier {
  if (tiers.length === 0) return DEFAULT_TIER;
  return tiers.reduce((worst, t) => (tierRank(t) > tierRank(worst) ? t : worst));
}

export function isTrustTier(value: unknown): value is TrustTier {
  return typeof value === "string" && (TRUST_TIERS as readonly string[]).includes(value);
}
