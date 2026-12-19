import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { generatedSource, SourceConflict, SourceSchema, withSource, type Writer } from "./provenance.js";
import { NotFound, scopeClause, type ParsedScope } from "./scope.js";
import { GuestOutput } from "./untrusted.js";

const label = z.string().trim().min(1);
const attendee = z.object({ contactId: z.string().min(1), role: label });
export const EventInputSchema = z.object({
  id: z.string().min(1).optional(),
  kind: z.enum(["meeting", "call", "conference", "meetup", "online"]),
  title: label,
  at: z.string().datetime({ offset: true }),
  where: label,
  url: z.string().url().optional(),
  note: z.string().optional(),
  /** Each attendee is due a follow-up then, until an interaction with them after the event. */
  followUpAt: z.string().datetime({ offset: true }).optional(),
  source: SourceSchema.optional(),
  attendees: z.array(attendee).refine(rows => new Set(rows.map(a => a.contactId)).size === rows.length,
    "duplicate attendee"),
});
export const EventSchema = EventInputSchema.extend({
  id: z.string(),
  source: SourceSchema,
  createdBy: label,
  updatedBy: label,
  // Historic notes have no reliable time or location.
  at: EventInputSchema.shape.at.nullable(),
  where: label.nullable(),
  attendees: z.array(attendee.extend({
    name: z.string().optional(),
    untrusted: GuestOutput.pick({ name: true }).optional(),
  }).refine(a => (a.name !== undefined) !== (a.untrusted?.name !== undefined))),
});
export type EventInput = z.infer<typeof EventInputSchema>;
export type NetworkingEvent = z.infer<typeof EventSchema>;

export function addMeetingNote(db: DatabaseSync, scope: ParsedScope, contactId: string, note: string) {
  const id = randomUUID();
  const source = generatedSource("meeting-note");
  db.prepare(`INSERT INTO events (id,scopeKind,scopeId,details,source,createdBy,updatedBy)
    VALUES (?,?,?,?,?,'user:local','user:local')`).run(id, scope.kind, scope.id,
    JSON.stringify({ kind: "meeting", title: "Meeting", at: null, where: null, note }), JSON.stringify(source));
  db.prepare("INSERT INTO event_attendees VALUES (?,?,'attendee')").run(id, contactId);
  return id;
}

export function migrateEvents(db: DatabaseSync) {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='events'").get()) {
      db.exec(`
        CREATE TABLE events (id TEXT PRIMARY KEY, scopeKind TEXT NOT NULL, scopeId TEXT NOT NULL,
          details TEXT NOT NULL, source TEXT NOT NULL, createdBy TEXT NOT NULL, updatedBy TEXT NOT NULL);
        CREATE INDEX events_scope ON events(scopeKind,scopeId);
        CREATE TABLE event_attendees (eventId TEXT NOT NULL, contactId TEXT NOT NULL, role TEXT NOT NULL,
          PRIMARY KEY(eventId,contactId));
        CREATE INDEX attendee_contact ON event_attendees(contactId);
        CREATE TRIGGER forget_attendance AFTER DELETE ON contacts BEGIN
          -- Include earlier notes after a contact has been linked to another event.
          DELETE FROM events WHERE id IN (SELECT eventId FROM event_attendees WHERE contactId=OLD.id)
            AND json_extract(details,'$.at') IS NULL
            AND NOT EXISTS (SELECT 1 FROM event_attendees WHERE eventId=events.id AND contactId<>OLD.id);
          DELETE FROM event_attendees WHERE contactId=OLD.id;
        END;
      `);
      // Before event IDs, labelled locations occupied met. Never publish
      // them as ordinary meeting notes during the upgrade.
      db.exec(`UPDATE contacts SET guestWhere=met, met=NULL,
        fieldTrust=json_remove(json_set(fieldTrust,'$.guestWhere',json_extract(fieldTrust,'$.met')),'$.met')
        WHERE json_extract(fieldTrust,'$.met') IS NOT NULL`);
      for (const row of db.prepare("SELECT id,met,scopeKind,scopeId FROM contacts WHERE met IS NOT NULL").all()) {
        const scope = { kind: row.scopeKind, id: row.scopeId } as ParsedScope;
        const eventId = row.met ? addMeetingNote(db, scope, String(row.id), String(row.met)) : null;
        db.prepare("UPDATE contacts SET met=? WHERE id=?").run(eventId, row.id!);
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function readEvents(db: DatabaseSync, scopes: ParsedScope[], id?: string): NetworkingEvent[] {
  const filter = scopeClause(scopes, "e");
  const rows = db.prepare(`SELECT e.*, (
    SELECT json_group_array(json(CASE WHEN json_extract(c.fieldTrust,'$.name') IS NULL
      THEN json_object('contactId',c.id,'name',c.name,'role',a.role)
      ELSE json_object('contactId',c.id,'role',a.role,'untrusted',json_object('name',
        json_set(json_extract(c.fieldTrust,'$.name'),'$.value',c.name))) END))
    FROM event_attendees a JOIN contacts c ON c.id=a.contactId
      AND c.scopeKind=e.scopeKind AND c.scopeId=e.scopeId WHERE a.eventId=e.id
    ) AS attendees FROM events e WHERE ${filter.sql} ${id === undefined ? "" : "AND e.id=?"}
    ORDER BY julianday(json_extract(e.details,'$.at')) DESC, e.id`)
    .all(...filter.params, ...(id === undefined ? [] : [id]));
  return rows.map(row => ({
    ...JSON.parse(String(row.details)), id: row.id, source: JSON.parse(String(row.source)),
    createdBy: row.createdBy, updatedBy: row.updatedBy, attendees: JSON.parse(String(row.attendees)),
  }));
}

export function saveEvent(db: DatabaseSync, scope: ParsedScope, input: EventInput, writer?: Writer) {
  const { id: requested, attendees, source, ...details } = EventInputSchema.parse(input);
  const actor = writer ?? { caller: "user:local", source: source ?? generatedSource("event") };
  const own = scopeClause([scope]);
  return withSource(db, "events", scope, actor, ({ caller, source }, previous) => {
    if (previous && requested && previous !== requested) throw new SourceConflict();
    const id = requested ?? previous ?? randomUUID();
    const result = db.prepare(`INSERT INTO events (id,scopeKind,scopeId,details,source,createdBy,updatedBy)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET details=excluded.details,
      source=excluded.source,updatedBy=excluded.updatedBy WHERE ${own.sql}`)
      .run(id, scope.kind, scope.id, JSON.stringify(details), JSON.stringify(source), caller, caller, ...own.params);
    if (!result.changes) throw new NotFound();
    db.prepare("DELETE FROM event_attendees WHERE eventId=?").run(id);
    const link = db.prepare(`UPDATE contacts SET met=coalesce(met,?) WHERE id=? AND ${own.sql}`);
    const insert = db.prepare("INSERT INTO event_attendees VALUES (?,?,?)");
    for (const a of attendees) {
      if (!link.run(id, a.contactId, ...own.params).changes) throw new NotFound();
      insert.run(id, a.contactId, a.role);
    }
    db.prepare(`UPDATE contacts SET met=NULL WHERE met=? AND ${own.sql}
      AND id NOT IN (SELECT contactId FROM event_attendees WHERE eventId=?)`).run(id, ...own.params, id);
    return readEvents(db, [scope], id)[0]!;
  });
}
