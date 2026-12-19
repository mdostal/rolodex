import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { normalizeOrg } from "./dedupe.js";
import { HandleSchema, type Handle } from "./handle.js";
import { generatedSource, migrateProvenance, SourceSchema, withSource, type Provenance, type Writer } from "./provenance.js";
import { NotFound, scopeClause, type ParsedScope, type Scope } from "./scope.js";

// Organisations (PANT-2863). An organisation is a record in one scope, like a
// card, and people are tied to it by `works_at` links asserted in that same
// scope. A contact's free-text `org` stays on the card exactly as typed; the
// store resolves it to an organisation and keeps one `works_at` link for it.
//
// Dedup inside a scope: domain first, then normalized name. A name match only
// counts when the domains do not disagree, so "Acme" at acme.com and "Acme"
// at acme.co.uk stay two organisations.

/** Mail providers whose domain says nothing about where someone works. */
const FREE_MAIL = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "ymail.com", "hotmail.com", "outlook.com", "live.com",
  "msn.com", "icloud.com", "me.com", "mac.com", "aol.com", "proton.me", "protonmail.com", "pm.me",
  "gmx.com", "gmx.net", "gmx.de", "web.de", "yandex.com", "yandex.ru", "mail.com", "fastmail.com",
  "hey.com", "zoho.com", "qq.com", "163.com", "seznam.cz", "email.cz", "centrum.cz",
  // ISP mailboxes: shared by everyone on the provider, not an employer.
  "comcast.net", "verizon.net", "att.net", "sbcglobal.net", "bellsouth.net", "cox.net", "charter.net",
  "earthlink.net", "optonline.net", "frontier.com", "windstream.net", "rocketmail.com", "btinternet.com",
  "sky.com", "virginmedia.com", "talktalk.net", "orange.fr", "free.fr", "wanadoo.fr", "sfr.fr", "laposte.net",
  "t-online.de", "freenet.de", "libero.it", "tiscali.it", "telenet.be", "skynet.be", "shaw.ca", "rogers.com",
  "sympatico.ca", "bigpond.com", "optusnet.com.au", "xtra.co.nz", "volny.cz", "tiscali.cz", "atlas.cz",
]);

/** Link source kind for the `works_at` link the store keeps for a card's org. */
export const CONTACT_ORG_SOURCE = "contact-org";

export class OrganisationConflict extends Error {}

export interface Organisation extends Provenance {
  id: string;
  name: string;
  domain?: string;
  handles: Handle[];
  scope: Scope;
  createdAt: string;
  updatedAt: string;
}

export const OrganisationInputSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().trim().min(1),
  domain: z.string().trim().min(1).optional(),
  handles: z.array(HandleSchema).optional(),
  source: SourceSchema.optional(),
});
export type OrganisationInput = z.input<typeof OrganisationInputSchema>;

/** `https://www.Acme.com/about` -> `acme.com`; undefined when it is not a host name. */
export function normalizeDomain(value: string | null | undefined): string | undefined {
  const raw = value?.trim().toLowerCase();
  if (!raw) return undefined;
  const address = /^[a-z][a-z0-9+.-]*:\/\//.test(raw) ? raw : `https://${raw.replace(/^.*@/, "")}`;
  if (!URL.canParse(address)) return undefined;
  const host = new URL(address).hostname.replace(/^www\./, "").replace(/\.$/, "");
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? host : undefined;
}

/** The first work domain among `emails`, skipping free mail providers. */
export function emailDomain(emails: readonly string[] | undefined): string | undefined {
  for (const email of emails ?? []) {
    const at = email.lastIndexOf("@");
    const domain = at < 0 ? undefined : normalizeDomain(email.slice(at + 1));
    if (domain && !FREE_MAIL.has(domain)) return domain;
  }
  return undefined;
}

interface OrganisationRow {
  id: string; scopeKind: string; scopeId: string; name: string; nameKey: string; domain: string | null;
  handles: string; createdAt: string; updatedAt: string; source: string | null; createdBy: string | null; updatedBy: string | null;
}

function rowToOrganisation(r: OrganisationRow): Organisation {
  return {
    id: r.id,
    name: r.name,
    ...(r.domain ? { domain: r.domain } : {}),
    handles: JSON.parse(r.handles),
    scope: `${r.scopeKind}:${r.scopeId}` as Scope,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    source: r.source ? JSON.parse(r.source) : undefined,
    createdBy: r.createdBy ?? undefined,
    updatedBy: r.updatedBy ?? undefined,
  };
}

function mergeHandles(a: Handle[], b: Handle[] = []): Handle[] {
  const seen = new Set(a.map(h => `${h.kind}:${h.value}`));
  return [...a, ...b.filter(h => !seen.has(`${h.kind}:${h.value}`) && seen.add(`${h.kind}:${h.value}`))];
}

/** Creates the table, adds `links.toOrgId`, and on first run turns every
 * existing org string and `toOrg` link into organisation records. Runs after
 * migrateProvenance, since the backfill writes links' provenance columns. */
export function migrateOrganisations(db: DatabaseSync) {
  const linkCols = db.prepare("PRAGMA table_info(links)").all() as { name: string }[];
  if (!linkCols.some(c => c.name === "toOrgId")) db.exec("ALTER TABLE links ADD COLUMN toOrgId TEXT");
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='organisations'").get()) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
      CREATE TABLE organisations (
        id TEXT PRIMARY KEY, scopeKind TEXT NOT NULL, scopeId TEXT NOT NULL,
        name TEXT NOT NULL, nameKey TEXT NOT NULL, domain TEXT, handles TEXT NOT NULL DEFAULT '[]',
        createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, source TEXT, createdBy TEXT, updatedBy TEXT
      );
      CREATE INDEX organisations_name ON organisations(scopeKind, scopeId, nameKey);
      CREATE UNIQUE INDEX organisations_domain ON organisations(scopeKind, scopeId, domain) WHERE domain IS NOT NULL;
      CREATE INDEX links_to_org ON links(toOrgId);
    `);
    migrateProvenance(db);
    const writer: Writer = { caller: "migration", source: generatedSource("organisation-migration") };
    // Guest-labelled org text (PANT-2857) stays on the card only, as in saveContact.
    const cards = db.prepare(`SELECT id, org, emails, scopeKind, scopeId FROM contacts WHERE org IS NOT NULL AND TRIM(org) <> ''
      AND json_extract(coalesce(fieldTrust, '{}'), '$.org') IS NULL ORDER BY rowid`).all();
    // Links first, so a card whose org already has a link gets no second one.
    // A link only carries the normalized name; a card in the same scope with
    // that org supplies the name as typed.
    const typed = new Map<string, string>();
    for (const c of cards) typed.set(`${c.scopeKind}:${c.scopeId}:${normalizeOrg(String(c.org))}`, String(c.org).trim());
    const links = db.prepare(`SELECT id, toOrg, assertedInKind, assertedInId, json_extract(source, '$.kind') = 'guest' AS guest
      FROM links WHERE toOrg IS NOT NULL ORDER BY rowid`).all();
    for (const l of links.filter(l => !l.guest)) {
      const scope = { kind: l.assertedInKind, id: l.assertedInId } as ParsedScope;
      const name = typed.get(`${scope.kind}:${scope.id}:${l.toOrg}`) ?? String(l.toOrg);
      const org = resolveOrganisation(db, scope, { name }, writer);
      db.prepare("UPDATE links SET toOrgId = ? WHERE id = ?").run(org.id, String(l.id));
    }
    for (const c of cards) {
      const scope = { kind: c.scopeKind, id: c.scopeId } as ParsedScope;
      const emails = c.emails ? JSON.parse(String(c.emails)) as string[] : [];
      syncContactOrganisation(db, scope, String(c.id), String(c.org), emails, writer);
    }
    // A guest-sourced link names no organisation: it joins one that exists,
    // or stays a name-only link as before.
    for (const l of links.filter(l => l.guest)) {
      const org = findOrganisation(db, { kind: l.assertedInKind, id: l.assertedInId } as ParsedScope, String(l.toOrg));
      if (org) db.prepare("UPDATE links SET toOrgId = ? WHERE id = ?").run(org.id, String(l.id));
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Finds or creates the organisation for `name`/`domain` in `scope` (see the
 * dedup rule at the top of this file). A match gains a missing domain and any
 * new handles; its name is kept. */
export function resolveOrganisation(
  db: DatabaseSync, scope: ParsedScope, input: { name: string; domain?: string; handles?: Handle[] }, writer: Writer,
): Organisation {
  const nameKey = normalizeOrg(input.name);
  if (!nameKey) throw new Error("an organisation needs a name");
  const domain = normalizeDomain(input.domain);
  if (input.domain !== undefined && !domain) throw new Error("invalid organisation domain");
  const own = scopeClause([scope]);
  const row = (domain && db.prepare(`SELECT * FROM organisations WHERE domain = ? AND ${own.sql}`)
    .get(domain, ...own.params)) || db.prepare(`SELECT * FROM organisations WHERE nameKey = ? AND ${own.sql}
      AND (? IS NULL OR domain IS NULL OR domain = ?) ORDER BY domain IS NULL, rowid LIMIT 1`)
    .get(nameKey, ...own.params, domain ?? null, domain ?? null);
  const now = new Date().toISOString();
  if (row) {
    const found = rowToOrganisation(row as unknown as OrganisationRow);
    const handles = mergeHandles(found.handles, input.handles);
    if ((domain && !found.domain) || handles.length !== found.handles.length) {
      db.prepare(`UPDATE organisations SET domain = coalesce(domain, ?), handles = ?, updatedAt = ?, updatedBy = ? WHERE id = ?`)
        .run(domain ?? null, JSON.stringify(handles), now, writer.caller, found.id);
    }
    return readOrganisations(db, [scope], { id: found.id })[0]!;
  }
  const id = randomUUID();
  db.prepare(`INSERT INTO organisations (id, scopeKind, scopeId, name, nameKey, domain, handles, createdAt, updatedAt, source, createdBy, updatedBy)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, scope.kind, scope.id, input.name.trim(), nameKey, domain ?? null,
    JSON.stringify(mergeHandles([], input.handles)), now, now, JSON.stringify(writer.source), writer.caller, writer.caller);
  return readOrganisations(db, [scope], { id })[0]!;
}

/** The organisation `name` already refers to in `scope`, without creating
 * one. Guest-sourced requests may match an organisation but never name one
 * (PANT-2857). */
export function findOrganisation(db: DatabaseSync, scope: ParsedScope, name: string): Organisation | undefined {
  const nameKey = normalizeOrg(name);
  if (!nameKey) return undefined;
  const own = scopeClause([scope]);
  const row = db.prepare(`SELECT id FROM organisations WHERE nameKey = ? AND ${own.sql} ORDER BY domain IS NULL, rowid LIMIT 1`)
    .get(nameKey, ...own.params);
  return row ? readOrganisations(db, [scope], { id: String(row.id) })[0] : undefined;
}

/** Contract upsert: an `id` edits that record (rename, domain, handles);
 * otherwise the record is resolved as for a card's org. Retries by source
 * reference land on the same record. */
export function saveOrganisation(db: DatabaseSync, scope: ParsedScope, input: OrganisationInput, writer?: Writer) {
  const { id: requested, source, ...fields } = OrganisationInputSchema.parse(input);
  const actor = writer ?? { caller: "user:local", source: source ?? generatedSource("organisation") };
  const own = scopeClause([scope]);
  let created = false;
  const organisation = withSource(db, "organisations", scope, actor, (by, previous) => {
    const id = requested ?? previous;
    if (!id) {
      const before = (db.prepare(`SELECT count(*) AS n FROM organisations WHERE ${own.sql}`).get(...own.params)!).n;
      const org = resolveOrganisation(db, scope, fields, by);
      created = (db.prepare(`SELECT count(*) AS n FROM organisations WHERE ${own.sql}`).get(...own.params)!).n !== before;
      return org;
    }
    const current = readOrganisations(db, [scope], { id })[0];
    if (!current) throw new NotFound("organisation not found");
    const domain = fields.domain === undefined ? current.domain : normalizeDomain(fields.domain);
    if (fields.domain !== undefined && !domain) throw new Error("invalid organisation domain");
    if (domain && db.prepare(`SELECT 1 FROM organisations WHERE domain = ? AND id <> ? AND ${own.sql}`).get(domain, id, ...own.params)) {
      throw new OrganisationConflict("another organisation has this domain");
    }
    db.prepare(`UPDATE organisations SET name = ?, nameKey = ?, domain = ?, handles = ?, updatedAt = ?, source = ?, updatedBy = ? WHERE id = ?`)
      .run(fields.name, normalizeOrg(fields.name)!, domain ?? null, JSON.stringify(fields.handles ?? current.handles),
        new Date().toISOString(), JSON.stringify(by.source), by.editedBy ?? by.caller, id);
    db.prepare("UPDATE links SET toOrg = ? WHERE toOrgId = ?").run(normalizeOrg(fields.name)!, id);
    return readOrganisations(db, [scope], { id })[0]!;
  });
  return { organisation, created };
}

/** Organisations in `scopes`, by name. `query` matches name or domain. */
export function readOrganisations(db: DatabaseSync, scopes: readonly ParsedScope[], opts: { id?: string; query?: string } = {}): Organisation[] {
  const where = scopeClause(scopes);
  const params: string[] = [...where.params];
  let sql = `SELECT * FROM organisations WHERE ${where.sql}`;
  if (opts.id !== undefined) {
    sql += " AND id = ?";
    params.push(opts.id);
  }
  const q = opts.query?.trim().toLowerCase();
  if (q) {
    sql += " AND (nameKey LIKE ? ESCAPE '\\' OR domain LIKE ? ESCAPE '\\')";
    const like = `%${q.replace(/[%_\\]/g, m => `\\${m}`)}%`;
    params.push(like, like);
  }
  return (db.prepare(`${sql} ORDER BY name COLLATE NOCASE, id`).all(...params) as unknown as OrganisationRow[]).map(rowToOrganisation);
}

/**
 * Keeps one `works_at` link from a card to the organisation its `org` string
 * resolves to. The link is asserted in the card's scope and marked with the
 * CONTACT_ORG_SOURCE kind; when the string changes or is cleared, the old
 * marked link goes. Links someone asserted by hand are never touched. While
 * the string is unchanged from `previousOrg` the existing link stays, so a
 * renamed organisation keeps its members.
 */
export function syncContactOrganisation(
  db: DatabaseSync, scope: ParsedScope, contactId: string, org: string | undefined, emails: readonly string[] | undefined,
  writer: Writer, previousOrg?: string,
) {
  const key = normalizeOrg(org);
  if (key && key === normalizeOrg(previousOrg) && db.prepare(`SELECT 1 FROM links WHERE fromContactId = ? AND predicate = 'works_at'
    AND assertedInKind = ? AND assertedInId = ? AND json_extract(source, '$.kind') = ? AND toOrgId IS NOT NULL`)
    .get(contactId, scope.kind, scope.id, CONTACT_ORG_SOURCE)) return;
  const target = normalizeOrg(org) ? resolveOrganisation(db, scope, { name: org!, domain: emailDomain(emails) }, writer) : undefined;
  db.prepare(`DELETE FROM links WHERE fromContactId = ? AND predicate = 'works_at' AND assertedInKind = ? AND assertedInId = ?
    AND json_extract(source, '$.kind') = ? AND toOrgId IS NOT ?`)
    .run(contactId, scope.kind, scope.id, CONTACT_ORG_SOURCE, target?.id ?? null);
  if (!target) return;
  const exists = db.prepare(`SELECT 1 FROM links WHERE fromContactId = ? AND predicate = 'works_at' AND toOrgId = ?
    AND assertedInKind = ? AND assertedInId = ?`).get(contactId, target.id, scope.kind, scope.id);
  if (exists) return;
  db.prepare(`INSERT INTO links (id, fromContactId, toOrg, toOrgId, predicate, assertedInKind, assertedInId, createdAt, createdBy, updatedBy, source)
    VALUES (?,?,?,?,'works_at',?,?,?,?,?,?)`).run(randomUUID(), contactId, normalizeOrg(target.name)!, target.id,
    scope.kind, scope.id, new Date().toISOString(), writer.caller, writer.caller, JSON.stringify(generatedSource(CONTACT_ORG_SOURCE)));
}
