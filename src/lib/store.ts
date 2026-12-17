import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import {
  INTRO_OUTCOMES,
  REFERRAL_STATUSES,
  TRUST_TIERS,
  type CandidatePair,
  type ConnectionHit,
  type Contact,
  type ContactMemory,
  type Interaction,
  type IntroOutcome,
  type Link,
  type LinkCandidate,
  type LinkPredicate,
  type ReferralAgreement,
  type ReferralIntro,
  type ReferralStatus,
  type SearchResult,
  type TrustTier,
  type Verdict,
} from "./types.js";
import { LOCAL_SCOPE } from "./local-scope.js";
import { normalizeEmail, normalizeName, normalizeOrg, normalizePhone } from "./dedupe.js";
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
  "introduced",
  "works_at",
  "reports_to",
  "colleague",
]);

const TRUST_TIER_SET: ReadonlySet<string> = new Set(TRUST_TIERS);
const REFERRAL_STATUS_SET: ReadonlySet<string> = new Set(REFERRAL_STATUSES);
const INTRO_OUTCOME_SET: ReadonlySet<string> = new Set(INTRO_OUTCOMES);
const SENTIMENTS: ReadonlySet<string> = new Set(["positive", "neutral", "negative"]);
const FAVORS: ReadonlySet<string> = new Set(["given", "received"]);

/** Predicates where "A p B" means the same as "B p A"; link() treats either
 * orientation as the same assertion. */
const SYMMETRIC_PREDICATES: ReadonlySet<string> = new Set<LinkPredicate>(["same_as", "knows", "colleague"]);

/** The single NotFound message link() uses for an endpoint card, whether it
 * is missing or unreadable — identical on purpose (no existence leak). */
const CONTACT_NOT_FOUND = "contact not found";

/** What link() takes: exactly one of toContactId / toOrg. */
export interface LinkInput {
  fromContactId: string;
  toContactId?: string;
  toOrg?: string;
  predicate: LinkPredicate;
  note?: string;
  createdBy?: string;
}

/** What updateMemory() changes. Omitted fields are left alone; a `null`
 * trustTier clears the tier. `addSources` appends (deduplicated). */
export interface ContactMemoryPatch {
  trustTier?: TrustTier | null;
  trustTierSetBy?: string;
  trustTierReason?: string;
  overlapFlags?: string[];
  addSources?: string[];
}

/** What upsertReferralAgreement() takes: an id updates, no id creates. */
export interface ReferralAgreementInput {
  id?: string;
  contactId: string;
  feePctMin?: number;
  feePctMax?: number;
  exclusive?: boolean;
  specialties?: string[];
  terms?: string;
  status?: ReferralStatus;
}

/** What logReferralIntro() takes. */
export interface ReferralIntroInput {
  id?: string;
  agreementId: string;
  introducedContactId?: string;
  outcome?: IntroOutcome;
  feeAmount?: number;
  note?: string;
  at?: string;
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
  constructor(path = process.env.ROLODEX_DB ?? defaultDbPath()) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 4000;");
    this.migrate();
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
        followUpAt TEXT, sentiment TEXT, favor TEXT,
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
      -- Memory layers (mnemosyne.layers.yaml). Each row hangs off one card and
      -- is reached only through a join to it, so it inherits the card's scope.
      CREATE TABLE IF NOT EXISTS contact_memory (
        contactId TEXT PRIMARY KEY, trustTier TEXT, trustTierSetBy TEXT, trustTierAt TEXT,
        trustTierReason TEXT, overlapFlags TEXT NOT NULL DEFAULT '[]', sources TEXT NOT NULL DEFAULT '[]',
        updatedAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS referral_agreements (
        id TEXT PRIMARY KEY, contactId TEXT NOT NULL, feePctMin REAL, feePctMax REAL,
        exclusive INTEGER NOT NULL DEFAULT 0, specialties TEXT NOT NULL DEFAULT '[]', terms TEXT,
        status TEXT NOT NULL DEFAULT 'active', createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS referral_agreements_contact ON referral_agreements(contactId);
      CREATE TABLE IF NOT EXISTS referral_intros (
        id TEXT PRIMARY KEY, agreementId TEXT NOT NULL, introducedContactId TEXT,
        outcome TEXT NOT NULL DEFAULT 'pending', feeAmount REAL, note TEXT, at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS referral_intros_agreement ON referral_intros(agreementId);
    `);
    // SQLite has no `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` — a database
    // file created before a column existed needs these run once to reach
    // the shape the CREATE TABLE above already gives a brand-new database.
    // Any ALTER that does run and fails is a genuine error and is thrown.
    //
    // scopeKind/scopeId (cm-02): a pre-scopes (v0.5) database's rows all
    // belong to the standalone book, so the NOT NULL DEFAULTs backfill every
    // existing row to `user:local` as part of the ALTER itself. New rows
    // always get an explicit scope from upsert().
    // Only columns the table is actually missing are ALTERed (checked via
    // PRAGMA table_info), rather than running every ALTER and catching
    // "duplicate column": that throw-and-catch made every Store open — and
    // every test that opens one — measurably slower as columns were added.
    const columnsOf = (table: string) =>
      new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
    const have = { contacts: columnsOf("contacts"), interactions: columnsOf("interactions") };
    for (const [table, column, ddl] of [
      ["contacts", "googleEtag", "ALTER TABLE contacts ADD COLUMN googleEtag TEXT"],
      // followUpAt (cm-04): when set, the interaction shows in the service
      // mode's followups until a later interaction on the same card.
      ["interactions", "followUpAt", "ALTER TABLE interactions ADD COLUMN followUpAt TEXT"],
      // sentiment/favor: the relationship-history memory layer.
      ["interactions", "sentiment", "ALTER TABLE interactions ADD COLUMN sentiment TEXT"],
      ["interactions", "favor", "ALTER TABLE interactions ADD COLUMN favor TEXT"],
      ["contacts", "scopeKind", `ALTER TABLE contacts ADD COLUMN scopeKind TEXT NOT NULL DEFAULT '${LOCAL_KIND}'`],
      ["contacts", "scopeId", `ALTER TABLE contacts ADD COLUMN scopeId TEXT NOT NULL DEFAULT '${LOCAL_ID}'`],
    ] as const) {
      if (!have[table].has(column)) this.db.exec(ddl);
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS contacts_scope ON contacts(scopeKind, scopeId)");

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
   *   phone digits (see normalizePhone).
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
   * upsert, which carries no verdict/met/angle/nextStep/Google ids, never
   * wipes them. The standalone surfaces keep upsert()'s replace semantics.
   */
  upsertDetailed(scope: ScopeSet, c: Contact, opts?: { preserveUnset?: boolean }): { contact: Contact; created: boolean } {
    const r = resolveScopeSet(scope);
    const w = this.requireWrite(r);
    const byId = c.id ? this.checkWritable(r, c.id) === "ok" : false;

    const own = scopeClause([w]);
    let existing: ContactRow | undefined;
    if (c.googleResourceName) {
      existing = this.db
        .prepare(`SELECT * FROM contacts WHERE googleResourceName = ? AND ${own.sql}`)
        .get(c.googleResourceName, ...own.params) as ContactRow | undefined;
    }
    const email = normalizeEmail(c.email);
    if (!existing && email) {
      existing = this.db
        .prepare(`SELECT * FROM contacts WHERE LOWER(TRIM(email)) = ? AND ${own.sql} ORDER BY rowid LIMIT 1`)
        .get(email, ...own.params) as ContactRow | undefined;
    }
    const phone = normalizePhone(c.phone);
    if (!existing && phone) {
      // Digit-normalization isn't expressible in portable SQLite without a
      // user-defined function (node:sqlite's db.function() is newer than this
      // repo's minimum Node), so candidates are narrowed in SQL to the write
      // scope and compared here.
      const candidates = this.db
        .prepare(`SELECT * FROM contacts WHERE phone IS NOT NULL AND ${own.sql} ORDER BY rowid`)
        .all(...own.params) as unknown as ContactRow[];
      existing = candidates.find((row) => normalizePhone(row.phone) === phone);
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
    if (target && opts?.preserveUnset) {
      const prev = rowToContact(target);
      const merged: Contact = { ...prev };
      for (const [k, v] of Object.entries(c)) if (v !== undefined && v !== "") (merged as unknown as Record<string, unknown>)[k] = v;
      c = merged;
    }

    // `|| ` (not `??`) on purpose: Contact's `id`/`createdAt` are typed as
    // required strings, so a caller that doesn't have one yet (a brand-new
    // contact) reaches for "" as the sentinel rather than omitting the key —
    // treat that the same as undefined/missing.
    const id = existing?.id || c.id || randomUUID();
    const now = new Date().toISOString();
    const createdAt = existing?.createdAt || c.createdAt || now;
    const tags = c.tags ? JSON.stringify(c.tags) : null;

    // INSERT .. ON CONFLICT(id) covers both the dedup-matched row above and a
    // direct edit (client round-trips the same id) — either way the primary
    // key collision drives the UPDATE branch, not a duplicate row. The
    // `WHERE` on the UPDATE branch refuses to touch a row in another scope.
    const info = this.db
      .prepare(
        `INSERT INTO contacts (id, name, org, role, email, phone, met, what, angle, verdict, nextStep, tags, googleResourceName, googleEtag, createdAt, updatedAt, scopeKind, scopeId)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name, org = excluded.org, role = excluded.role, email = excluded.email,
           phone = excluded.phone, met = excluded.met, what = excluded.what, angle = excluded.angle,
           verdict = excluded.verdict, nextStep = excluded.nextStep, tags = excluded.tags,
           googleResourceName = excluded.googleResourceName, googleEtag = excluded.googleEtag,
           createdAt = excluded.createdAt, updatedAt = excluded.updatedAt
         WHERE contacts.scopeKind = excluded.scopeKind AND contacts.scopeId = excluded.scopeId`,
      )
      .run(
        id,
        c.name,
        c.org ?? null,
        c.role ?? null,
        c.email ?? null,
        c.phone ?? null,
        c.met ?? null,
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
      );
    if (Number(info.changes) === 0) throw new ScopeDenied("card is outside the write scope");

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
    return row ? rowToContact(row) : undefined;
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
    // Memory rows hang off the card (same scope); an intro that merely
    // names this card as the introduced party keeps its record, minus the card.
    this.db.prepare("DELETE FROM contact_memory WHERE contactId = ?").run(id);
    this.db
      .prepare("DELETE FROM referral_intros WHERE agreementId IN (SELECT id FROM referral_agreements WHERE contactId = ?)")
      .run(id);
    this.db.prepare("DELETE FROM referral_agreements WHERE contactId = ?").run(id);
    this.db.prepare("UPDATE referral_intros SET introducedContactId = NULL WHERE introducedContactId = ?").run(id);
    this.db
      .prepare(`DELETE FROM interactions WHERE contactId IN (SELECT id FROM contacts WHERE id = ? AND ${own.sql})`)
      .run(id, ...own.params);
    const info = this.db.prepare(`DELETE FROM contacts WHERE id = ? AND ${own.sql}`).run(id, ...own.params);
    this.reindex();
    return Number(info.changes) > 0;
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
    const own = scopeClause([this.requireWrite(r)]);
    this.db
      .prepare(`UPDATE contacts SET ${column} = ?, updatedAt = ? WHERE id = ? AND ${own.sql}`)
      .run(value, new Date().toISOString(), id, ...own.params);
  }

  /** Persists a logged touchpoint against a card. Interactions belong to
   * their card's scope, so the card must exist in the write scope
   * (ScopeDenied otherwise). `note` is required (defensive re-check here
   * even though callers — e.g. the shell's log-interaction form — should
   * already validate non-empty before this is reached) and is trimmed
   * before storage. */
  logInteraction(scope: ScopeSet, i: Interaction): Interaction {
    const note = i.note?.trim();
    if (!note) {
      throw new Error("note is required");
    }
    const r = resolveScopeSet(scope);
    if (this.checkWritable(r, i.contactId) === "missing") {
      throw new ScopeDenied("interaction's card is not in the write scope");
    }
    if (i.sentiment !== undefined && !SENTIMENTS.has(i.sentiment)) throw new Error(`invalid sentiment ${JSON.stringify(i.sentiment)}`);
    if (i.favor !== undefined && !FAVORS.has(i.favor)) throw new Error(`invalid favor ${JSON.stringify(i.favor)}`);
    const id = i.id || randomUUID();
    const at = i.at || new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO interactions (id, contactId, at, note, channel, followUpAt, sentiment, favor) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, i.contactId, at, note, i.channel ?? null, i.followUpAt ?? null, i.sentiment ?? null, i.favor ?? null);
    const out: Interaction = { id, contactId: i.contactId, at, note, channel: i.channel, followUpAt: i.followUpAt };
    if (i.sentiment) out.sentiment = i.sentiment;
    if (i.favor) out.favor = i.favor;
    return out;
  }

  /**
   * Interactions in the readable scopes whose `followUpAt` is at or before
   * `dueBefore` (ISO) and that no later interaction on the same card has
   * superseded — a later touch is the follow-up happening. Oldest due
   * first. Reached through the card join, so scope applies as everywhere.
   */
  followupsDue(scope: ScopeSet, dueBefore: string): Interaction[] {
    const r = resolveScopeSet(scope);
    const where = scopeClause(r.readable, "c");
    const rows = this.db
      .prepare(
        `SELECT i.* FROM interactions i JOIN contacts c ON c.id = i.contactId
         WHERE ${where.sql}
           AND i.followUpAt IS NOT NULL AND i.followUpAt <= ?
           AND NOT EXISTS (SELECT 1 FROM interactions later WHERE later.contactId = i.contactId AND later.at > i.at)
         ORDER BY i.followUpAt ASC, i.rowid ASC`,
      )
      .all(...where.params, dueBefore);
    return rows.map(rowToInteraction);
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
  link(scope: ScopeSet, input: LinkInput): Link {
    if (!LINK_PREDICATES.has(input.predicate)) throw new Error(`invalid predicate ${JSON.stringify(input.predicate)}`);
    const hasTo = !!input.toContactId;
    const hasOrg = input.toOrg !== undefined && input.toOrg !== null;
    if (hasTo === hasOrg) throw new Error("a link needs exactly one of toContactId or toOrg");
    let toOrg: string | undefined;
    if (hasOrg) {
      if (input.predicate !== "works_at") throw new Error("toOrg is only valid for works_at");
      toOrg = normalizeOrg(input.toOrg);
      if (!toOrg) throw new Error("toOrg must not be blank");
    }
    if (hasTo && input.toContactId === input.fromContactId) throw new Error("a card cannot link to itself");

    const r = resolveScopeSet(scope);
    const w = this.requireWrite(r);
    if (!this.get(scope, input.fromContactId)) throw new NotFound(CONTACT_NOT_FOUND);
    if (hasTo && !this.get(scope, input.toContactId!)) throw new NotFound(CONTACT_NOT_FOUND);

    // Same assertion in the same scope already? Both endpoints and the
    // asserting scope are readable here, so this lookup reveals nothing.
    const mine = "l.assertedInKind = ? AND l.assertedInId = ? AND l.predicate = ?";
    const mineParams = [w.kind, w.id, input.predicate];
    let existing: Link | undefined;
    if (toOrg) {
      existing = this.visibleLinks(r, `${mine} AND l.fromContactId = ? AND l.toOrg = ?`, [
        ...mineParams,
        input.fromContactId,
        toOrg,
      ])[0];
    } else {
      const either = SYMMETRIC_PREDICATES.has(input.predicate)
        ? " OR (l.fromContactId = ? AND l.toContactId = ?)"
        : "";
      const params = [...mineParams, input.fromContactId, input.toContactId!];
      if (either) params.push(input.toContactId!, input.fromContactId);
      existing = this.visibleLinks(r, `${mine} AND ((l.fromContactId = ? AND l.toContactId = ?)${either})`, params)[0];
    }
    if (existing) return existing;

    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO links (id, fromContactId, toContactId, toOrg, predicate, note, assertedInKind, assertedInId, createdAt, createdBy)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.fromContactId,
        input.toContactId ?? null,
        toOrg ?? null,
        input.predicate,
        input.note?.trim() || null,
        w.kind,
        w.id,
        new Date().toISOString(),
        input.createdBy ?? null,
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

  /** Visible `works_at` links to an org (matched by normalizeOrg), i.e.
   * the readable cards asserted to work there. */
  linksToOrg(scope: ScopeSet, org: string): Link[] {
    const key = normalizeOrg(org);
    if (!key) return [];
    return this.visibleLinks(resolveScopeSet(scope), "l.toOrg = ?", [key]);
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
   * same normalized email, same normalized phone, or same normalized name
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
    const email = normalizeEmail(me.email);
    const phone = normalizePhone(me.phone);
    const name = normalizeName(me.name);
    const org = normalizeOrg(me.org);
    const out: LinkCandidate[] = [];
    for (const c of this.list(scope)) {
      if (c.id === contactId || linked.has(c.id)) continue;
      const reasons: LinkCandidate["reasons"] = [];
      if (email && normalizeEmail(c.email) === email) reasons.push("email");
      if (phone && normalizePhone(c.phone) === phone) reasons.push("phone");
      if (name && org && normalizeName(c.name) === name && normalizeOrg(c.org) === org) reasons.push("name+org");
      if (reasons.length) out.push({ contact: c, reasons });
    }
    return out;
  }

  /**
   * Every possible `same_as` pair among the readable cards, by the same
   * rules as candidates() (normalized email, phone, or name+org), each pair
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
    const bucket = (reason: LinkCandidate["reasons"][number], key: (c: Contact) => string | undefined) => {
      const groups = new Map<string, string[]>();
      for (const c of cards) {
        const k = key(c);
        if (!k) continue;
        const g = groups.get(k);
        if (g) g.push(c.id);
        else groups.set(k, [c.id]);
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
    bucket("email", (c) => normalizeEmail(c.email) || undefined);
    bucket("phone", (c) => normalizePhone(c.phone) || undefined);
    bucket("name+org", (c) => {
      const name = normalizeName(c.name);
      const org = normalizeOrg(c.org);
      return name && org ? `${name}\u0000${org}` : undefined;
    });
    const out: CandidatePair[] = [];
    const order: LinkCandidate["reasons"] = ["email", "phone", "name+org"];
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

  // -------------------------------------------------------------------------
  // Memory layers (mnemosyne.layers.yaml): relationship memory beside each
  // card (trust tier, overlap flags, provenance) and referral agreements.
  // Every row is reached through a join to its card, so the card's scope
  // governs it exactly as it governs interactions.
  // -------------------------------------------------------------------------

  /** The card's relationship memory, or undefined when the card is missing
   * or unreadable. A readable card with nothing recorded yet gets an empty
   * memory (no tier, no flags, no sources). */
  getMemory(scope: ScopeSet, contactId: string): ContactMemory | undefined {
    return this.memories(scope, [contactId]).get(contactId);
  }

  /** Relationship memory for each readable card among `contactIds` (every
   * readable card when omitted). Unreadable and missing ids are absent. */
  memories(scope: ScopeSet, contactIds?: readonly string[]): Map<string, ContactMemory> {
    const r = resolveScopeSet(scope);
    const where = scopeClause(r.readable, "c");
    const out = new Map<string, ContactMemory>();
    const select = `SELECT c.id AS cardId, m.* FROM contacts c LEFT JOIN contact_memory m ON m.contactId = c.id WHERE ${where.sql}`;
    const add = (rows: unknown[]) => {
      for (const row of rows as Array<MemoryRow & { cardId: string }>) out.set(row.cardId, rowToMemory(row.cardId, row));
    };
    if (contactIds === undefined) {
      add(this.db.prepare(select).all(...where.params));
      return out;
    }
    const unique = [...new Set(contactIds)];
    for (let i = 0; i < unique.length; i += 400) {
      const chunk = unique.slice(i, i + 400);
      add(this.db.prepare(`${select} AND c.id IN (${chunk.map(() => "?").join(",")})`).all(...where.params, ...chunk));
    }
    return out;
  }

  /** Changes a card's relationship memory. The card must be in the write
   * scope (ScopeDenied otherwise, including when it does not exist). A
   * tier change stamps trustTierAt; overlap flags are trimmed, lowercased
   * and deduplicated; sources only ever grow. */
  updateMemory(scope: ScopeSet, contactId: string, patch: ContactMemoryPatch): ContactMemory {
    const r = resolveScopeSet(scope);
    if (this.checkWritable(r, contactId) === "missing") throw new ScopeDenied("card is not in the write scope");
    if (patch.trustTier !== undefined && patch.trustTier !== null && !TRUST_TIER_SET.has(patch.trustTier)) {
      throw new Error(`invalid trust tier ${JSON.stringify(patch.trustTier)}: expected one of ${TRUST_TIERS.join("|")}`);
    }
    const prev = this.getMemory(scope, contactId)!;
    const now = new Date().toISOString();
    const next: ContactMemory = { ...prev, updatedAt: now };
    if (patch.trustTier !== undefined) {
      if (patch.trustTier === null) {
        delete next.trustTier;
        delete next.trustTierSetBy;
        delete next.trustTierReason;
        delete next.trustTierAt;
      } else {
        next.trustTier = patch.trustTier;
        next.trustTierSetBy = patch.trustTierSetBy?.trim() || undefined;
        next.trustTierReason = patch.trustTierReason?.trim() || undefined;
        next.trustTierAt = now;
      }
    }
    if (patch.overlapFlags !== undefined) next.overlapFlags = normalizeFlags(patch.overlapFlags);
    if (patch.addSources?.length) {
      const sources = [...prev.sources];
      for (const s of patch.addSources) {
        const t = s.trim();
        if (t && !sources.includes(t)) sources.push(t);
      }
      next.sources = sources;
    }
    this.db
      .prepare(
        `INSERT INTO contact_memory (contactId, trustTier, trustTierSetBy, trustTierAt, trustTierReason, overlapFlags, sources, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(contactId) DO UPDATE SET
           trustTier = excluded.trustTier, trustTierSetBy = excluded.trustTierSetBy, trustTierAt = excluded.trustTierAt,
           trustTierReason = excluded.trustTierReason, overlapFlags = excluded.overlapFlags, sources = excluded.sources,
           updatedAt = excluded.updatedAt`,
      )
      .run(
        contactId,
        next.trustTier ?? null,
        next.trustTierSetBy ?? null,
        next.trustTierAt ?? null,
        next.trustTierReason ?? null,
        JSON.stringify(next.overlapFlags),
        JSON.stringify(next.sources),
        now,
      );
    return this.getMemory(scope, contactId)!;
  }

  /** Creates (no id) or updates (id) a referral agreement with a partner
   * card. The partner card — and, on update, the agreement's current card —
   * must be in the write scope. Fees are percentages in [0, 100] with
   * min <= max. */
  upsertReferralAgreement(scope: ScopeSet, input: ReferralAgreementInput): ReferralAgreement {
    const r = resolveScopeSet(scope);
    if (this.checkWritable(r, input.contactId) === "missing") throw new ScopeDenied("card is not in the write scope");
    for (const [k, v] of [["feePctMin", input.feePctMin], ["feePctMax", input.feePctMax]] as const) {
      if (v !== undefined && (!Number.isFinite(v) || v < 0 || v > 100)) throw new Error(`${k} must be a percentage between 0 and 100`);
    }
    if (input.feePctMin !== undefined && input.feePctMax !== undefined && input.feePctMin > input.feePctMax) {
      throw new Error("feePctMin must not exceed feePctMax");
    }
    if (input.status !== undefined && !REFERRAL_STATUS_SET.has(input.status)) {
      throw new Error(`invalid status ${JSON.stringify(input.status)}: expected one of ${REFERRAL_STATUSES.join("|")}`);
    }
    const now = new Date().toISOString();
    let prev: ReferralAgreement | undefined;
    if (input.id) {
      // scope-check: unscoped by design — the owning card is checked next,
      // the same load-then-refuse pattern as ownerOf().
      const row = this.db.prepare("SELECT contactId FROM referral_agreements WHERE id = ?").get(input.id) as
        | { contactId: string }
        | undefined;
      if (row) {
        if (this.checkWritable(r, row.contactId) === "missing") throw new ScopeDenied("agreement is outside the write scope");
        prev = this.referralAgreements(scope).find((a) => a.id === input.id);
      }
    }
    const id = input.id || randomUUID();
    const specialties = [...new Set((input.specialties ?? prev?.specialties ?? []).map((s) => s.trim()).filter(Boolean))];
    this.db
      .prepare(
        `INSERT INTO referral_agreements (id, contactId, feePctMin, feePctMax, exclusive, specialties, terms, status, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           contactId = excluded.contactId, feePctMin = excluded.feePctMin, feePctMax = excluded.feePctMax,
           exclusive = excluded.exclusive, specialties = excluded.specialties, terms = excluded.terms,
           status = excluded.status, updatedAt = excluded.updatedAt`,
      )
      .run(
        id,
        input.contactId,
        input.feePctMin ?? prev?.feePctMin ?? null,
        input.feePctMax ?? prev?.feePctMax ?? null,
        (input.exclusive ?? prev?.exclusive ?? false) ? 1 : 0,
        JSON.stringify(specialties),
        input.terms?.trim() || prev?.terms || null,
        input.status ?? prev?.status ?? "active",
        prev?.createdAt ?? now,
        now,
      );
    return this.referralAgreements(scope).find((a) => a.id === id)!;
  }

  /** Referral agreements whose partner card is readable, oldest first. */
  referralAgreements(scope: ScopeSet, opts?: { contactId?: string; status?: ReferralStatus }): ReferralAgreement[] {
    const r = resolveScopeSet(scope);
    const where = scopeClause(r.readable, "c");
    const extra: string[] = [];
    const params: string[] = [];
    if (opts?.contactId) {
      extra.push("a.contactId = ?");
      params.push(opts.contactId);
    }
    if (opts?.status) {
      extra.push("a.status = ?");
      params.push(opts.status);
    }
    const rows = this.db
      .prepare(
        `SELECT a.* FROM referral_agreements a JOIN contacts c ON c.id = a.contactId
         WHERE ${where.sql}${extra.length ? ` AND ${extra.join(" AND ")}` : ""}
         ORDER BY a.createdAt, a.rowid`,
      )
      .all(...where.params, ...params);
    return rows.map(rowToAgreement);
  }

  /** Records an intro made under an agreement. The agreement's partner card
   * must be in the write scope; the introduced card, when given, must be
   * readable (NotFound otherwise, the same for missing and unreadable). */
  logReferralIntro(scope: ScopeSet, input: ReferralIntroInput): ReferralIntro {
    const agreement = this.referralAgreements(scope).find((a) => a.id === input.agreementId);
    if (!agreement) throw new NotFound("agreement not found");
    const r = resolveScopeSet(scope);
    if (this.checkWritable(r, agreement.contactId) === "missing") throw new ScopeDenied("agreement is outside the write scope");
    if (input.introducedContactId && !this.get(scope, input.introducedContactId)) throw new NotFound(CONTACT_NOT_FOUND);
    if (input.outcome !== undefined && !INTRO_OUTCOME_SET.has(input.outcome)) {
      throw new Error(`invalid outcome ${JSON.stringify(input.outcome)}: expected one of ${INTRO_OUTCOMES.join("|")}`);
    }
    if (input.feeAmount !== undefined && (!Number.isFinite(input.feeAmount) || input.feeAmount < 0)) {
      throw new Error("feeAmount must be a non-negative number");
    }
    const id = input.id || randomUUID();
    this.db
      .prepare(
        `INSERT INTO referral_intros (id, agreementId, introducedContactId, outcome, feeAmount, note, at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET outcome = excluded.outcome, feeAmount = excluded.feeAmount, note = excluded.note`,
      )
      .run(
        id,
        input.agreementId,
        input.introducedContactId ?? null,
        input.outcome ?? "pending",
        input.feeAmount ?? null,
        input.note?.trim() || null,
        input.at || new Date().toISOString(),
      );
    return this.referralIntros(scope, input.agreementId).find((i) => i.id === id)!;
  }

  /** Intros under a readable agreement, oldest first. An introduced card
   * the caller cannot read is left off the intro (omitted, not stubbed). */
  referralIntros(scope: ScopeSet, agreementId: string): ReferralIntro[] {
    const r = resolveScopeSet(scope);
    const owner = scopeClause(r.readable, "c");
    const introduced = scopeClause(r.readable, "t");
    const rows = this.db
      .prepare(
        `SELECT i.*, CASE WHEN t.id IS NOT NULL AND ${introduced.sql} THEN i.introducedContactId END AS visibleIntroduced
         FROM referral_intros i
         JOIN referral_agreements a ON a.id = i.agreementId
         JOIN contacts c ON c.id = a.contactId
         LEFT JOIN contacts t ON t.id = i.introducedContactId
         WHERE i.agreementId = ? AND ${owner.sql}
         ORDER BY i.at, i.rowid`,
      )
      .all(...introduced.params, agreementId, ...owner.params);
    return rows.map(rowToIntro);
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

  list(): Contact[] {
    return this.store.list(this.scope);
  }
  upsert(c: Contact): Contact {
    return this.store.upsert(this.scope, c);
  }
  upsertDetailed(c: Contact, opts?: { preserveUnset?: boolean }): { contact: Contact; created: boolean } {
    return this.store.upsertDetailed(this.scope, c, opts);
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
  getMemory(contactId: string): ContactMemory | undefined {
    return this.store.getMemory(this.scope, contactId);
  }
  memories(contactIds?: readonly string[]): Map<string, ContactMemory> {
    return this.store.memories(this.scope, contactIds);
  }
  updateMemory(contactId: string, patch: ContactMemoryPatch): ContactMemory {
    return this.store.updateMemory(this.scope, contactId, patch);
  }
  upsertReferralAgreement(input: ReferralAgreementInput): ReferralAgreement {
    return this.store.upsertReferralAgreement(this.scope, input);
  }
  referralAgreements(opts?: { contactId?: string; status?: ReferralStatus }): ReferralAgreement[] {
    return this.store.referralAgreements(this.scope, opts);
  }
  logReferralIntro(input: ReferralIntroInput): ReferralIntro {
    return this.store.logReferralIntro(this.scope, input);
  }
  referralIntros(agreementId: string): ReferralIntro[] {
    return this.store.referralIntros(this.scope, agreementId);
  }
  /** The owning scope of each readable card (see Store.scopesOf). */
  scopesOf(contactIds: readonly string[]): Map<string, Scope> {
    return this.store.scopesOf(this.scope, contactIds);
  }
  linksToOrg(org: string): Link[] {
    return this.store.linksToOrg(this.scope, org);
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
interface ContactRow {
  id: string;
  name: string;
  org: string | null;
  role: string | null;
  email: string | null;
  phone: string | null;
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
interface InteractionRow {
  id: string;
  contactId: string;
  at: string;
  note: string;
  channel: string | null;
  followUpAt?: string | null;
  sentiment?: string | null;
  favor?: string | null;
}

function rowToInteraction(row: unknown): Interaction {
  const r = row as InteractionRow;
  return {
    id: r.id,
    contactId: r.contactId,
    at: r.at,
    note: r.note,
    channel: (r.channel ?? undefined) as Interaction["channel"],
    followUpAt: r.followUpAt ?? undefined,
    ...(r.sentiment ? { sentiment: r.sentiment as Interaction["sentiment"] } : {}),
    ...(r.favor ? { favor: r.favor as Interaction["favor"] } : {}),
  };
}

/** Overlap flags: trimmed, lowercased, deduplicated, blanks dropped. */
function normalizeFlags(flags: readonly string[]): string[] {
  return [...new Set(flags.map((f) => f.trim().toLowerCase()).filter(Boolean))];
}

/** Row shape for `contact_memory` (all columns null on a LEFT JOIN miss). */
interface MemoryRow {
  trustTier: string | null;
  trustTierSetBy: string | null;
  trustTierAt: string | null;
  trustTierReason: string | null;
  overlapFlags: string | null;
  sources: string | null;
  updatedAt: string | null;
}

function rowToMemory(contactId: string, r: MemoryRow): ContactMemory {
  const m: ContactMemory = {
    contactId,
    overlapFlags: r.overlapFlags ? (JSON.parse(r.overlapFlags) as string[]) : [],
    sources: r.sources ? (JSON.parse(r.sources) as string[]) : [],
  };
  if (r.trustTier) m.trustTier = r.trustTier as TrustTier;
  if (r.trustTierSetBy) m.trustTierSetBy = r.trustTierSetBy;
  if (r.trustTierAt) m.trustTierAt = r.trustTierAt;
  if (r.trustTierReason) m.trustTierReason = r.trustTierReason;
  if (r.updatedAt) m.updatedAt = r.updatedAt;
  return m;
}

interface AgreementRow {
  id: string;
  contactId: string;
  feePctMin: number | null;
  feePctMax: number | null;
  exclusive: number;
  specialties: string;
  terms: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
}

function rowToAgreement(row: unknown): ReferralAgreement {
  const r = row as AgreementRow;
  const a: ReferralAgreement = {
    id: r.id,
    contactId: r.contactId,
    exclusive: r.exclusive === 1,
    specialties: JSON.parse(r.specialties) as string[],
    status: r.status as ReferralStatus,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
  if (r.feePctMin !== null) a.feePctMin = r.feePctMin;
  if (r.feePctMax !== null) a.feePctMax = r.feePctMax;
  if (r.terms) a.terms = r.terms;
  return a;
}

interface IntroRow {
  id: string;
  agreementId: string;
  visibleIntroduced: string | null;
  outcome: string;
  feeAmount: number | null;
  note: string | null;
  at: string;
}

function rowToIntro(row: unknown): ReferralIntro {
  const r = row as IntroRow;
  const i: ReferralIntro = { id: r.id, agreementId: r.agreementId, outcome: r.outcome as IntroOutcome, at: r.at };
  if (r.visibleIntroduced) i.introducedContactId = r.visibleIntroduced;
  if (r.feeAmount !== null) i.feeAmount = r.feeAmount;
  if (r.note) i.note = r.note;
  return i;
}

function rowToContact(row: unknown): Contact {
  const r = row as ContactRow;
  return {
    id: r.id,
    name: r.name,
    org: r.org ?? undefined,
    role: r.role ?? undefined,
    email: r.email ?? undefined,
    phone: r.phone ?? undefined,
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
interface LinkRow {
  id: string;
  fromContactId: string;
  toContactId: string | null;
  toOrg: string | null;
  predicate: LinkPredicate;
  note: string | null;
  assertedInKind: string;
  assertedInId: string;
  createdAt: string;
  createdBy: string | null;
}

function rowToLink(row: unknown): Link {
  const r = row as LinkRow;
  return {
    id: r.id,
    fromContactId: r.fromContactId,
    toContactId: r.toContactId ?? undefined,
    toOrg: r.toOrg ?? undefined,
    predicate: r.predicate,
    note: r.note ?? undefined,
    assertedIn: `${r.assertedInKind}:${r.assertedInId}` as Scope,
    createdAt: r.createdAt,
    createdBy: r.createdBy ?? undefined,
  };
}
