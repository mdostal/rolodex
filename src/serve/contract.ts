import { GuestInput, GuestOutput } from "../lib/untrusted.js";
import { EventSchema, EventInputSchema } from "../lib/events.js";
export { EventSchema, EventInputSchema };
import { IntroInputSchema, IntroSchema, IntroStatusSchema, IntroWhereSchema } from "../lib/intros.js";
export { IntroInputSchema, IntroSchema };
import { HandleSchema } from "../lib/handle.js";
import { SourceSchema } from "../lib/provenance.js";
import { z } from "zod";

/**
 * The host's L2 contacts-slot contract, COPIED (not imported) from
 * mdostal/pantheon-v2 `contracts/l2/slots/contacts.ts` at commit
 * c6fe61da141a5706d45d811a75c98817810acff0 (PANT-1413, cm-01). rolodex never
 * imports host code; `rolodex serve` (cm-04) speaks this contract over
 * signed HTTP, one `POST /v1/<operation>` route per operation.
 *
 * PANT-2855 aligns contact identities with contacts-slot/1.1.
 * Rolodex's 1.2 adds events (PANT-2859).
 * PANT-2860 (1.3) adds intros and drops the `introduced` link predicate.
 * PANT-2861 (1.3) widens a follow-up to any due item (interaction or event
 * attendee) and adds `claimFollowups`, which the host polls to emit
 * contacts:followup-due once per item.
 * PANT-2863 (1.5; 1.4 is claimed by PANT-2862) adds organisations.
 * When the host contract changes, re-copy it and bump {@link CONTRACT_SCHEMA}. Only the
 * `ContactsSlot` type (the host's in-process interface) is left out.
 */

/** What `GET /v1/health` reports as `schema`: the contract this server speaks. */
export const CONTRACT_SCHEMA = "contacts-slot/1.5";

export const CONTACTS_SLOT = "contacts";

const Id = z.string().min(1);
const Timestamp = z.string().datetime({ offset: true });

export const SCOPE_KINDS = ["client", "user"] as const;
export const ScopeKindSchema = z.enum(SCOPE_KINDS);

export const ScopeSchema = z.object({ kind: ScopeKindSchema, id: Id });
export type Scope = z.infer<typeof ScopeSchema>;

/** `kind:id` -> Scope. The id is everything after the first colon. Throws on a malformed scope. */
export function parseScope(value: string): Scope {
  const colon = value.indexOf(":");
  if (colon < 0) throw new Error(`scope "${value}" is not kind:id`);
  return ScopeSchema.parse({ kind: value.slice(0, colon), id: value.slice(colon + 1) });
}

export function formatScope(scope: Scope): string {
  return `${scope.kind}:${scope.id}`;
}

/** A scope in its written form, `kind:id`, parsed to a {@link Scope}. */
export const ScopeStringSchema = z.string().transform((value, ctx): Scope => {
  try {
    return parseScope(value);
  } catch (error) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: (error as Error).message });
    return z.NEVER;
  }
});

export const ScopeSetSchema = z.object({
  /** The scopes a call may read. At least one. */
  read: z.array(ScopeSchema).min(1),
  /** The one scope a write lands in. Required by every write operation. */
  write: ScopeSchema.optional(),
});
export type ScopeSet = z.infer<typeof ScopeSetSchema>;

const WriteScopeSetSchema = ScopeSetSchema.refine((scopes) => scopes.write !== undefined, {
  message: "a write operation needs a write scope",
  path: ["write"],
});

const caller = z.string().trim().min(1);
const ReviewState = z.enum(["proposed", "accepted", "merged", "rejected"]);
const provenance = {
  reviewState: ReviewState.optional(),
  source: SourceSchema.optional(),
  createdBy: caller.optional(),
  updatedBy: caller.optional(),
};
const writers = { reviewState: true, createdBy: true, updatedBy: true } as const;

const ContactBase = z.object({
  ...provenance,
  id: Id,
  name: z.string().min(1).optional(),
  untrusted: GuestOutput.optional(),
  emails: z.array(z.string().email()).default([]),
  handles: z.array(HandleSchema).optional(),
  phones: z.array(z.string().min(1)).default([]),
  org: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  met: Id.optional(),
  metAt: EventSchema.optional(),
  angle: z.string().optional(),
  nextStep: z.string().optional(),
  notes: z.string().optional(),
  tags: z.array(z.string().min(1)).default([]),
  /** The scope the contact was written into. */
  scope: ScopeSchema,
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export const ContactSchema = ContactBase.refine(
  c => (c.name !== undefined) !== (c.untrusted?.name !== undefined),
  { message: "expected exactly one plain or labelled name" },
);
export type Contact = z.infer<typeof ContactSchema>;

/** A handle alone can identify an existing card. Creation always needs a name. */
export const ContactInputSchema = ContactBase.omit({ ...writers, metAt: true, id: true, scope: true, createdAt: true, updatedAt: true }).extend({
  id: Id.optional(),
  met: Id.nullable().optional(),
  untrusted: GuestInput.optional(),
});
export type ContactInput = z.infer<typeof ContactInputSchema>;

export const InteractionSchema = z.object({
  ...provenance,
  id: Id,
  contactId: Id,
  at: Timestamp,
  /** Free-form: `email`, `call`, `meeting`, ... */
  channel: z.string().min(1),
  summary: z.string().min(1),
  scope: ScopeSchema,
  /** When set, the interaction shows in followups once due. */
  followUpAt: Timestamp.optional(),
});
export type Interaction = z.infer<typeof InteractionSchema>;

export const InteractionInputSchema = InteractionSchema.omit({ ...writers, id: true, scope: true });
export type InteractionInput = z.infer<typeof InteractionInputSchema>;

export const LINK_PREDICATES = ["same_as", "knows", "works_at", "reports_to", "colleague"] as const;
export const LinkPredicateSchema = z.enum(LINK_PREDICATES);
export type LinkPredicate = z.infer<typeof LinkPredicateSchema>;

const LinkBaseSchema = z.object({
  ...provenance,
  id: Id,
  /** A contact id. */
  from: Id,
  predicate: LinkPredicateSchema,
  /** A contact id; set for contact-to-contact links. */
  to: Id.optional(),
  /** The organisation's normalized name; on a request, a name to find or create. */
  toOrg: z.string().min(1).optional(),
  /** An organisation id in the asserting scope (1.5). Set on every org link a response carries. */
  toOrgId: Id.optional(),
  /** The scope the link holds in. */
  assertedIn: ScopeSchema,
  createdAt: Timestamp,
});

type Target = { to?: string; toOrg?: string; toOrgId?: string };

function oneTarget(link: Target, ctx: z.RefinementCtx): void {
  const org = link.toOrg !== undefined || link.toOrgId !== undefined;
  if ((link.to === undefined) === !org) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["to"], message: "a link names a contact or an organisation" });
  }
}

export const LinkSchema = LinkBaseSchema.superRefine(oneTarget);
export type Link = z.infer<typeof LinkSchema>;

/** What a caller sends to link; `assertedIn` is the call's write scope.
 * Exactly one of `to`, `toOrg` and `toOrgId`. */
export const LinkInputSchema = LinkBaseSchema.omit({ ...writers, id: true, assertedIn: true, createdAt: true })
  .superRefine((link: Target, ctx) => {
    if ([link.to, link.toOrg, link.toOrgId].filter((t) => t !== undefined).length !== 1) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["to"], message: "a link names exactly one of to, toOrg and toOrgId" });
    }
  });
export type LinkInput = z.infer<typeof LinkInputSchema>;

/** An organisation (1.5): a record in one scope. Contacts join it through
 * `works_at` links asserted in that scope; a contact's `org` string resolves
 * to one, deduplicated by domain and then by name. */
export const OrganisationSchema = z.object({
  ...provenance,
  id: Id,
  name: z.string().min(1),
  /** A bare host name, e.g. `acme.com`; unique within the scope. */
  domain: z.string().min(1).optional(),
  handles: z.array(HandleSchema).default([]),
  scope: ScopeSchema,
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Organisation = z.infer<typeof OrganisationSchema>;

/** What a caller sends to upsert an organisation. With `id` it edits that
 * record; without, it finds the matching one (domain, then name) or creates it. */
export const OrganisationInputSchema = z.object({
  id: Id.optional(),
  name: z.string().trim().min(1),
  domain: z.string().trim().min(1).optional(),
  handles: z.array(HandleSchema).optional(),
  source: SourceSchema.optional(),
});
export type OrganisationInput = z.infer<typeof OrganisationInputSchema>;

export const VERDICTS = ["pending", "confirmed", "rejected"] as const;
export const VerdictSchema = z.enum(VERDICTS);
export type Verdict = z.infer<typeof VerdictSchema>;

/** Two contacts that may be the same person; confirming one is a same_as link. */
export const CandidateSchema = z.object({
  id: Id,
  a: Id,
  b: Id,
  score: z.number().min(0).max(1),
  reason: z.string().min(1),
  verdict: VerdictSchema,
});
export type Candidate = z.infer<typeof CandidateSchema>;

export const FollowupSchema = z.object({
  /** Stable item id: `interaction:<id>` or `event:<eventId>:<contactId>`. */
  id: Id,
  kind: z.enum(["interaction", "event"]),
  contactId: Id,
  /** Set for an interaction's follow-up, as in contacts-slot/1.2. */
  interactionId: Id.optional(),
  eventId: Id.optional(),
  dueAt: Timestamp,
  summary: z.string().optional(),
  /** When the host claimed (notified) the item; unset until then. */
  notifiedAt: Timestamp.optional(),
});
export type Followup = z.infer<typeof FollowupSchema>;

const Count = z.number().int().nonnegative();

/** An intro waiting for review: the fields the caller sent. A note from an
 * external caller is only shown labelled. */
export const IntroDraftSchema = IntroInputSchema.omit({ source: true, note: true }).extend({
  ...provenance,
  id: Id,
  note: z.string().nullable().optional(),
  untrusted: IntroSchema.shape.untrusted,
});
const IntroOutSchema = z.union([IntroSchema.extend({ reviewState: ReviewState }), IntroDraftSchema]);

const read = { scopes: ScopeSetSchema };
const ReviewItem = z.object({
  state: ReviewState,
  id: Id,
  contact: ContactSchema.optional(),
  updateId: Id.optional(),
  publishedId: Id.optional(),
  interaction: InteractionSchema.optional(),
  link: LinkSchema.optional(),
  intro: IntroDraftSchema.optional(),
  history: z.array(z.object({ action: Id, by: Id, at: Timestamp, target: Id.optional() })),
});
const write = { scopes: WriteScopeSetSchema, caller: caller.optional(), source: SourceSchema.optional() };

export const CONTACTS_OPERATIONS = {
  upsertEvent: {
    request: z.object({ ...write, event: EventInputSchema }),
    response: z.object({ event: EventSchema }),
  },
  listEvents: {
    request: z.object(read),
    response: z.object({ events: z.array(EventSchema) }),
  },
  listOrganisations: {
    request: z.object({ ...read, query: z.string().optional() }),
    response: z.object({ organisations: z.array(OrganisationSchema) }),
  },
  getOrganisation: {
    request: z.object({ ...read, id: Id }),
    response: z.union([
      z.object({ organisation: OrganisationSchema, members: z.array(ContactSchema) }),
      z.object({ organisation: z.null() }).strict(),
    ]),
  },
  upsertOrganisation: {
    request: z.object({ ...write, organisation: OrganisationInputSchema }),
    response: z.object({ organisation: OrganisationSchema, created: z.boolean() }),
  },
  /** Creates or updates an intro. From an unapproved caller it becomes a proposal. */
  upsertIntro: {
    request: z.object({ ...write, intro: IntroInputSchema }),
    response: z.object({ intro: IntroOutSchema }),
  },
  /** Readable intros, newest first; with `contactId`, those the contact is a party to. */
  listIntros: {
    request: z.object({ ...read, contactId: Id.optional() }),
    response: z.object({ intros: z.array(IntroSchema.extend({ reviewState: ReviewState })) }),
  },
  reviews: {
    request: z.object({ scopes: ScopeSetSchema, state: ReviewState.default("proposed"), caller: caller.optional() }),
    response: z.object({ items: z.array(ReviewItem) }),
  },
  review: {
    request: z.object({
      scopes: WriteScopeSetSchema, caller, id: Id,
      action: z.enum(["accept", "merge", "reject", "edit"]),
      target: Id.optional(),
      contact: ContactBase.pick({ name: true, emails: true, phones: true, handles: true, tags: true, notes: true, org: true, title: true }).partial().strict().optional(),
      interaction: InteractionInputSchema.omit({ contactId: true, source: true }).partial().strict().optional(),
      link: z.object({ predicate: LinkPredicateSchema }).strict().optional(),
      intro: z.object({
        status: IntroStatusSchema, outcome: z.string().nullable(), note: z.string().nullable(),
        where: IntroWhereSchema.nullable(), at: Timestamp,
      }).partial().strict().optional(),
    }).strict(),
    response: z.object({ item: ReviewItem }),
  },
  search: {
    request: z.object({ ...read, includeProposed: z.boolean().optional(), query: z.string(), limit: z.number().int().positive().max(500).optional() }),
    response: z.object({ contacts: z.array(ContactSchema) }),
  },
  get: {
    request: z.object({ ...read, includeProposed: z.boolean().optional(), id: Id }),
    response: z.union([
      z.object({ contact: ContactSchema, interactions: z.array(InteractionSchema), links: z.array(LinkSchema) }),
      z.object({ contact: z.null() }).strict(),
    ]),
  },
  connections: {
    request: z.object({ ...read, id: Id, depth: z.number().int().min(1).max(2).default(1) }),
    response: z.object({ contacts: z.array(ContactSchema), links: z.array(LinkSchema) }),
  },
  candidates: {
    request: z.object({ ...read, verdict: VerdictSchema.optional(), limit: z.number().int().positive().max(500).optional() }),
    response: z.object({ candidates: z.array(CandidateSchema) }),
  },
  followups: {
    request: z.object({ ...read, dueBefore: Timestamp.optional() }),
    response: z.object({ followups: z.array(FollowupSchema) }),
  },
  /** The due items not yet notified, each marked notified so it is returned once.
   * The host emits one contacts:followup-due per returned item. */
  claimFollowups: {
    request: z.object(read),
    response: z.object({ followups: z.array(FollowupSchema) }),
  },
  summary: {
    request: z.object(read),
    response: z.object({
      verdicts: z.object({ pending: Count, confirmed: Count, rejected: Count }),
      followupsDue: Count,
      /** One entry per read scope; `at` null when the scope has never synced. */
      lastSync: z.array(z.object({ scope: ScopeSchema, at: Timestamp.nullable() })),
    }),
  },
  upsert: {
    request: z.object({ ...write, contact: ContactInputSchema, untrusted: GuestInput.optional() })
      .refine(({ contact, untrusted }) => !!(contact.name || contact.untrusted?.name || untrusted?.name || contact.handles?.length),
        { message: "name or handle required" }),
    response: z.object({ contact: ContactSchema, created: z.boolean() }),
  },
  log: {
    request: z.object({ ...write, interaction: InteractionInputSchema }),
    response: z.object({ interaction: InteractionSchema }),
  },
  link: {
    request: z.object({ ...write, link: LinkInputSchema }),
    response: z.object({ link: LinkSchema }),
  },
  unlink: {
    request: z.object({ ...write, linkId: Id }),
    response: z.object({ removed: z.boolean() }),
  },
  delete: {
    request: z.object({ ...write, id: Id }),
    response: z.object({ deleted: z.boolean() }),
  },
} as const;

export type ContactsOperation = keyof typeof CONTACTS_OPERATIONS;
export type ContactsRequest<Op extends ContactsOperation> = z.input<(typeof CONTACTS_OPERATIONS)[Op]["request"]>;
export type ContactsResponse<Op extends ContactsOperation> = z.infer<(typeof CONTACTS_OPERATIONS)[Op]["response"]>;
