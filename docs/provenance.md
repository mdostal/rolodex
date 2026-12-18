# Signed contact writes (PANT-2856)

Send a stable source with each upsert, log or link on the signed service.
The host supplies the authenticated caller in the signed body. Never derive
it from guest text, record fields or the optional source agent.

```json
{
  "caller": "cardea-demo",
  "source": {
    "system": "cardea", "install": "demo", "agent": "meeting",
    "kind": "guest", "ref": "session-1/guest-2", "at": "2026-12-16T15:00:00Z"
  },
  "contact": { "name": "Example" }
}
```

Install, agent and link are optional strings. Legacy requests receive a
generated reference and service identity. Send a stable ref for retries.
Search and get expose the latest source and both writer ids. Pre-migration
rows may lack attribution. Deleting a record releases its references.

## Checks and boundaries

- Exercise Cardea and GigRadar over signed HTTP. Keep the creator on edits.
- Serialize lookup and insert in SQLite. Partition references by record
  type, write scope and system. Keep old contact refs after later edits.
- Validate scope before replay. Never use a ref to retrieve a hidden edge.
  Reject a log or edge ref reused for another target.
- Preserve standalone data and legacy requests. Source metadata grants
  no access. Caller permissions belong to PANT-2864.
- Pantheon core owns the slot facade and public bus (cm-07). PANT-3008
  covers forwarding caller and source and publishing only the system
  alongside the existing event fields. Rolodex makes no callback.
