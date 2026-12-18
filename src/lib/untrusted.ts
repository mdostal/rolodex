import { z } from "zod";
import type { Contact } from "./types.js";

const text = z.string().refine(value => value.trim().length > 0);
export const GuestInput = z.object({
  name: text.optional(), org: text.optional(), title: text.optional(), summary: text.optional(),
  met: z.object({ where: text }).strict().optional(),
}).strict();
export type GuestFields = z.infer<typeof GuestInput>;

const leaf = z.object({ value: z.string(), trust: z.literal("untrusted"), writer: text });
export const GuestOutput = z.object({
  name: leaf.optional(), org: leaf.optional(), title: leaf.optional(), summary: leaf.optional(),
  met: z.object({ where: leaf }).optional(),
});

const fields = ["name", "org", "role", "what", "guestWhere"] as const;
type Field = typeof fields[number];
export type Labels = Partial<Record<Field, { trust: "untrusted"; writer: string }>>;

function guestValues(input?: GuestFields) {
  return { name: input?.name, org: input?.org, role: input?.title, what: input?.summary, guestWhere: input?.met?.where };
}

// Resolve labels against the actual dedup target inside the write transaction.
// A round trip through an edit form must never promote unchanged guest text.
export function labelsFor(card: Contact, previous: Contact | undefined, guest: GuestFields | undefined, writer: string, reviewed?: Labels) {
  const labels: Labels = {};
  const supplied = guestValues(guest);
  for (const key of fields) {
    const value = card[key];
    if (value == null) continue;
    if (reviewed?.[key]) {
      labels[key] = reviewed[key];
    } else if (supplied[key] !== undefined) {
      labels[key] = { trust: "untrusted", writer };
    } else if (previous?.fieldTrust?.[key]) {
      // Plain updates are not a declassification mechanism. Form controls
      // trim whitespace and normalize line breaks even without user edits.
      labels[key] = previous[key]?.trim() === value.trim()
        ? previous.fieldTrust[key]
        : { trust: "untrusted", writer };
    }
  }
  return Object.keys(labels).length ? labels : undefined;
}

export function publicContact(card: Contact) {
  const { fieldTrust, name, org, role, what, guestWhere, ...rest } = card;
  if (!fieldTrust) return card;
  function labelled(key: Field) {
    const label = fieldTrust?.[key];
    return label ? { value: card[key]!, ...label } : undefined;
  }
  return {
    ...rest,
    ...(!fieldTrust.name && { name }),
    ...(!fieldTrust.org && { org }),
    ...(!fieldTrust.role && { role }),
    ...(!fieldTrust.what && { what }),
    untrusted: {
      name: labelled("name"), org: labelled("org"), title: labelled("role"), summary: labelled("what"),
      met: fieldTrust.guestWhere ? { where: labelled("guestWhere")! } : undefined,
    },
  };
}

// Translate the public names once, before any dedup or persistence.
export function contactText(plain: Partial<Contact>, guest?: GuestFields, allowHandleOnly = false) {
  if (plain.guestWhere !== undefined) return undefined;
  const values = guestValues(guest);
  for (const key of fields) {
    if (values[key] !== undefined && plain[key] !== undefined) return undefined;
    values[key] ??= plain[key];
  }
  if (allowHandleOnly && values.name === undefined) return values;
  if (typeof values.name !== "string" || !values.name.trim()) return undefined;
  return { ...values, name: values.name };
}

// Deletion receipts and Google push failures echo only the display name.
export function publicName(card: Contact) {
  const label = card.fieldTrust?.name;
  return label ? { untrusted: { name: { value: card.name, ...label } } } : { name: card.name };
}
