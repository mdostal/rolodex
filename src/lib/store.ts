import { labelsFor, type GuestFields } from "./untrusted.js";
import { migrateEvents, readEvents, saveEvent, addMeetingNote, type EventInput } from "./events.js";
import { findOrganisation, migrateOrganisations, readOrganisations, resolveOrganisation, saveOrganisation, syncContactOrganisation, type Organisation, type OrganisationInput } from "./organisations.js";
import { migrateIntroducedLinks, migrateIntros, readIntros, saveIntro, type IntroInput, type NoteLabel } from "./intros.js";
import { ReviewConflict, Reviews } from "./review.js";
import { claimDue, dueFollowups, migrateFollowups, type DueFollowup } from "./followups.js";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type {
  CandidatePair,
  ConnectionHit,
  Contact,
  Interaction,
  Link,
  LinkCandidate,
  LinkPredicate,
  SearchResult,
  Verdict,
} from "./types.js";
import { atomic, generatedSource, migrateProvenance, provenance, SourceConflict, withSource, type ProvenanceRow, type Writer } from "./provenance.js";
import { LOCAL_SCOPE } from "./local-scope.js";
import { HandleSchema } from "./handle.js";
import { identityKeys, normalizeEmail, normalizeName, normalizeOrg, normalizePhone, overlaps, signals } from "./dedupe.js";
import {
  NotFound,
  ScopeDenied,
  parseScope,
  resolveScopeSet,
  scopeClause,
  type ParsedScope,
  type ResolvedScopeSet,
  type Scope,
  type ScopeSet,
} from "./scope.js";

export class MissingContactName extends Error {}

export { NotFound, ScopeDenied } from "./scope.js";
export type { Scope, ScopeSet } from "./scope.js";

/** The standalone scope's kind/id, used by migrate() to backfill v0.5 rows. */
const { kind: LOCAL_KIND, id: LOCAL_ID } = parseScope(LOCAL_SCOPE);

/** Settings-table key under which the follow-up config (windowDays/graceDays)
 * is stored, JSON-encoded as a single row. */
const FOLLOW_UP_CONFIG_KEY = "followUp.config";

/** Defaults getFollowUpConfig() lazily seeds when no settings row exists yet. */
const FOLLOW_UP_DEFAULTS = { windowDays: 30, graceDays: 14 } as const;

/** Settings-table key for the appearance config (theme/iconId), JSON-encoded
 * as a single row — same pattern as FOLLOW_UP_CONFIG_KEY. */
const APPEARANCE_CONFIG_KEY = "appearance.config";

/** Defaults getAppearance() lazily seeds when no settings row exists yet.
 * iconId 6 / theme "default" is what's actually shipped today (candidate 6,
 * the plain blue/gray palette) — this is a no-op default, not a new look. */
const APPEARANCE_DEFAULTS: AppearanceConfig = { theme: "default", iconId: 6 };

export type AppearanceTheme = "default" | "brass";

export interface AppearanceConfig {
  theme: AppearanceTheme;
  iconId: number;
}

/** Settings-table key for per-scope Google sync state (connected account,
 * last pull/push). One row per scope, so each bound scope has its own. */
const GOOGLE_SYNC_STATE_KEY = "google.sync";

/** Every link predicate (cm-03). */
const LINK_PREDICATES: ReadonlySet<string> = new Set<LinkPredicate>([
  "same_as",
  "knows",
  "works_at",
  "reports_to",
  "colleague",
]);

/** Predicates where "A p B" means the same as "B p A"; link() treats either
 * orientation as the same assertion. */
const SYMMETRIC_PREDICATES: ReadonlySet<string> = new Set<LinkPredicate>(["same_as", "knows", "colleague"]);

/** The single NotFound message link() uses for an endpoint card, whether it
 * is missing or unreadable — identical on purpose (no existence leak). */
const CONTACT_NOT_FOUND = "contact not found";
const GUEST_ORG_NOT_FOUND = "a guest-sourced link can only name an existing organisation";

/** What link() takes: exactly one of toContactId / toOrg / toOrgId. */
export interface LinkInput {
  fromContactId: string;
  toContactId?: string;
  /** An org name: resolved to (or creates) an organisation in the write scope. */
  toOrg?: string;
  /** An organisation id in the write scope (PANT-2863). */
  toOrgId?: string;
  predicate: LinkPredicate;
  note?: string;
  createdBy?: string;
}

/** Per-scope Google sync state, stored JSON-encoded under
 * GOOGLE_SYNC_STATE_KEY in that scope's settings. */
export interface GoogleSyncState {
  /** The Google account this scope's sync is connected to, when known. */
  account?: string;
  lastPullAt?: string;
  lastPushAt?: string;
}

/**
 * Owns-your-data store. SQLite with an FTS5 full-text index so search is real
 * (name/org/what/angle/tags), not a LIKE scan. The DB path defaults to a
 * user-data dir OUTSIDE the repo (never ./data/) — set ROLODEX_DB to override.
 * All access goes through this module; nothing else writes raw SQL.
 *
 * Scopes (contacts-memory cm-02): every card belongs to exactly one scope
 * (`scopeKind`/`scopeId` columns) and every public method takes a ScopeSet
 * as its first argument. Contact rows are filtered in SQL through the single
 * `scopeClause()` helper (src/lib/scope.ts); interactions are reached only
 * through a join to their card, so they inherit its scope. Writes outside
 * the ScopeSet's `write` scope throw ScopeDenied. Settings are keyed per
 * scope. Cards never move between scopes.
 *
 * The standalone app always passes `{read:[user:local], write:user:local}`
 * via src/lib/local-scope.ts; `scoped()` binds a ScopeSet once and gives back
 * the scope-free method signatures the shell/MCP/CLI were written against.
 */
export class Store {
  private db: DatabaseSync;
  readonly reviews: Reviews;
  constructor(path = process.env.ROLODEX_DB ?? defaultDbPath()) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 4000;");
    this.migrate();
    this.reviews = new Reviews(this.db);
  }

  /** Binds `scope` once, returning the scope-free API (see ScopedStore). */
  scoped(scope: ScopeSet): ScopedStore {
    return new ScopedStore(this, scope);
  }

  private migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS contacts (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, org TEXT, role TEXT, email TEXT, phone TEXT,
        met TEXT, what TEXT, angle TEXT, verdict TEXT NOT NULL DEFAULT 'none',
        nextStep TEXT, tags TEXT, googleResourceName TEXT, googleEtag TEXT,
        createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL,
        scopeKind TEXT NOT NULL, scopeId TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS interactions (
        id TEXT PRIMARY KEY, contactId TEXT NOT NULL, at TEXT NOT NULL, note TEXT NOT NULL, channel TEXT,
        followUpAt TEXT,
        FOREIGN KEY(contactId) REFERENCES contacts(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS settings (
        scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
        PRIMARY KEY (scope, key)
      );
      CREATE TABLE IF NOT EXISTS links (
        id TEXT PRIMARY KEY, fromContactId TEXT NOT NULL, toContactId TEXT, toOrg TEXT,
        predicate TEXT NOT NULL, note TEXT,
        assertedInKind TEXT NOT NULL, assertedInId TEXT NOT NULL,
        createdAt TEXT NOT NULL, createdBy TEXT,
        CHECK ((toContactId IS NULL) <> (toOrg IS NULL))
      );
      CREATE INDEX IF NOT EXISTS links_from ON links(fromContactId);
      CREATE INDEX IF NOT EXISTS links_to ON links(toContactId);
    `);
    // SQLite has no `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` — a database
    // file created before a column existed needs these run once to reach
    // the shape the CREATE TABLE above already gives a brand-new database.
    // Catching specifically "duplicate column" (not a broad catch-all, per
    // this file's own convention below for fts5) keeps a genuine unrelated
    // failure from being silently swallowed here.
    //
    // scopeKind/scopeId (cm-02): a pre-scopes (v0.5) database's rows all
    // belong to the standalone book, so the NOT NULL DEFAULTs backfill every
    // existing row to `user:local` as part of the ALTER itself. New rows
    // always get an explicit scope from upsert().
    for (const ddl of [
      "ALTER TABLE contacts ADD COLUMN emails TEXT",
      "ALTER TABLE contacts ADD COLUMN phones TEXT",
      "ALTER TABLE contacts ADD COLUMN handles TEXT NOT NULL DEFAULT '[]'",
      "ALTER TABLE contacts ADD COLUMN googleEtag TEXT",
      "ALTER TABLE contacts ADD COLUMN fieldTrust TEXT",
      "ALTER TABLE contacts ADD COLUMN guestWhere TEXT",
      // followUpAt (cm-04): when set, the interaction shows in the service
      // mode's followups until a later interaction on the same card.
      "ALTER TABLE interactions ADD COLUMN followUpAt TEXT",
      `ALTER TABLE contacts ADD COLUMN scopeKind TEXT NOT NULL DEFAULT '${LOCAL_KIND}'`,
      `ALTER TABLE contacts ADD COLUMN scopeId TEXT NOT NULL DEFAULT '${LOCAL_ID}'`,
    ]) {
      try {
        this.db.exec(ddl);
      } catch (err) {
        if (!(err instanceof Error) || !err.message.includes("duplicate column")) throw err;
      }
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS contacts_scope ON contacts(scopeKind, scopeId)");

    this.db.exec(`
      UPDATE contacts SET
        emails = COALESCE(emails, CASE WHEN email IS NULL OR email = '' THEN '[]' ELSE json_array(email) END),
        phones = COALESCE(phones, CASE WHEN phone IS NULL OR phone = '' THEN '[]' ELSE json_array(phone) END)
      WHERE emails IS NULL OR phones IS NULL
    `);
    migrateEvents(this.db);
    migrateIntros(this.db);
    migrateProvenance(this.db);
    migrateOrganisations(this.db);
    migrateIntroducedLinks(this.db);
    migrateFollowups(this.db);

    // settings (cm-02): v0.5 had `key TEXT PRIMARY KEY`. A key is now unique
    // per scope, which SQLite can only express by rebuilding the table.
    // Existing rows move to `user:local`. Idempotent: skipped once the
    // `scope` column exists (a fresh DB gets it from the CREATE above).
    const settingsCols = this.db.prepare("PRAGMA table_info(settings)").all() as { name: string }[];
    if (!settingsCols.some((c) => c.name === "scope")) {
      this.db.exec("BEGIN");
      try {
        this.db.exec(`
          CREATE TABLE settings_scoped (
            scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
            PRIMARY KEY (scope, key)
          );
          INSERT INTO settings_scoped (scope, key, value) SELECT '${LOCAL_SCOPE}', key, value FROM settings;
          DROP TABLE settings;
          ALTER TABLE settings_scoped RENAME TO settings;
        `);
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    }

    // FTS5 is a separate statement, in a separate try/catch, deliberately:
    // node:sqlite's bundled SQLite build on this repo's Node (22.12) has no
    // fts5 module compiled in at all ("no such module: fts5", confirmed even
    // with --experimental-sqlite; newer Node — 23+/25 — does have it and no
    // longer needs the flag). Contacts/interactions must always exist for
    // list()/get()/upsert() to work; search() (saf-06, FTS5-dependent) is
    // simply unavailable until this process runs on a Node build with fts5.
    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS contacts_fts USING fts5(
          id UNINDEXED, name, org, role, what, angle, tags, content='contacts', content_rowid='rowid'
        );
      `);
    } catch (err) {
      console.warn(
        "rolodex: node:sqlite has no fts5 module on this Node build — full-text search will be unavailable.",
        err,
      );
    }
  }

  /** The scope a card id currently lives in, across ALL scopes, or undefined
   * if no such card exists. This is the one deliberate unscoped read: write
   * paths must load a row before touching it so that a caller-supplied id
   * from another scope is refused instead of updated (grill H6). It never
   * returns row data, only the owning scope, and is private. */
  private ownerOf(id: string): ParsedScope | undefined {
    // scope-check: unscoped by design (see doc comment above).
    const row = this.db.prepare("SELECT scopeKind, scopeId FROM contacts WHERE id = ?").get(id) as
      | { scopeKind: string; scopeId: string }
      | undefined;
    return row ? { kind: row.scopeKind as ParsedScope["kind"], id: row.scopeId } : undefined;
  }

  /** The write scope, or ScopeDenied when the ScopeSet has none. */
  private requireWrite(r: ResolvedScopeSet): ParsedScope {
    if (!r.write) throw new ScopeDenied("this ScopeSet has no write scope");
    return r.write;
  }

  /** Checks a write against an existing card: "missing" when no card has
   * this id anywhere, "ok" when it is in the write scope, ScopeDenied
   * otherwise (including when there is no write scope at all). */
  private checkWritable(r: ResolvedScopeSet, id: string): "missing" | "ok" {
    const owner = this.ownerOf(id);
    if (!owner) return "missing";
    const w = this.requireWrite(r);
    if (owner.kind !== w.kind || owner.id !== w.id) throw new ScopeDenied("card is outside the write scope");
    return "ok";
  }

  /** The scope settings are read from/written to: the write scope, or the
   * sole readable scope of a single-scope read-only set. Undefined when the
   * set spans several scopes with no write scope — there is no single book
   * whose settings would apply. */
  private settingsScope(r: ResolvedScopeSet): string | undefined {
    const s = r.write ?? (r.readable.length === 1 ? r.readable[0] : undefined);
    return s ? `${s.kind}:${s.id}` : undefined;
  }

  private reindex() {
    // Best-effort FTS reindex, same try/catch posture as migrate(): fts5 may
    // not exist on this Node build at all. A full rebuild (rather than a
    // delete+insert of just this row) sidesteps external-content fts5's
    // requirement that a 'delete' command supply the exact old indexed
    // values — simplest correct option at rolodex's personal-scale row counts.
    try {
      this.db.exec("INSERT INTO contacts_fts(contacts_fts) VALUES('rebuild')");
    } catch (err) {
      console.warn("rolodex: FTS reindex skipped (fts5 unavailable)", err);
    }
  }

  /** All contacts in the readable scopes. Minimal read used by the shell's
   * list screen. */
  list(scope: ScopeSet): Contact[] {
    const r = resolveScopeSet(scope);
    const where = scopeClause(r.readable);
    const rows = this.db
      .prepare(`SELECT * FROM contacts WHERE ${where.sql} ORDER BY name COLLATE NOCASE`)
      .all(...where.params);
    return rows.map(rowToContact);
  }

  /**
   * Creates or updates a card in the write scope.
   *
   * - A supplied `id` is loaded first, across all scopes: if that card lives
   *   in another scope, ScopeDenied is thrown and nothing changes (H6).
   * - Dedup, WITHIN the write scope only, first match wins:
   *   googleResourceName, then normalized email (trim + lowercase), then
   *   phone digits, then typed handle.
   * - New cards land in the write scope; existing cards never change scope
   *   (the scope columns are not in the UPDATE list, and the conflict branch
   *   refuses a row whose scope differs, as a second line of defence).
   */
  upsert(scope: ScopeSet, c: Contact): Contact {
    return this.upsertDetailed(scope, c).contact;
  }

  /**
   * upsert() plus whether a new card was created (false when an existing
   * card was updated, by id or by a dedup match). With `preserveUnset`,
   * every field `c` leaves undefined keeps the existing card's value instead
   * of being cleared — the service mode (cm-04) uses this so a contract
   * upsert, which carries no verdict or Google ids, never
   * wipes them. The standalone surfaces keep upsert()'s replace semantics.
   */
  upsertDetailed(scope: ScopeSet, c: Contact, opts?: { preserveUnset?: boolean; writer?: Writer; reviewed?: boolean; guest?: GuestFields }): { contact: Contact; created: boolean } {
    const w = this.requireWrite(resolveScopeSet(scope));
    const { contact, created } = withSource(this.db, "contacts", w, opts?.writer, (writer, previousId) => {
      const result = this.saveContact(scope, c, writer, opts?.preserveUnset, previousId, opts?.reviewed, opts?.guest);
      return { ...result, id: result.contact.id };
    });
    return { contact, created };
  }

  private saveContact(scope: ScopeSet, c: Contact, writer: Writer, preserveUnset?: boolean, previousId?: string, reviewed = false, guest?: GuestFields) {
    const r = resolveScopeSet(scope);
    const w = this.requireWrite(r);
    const byId = c.id ? this.checkWritable(r, c.id) === "ok" : false;

    const own = scopeClause([w]);
    let existing: ContactRow | undefined;
    if (previousId) {
      if (c.id && c.id !== previousId) throw new SourceConflict();
      existing = this.db.prepare(`SELECT * FROM contacts WHERE id = ? AND ${own.sql}`)
        .get(previousId, ...own.params) as ContactRow | undefined;
      if (!existing) throw new SourceConflict();
    }
    if (!existing && c.googleResourceName) {
      existing = this.db
        .prepare(`SELECT * FROM contacts WHERE googleResourceName = ? AND ${own.sql}`)
        .get(c.googleResourceName, ...own.params) as ContactRow | undefined;
    }
    if (c.handles) c = { ...c, handles: HandleSchema.array().parse(c.handles) };
    // Compare every supplied value, preserving signal priority across rows.
    let rows: ContactRow[] | undefined;
    for (const signal of signals) {
      if (reviewed || existing) break;
      const keys = identityKeys(c, signal);
      if (!keys.size) continue;
      rows ??= this.db.prepare(`SELECT * FROM contacts WHERE ${own.sql} ORDER BY rowid`)
        .all(...own.params) as unknown as ContactRow[];
      existing = rows.find((row) => overlaps(keys, identityKeys(rowIdentities(row), signal)));
    }
    // A caller-supplied id that already exists (in the write scope —
    // checkWritable() above refused any other) is the card being updated
    // when no dedup key matched first. Kept apart from `existing` so the
    // standalone write path below behaves exactly as before.
    const target =
      existing ??
      (byId
        ? (this.db.prepare(`SELECT * FROM contacts WHERE id = ? AND ${own.sql}`).get(c.id, ...own.params) as
            | ContactRow
            | undefined)
        : undefined);
    const prev = target && rowToContact(target);
    // Only an internal review decision can supply persisted per-field writers.
    const reviewedLabels = reviewed ? c.fieldTrust : undefined;
    // Scalar-only clients edit the primary without discarding secondary values.
    const emails = contactValues(normalizeEmail, c.emails, c.email, prev?.emails, preserveUnset);
    const phones = contactValues(normalizePhone, c.phones, c.phone, prev?.phones, preserveUnset);
    // A nameless retry uses handles as selectors. Keep other identities intact.
    const handles = !c.name && prev ? prev.handles : c.handles ?? prev?.handles ?? [];
    if (prev && preserveUnset) {
      const merged: Contact = { ...prev };
      for (const [k, v] of Object.entries(c)) {
        const clearable = k === "angle" || k === "nextStep" || k === "met";
        if (v !== undefined && (v !== "" || clearable)) (merged as unknown as Record<string, unknown>)[k] = v;
      }
      c = merged;
    }

    c.guestWhere ??= prev?.guestWhere;
    const labels = labelsFor(c, prev, guest, writer.editedBy ?? writer.caller, reviewedLabels);
    if (!c.name) throw new MissingContactName("a new contact needs a name");

    // `|| ` (not `??`) on purpose: Contact's `id`/`createdAt` are typed as
    // required strings, so a caller that doesn't have one yet (a brand-new
    // contact) reaches for "" as the sentinel rather than omitting the key —
    // treat that the same as undefined/missing.
    const id = existing?.id || c.id || randomUUID();
    const now = new Date().toISOString();
    const createdAt = existing?.createdAt || c.createdAt || now;
    const met = c.metNote?.trim()
      ? addMeetingNote(this.db, w, id, c.metNote)
      : c.met ?? prev?.met;
    if (met) {
      if (!this.db.prepare(`SELECT 1 FROM events WHERE id=? AND ${own.sql}`).get(met, ...own.params)) {
        throw new NotFound("event not found");
      }
      this.db.prepare("INSERT OR IGNORE INTO event_attendees VALUES (?,?,'attendee')").run(met, id);
    }
    const tags = c.tags ? JSON.stringify(c.tags) : null;

    // INSERT .. ON CONFLICT(id) covers both the dedup-matched row above and a
    // direct edit (client round-trips the same id) — either way the primary
    // key collision drives the UPDATE branch, not a duplicate row. The
    // `WHERE` on the UPDATE branch refuses to touch a row in another scope.
    const info = this.db
      .prepare(
        `INSERT INTO contacts (id, name, org, role, email, phone, emails, phones, handles, met, what, angle, verdict, nextStep, tags, googleResourceName, googleEtag, createdAt, updatedAt, scopeKind, scopeId, source, createdBy, updatedBy, fieldTrust, guestWhere)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name, org = excluded.org, role = excluded.role, email = excluded.email,
           emails = excluded.emails, phones = excluded.phones, handles = excluded.handles,
           phone = excluded.phone, met = excluded.met, what = excluded.what, angle = excluded.angle,
           verdict = excluded.verdict, nextStep = excluded.nextStep, tags = excluded.tags,
           googleResourceName = excluded.googleResourceName, googleEtag = excluded.googleEtag,
           createdAt = excluded.createdAt, updatedAt = excluded.updatedAt,
           source = excluded.source, updatedBy = excluded.updatedBy, fieldTrust = excluded.fieldTrust, guestWhere = excluded.guestWhere
         WHERE contacts.scopeKind = excluded.scopeKind AND contacts.scopeId = excluded.scopeId`,
      )
      .run(
        id,
        c.name,
        c.org ?? null,
        c.role ?? null,
        emails[0] ?? null,
        phones[0] ?? null,
        JSON.stringify(emails),
        JSON.stringify(phones),
        JSON.stringify(handles),
        met || null,
        c.what ?? null,
        c.angle ?? null,
        c.verdict ?? "none",
        c.nextStep ?? null,
        tags,
        c.googleResourceName ?? null,
        c.googleEtag ?? null,
        createdAt,
        now,
        w.kind,
        w.id,
        JSON.stringify(writer.source), writer.caller, writer.editedBy ?? writer.caller,
        labels ? JSON.stringify(labels) : null, c.guestWhere ?? null,
      );
    if (Number(info.changes) === 0) throw new ScopeDenied("card is outside the write scope");
    // PANT-2863: the org string stays on the card; it also resolves to an
    // organisation record joined by a works_at link in the write scope.
    // Guest-labelled org text (PANT-2857) never names an organisation: the
    // record and link have no untrusted shape, so the card gets no link.
    syncContactOrganisation(this.db, w, id, labels?.org ? undefined : c.org, emails, writer, prev?.org);

    this.reindex();
    return { contact: this.get(scope, id)!, created: !target };
  }

  /**
   * The owning scope of each of `ids` that the caller can read; unreadable
   * and missing ids are simply absent from the map. Lets the service mode
   * report a card's scope without widening the Contact type the standalone
   * surfaces (and their regression fixture) rely on.
   */
  scopesOf(scope: ScopeSet, ids: readonly string[]): Map<string, Scope> {
    const out = new Map<string, Scope>();
    if (ids.length === 0) return out;
    const r = resolveScopeSet(scope);
    const where = scopeClause(r.readable);
    const unique = [...new Set(ids)];
    // Chunked to stay well under SQLite's bound-parameter limit.
    for (let i = 0; i < unique.length; i += 400) {
      const chunk = unique.slice(i, i + 400);
      const rows = this.db
        .prepare(`SELECT id, scopeKind, scopeId FROM contacts WHERE id IN (${chunk.map(() => "?").join(",")}) AND ${where.sql}`)
        .all(...chunk, ...where.params) as Array<{ id: string; scopeKind: string; scopeId: string }>;
      for (const row of rows) out.set(row.id, `${row.scopeKind}:${row.scopeId}` as Scope);
    }
    return out;
  }

  get(scope: ScopeSet, id: string): Contact | undefined {
    const r = resolveScopeSet(scope);
    const where = scopeClause(r.readable);
    const row = this.db.prepare(`SELECT * FROM contacts WHERE id = ? AND ${where.sql}`).get(id, ...where.params);
    if (!row) return undefined;
    const contact = rowToContact(row);
    if (contact.met) contact.metAt = readEvents(this.db, r.readable, contact.met)[0];
    return contact;
  }

  listEvents(scope: ScopeSet) {
    return readEvents(this.db, resolveScopeSet(scope).readable);
  }

  upsertEvent(scope: ScopeSet, event: EventInput, writer?: Writer) {
    return saveEvent(this.db, this.requireWrite(resolveScopeSet(scope)), event, writer);
  }

  /** Organisations (PANT-2863) in the readable scopes; `query` matches name or domain. */
  listOrganisations(scope: ScopeSet, opts: { query?: string } = {}): Organisation[] {
    return readOrganisations(this.db, resolveScopeSet(scope).readable, opts);
  }

  /** One organisation and the readable cards with a visible works_at link
   * to it; undefined when it is missing or unreadable (same answer). */
  getOrganisation(scope: ScopeSet, id: string): { organisation: Organisation; members: Contact[] } | undefined {
    const r = resolveScopeSet(scope);
    const organisation = readOrganisations(this.db, r.readable, { id })[0];
    if (!organisation) return undefined;
    const ids = [...new Set(this.visibleLinks(r, "l.toOrgId = ?", [id]).map((l) => l.fromContactId))];
    const members = ids.map((c) => this.get(scope, c)!).sort((a, b) => a.name.localeCompare(b.name));
    return { organisation, members };
  }

  /** The organisation `name` matches in the write scope, never creating one. */
  findOrganisation(scope: ScopeSet, name: string): Organisation | undefined {
    return findOrganisation(this.db, this.requireWrite(resolveScopeSet(scope)), name);
  }

  /** Creates or edits an organisation in the write scope. Without an id it
   * dedupes by domain, then name, like a card's org string. */
  upsertOrganisation(scope: ScopeSet, input: OrganisationInput, writer?: Writer) {
    return saveOrganisation(this.db, this.requireWrite(resolveScopeSet(scope)), input, writer);
  }

  /** Readable intros, newest first; with `contactId`, only those it is a party to. */
  listIntros(scope: ScopeSet, contactId?: string) {
    return readIntros(this.db, resolveScopeSet(scope).readable, contactId === undefined ? {} : { contactId });
  }

  upsertIntro(scope: ScopeSet, intro: IntroInput, writer?: Writer, opts?: { noteTrust?: NoteLabel }) {
    return saveIntro(this.db, this.requireWrite(resolveScopeSet(scope)), intro, writer, opts);
  }

  /** Deletes a card, its interaction history and every link touching it,
   * in either direction and wherever the link was asserted (H9) — including
   * links asserted in scopes this caller cannot read. Explicit interactions delete rather than
   * relying on the schema's `ON DELETE CASCADE` — that constraint is inert
   * unless `PRAGMA foreign_keys = ON` is set, which this class deliberately
   * doesn't do (see the constructor's PRAGMA list). Returns false when no
   * card with this id exists; throws ScopeDenied when it exists outside the
   * write scope. */
  delete(scope: ScopeSet, id: string): boolean {
    const r = resolveScopeSet(scope);
    if (this.checkWritable(r, id) === "missing") return false;
    const own = scopeClause([this.requireWrite(r)]);
    // scope-check: unscoped by design (H9). checkWritable() above proved the
    // card is in the write scope; its links go wherever they were asserted.
    this.db.prepare("DELETE FROM links WHERE fromContactId = ? OR toContactId = ?").run(id, id);
    this.db
      .prepare(`DELETE FROM interactions WHERE contactId IN (SELECT id FROM contacts WHERE id = ? AND ${own.sql})`)
      .run(id, ...own.params);
    const info = this.db.prepare(`DELETE FROM contacts WHERE id = ? AND ${own.sql}`).run(id, ...own.params);
    this.reindex();
    return Number(info.changes) > 0;
  }

  /** A caller takes back what it wrote itself (PANT-3057). With a card of this id in the write
   * scope: the caller must have created it, and nobody else may have written to it since (the
   * card, its interactions, its links, an intro naming it); it is then deleted as `delete` does,
   * along with the caller's own review rows for it, so nothing the caller sent stays behind.
   * Without one: the caller's pending proposal with this id is withdrawn (dropped, so the same
   * source can be offered again). Returns false when the caller has nothing with this id; throws
   * ScopeDenied for a card outside the write scope or created by another writer, and
   * ReviewConflict when someone else has written to the caller's card. */
  withdraw(scope: ScopeSet, caller: string, id: string): boolean {
    const r = resolveScopeSet(scope);
    const w = this.requireWrite(r);
    const writeScope = `${w.kind}:${w.id}` as Scope;
    return atomic(this.db, () => {
      if (this.checkWritable(r, id) === "missing") {
        return this.reviews.remove(writeScope, caller, (p) => p.state === "proposed" && p.record.id === id) > 0;
      }
      const own = scopeClause([w]);
      const card = this.db.prepare(`SELECT createdBy, updatedBy FROM contacts WHERE id = ? AND ${own.sql}`)
        .get(id, ...own.params) as { createdBy: string | null; updatedBy: string | null };
      if (card.createdBy !== caller) throw new ScopeDenied("only the caller that created a card may delete it");
      const other = "(createdBy IS NOT ? OR updatedBy IS NOT ?)";
      // scope-check: unscoped by design, like delete(): checkWritable() proved the card is in the
      // write scope, and a write anywhere that touches it counts.
      const touched = card.updatedBy !== caller ||
        this.db.prepare(`SELECT 1 FROM interactions WHERE contactId = ? AND ${other}`).get(id, caller, caller) ||
        this.db.prepare(`SELECT 1 FROM links WHERE (fromContactId = ? OR toContactId = ?) AND ${other}`)
          .get(id, id, caller, caller) ||
        this.db.prepare(`SELECT 1 FROM intros WHERE (introducer = ? OR a = ? OR b = ?) AND ${other}`)
          .get(id, id, id, caller, caller);
      if (touched) throw new ReviewConflict("someone else has changed this card; only the operator can delete it");
      const deleted = this.delete(scope, id);
      this.reviews.remove(writeScope, caller, (p) =>
        p.record.id === id || p.publishedId === id ||
        (p.kind === "contact" && p.updateId === id) ||
        (p.kind === "interaction" && p.record.contactId === id) ||
        (p.kind === "link" && (p.record.fromContactId === id || p.record.toContactId === id)));
      return deleted;
    });
  }

  /**
   * Full-text across name/org/what/angle/tags, limited to readable scopes.
   * Tries FTS5 MATCH against `contacts_fts` first (ranked via bm25) joined
   * back to `contacts` so the scope clause applies; if that throws — fts5
   * unavailable on this Node build, or the virtual table was never created
   * (see migrate()) — falls back to a manual LIKE scan across the same
   * documented fields, with the same scope clause. Empty/whitespace-only
   * queries short-circuit to [] without touching the database.
   */
  search(scope: ScopeSet, query: string, opts?: { verdict?: Verdict; limit?: number }): SearchResult[] {
    const r = resolveScopeSet(scope);
    const trimmed = query.trim();
    if (!trimmed) return [];
    const limit = opts?.limit ?? 50;
    const verdict = opts?.verdict;

    try {
      // Each whitespace-separated token becomes a quoted prefix match
      // ("tok"*), ANDed together (FTS5's default for space-separated terms) —
      // this supports search-as-you-type (partial trailing word) while
      // keeping arbitrary punctuation in the query from being interpreted as
      // FTS5 query-syntax operators (quoting neutralizes that; embedded
      // quotes are doubled to escape them per FTS5 string-literal rules).
      const matchQuery = trimmed
        .split(/\s+/)
        .map((tok) => `"${tok.replace(/"/g, '""')}"*`)
        .join(" ");
      const where = scopeClause(r.readable, "c");
      const verdictClause = verdict ? "AND c.verdict = ?" : "";
      const sql = `
        SELECT c.*, bm25(contacts_fts) AS rank
        FROM contacts_fts
        JOIN contacts c ON c.rowid = contacts_fts.rowid
        WHERE contacts_fts MATCH ? AND ${where.sql} ${verdictClause}
        ORDER BY rank
        LIMIT ?
      `;
      const params: (string | number)[] = [matchQuery, ...where.params, ...(verdict ? [verdict] : []), limit];
      const rows = this.db.prepare(sql).all(...params);
      return rows.map((row) => ({ contact: rowToContact(row), score: Number((row as { rank: unknown }).rank) }));
    } catch (err) {
      // fts5 unavailable (CREATE VIRTUAL TABLE never ran in migrate(), so
      // contacts_fts doesn't exist — "no such table: contacts_fts" — or, on a
      // build where it exists but something else went wrong with the MATCH
      // query) — degrade to a LIKE scan across the same fields rather than
      // crash. No ranking; matches ordered by name.
      const escaped = trimmed.replace(/[%_\\]/g, (m) => `\\${m}`);
      const like = `%${escaped}%`;
      const where = scopeClause(r.readable);
      const verdictClause = verdict ? "AND verdict = ?" : "";
      const sql = `
        SELECT * FROM contacts
        WHERE (name LIKE ? ESCAPE '\\' OR org LIKE ? ESCAPE '\\' OR what LIKE ? ESCAPE '\\' OR angle LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\')
        AND ${where.sql}
        ${verdictClause}
        ORDER BY name COLLATE NOCASE
        LIMIT ?
      `;
      const params: (string | number)[] = [like, like, like, like, like, ...where.params, ...(verdict ? [verdict] : []), limit];
      const rows = this.db.prepare(sql).all(...params);
      return rows.map((row) => ({ contact: rowToContact(row) }));
    }
  }

  /** Generic settings read for the ScopeSet's settings scope (its write
   * scope, or its only readable scope): returns the persisted value for
   * `key`, or `fallback` if no row exists yet or the set has no single
   * settings scope. Never writes — callers that want lazy-seed-on-first-read
   * behavior (e.g. getFollowUpConfig()) do that themselves on top of this. */
  getSetting(scope: ScopeSet, key: string, fallback: string): string {
    const s = this.settingsScope(resolveScopeSet(scope));
    if (!s) return fallback;
    const row = this.db.prepare("SELECT value FROM settings WHERE scope = ? AND key = ?").get(s, key) as
      | { value: string }
      | undefined;
    return row ? row.value : fallback;
  }

  /** Generic settings write: upserts `key` -> `value` in the write scope's
   * settings. ScopeDenied without a write scope. */
  setSetting(scope: ScopeSet, key: string, value: string): void {
    const w = this.requireWrite(resolveScopeSet(scope));
    this.db
      .prepare(
        `INSERT INTO settings (scope, key, value) VALUES (?, ?, ?)
         ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
      )
      .run(`${w.kind}:${w.id}`, key, value);
  }

  /** Follow-up config, stored as one JSON-encoded settings row under
   * FOLLOW_UP_CONFIG_KEY in the settings scope. If no row exists yet, this
   * lazily seeds the row with the defaults (windowDays=30, graceDays=14) —
   * NOT done eagerly in migrate(), only on first read, and only when the
   * set can write — and returns those same defaults. */
  getFollowUpConfig(scope: ScopeSet): { windowDays: number; graceDays: number } {
    const raw = this.getSetting(scope, FOLLOW_UP_CONFIG_KEY, "");
    if (!raw) {
      if (scope.write !== undefined) this.setFollowUpConfig(scope, FOLLOW_UP_DEFAULTS);
      return { ...FOLLOW_UP_DEFAULTS };
    }
    return JSON.parse(raw) as { windowDays: number; graceDays: number };
  }

  setFollowUpConfig(scope: ScopeSet, cfg: { windowDays: number; graceDays: number }): void {
    this.setSetting(scope, FOLLOW_UP_CONFIG_KEY, JSON.stringify(cfg));
  }

  /** Appearance config (theme/iconId), stored as one JSON-encoded settings
   * row under APPEARANCE_CONFIG_KEY. Lazily seeds APPEARANCE_DEFAULTS on
   * first read, same as getFollowUpConfig(). Validation of theme/iconId
   * values is the caller's responsibility (server.ts's route), matching how
   * setFollowUpConfig() also persists whatever it's given unchecked. */
  getAppearance(scope: ScopeSet): AppearanceConfig {
    const raw = this.getSetting(scope, APPEARANCE_CONFIG_KEY, "");
    if (!raw) {
      if (scope.write !== undefined) this.setAppearance(scope, APPEARANCE_DEFAULTS);
      return { ...APPEARANCE_DEFAULTS };
    }
    return JSON.parse(raw) as AppearanceConfig;
  }

  setAppearance(scope: ScopeSet, cfg: AppearanceConfig): void {
    this.setSetting(scope, APPEARANCE_CONFIG_KEY, JSON.stringify(cfg));
  }

  /** Google sync state of the settings scope (H8): which account it is
   * connected to and when it last pulled/pushed. Empty object if never
   * synced. */
  getGoogleSyncState(scope: ScopeSet): GoogleSyncState {
    const raw = this.getSetting(scope, GOOGLE_SYNC_STATE_KEY, "");
    return raw ? (JSON.parse(raw) as GoogleSyncState) : {};
  }

  /** Merges `patch` into the write scope's Google sync state. */
  updateGoogleSyncState(scope: ScopeSet, patch: GoogleSyncState): GoogleSyncState {
    const next = { ...this.getGoogleSyncState({ read: [], write: scope.write }), ...patch };
    this.setSetting(scope, GOOGLE_SYNC_STATE_KEY, JSON.stringify(next));
    return next;
  }

  /**
   * Contacts in the readable scopes with a nextStep set and no recent
   * interaction — "don't let them go cold". `withinDays`/`graceDays`
   * default to the persisted getFollowUpConfig() values when omitted.
   *
   * A contact qualifies when: nextStep is non-null/non-empty AND createdAt
   * is older than `graceDays` ago (so a contact just added today isn't
   * immediately flagged before anyone's had a chance to reach out) AND
   * either it has no interactions at all, or its most recent interaction's
   * `at` is older than `withinDays` ago.
   *
   * Implemented as a single query: a LEFT JOIN against a per-contact
   * MAX(at) subquery (grouped once, not one query per contact) rather than
   * a correlated subquery run per row. The scope clause applies to the
   * outer contacts row; interactions are only reached through it.
   *
   * ISO-8601 timestamps sort correctly as plain strings, so cutoffs are
   * computed in JS and compared with <=/>= rather than reaching for
   * SQLite's julianday()/datetime() functions.
   *
   * Sort: contacts with zero interactions ever rank above (more urgent
   * than) any contact with a real last-interaction date, regardless of how
   * old that date is; among contacts that do have interactions, oldest
   * last-interaction first. `(li.lastAt IS NULL)` evaluates to 1/0 in
   * SQLite, so ordering it DESC puts the "never touched" rows first.
   */
  needsFollowUp(scope: ScopeSet, withinDays?: number, graceDays?: number): Contact[] {
    const r = resolveScopeSet(scope);
    const cfg = this.getFollowUpConfig(scope);
    const effectiveWithinDays = withinDays ?? cfg.windowDays;
    const effectiveGraceDays = graceDays ?? cfg.graceDays;

    const now = Date.now();
    const graceCutoff = new Date(now - effectiveGraceDays * 86_400_000).toISOString();
    const withinCutoff = new Date(now - effectiveWithinDays * 86_400_000).toISOString();

    const where = scopeClause(r.readable, "c");
    const rows = this.db
      .prepare(
        `SELECT c.* FROM contacts c
         LEFT JOIN (
           SELECT contactId, MAX(at) AS lastAt FROM interactions GROUP BY contactId
         ) li ON li.contactId = c.id
         WHERE ${where.sql}
           AND c.nextStep IS NOT NULL AND TRIM(c.nextStep) <> ''
           AND c.createdAt <= ?
           AND (li.lastAt IS NULL OR li.lastAt <= ?)
         ORDER BY (li.lastAt IS NULL) DESC, li.lastAt ASC`,
      )
      .all(...where.params, graceCutoff, withinCutoff);
    return rows.map(rowToContact);
  }

  /** No-op for an unknown id (as before scopes); ScopeDenied for a card
   * outside the write scope. */
  setVerdict(scope: ScopeSet, id: string, v: Verdict): void {
    this.updateField(scope, id, "verdict", v);
  }

  setNextStep(scope: ScopeSet, id: string, next: string): void {
    this.updateField(scope, id, "nextStep", next);
  }

  private updateField(scope: ScopeSet, id: string, column: "verdict" | "nextStep", value: string): void {
    const r = resolveScopeSet(scope);
    if (this.checkWritable(r, id) === "missing") return;
    const w = this.requireWrite(r);
    const own = scopeClause([w]);
    withSource(this.db, "contacts", w, undefined, (writer) => {
      this.db.prepare(`UPDATE contacts SET ${column} = ?, updatedAt = ?, source = ?, updatedBy = ?
        WHERE id = ? AND ${own.sql}`)
        .run(value, writer.source.at, JSON.stringify(writer.source), writer.caller, id, ...own.params);
      return { id };
    });
  }

  /** Persists a logged touchpoint against a card. Interactions belong to
   * their card's scope, so the card must exist in the write scope
   * (ScopeDenied otherwise). `note` is required (defensive re-check here
   * even though callers — e.g. the shell's log-interaction form — should
   * already validate non-empty before this is reached) and is trimmed
   * before storage. */
  logInteraction(scope: ScopeSet, i: Interaction, writer?: Writer): Interaction {
    const w = this.requireWrite(resolveScopeSet(scope));
    return withSource(this.db, "interactions", w, writer, (actor, previousId) =>
      this.saveInteraction(scope, i, actor, previousId));
  }

  private saveInteraction(scope: ScopeSet, i: Interaction, writer: Writer, previousId?: string): Interaction {
    const note = i.note?.trim();
    if (!note) {
      throw new Error("note is required");
    }
    const r = resolveScopeSet(scope);
    if (this.checkWritable(r, i.contactId) === "missing") {
      throw new ScopeDenied("interaction's card is not in the write scope");
    }
    if (previousId) {
      // checkWritable already established ownership of this exact card.
      const row = this.db.prepare("SELECT * FROM interactions WHERE id = ? AND contactId = ?")
        .get(previousId, i.contactId);
      if (!row) throw new SourceConflict();
      return rowToInteraction(row);
    }
    const id = i.id || randomUUID();
    const at = i.at || new Date().toISOString();
    this.db
      .prepare(`INSERT INTO interactions (id, contactId, at, note, channel, followUpAt, source, createdBy, updatedBy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, i.contactId, at, note, i.channel ?? null, i.followUpAt ?? null,
        JSON.stringify(writer.source), writer.caller, writer.editedBy ?? writer.caller);
    return { id, contactId: i.contactId, at, note, channel: i.channel, followUpAt: i.followUpAt,
      source: writer.source, createdBy: writer.caller, updatedBy: writer.editedBy ?? writer.caller };
  }

  /**
   * The follow-up due list (PANT-2861): interactions and event attendances
   * in the readable scopes whose `followUpAt` is at or before `dueBefore`
   * (ISO) and that no later interaction with the contact has closed. Oldest
   * due first. See src/lib/followups.ts.
   */
  followupsDue(scope: ScopeSet, dueBefore: string): DueFollowup[] {
    return dueFollowups(this.db, resolveScopeSet(scope).readable, dueBefore);
  }

  /** Claims the due items not yet notified, so each fires exactly once. */
  claimFollowups(scope: ScopeSet, now: string): DueFollowup[] {
    return claimDue(this.db, resolveScopeSet(scope).readable, now);
  }

  /** Interaction history for one card in the readable scopes, most recent
   * first. Empty when the card is not readable. */
  listInteractions(scope: ScopeSet, contactId: string): Interaction[] {
    const r = resolveScopeSet(scope);
    const where = scopeClause(r.readable, "c");
    const rows = this.db
      .prepare(
        `SELECT i.* FROM interactions i JOIN contacts c ON c.id = i.contactId
         WHERE i.contactId = ? AND ${where.sql}
         ORDER BY i.at DESC, i.rowid DESC`,
      )
      .all(contactId, ...where.params);
    return rows.map(rowToInteraction);
  }

  // -------------------------------------------------------------------------
  // Links (contacts-memory cm-03)
  //
  // A link is visible only when the caller can read the scope it was
  // asserted in AND both endpoint cards' scopes (a `toOrg` link has one
  // card endpoint). Every link read goes through visibleLinks(), which
  // applies all three conditions in SQL; anything else is omitted — no
  // stub, no count, no "hidden" marker. A referenced card that is missing
  // and one that is unreadable produce the same result (NotFound / empty).
  // -------------------------------------------------------------------------

  /** Visible links matching `extra` (a SQL condition over alias `l`). */
  private visibleLinks(r: ResolvedScopeSet, extra: string, extraParams: string[]): Link[] {
    const asserted = scopeClause(r.readable, "l", { kind: "assertedInKind", id: "assertedInId" });
    const from = scopeClause(r.readable, "f");
    const to = scopeClause(r.readable, "t");
    const rows = this.db
      .prepare(
        `SELECT l.* FROM links l
         JOIN contacts f ON f.id = l.fromContactId
         LEFT JOIN contacts t ON t.id = l.toContactId
         WHERE ${asserted.sql} AND ${from.sql}
           AND (l.toContactId IS NULL OR (t.id IS NOT NULL AND ${to.sql}))
           AND (${extra})
         ORDER BY l.createdAt, l.rowid`,
      )
      .all(...asserted.params, ...from.params, ...to.params, ...extraParams);
    return rows.map(rowToLink);
  }

  /**
   * Asserts a link in the write scope. Needs write on the asserting scope
   * (ScopeDenied otherwise, checked before any endpoint is looked up) and
   * read on both endpoint cards: an endpoint that is missing or unreadable
   * throws the same NotFound. `toOrg` is only valid for `works_at` and is
   * stored normalized (normalizeOrg). Re-asserting an existing link in the
   * same scope returns it unchanged (either orientation for symmetric
   * predicates).
   */
  link(scope: ScopeSet, input: LinkInput, writer?: Writer): Link {
    const w = this.requireWrite(resolveScopeSet(scope));
    const actor = writer ?? (input.createdBy ? { caller: input.createdBy, source: generatedSource("link") } : undefined);
    return withSource(this.db, "links", w, actor, (by, previousId) =>
      this.saveLink(scope, input, by, previousId));
  }

  private saveLink(scope: ScopeSet, input: LinkInput, writer: Writer, previousId?: string): Link {
    if (!LINK_PREDICATES.has(input.predicate)) throw new Error(`invalid predicate ${JSON.stringify(input.predicate)}`);
    const hasTo = !!input.toContactId;
    const hasName = input.toOrg !== undefined && input.toOrg !== null;
    const hasOrg = hasName || !!input.toOrgId;
    if (Number(hasTo) + Number(hasName) + Number(!!input.toOrgId) !== 1) {
      throw new Error("a link needs exactly one of toContactId, toOrg or toOrgId");
    }
    if (hasOrg && input.predicate !== "works_at") throw new Error("toOrg is only valid for works_at");
    if (hasName && !normalizeOrg(input.toOrg)) throw new Error("toOrg must not be blank");
    if (hasTo && input.toContactId === input.fromContactId) throw new Error("a card cannot link to itself");

    const r = resolveScopeSet(scope);
    const w = this.requireWrite(r);
    if (!this.get(scope, input.fromContactId)) throw new NotFound(CONTACT_NOT_FOUND);
    if (hasTo && !this.get(scope, input.toContactId!)) throw new NotFound(CONTACT_NOT_FOUND);
    // An org link points at an organisation in the asserting scope, so it is
    // visible exactly when the link is. `toOrg` keeps the normalized name.
    let org: Organisation | undefined;
    if (input.toOrgId) {
      org = readOrganisations(this.db, [w], { id: input.toOrgId })[0];
      if (!org) throw new NotFound("organisation not found");
    } else if (hasName && writer.source.kind === "guest") {
      // Guest text may match an organisation but never names a new one (PANT-2857).
      org = findOrganisation(this.db, w, input.toOrg!);
      if (!org) throw new NotFound(GUEST_ORG_NOT_FOUND);
    } else if (hasName) {
      org = resolveOrganisation(this.db, w, { name: input.toOrg! }, writer);
    }
    const toOrg = org && normalizeOrg(org.name);

    // Same assertion in the same scope already? Both endpoints and the
    // asserting scope are readable here, so this lookup reveals nothing.
    const mine = "l.assertedInKind = ? AND l.assertedInId = ? AND l.predicate = ?";
    const mineParams = [w.kind, w.id, input.predicate];
    let existing: Link | undefined;
    if (toOrg) {
      existing = this.visibleLinks(r, `${mine} AND l.fromContactId = ? AND l.toOrgId = ?`, [
        ...mineParams,
        input.fromContactId,
        org!.id,
      ])[0];
    } else {
      const either = SYMMETRIC_PREDICATES.has(input.predicate)
        ? " OR (l.fromContactId = ? AND l.toContactId = ?)"
        : "";
      const params = [...mineParams, input.fromContactId, input.toContactId!];
      if (either) params.push(input.toContactId!, input.fromContactId);
      existing = this.visibleLinks(r, `${mine} AND ((l.fromContactId = ? AND l.toContactId = ?)${either})`, params)[0];
    }
    if (previousId && !this.visibleLinks(r, "l.id = ?", [previousId]).length) throw new NotFound(CONTACT_NOT_FOUND);
    if (previousId && existing?.id !== previousId) throw new SourceConflict();
    if (existing) return existing;

    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO links (id, fromContactId, toContactId, toOrg, toOrgId, predicate, note, assertedInKind, assertedInId, createdAt, createdBy, updatedBy, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.fromContactId,
        input.toContactId ?? null,
        toOrg ?? null,
        org?.id ?? null,
        input.predicate,
        input.note?.trim() || null,
        w.kind,
        w.id,
        new Date().toISOString(),
        writer.caller, writer.editedBy ?? writer.caller, JSON.stringify(writer.source),
      );
    return this.visibleLinks(r, "l.id = ?", [id])[0]!;
  }

  /** Removes a link. False when the link is missing or not visible (the
   * same answer either way); ScopeDenied when it is visible but was
   * asserted outside the write scope. */
  unlink(scope: ScopeSet, linkId: string): boolean {
    const r = resolveScopeSet(scope);
    const l = this.visibleLinks(r, "l.id = ?", [linkId])[0];
    if (!l) return false;
    const w = this.requireWrite(r);
    if (l.assertedIn !== `${w.kind}:${w.id}`) throw new ScopeDenied("link is outside the write scope");
    const info = this.db
      .prepare("DELETE FROM links WHERE id = ? AND assertedInKind = ? AND assertedInId = ?")
      .run(linkId, w.kind, w.id);
    return Number(info.changes) > 0;
  }

  /** Visible links touching a card, in either direction. Empty when the
   * card is missing or unreadable. */
  links(scope: ScopeSet, contactId: string): Link[] {
    return this.visibleLinks(resolveScopeSet(scope), "l.fromContactId = ? OR l.toContactId = ?", [
      contactId,
      contactId,
    ]);
  }

  /**
   * Cards connected to `contactId` within `depth` hops (1 or 2), walking
   * visible card-to-card links only, in either direction. Because a link
   * is only visible when both its endpoints are readable, the walk can
   * never pass through an unreadable card. Org (`toOrg`) links are not
   * traversed — orgs are not cards. Each card is reported once, at its
   * shortest depth, with the links walked to reach it. Empty when the
   * start card is missing or unreadable.
   */
  connections(scope: ScopeSet, contactId: string, depth = 1): ConnectionHit[] {
    if (depth !== 1 && depth !== 2) throw new RangeError("depth must be 1 or 2");
    const r = resolveScopeSet(scope);
    if (!this.get(scope, contactId)) return [];
    const seen = new Set<string>([contactId]);
    const hits: ConnectionHit[] = [];
    let frontier: Array<{ id: string; path: Link[] }> = [{ id: contactId, path: [] }];
    for (let d = 1; d <= depth; d++) {
      const next: typeof frontier = [];
      for (const node of frontier) {
        const ls = this.visibleLinks(r, "l.toContactId IS NOT NULL AND (l.fromContactId = ? OR l.toContactId = ?)", [
          node.id,
          node.id,
        ]);
        for (const l of ls) {
          const other = l.fromContactId === node.id ? l.toContactId! : l.fromContactId;
          if (seen.has(other)) continue;
          const contact = this.get(scope, other);
          if (!contact) continue; // unreachable: visibleLinks() proved it readable
          seen.add(other);
          const path = [...node.path, l];
          hits.push({ contact, depth: d, path });
          next.push({ id: other, path });
        }
      }
      frontier = next;
    }
    return hits;
  }

  /**
   * Possible `same_as` matches for a card, drawn only from readable scopes:
   * same normalized email, phone, typed handle, or same normalized name
   * AND org. Cards already linked to it by a visible link (any predicate)
   * are excluded. Never creates links. Empty when the card is missing or
   * unreadable.
   */
  candidates(scope: ScopeSet, contactId: string): LinkCandidate[] {
    const me = this.get(scope, contactId);
    if (!me) return [];
    const linked = new Set<string>();
    for (const l of this.links(scope, contactId)) {
      if (l.toContactId) linked.add(l.fromContactId === contactId ? l.toContactId : l.fromContactId);
    }
    const keys = signals.map((signal) => [signal, identityKeys(me, signal)] as const);
    const name = normalizeName(me.name);
    const org = normalizeOrg(me.org);
    const out: LinkCandidate[] = [];
    for (const c of this.list(scope)) {
      if (c.id === contactId || linked.has(c.id)) continue;
      const reasons: LinkCandidate["reasons"] = [];
      for (const [signal, mine] of keys) {
        if (overlaps(mine, identityKeys(c, signal))) reasons.push(signal);
      }
      if (name && org && normalizeName(c.name) === name && normalizeOrg(c.org) === org) reasons.push("name+org");
      if (reasons.length) out.push({ contact: c, reasons });
    }
    return out;
  }

  /**
   * Every possible `same_as` pair among the readable cards, by the same
   * rules as candidates() (normalized email, phone, handle, or name+org), each pair
   * once with `a < b`. Pairs already joined by a visible `same_as` link are
   * returned with `linked: true` (a confirmed match); pairs joined by any
   * other visible link are left out, as in candidates(). Bucketed by key,
   * so it is not one candidates() call per card.
   */
  allCandidates(scope: ScopeSet): CandidatePair[] {
    const r = resolveScopeSet(scope);
    const cards = this.list(scope);
    const byId = new Map(cards.map((c) => [c.id, c]));
    const pairKey = (x: string, y: string) => (x < y ? `${x}\u0000${y}` : `${y}\u0000${x}`);
    const sameAs = new Set<string>();
    const otherLink = new Set<string>();
    for (const l of this.visibleLinks(r, "l.toContactId IS NOT NULL", [])) {
      (l.predicate === "same_as" ? sameAs : otherLink).add(pairKey(l.fromContactId, l.toContactId!));
    }
    const reasonsByPair = new Map<string, Set<LinkCandidate["reasons"][number]>>();
    const bucket = (reason: LinkCandidate["reasons"][number], keys: (c: Contact) => Iterable<string>) => {
      const groups = new Map<string, string[]>();
      for (const c of cards) {
        for (const k of keys(c)) {
          const g = groups.get(k);
          if (g) g.push(c.id);
          else groups.set(k, [c.id]);
        }
      }
      for (const ids of groups.values()) {
        for (let i = 0; i < ids.length; i++) {
          for (let j = i + 1; j < ids.length; j++) {
            const pk = pairKey(ids[i]!, ids[j]!);
            let set = reasonsByPair.get(pk);
            if (!set) reasonsByPair.set(pk, (set = new Set()));
            set.add(reason);
          }
        }
      }
    };
    for (const signal of signals) bucket(signal, (c) => identityKeys(c, signal));
    bucket("name+org", (c) => {
      const name = normalizeName(c.name);
      const org = normalizeOrg(c.org);
      return name && org ? [`${name}\u0000${org}`] : [];
    });
    const out: CandidatePair[] = [];
    const order: LinkCandidate["reasons"] = [...signals, "name+org"];
    for (const [pk, reasons] of reasonsByPair) {
      if (otherLink.has(pk) && !sameAs.has(pk)) continue;
      const [a, b] = pk.split("\u0000") as [string, string];
      out.push({ a: byId.get(a)!, b: byId.get(b)!, reasons: order.filter((x) => reasons.has(x)), linked: sameAs.has(pk) });
    }
    // Confirmed pairs whose keys no longer match are still confirmed.
    for (const pk of sameAs) {
      if (reasonsByPair.has(pk)) continue;
      const [a, b] = pk.split("\u0000") as [string, string];
      out.push({ a: byId.get(a)!, b: byId.get(b)!, reasons: [], linked: true });
    }
    out.sort((x, y) => (x.a.id + x.b.id < y.a.id + y.b.id ? -1 : 1));
    return out;
  }
}

/**
 * A Store with one ScopeSet bound: the scope-free method signatures the
 * standalone shell, MCP server, CLI and Google sync helpers call. Every
 * method forwards to the Store method of the same name with the bound
 * ScopeSet, so enforcement still happens in Store's SQL.
 */
export class ScopedStore {
  constructor(
    private readonly store: Store,
    readonly scope: ScopeSet,
  ) {}

  /** The binding Google sync must use (H8): read and write limited to this
   * binding's write scope, so a pull matches and a push sends only the
   * scope the Google account is bound to. ScopeDenied without a write
   * scope. */
  forSync(): ScopedStore {
    if (this.scope.write === undefined) throw new ScopeDenied("Google sync needs a write scope");
    return new ScopedStore(this.store, { read: [this.scope.write], write: this.scope.write });
  }

  listEvents() {
    return this.store.listEvents(this.scope);
  }
  upsertEvent(event: EventInput) {
    return this.store.upsertEvent(this.scope, event);
  }
  listOrganisations(opts?: { query?: string }) {
    return this.store.listOrganisations(this.scope, opts);
  }
  getOrganisation(id: string) {
    return this.store.getOrganisation(this.scope, id);
  }
  upsertOrganisation(input: OrganisationInput) {
    return this.store.upsertOrganisation(this.scope, input);
  }
  listIntros(contactId?: string) {
    return this.store.listIntros(this.scope, contactId);
  }
  upsertIntro(intro: IntroInput) {
    return this.store.upsertIntro(this.scope, intro);
  }
  list(): Contact[] {
    return this.store.list(this.scope);
  }
  upsert(c: Contact, guest?: GuestFields): Contact {
    return this.store.upsertDetailed(this.scope, c, { guest }).contact;
  }
  get(id: string): Contact | undefined {
    return this.store.get(this.scope, id);
  }
  delete(id: string): boolean {
    return this.store.delete(this.scope, id);
  }
  search(query: string, opts?: { verdict?: Verdict; limit?: number }): SearchResult[] {
    return this.store.search(this.scope, query, opts);
  }
  getSetting(key: string, fallback: string): string {
    return this.store.getSetting(this.scope, key, fallback);
  }
  setSetting(key: string, value: string): void {
    this.store.setSetting(this.scope, key, value);
  }
  getFollowUpConfig(): { windowDays: number; graceDays: number } {
    return this.store.getFollowUpConfig(this.scope);
  }
  setFollowUpConfig(cfg: { windowDays: number; graceDays: number }): void {
    this.store.setFollowUpConfig(this.scope, cfg);
  }
  getAppearance(): AppearanceConfig {
    return this.store.getAppearance(this.scope);
  }
  setAppearance(cfg: AppearanceConfig): void {
    this.store.setAppearance(this.scope, cfg);
  }
  getGoogleSyncState(): GoogleSyncState {
    return this.store.getGoogleSyncState(this.scope);
  }
  updateGoogleSyncState(patch: GoogleSyncState): GoogleSyncState {
    return this.store.updateGoogleSyncState(this.scope, patch);
  }
  needsFollowUp(withinDays?: number, graceDays?: number): Contact[] {
    return this.store.needsFollowUp(this.scope, withinDays, graceDays);
  }
  followupsDue(dueBefore: string): DueFollowup[] {
    return this.store.followupsDue(this.scope, dueBefore);
  }
  claimFollowups(now: string): DueFollowup[] {
    return this.store.claimFollowups(this.scope, now);
  }
  setVerdict(id: string, v: Verdict): void {
    this.store.setVerdict(this.scope, id, v);
  }
  setNextStep(id: string, next: string): void {
    this.store.setNextStep(this.scope, id, next);
  }
  logInteraction(i: Interaction): Interaction {
    return this.store.logInteraction(this.scope, i);
  }
  listInteractions(contactId: string): Interaction[] {
    return this.store.listInteractions(this.scope, contactId);
  }
  link(input: LinkInput): Link {
    return this.store.link(this.scope, input);
  }
  unlink(linkId: string): boolean {
    return this.store.unlink(this.scope, linkId);
  }
  links(contactId: string): Link[] {
    return this.store.links(this.scope, contactId);
  }
  connections(contactId: string, depth?: number): ConnectionHit[] {
    return this.store.connections(this.scope, contactId, depth);
  }
  candidates(contactId: string): LinkCandidate[] {
    return this.store.candidates(this.scope, contactId);
  }
}

/** Exported so the shell (src/shell/db-location.ts) can resolve/display this
 * same default without duplicating the path logic — Store itself still only
 * ever consults ROLODEX_DB / its constructor arg, never wizard-local config. */
export function defaultDbPath(): string {
  const home = process.env.HOME ?? ".";
  return `${home}/.local/share/rolodex/rolodex.db`;
}

/**
 * Row shape as returned by node:sqlite for the `contacts` table (all columns
 * are TEXT/NULL at the SQLite layer; `tags` is stored as a JSON array string
 * — this is the convention `upsert()` (saf-02) must also follow).
 */
interface ContactRow extends ProvenanceRow {
  fieldTrust: string | null;
  guestWhere: string | null;
  id: string;
  name: string;
  org: string | null;
  role: string | null;
  email: string | null;
  phone: string | null;
  emails: string | null;
  phones: string | null;
  handles: string;
  met: string | null;
  what: string | null;
  angle: string | null;
  verdict: Verdict;
  nextStep: string | null;
  tags: string | null;
  googleResourceName: string | null;
  googleEtag: string | null;
  createdAt: string;
  updatedAt: string;
  scopeKind: string;
  scopeId: string;
}

/** Row shape as returned by node:sqlite for the `interactions` table. */
interface InteractionRow extends ProvenanceRow {
  id: string;
  contactId: string;
  at: string;
  note: string;
  channel: string | null;
  followUpAt?: string | null;
}

function rowToInteraction(row: unknown): Interaction {
  const r = row as InteractionRow;
  return {
    ...provenance(r),
    id: r.id,
    contactId: r.contactId,
    at: r.at,
    note: r.note,
    channel: (r.channel ?? undefined) as Interaction["channel"],
    followUpAt: r.followUpAt ?? undefined,
  };
}

function contactValues(
  normalize: (value: string) => string | undefined,
  values?: string[], primary?: string, previous: string[] = [], preserveUnset = false,
): string[] {
  if (values) {
    // A standalone editor may round-trip the previous array with a new scalar.
    if (primary !== undefined && primary !== values[0] && values[0] === previous[0]) {
      return [primary, ...values.slice(1)];
    }
    return values;
  }
  if (primary === undefined && preserveUnset) return previous;
  const key = primary && normalize(primary);
  if (key && previous.slice(1).some((v) => normalize(v) === key)) return previous;
  return primary ? [primary, ...previous.slice(1)] : previous.slice(1);
}

function rowIdentities(r: ContactRow): Pick<Contact, "emails" | "phones" | "handles"> {
  return {
    emails: r.emails ? JSON.parse(r.emails) : r.email ? [r.email] : [],
    phones: r.phones ? JSON.parse(r.phones) : r.phone ? [r.phone] : [],
    handles: JSON.parse(r.handles),
  };
}

function rowToContact(row: unknown): Contact {
  const r = row as ContactRow;
  return {
    ...(r.guestWhere && { guestWhere: r.guestWhere }),
    ...(r.fieldTrust && { fieldTrust: JSON.parse(r.fieldTrust) }),
    ...provenance(r),
    id: r.id,
    name: r.name,
    org: r.org ?? undefined,
    role: r.role ?? undefined,
    email: r.email ?? undefined,
    phone: r.phone ?? undefined,
    ...rowIdentities(r),
    met: r.met ?? undefined,
    what: r.what ?? undefined,
    angle: r.angle ?? undefined,
    verdict: r.verdict,
    nextStep: r.nextStep ?? undefined,
    tags: r.tags ? (JSON.parse(r.tags) as string[]) : undefined,
    googleResourceName: r.googleResourceName ?? undefined,
    googleEtag: r.googleEtag ?? undefined,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

/** Row shape as returned by node:sqlite for the `links` table. */
interface LinkRow extends ProvenanceRow {
  id: string;
  fromContactId: string;
  toContactId: string | null;
  toOrg: string | null;
  toOrgId: string | null;
  predicate: LinkPredicate;
  note: string | null;
  assertedInKind: string;
  assertedInId: string;
  createdAt: string;
}

function rowToLink(row: unknown): Link {
  const r = row as LinkRow;
  return {
    ...provenance(r),
    id: r.id,
    fromContactId: r.fromContactId,
    toContactId: r.toContactId ?? undefined,
    toOrg: r.toOrg ?? undefined,
    toOrgId: r.toOrgId ?? undefined,
    predicate: r.predicate,
    note: r.note ?? undefined,
    assertedIn: `${r.assertedInKind}:${r.assertedInId}` as Scope,
    createdAt: r.createdAt,
  };
}
