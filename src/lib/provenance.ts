import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { ParsedScope } from "./scope.js";

const label = z.string().trim().min(1);
export const SourceSchema = z.object({
  system: label,
  install: label.optional(),
  agent: label.optional(),
  kind: label,
  ref: label,
  at: z.string().datetime({ offset: true }),
  link: label.optional(),
});
export type Source = z.infer<typeof SourceSchema>;
export interface Writer {
  caller: string;
  editedBy?: string;
  source: Source;
}

export interface Provenance {
  source?: Source;
  createdBy?: string;
  updatedBy?: string;
}

export function generatedSource(kind: string, system = "rolodex"): Source {
  return { system, kind, ref: randomUUID(), at: new Date().toISOString() };
}

export class SourceConflict extends Error {
  constructor() {
    super("source reference already bound to a different target");
  }
}

const tables = ["contacts", "interactions", "links", "events", "intros", "organisations"] as const;
type Table = (typeof tables)[number];

export function migrateProvenance(db: DatabaseSync) {
  for (const table of tables) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all();
    // organisations is created by migrateOrganisations, which runs after this
    // and calls it again once the table exists.
    if (columns.length === 0) continue;
    for (const name of ["source", "createdBy", "updatedBy"]) {
      if (!columns.some((column) => column.name === name)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} TEXT`);
      }
    }
    // A card can accumulate refs across dedup matches and edits. Keep the
    // mappings separate from its latest source and release them on deletion.
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${table}_refs (
        scopeKind TEXT NOT NULL, scopeId TEXT NOT NULL, system TEXT NOT NULL,
        ref TEXT NOT NULL, recordId TEXT NOT NULL,
        PRIMARY KEY (scopeKind, scopeId, system, ref)
      );
      CREATE INDEX IF NOT EXISTS ${table}_refs_record ON ${table}_refs(recordId);
      CREATE TRIGGER IF NOT EXISTS ${table}_forget_refs AFTER DELETE ON ${table}
      BEGIN DELETE FROM ${table}_refs WHERE recordId = OLD.id; END;
    `);
  }
}

/** Serialize lookup, scoped mutation and registration across SQLite connections.
 * The callback must authorize the target even when a reference matches. */
export function withSource<T extends { id: string }>(
  db: DatabaseSync, table: Table, scope: ParsedScope, writer: Writer | undefined,
  write: (actor: Writer, previousId?: string) => T,
): T {
  const actor = writer ?? { caller: "user:local", source: generatedSource(table) };
  const key = [scope.kind, scope.id, actor.source.system, actor.source.ref];
  return atomic(db, () => {
    const previous = db.prepare(`SELECT recordId FROM ${table}_refs
      WHERE scopeKind = ? AND scopeId = ? AND system = ? AND ref = ?`).get(...key);
    const result = write(actor, previous?.recordId as string | undefined);
    if (previous && previous.recordId !== result.id) throw new SourceConflict();
    if (!previous) {
      db.prepare(`INSERT INTO ${table}_refs (scopeKind, scopeId, system, ref, recordId)
        VALUES (?, ?, ?, ?, ?)`).run(...key, result.id);
    }
    return result;
  });
}

// Reviewed writes register references and publish records in one transaction.
const active = new WeakSet<DatabaseSync>();
export function atomic<T>(db: DatabaseSync, work: () => T): T {
  if (active.has(db)) return work();
  db.exec("BEGIN IMMEDIATE");
  active.add(db);
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  } finally {
    active.delete(db);
  }
}

export interface ProvenanceRow {
  source: string | null;
  createdBy: string | null;
  updatedBy: string | null;
}

export function provenance(row: ProvenanceRow): Provenance {
  return {
    source: row.source ? JSON.parse(row.source) : undefined,
    createdBy: row.createdBy ?? undefined,
    updatedBy: row.updatedBy ?? undefined,
  };
}
