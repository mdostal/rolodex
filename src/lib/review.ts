import type { DatabaseSync } from "node:sqlite";
import { atomic, SourceConflict, type Writer } from "./provenance.js";
import { NotFound, parseScope, resolveScopeSet, scopeClause, type Scope, type ScopeSet } from "./scope.js";
import type { Contact, Interaction, Link } from "./types.js";
import type { IntroInput, NoteLabel } from "./intros.js";

export type Proposal = {
  scope: Scope;
  writer: Writer;
  publishedId?: string;
  state: "proposed" | "accepted" | "merged" | "rejected";
  history: { action: string; by: string; at: string; target?: string }[];
} & (
  | { kind: "contact"; record: Contact; updateId?: string }
  | { kind: "interaction"; record: Interaction }
  | { kind: "link"; record: Link }
  | { kind: "intro"; record: IntroInput & { id: string }; updateId?: string; noteTrust?: NoteLabel }
);

function decode(payload: unknown): Proposal {
  return JSON.parse(String(payload));
}

/** Keep drafts out of sync, FTS, graph traversal and reminder calculations. */
export class Reviews {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS reviews (
      id TEXT PRIMARY KEY, scopeKind TEXT NOT NULL, scopeId TEXT NOT NULL,
      kind TEXT NOT NULL, system TEXT NOT NULL, ref TEXT NOT NULL,
      state TEXT NOT NULL, payload TEXT NOT NULL,
      UNIQUE(scopeKind, scopeId, kind, system, ref)
    );
    CREATE INDEX IF NOT EXISTS reviews_queue ON reviews(state, scopeKind, scopeId)`);
  }

  list(scope: ScopeSet, state: Proposal["state"] = "proposed"): Proposal[] {
    const where = scopeClause(resolveScopeSet(scope).readable);
    return this.db.prepare(`SELECT payload FROM reviews WHERE state = ? AND ${where.sql} ORDER BY rowid`)
      .all(state, ...where.params).map(row => decode(row.payload));
  }

  submit(p: Proposal, visible: (item: Proposal) => boolean) {
    return atomic(this.db, () => {
      const { kind, id } = parseScope(p.scope);
      const key = [kind, id, p.kind, p.writer.source.system, p.writer.source.ref];
      const row = this.db.prepare(`SELECT payload FROM reviews WHERE scopeKind=? AND scopeId=?
        AND kind=? AND system=? AND ref=?`).get(...key);
      if (row) {
        const old = decode(row.payload);
        if (!visible(old)) throw new NotFound("proposal not found");
        if (old.writer.caller !== p.writer.caller ||
            (old.kind === "contact" && p.kind === "contact" && old.updateId !== p.updateId) ||
            (old.kind === "intro" && p.kind === "intro" && old.updateId !== p.updateId) ||
            (old.kind === "interaction" && p.kind === "interaction" && old.record.contactId !== p.record.contactId) ||
            (old.kind === "link" && p.kind === "link" && (old.record.fromContactId !== p.record.fromContactId ||
              old.record.toContactId !== p.record.toContactId || old.record.toOrg !== p.record.toOrg || old.record.toOrgId !== p.record.toOrgId ||
              old.record.predicate !== p.record.predicate))) throw new SourceConflict();
        return { item: old, created: false };
      }
      if (!visible(p)) throw new NotFound("proposal endpoint not found");
      this.db.prepare("INSERT INTO reviews VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(p.record.id, ...key, p.state, JSON.stringify(p));
      return { item: p, created: true };
    });
  }

  /** Drops `caller`'s own rows in `scope` that `match` selects, in any state; returns how many. */
  remove(scope: Scope, caller: string, match: (item: Proposal) => boolean): number {
    return atomic(this.db, () => {
      const where = scopeClause([parseScope(scope)]);
      const rows = this.db.prepare(`SELECT id, payload FROM reviews WHERE ${where.sql}`).all(...where.params);
      let removed = 0;
      for (const row of rows) {
        const item = decode(row.payload);
        if (item.writer.caller !== caller || !match(item)) continue;
        this.db.prepare("DELETE FROM reviews WHERE id=?").run(row.id as string);
        removed++;
      }
      return removed;
    });
  }

  decide(scope: Scope, id: string, change: (item: Proposal) => void) {
    return atomic(this.db, () => {
      const where = scopeClause([parseScope(scope)]);
      const row = this.db.prepare(`SELECT payload FROM reviews WHERE id=? AND ${where.sql}`).get(id, ...where.params);
      if (!row) throw new NotFound("proposal not found");
      const item = decode(row.payload);
      if (item.state !== "proposed") throw new ReviewConflict("proposal already reviewed");
      change(item);
      this.db.prepare("UPDATE reviews SET state=?, payload=? WHERE id=?").run(item.state, JSON.stringify(item), id);
      return item;
    });
  }
}

export class ReviewConflict extends Error {}
