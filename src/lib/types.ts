// Core domain types for the rolodex. One place; everything imports from here.

import type { Scope } from "./scope.js";

/** How you rate a contact's partnering/relationship potential. */
export type Verdict = "strong" | "watch" | "referral-only" | "pass" | "none";

/** A person in the rolodex. */
export interface Contact {
  id: string;                 // stable id (uuid or google resourceName)
  name: string;
  org?: string;
  role?: string;
  email?: string;
  phone?: string;
  /** how + when you met them */
  met?: string;
  /** what they do / capability */
  what?: string;
  /** the specific partnership/relationship angle */
  angle?: string;
  verdict: Verdict;
  /** the ONE next step, so nobody good goes cold */
  nextStep?: string;
  tags?: string[];
  /** external source id, e.g. Google People `resourceName`, for sync/dedup */
  googleResourceName?: string;
  /** The People API's per-person `metadata.sources[].etag` from the last
   * pull() of this contact — required by push()'s updateContact call for
   * Google's own optimistic-concurrency check (a stale etag is rejected
   * with 400 failedPrecondition, the real conflict-detection mechanism;
   * see the google-two-way-sync epic's design discussion). Unset for
   * local-only contacts that have never been pulled from/pushed to Google. */
  googleEtag?: string;
  createdAt: string;          // ISO
  updatedAt: string;          // ISO
}

/** A logged touch: call, email, note. */
export interface Interaction {
  id: string;
  contactId: string;
  at: string;                 // ISO date of the interaction
  note: string;
  // The standalone surfaces use the five named channels; the service mode
  // (cm-04) stores the contacts contract's free-form channel string as-is.
  channel?: "call" | "email" | "dm" | "meeting" | "other" | (string & {});
  followUpAt?: string;        // ISO; open follow-up until a later interaction (cm-04)
  /** How the touch went (relationship-history layer). */
  sentiment?: Sentiment;
  /** A favor that changed hands in this touch, and which way. */
  favor?: FavorDirection;
}

/** How an interaction went. */
export type Sentiment = "positive" | "neutral" | "negative";

/** Which way a favor went: `given` by the operator, `received` from the contact. */
export type FavorDirection = "given" | "received";

/** What the MCP layer returns for a search hit. */
export interface SearchResult {
  contact: Contact;
  snippet?: string;           // matched text
  score?: number;
}

/** Link predicates (contacts-memory cm-03). `same_as`, `knows` and
 * `colleague` are symmetric; the rest read "from <predicate> to". */
export type LinkPredicate = "same_as" | "knows" | "introduced" | "works_at" | "reports_to" | "colleague";

/** A connection between two cards (or a card and an org), possibly across
 * scopes. Visible only when the caller can read `assertedIn` AND both
 * endpoint cards' scopes; otherwise the Store omits it entirely. */
export interface Link {
  id: string;
  fromContactId: string;
  /** Set for card-to-card links; exactly one of toContactId/toOrg is set. */
  toContactId?: string;
  /** Normalized org name (see normalizeOrg); only for `works_at`. */
  toOrg?: string;
  predicate: LinkPredicate;
  note?: string;
  /** The scope this link was asserted in (`kind:id`). */
  assertedIn: Scope;
  createdAt: string;          // ISO
  createdBy?: string;
}

/** One card reached by Store.connections(): its hop count from the start
 * card and the visible links walked to reach it (path.length === depth). */
export interface ConnectionHit {
  contact: Contact;
  depth: number;
  path: Link[];
}

/** A possible same_as match from Store.candidates(), with why it matched. */
export interface LinkCandidate {
  contact: Contact;
  reasons: Array<"email" | "phone" | "name+org">;
}

/** A possible same_as pair among the readable cards (Store.allCandidates).
 * `a.id < b.id`; `linked` when a visible same_as link already joins them. */
export interface CandidatePair {
  a: Contact;
  b: Contact;
  reasons: LinkCandidate["reasons"];
  linked: boolean;
}

/**
 * How far a contact is trusted (relationship-history layer). Ordered from
 * most to least trusted; `blocked-scam` is a hard block. Cardea maps these
 * to its booking-link tiers (see src/memory/trust.ts). A card with no tier
 * set is treated as `outsider` everywhere a tier is needed.
 */
export const TRUST_TIERS = ["insider", "active-client", "warm-peer", "partner", "outsider", "blocked-scam"] as const;
export type TrustTier = (typeof TRUST_TIERS)[number];

/**
 * Relationship memory kept beside a card, in its own table, so the
 * replace-semantics writers of the card itself (Google pull, the shell's
 * edit form, rolodex_upsert) can never wipe it. Belongs to the card's scope.
 */
export interface ContactMemory {
  contactId: string;
  trustTier?: TrustTier;
  /** Who set the tier: `operator`, `cardea:<receptionist>`, ... */
  trustTierSetBy?: string;
  trustTierAt?: string;       // ISO
  trustTierReason?: string;
  /** Conflict/overlap markers for warm-intro routing, e.g. `overlap:ey`,
   * `conflict:cts-adjacent-pillar`. Any flag makes the card overlap-sensitive. */
  overlapFlags: string[];
  /** Provenance of the card's facts, oldest first: `manual`, `google`,
   * `cardea:<receptionist>`, `gigradar:dealframe`, ... Append-only. */
  sources: string[];
  /** ISO; unset when nothing has been recorded for the card yet. */
  updatedAt?: string;
}

export const REFERRAL_STATUSES = ["proposed", "active", "paused", "ended"] as const;
export type ReferralStatus = (typeof REFERRAL_STATUSES)[number];

/** A finder's-fee / referral arrangement with a partner card
 * (referral-agreements layer). Fees are percentages, e.g. 10–20. */
export interface ReferralAgreement {
  id: string;
  /** The partner card the agreement is with. */
  contactId: string;
  feePctMin?: number;
  feePctMax?: number;
  exclusive: boolean;
  specialties: string[];
  terms?: string;
  status: ReferralStatus;
  createdAt: string;          // ISO
  updatedAt: string;          // ISO
}

export const INTRO_OUTCOMES = ["pending", "meeting", "won", "lost", "declined"] as const;
export type IntroOutcome = (typeof INTRO_OUTCOMES)[number];

/** One intro made under a referral agreement and how it turned out. */
export interface ReferralIntro {
  id: string;
  agreementId: string;
  /** The card that was introduced, when it is in the rolodex. */
  introducedContactId?: string;
  outcome: IntroOutcome;
  /** Fee owed or paid on this intro, in the agreement's currency units. */
  feeAmount?: number;
  note?: string;
  at: string;                 // ISO
}
