# Rolodex service callers (PANT-2864)

## Access plan and verification

Keep the core-api signer private. A standalone client can sign arbitrary
headers with its own key, so check every read and write against the key's
grant, then bind writer identity before review (PANT-2858). Deny new
operations until explicitly granted. Test with independently signed HTTP
calls against SQLite, including mixed reads, a different write tenant,
operator impersonation, duplicate credentials and GigRadar writes.
Pantheon owns its registry and route checks separately.

## Tokens and Portunus selectors

Replace `<install>` with one lower-case installation slug. Use independent
random credentials for every row and installation. Never give a client the
unrestricted host signer. Keep secret values out of environment variables,
arguments, logs and source control.

| Consumer | Portunus selector |
| --- | --- |
| Cardea via core-api | `provider=pantheon,kind=caller-token,caller=cardea-<install>` |
| GigRadar via core-api | `provider=pantheon,kind=caller-token,caller=gigradar` |
| Trusted core-api to Rolodex only | `provider=pantheon,kind=service-token,service=rolodex` |
| Direct Cardea service key (suggested separate vault tags) | `provider=rolodex,kind=service-token,caller=cardea-<install>` |
| Direct GigRadar service key (suggested separate vault tags) | `provider=rolodex,kind=service-token,caller=gigradar` |

### Pantheon

Use the first two credentials at `POST /api/contacts/<operation>`.
Pantheon Core owns `config/pantheon-callers.yaml` (PANT-3016). Wait for
its registry and policy support before enabling access. Bind agent
`cardea-<install>` to `contacts: {tenant: <install>}` and allow only
upsert, log and link. Extend the existing GigRadar entry with explicit
operator and granted client read scopes. Keep all contacts writes disabled.
Never substitute an operator token. Core must derive the caller from the
credential and sign the request to Rolodex with its own host key.

### Standalone

Keep the private host key in `ROLODEX_SERVICE_TOKEN_FILE`. Mount each
additional key read-only into Rolodex and its designated client, one
random value per file (minimum 16 characters). Portunus is optional.
Set `ROLODEX_CALLERS_FILE` to a protected JSON file like this, replacing
the sample IDs with actual grants.

```json
[
  {"install":"acme","tokenFile":"/run/secrets/cardea-acme"},
  {"id":"gigradar","read":["user:owner","client:acme"],"tokenFile":"/run/secrets/gigradar"}
]
```

Restart `rolodex serve` after adding, rotating or removing credentials.
Duplicate keys or identities prevent startup. Omitting the file leaves
only the host key enabled. Use a private transport or TLS. Sign each
`POST /v1/<operation>` with the client's key as described in
`src/serve/auth.ts`, using the same key for Bearer and HMAC.

* Cardea signs `{"read":[{"kind":"client","id":"acme"}],"write":{"kind":"client","id":"acme"}}`
  for upsert, log or link, and for delete to take back a record it
  created (see [review](review.md)). The server sets `caller` to `cardea-acme`.
  Leave `ROLODEX_AUTO_ACCEPT` unset for [operator review](review.md).
  Verify an upsert returns `reviewState: proposed` and a signed request
  for a different client returns 403. Send logs and links after acceptance.
* GigRadar signs only a read list drawn from its grants. Verify search
  returns accepted records and upsert returns 403. The remaining allowed
  operations are get, connections, candidates, followups and summary.
  Requests for drafts, ungranted scopes or a write scope return 403.
* To let GigRadar record intros from `networking_opportunities` rows of
  kind intro, add `"intros":"user:owner"` (one of its `read` scopes) to
  its caller entry. It may then call `upsertIntro` with that write scope
  and nothing else writes. Map rows as `source: {system: "gigradar", kind:
  "networking_opportunity", ref: <row id>}` and status open → `offered`,
  done → `made` or `followed_up`, dismissed → `closed`. Intros are written
  directly (`reviewState: accepted`) unless the scope needs review. Its
  notes are stored as untrusted. Parties must already exist: search first.
