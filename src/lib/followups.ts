import type { DatabaseSync } from "node:sqlite";
import { scopeClause, type ParsedScope } from "./scope.js";

/**
 * Follow-ups that come due (PANT-2861). One due list fed by every record
 * that carries a `followUpAt`:
 *
 * - an interaction: one item for its card, closed by a later interaction on
 *   that card;
 * - an event: one item per attendee, closed by an interaction with that
 *   attendee logged after the event.
 *
 * Intros join the list once the intro entity exists (PANT-2860).
 *
 * An item fires once. `claimDue` records each due item in `followup_notices`
 * under its id and due time, so a second claim, from any process sharing the
 * database, returns nothing new. Moving the due time makes the item fire again.
 */
export interface DueFollowup {
  /** Stable item id: `interaction:<id>` or `event:<eventId>:<contactId>`. */
  id: string;
  kind: "interaction" | "event";
  contactId: string;
  dueAt: string;
  summary?: string;
  interactionId?: string;
  eventId?: string;
  /** When the item was first claimed (notified); unset until then. */
  notifiedAt?: string;
}

export function migrateFollowups(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS followup_notices (
    item TEXT NOT NULL, dueAt TEXT NOT NULL, notifiedAt TEXT NOT NULL, PRIMARY KEY (item, dueAt))`);
}

interface Row {
  id: string;
  kind: DueFollowup["kind"];
  contactId: string;
  dueAt: string;
  summary: string | null;
  interactionId: string | null;
  eventId: string | null;
  notifiedAt: string | null;
}

/** Open follow-ups in the readable scopes due at or before `dueBefore`,
 * oldest first. Times compare as instants, so mixed offsets order correctly. */
export function dueFollowups(db: DatabaseSync, readable: ParsedScope[], dueBefore: string): DueFollowup[] {
  const ic = scopeClause(readable, "c");
  const ec = scopeClause(readable, "c");
  const rows = db.prepare(`
    SELECT d.*, n.notifiedAt FROM (
      SELECT 'interaction:' || i.id AS id, 'interaction' AS kind, i.contactId, i.followUpAt AS dueAt,
        i.note AS summary, i.id AS interactionId, NULL AS eventId, i.rowid AS ord
      FROM interactions i JOIN contacts c ON c.id = i.contactId
      WHERE ${ic.sql} AND i.followUpAt IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM interactions later
          WHERE later.contactId = i.contactId AND julianday(later.at) > julianday(i.at))
      UNION ALL
      SELECT 'event:' || e.id || ':' || a.contactId, 'event', a.contactId, json_extract(e.details, '$.followUpAt'),
        json_extract(e.details, '$.title'), NULL, e.id, e.rowid
      FROM events e JOIN event_attendees a ON a.eventId = e.id
        JOIN contacts c ON c.id = a.contactId AND c.scopeKind = e.scopeKind AND c.scopeId = e.scopeId
      WHERE ${ec.sql} AND json_extract(e.details, '$.followUpAt') IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM interactions later
          WHERE later.contactId = a.contactId AND julianday(later.at) > julianday(json_extract(e.details, '$.at')))
    ) d LEFT JOIN followup_notices n ON n.item = d.id AND n.dueAt = d.dueAt
    WHERE julianday(d.dueAt) <= julianday(?)
    ORDER BY julianday(d.dueAt), d.kind, d.ord, d.id`)
    .all(...ic.params, ...ec.params, dueBefore) as unknown as Row[];
  return rows.map(r => ({
    id: r.id,
    kind: r.kind,
    contactId: r.contactId,
    dueAt: r.dueAt,
    ...(r.summary ? { summary: r.summary } : {}),
    ...(r.interactionId ? { interactionId: r.interactionId } : {}),
    ...(r.eventId ? { eventId: r.eventId } : {}),
    ...(r.notifiedAt ? { notifiedAt: r.notifiedAt } : {}),
  }));
}

/** Marks every due, not yet notified item as notified at `now` and returns
 * exactly those items. The caller fires one notification per returned item. */
export function claimDue(db: DatabaseSync, readable: ParsedScope[], now: string): DueFollowup[] {
  db.exec("BEGIN IMMEDIATE");
  try {
    const fresh = dueFollowups(db, readable, now).filter(f => !f.notifiedAt);
    const mark = db.prepare("INSERT OR IGNORE INTO followup_notices (item, dueAt, notifiedAt) VALUES (?, ?, ?)");
    for (const f of fresh) mark.run(f.id, f.dueAt, now);
    db.exec("COMMIT");
    return fresh.map(f => ({ ...f, notifiedAt: now }));
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
