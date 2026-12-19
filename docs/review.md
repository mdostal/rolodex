# Signed record review (PANT-2858)

The host signs the caller and scopes. It must strip client-supplied identity.
Legacy calls without a caller retain the trusted host path. Explicit callers
other than operator enter review unless granted immediate writes for the
specific scope. Cardea and GigRadar permissions are tracked in PANT-2864.

Keep pending and rejected records outside live tables. Otherwise email
dedup can change an accepted card, or a pending interaction can suppress
a real reminder. Check signed HTTP reads, scoped replay, operator edits,
atomic acceptance, same_as merges, stored rejections and restart behavior.
Require accepted endpoints before publishing edges or interactions.

## Operator workflow

Use the usual signed POST requests with the scope header. The service
token belongs only to the trusted host. The host must supply the authenticated
caller on every agent write. A caller with the service token can impersonate
the operator. Never distribute it to individual agents.

1. Send a [signed write](provenance.md) with caller `cardea-a`. The response
   includes `reviewState` and a proposal ID. Use a stable source reference
   for retries. Send logs and links after their contact endpoints are accepted.
2. POST `{}` to `/v1/reviews` to list proposed records in readable scopes.
   For a single contact, `get` and `search` also support `includeProposed: true`.
   Default reads, reminders and graph traversal use accepted records.
3. POST to `/v1/review` with the proposal's write scope. To correct a name,
   send `{"caller":"operator","id":"…","action":"edit","contact":{"name":"Ada"}}`.
   An edit leaves the record proposed. Use the corresponding interaction
   fields or link predicate for other kinds. An intro proposal (from
   `upsertIntro`) takes `"intro":{"status":"made","note":"…"}`; its note
   stays labelled untrusted until an operator edit rewrites it.
4. Send `{"caller":"operator","id":"…","action":"accept"}` to publish,
   or change the action to `reject` to retain the submission off the live list.
   For a new contact, `merge` also takes `target`, a readable accepted contact
   ID. Both cards remain, joined by a symmetric `same_as` link. Matching email
   or phone alone never overwrites an existing card. An explicit update
   names the existing card in the original upsert. The decision returns
   `publishedId` for the live record.
5. Inspect history via `/v1/reviews` with `{"caller":"operator","state":"rejected"}`,
   or select `accepted` or `merged`. Each decision records actor, action and time.
   A rejected `same_as` proposal counts as a rejected candidate when both
   endpoints and the assertion scope are readable. A live confirmation wins.

## Taking back a submission (PANT-3057)

A caller other than the operator may send `delete` for a record it created
itself, in its own write scope. A pending proposal is withdrawn. An
accepted card is deleted with the caller's own logs, links and review
history for it, so the same source can be offered again as new. The
caller is refused with 403 for a card it did not create, and with 409
when anyone else has changed the card since: an operator edit before or
after acceptance, or someone else's log, link or intro on it. Only the
operator deletes such a card. A grant does not widen this; the operator
and legacy calls without a caller still delete any card in the write scope.

Set `ROLODEX_AUTO_ACCEPT` on the service to a JSON map such as
`{"trusted-import":["client:a"]}` to allow immediate writes only for that
caller in that scope. The default map is empty. This never adds scopes or
review privileges. Keep this setting separate from submitted record data.
