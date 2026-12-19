import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { atomic, generatedSource, SourceConflict, SourceSchema, withSource, type Writer } from "./provenance.js";
import { NotFound, scopeClause, type ParsedScope } from "./scope.js";

const Id = z.string().min(1);
const text = z.string().trim().min(1);
export const INTRO_STATUSES = ["offered", "made", "followed_up", "closed"] as const;
export const IntroStatusSchema = z.enum(INTRO_STATUSES);
/** Where the intro happened: a stored event, or the thread or post it was made in. */
export const IntroWhereSchema = z.object({ event: Id.optional(), url: z.string().url().optional() }).strict()
  .refine(w => w.event !== undefined || w.url !== undefined, "where needs an event or a url");

/**
 * `introducer` introduced `a` to `b`. A missing introducer means the
 * operator made the intro; a missing `b` means `a` was introduced to the
 * operator. An update by ID or source reference only changes the fields it
 * sends; null clears an optional field.
 */
export const IntroInputSchema = z.object({
  id: Id.optional(),
  introducer: Id.nullable().optional(),
  a: Id.optional(),
  b: Id.nullable().optional(),
  at: z.string().datetime({ offset: true }).optional(),
  where: IntroWhereSchema.nullable().optional(),
  note: z.string().nullable().optional(),
  status: IntroStatusSchema.optional(),
  outcome: z.string().nullable().optional(),
  source: SourceSchema.optional(),
});
export type IntroInput = z.infer<typeof IntroInputSchema>;

const label = z.object({ trust: z.literal("untrusted"), writer: text });
export type NoteLabel = z.infer<typeof label>;
const party = z.object({
  contactId: Id,
  role: z.enum(["introducer", "a", "b"]),
  name: z.string().optional(),
  untrusted: z.object({ name: label.extend({ value: z.string() }) }).optional(),
});
export const IntroSchema = z.object({
  id: Id,
  introducer: Id.nullable(),
  a: Id,
  b: Id.nullable(),
  at: z.string().datetime({ offset: true }),
  where: IntroWhereSchema.nullable(),
  /** Omitted when an external caller wrote it; see `untrusted.note`. */
  note: z.string().optional(),
  untrusted: z.object({ note: label.extend({ value: z.string() }) }).optional(),
  status: IntroStatusSchema,
  outcome: z.string().nullable(),
  source: SourceSchema,
  createdBy: text,
  updatedBy: text,
  parties: z.array(party),
  /** Every status change, oldest first. */
  history: z.array(z.object({ status: IntroStatusSchema, outcome: z.string().nullable(), at: z.string(), by: text })),
});
export type Intro = z.infer<typeof IntroSchema>;

interface Details {
  at: string;
  where: z.infer<typeof IntroWhereSchema> | null;
  note: string | null;
  noteTrust?: NoteLabel;
  status: Intro["status"];
  outcome: string | null;
}

export function migrateIntros(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS intros (id TEXT PRIMARY KEY, scopeKind TEXT NOT NULL, scopeId TEXT NOT NULL,
      introducer TEXT, a TEXT NOT NULL, b TEXT, details TEXT NOT NULL,
      source TEXT NOT NULL, createdBy TEXT NOT NULL, updatedBy TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS intros_scope ON intros(scopeKind,scopeId);
    CREATE INDEX IF NOT EXISTS intros_introducer ON intros(introducer);
    CREATE INDEX IF NOT EXISTS intros_a ON intros(a);
    CREATE INDEX IF NOT EXISTS intros_b ON intros(b);
    CREATE TABLE IF NOT EXISTS intro_history (seq INTEGER PRIMARY KEY AUTOINCREMENT, introId TEXT NOT NULL,
      status TEXT NOT NULL, outcome TEXT, at TEXT NOT NULL, by TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS intro_history_intro ON intro_history(introId);
    CREATE TRIGGER IF NOT EXISTS intros_forget_history AFTER DELETE ON intros
    BEGIN DELETE FROM intro_history WHERE introId = OLD.id; END;
    CREATE TRIGGER IF NOT EXISTS intros_forget_contact AFTER DELETE ON contacts
    BEGIN DELETE FROM intros WHERE introducer = OLD.id OR a = OLD.id OR b = OLD.id; END;
  `);
}

/** Converts every legacy `introduced` link into a made intro. The link's
 * `from` card is the introducer and `to` was introduced to the operator.
 * Runs after migrateProvenance so source references move with the record. */
export function migrateIntroducedLinks(db: DatabaseSync) {
  const rows = db.prepare(`SELECT * FROM links WHERE predicate='introduced' AND toContactId IS NOT NULL`).all();
  if (!rows.length) return;
  atomic(db, () => {
    for (const row of rows) {
      const by = String(row.createdBy ?? "user:local");
      const details: Details = { at: String(row.createdAt), where: null, note: (row.note as string | null) ?? null,
        status: "made", outcome: null };
      db.prepare(`INSERT OR IGNORE INTO intros (id,scopeKind,scopeId,introducer,a,b,details,source,createdBy,updatedBy)
        VALUES (?,?,?,?,?,NULL,?,?,?,?)`).run(row.id!, row.assertedInKind!, row.assertedInId!, row.fromContactId!,
        row.toContactId!, JSON.stringify(details), String(row.source ?? JSON.stringify(generatedSource("intro"))),
        by, String(row.updatedBy ?? by));
      db.prepare("INSERT INTO intro_history (introId,status,outcome,at,by) VALUES (?,'made',NULL,?,?)")
        .run(row.id!, details.at, by);
      db.prepare(`INSERT OR IGNORE INTO intros_refs SELECT scopeKind,scopeId,system,ref,recordId
        FROM links_refs WHERE recordId=?`).run(row.id!);
      db.prepare("DELETE FROM links WHERE id=?").run(row.id!);
    }
  });
}

/** Intros in readable scopes whose parties are all readable, newest first. */
export function readIntros(db: DatabaseSync, scopes: ParsedScope[], filter: { id?: string; contactId?: string } = {}): Intro[] {
  const own = scopeClause(scopes, "i");
  const cards = scopeClause(scopes, "c");
  const where = [own.sql];
  const params: (string | null)[] = [...own.params];
  if (filter.id !== undefined) {
    where.push("i.id=?");
    params.push(filter.id);
  }
  if (filter.contactId !== undefined) {
    where.push("(i.introducer=? OR i.a=? OR i.b=?)");
    params.push(filter.contactId, filter.contactId, filter.contactId);
  }
  const rows = db.prepare(`SELECT i.* FROM intros i WHERE ${where.join(" AND ")}
    ORDER BY julianday(json_extract(i.details,'$.at')) DESC, i.id`).all(...params);
  const card = db.prepare(`SELECT c.id, c.name, json_extract(c.fieldTrust,'$.name') AS label
    FROM contacts c WHERE c.id=? AND ${cards.sql}`);
  const history = db.prepare("SELECT status,outcome,at,by FROM intro_history WHERE introId=? ORDER BY seq");
  const out: Intro[] = [];
  for (const row of rows) {
    const parties: Intro["parties"] = [];
    let hidden = false;
    for (const role of ["introducer", "a", "b"] as const) {
      const id = row[role] as string | null;
      if (!id) continue;
      const c = card.get(id, ...cards.params);
      if (!c) {
        hidden = true;
        break;
      }
      parties.push(c.label
        ? { contactId: id, role, untrusted: { name: { ...JSON.parse(String(c.label)), value: String(c.name) } } }
        : { contactId: id, role, name: String(c.name) });
    }
    if (hidden) continue;
    const { noteTrust, note, ...details } = JSON.parse(String(row.details)) as Details;
    out.push({
      id: String(row.id), introducer: (row.introducer as string | null) ?? null, a: String(row.a),
      b: (row.b as string | null) ?? null, ...details,
      ...(note !== null && (noteTrust ? { untrusted: { note: { value: note, ...noteTrust } } } : { note })),
      source: JSON.parse(String(row.source)), createdBy: String(row.createdBy), updatedBy: String(row.updatedBy),
      parties, history: history.all(row.id!) as Intro["history"],
    });
  }
  return out;
}

export class InvalidIntro extends Error {}

function stored(db: DatabaseSync, scope: ParsedScope, id: string) {
  const own = scopeClause([scope]);
  const row = db.prepare(`SELECT * FROM intros WHERE id=? AND ${own.sql}`).get(id, ...own.params);
  if (!row) return undefined;
  return { introducer: row.introducer as string | null, a: String(row.a), b: row.b as string | null,
    ...JSON.parse(String(row.details)) as Details };
}

/**
 * Creates or updates an intro in the write scope. Every party and the
 * event must live in that scope. A status or outcome change appends to the
 * history. `noteTrust` labels a note supplied by an external caller; an
 * unchanged note keeps its earlier label.
 */
export function saveIntro(db: DatabaseSync, scope: ParsedScope, input: IntroInput, writer?: Writer,
  opts: { noteTrust?: NoteLabel; now?: string } = {}): Intro {
  const { id: requested, source, ...patch } = IntroInputSchema.parse(input);
  const actor = writer ?? { caller: "user:local", source: source ?? generatedSource("intro") };
  const own = scopeClause([scope]);
  return withSource(db, "intros", scope, actor, ({ caller, editedBy, source }, previousId) => {
    if (previousId && requested && previousId !== requested) throw new SourceConflict();
    const id = requested ?? previousId ?? randomUUID();
    const prev = stored(db, scope, id);
    if (!prev && db.prepare("SELECT 1 FROM intros WHERE id=?").get(id)) throw new NotFound("intro not found");
    const next = {
      introducer: patch.introducer !== undefined ? patch.introducer : prev?.introducer ?? null,
      a: patch.a ?? prev?.a,
      b: patch.b !== undefined ? patch.b : prev?.b ?? null,
      at: patch.at ?? prev?.at,
      where: patch.where !== undefined ? patch.where : prev?.where ?? null,
      status: patch.status ?? prev?.status ?? "offered",
      outcome: patch.outcome !== undefined ? patch.outcome?.trim() || null : prev?.outcome ?? null,
    };
    if (!next.a || !next.at) throw new InvalidIntro("a new intro needs a and at");
    if (!next.introducer && !next.b) throw new InvalidIntro("an intro needs an introducer or b");
    const people = [next.introducer, next.a, next.b].filter((p): p is string => !!p);
    if (new Set(people).size !== people.length) throw new InvalidIntro("introducer, a and b must differ");
    const card = db.prepare(`SELECT 1 FROM contacts WHERE id=? AND ${own.sql}`);
    for (const p of people) if (!card.get(p, ...own.params)) throw new NotFound("contact not found");
    if (next.where?.event && !db.prepare(`SELECT 1 FROM events WHERE id=? AND ${own.sql}`).get(next.where.event, ...own.params))
      throw new NotFound("event not found");

    let note = prev?.note ?? null;
    let noteTrust = prev?.noteTrust;
    if (patch.note !== undefined) {
      const value = patch.note?.trim() ? patch.note : null;
      noteTrust = opts.noteTrust ?? (value !== null && prev?.noteTrust && prev.note?.trim() === value.trim()
        ? prev.noteTrust : undefined);
      note = value;
    }
    if (note === null) noteTrust = undefined;
    const details: Details = { at: next.at, where: next.where, note, ...(noteTrust && { noteTrust }),
      status: next.status, outcome: next.outcome };
    const by = editedBy ?? caller;
    db.prepare(`INSERT INTO intros (id,scopeKind,scopeId,introducer,a,b,details,source,createdBy,updatedBy)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET introducer=excluded.introducer, a=excluded.a,
      b=excluded.b, details=excluded.details, source=excluded.source, updatedBy=excluded.updatedBy`)
      .run(id, scope.kind, scope.id, next.introducer, next.a, next.b, JSON.stringify(details),
        JSON.stringify(source), caller, by);
    if (!prev || prev.status !== next.status || prev.outcome !== next.outcome) {
      db.prepare("INSERT INTO intro_history (introId,status,outcome,at,by) VALUES (?,?,?,?,?)")
        .run(id, next.status, next.outcome, opts.now ?? new Date().toISOString(), by);
    }
    return readIntros(db, [scope], { id })[0]!;
  });
}
