# contacts-memory cm-09: live verification on dragon

Ticket: PANT-1421. Story: `cm-09-live-verify` (the plan is in mdostal/rolodex `.pHive/epics/contacts-memory/`).
Run: 2026-12-26, by agent `mnemosyne-dev` inside `pantheon-multica-runtime-1`. That container is on the
agents network: it shares two subnets with core-api (10.89.6.x and 10.89.9.x) and doesn't share the
`contacts` network. pantheon-v2 `dev` was at `e0eb6d58`.

Token values are never printed. Commands show only HTTP codes, error bodies and token lengths.

## Status

| Step | What | Result |
|---|---|---|
| 0 | Contacts slot live | **pass**. `GET /api/slots` shows `contacts` with `active: ["rolodex"]` and `selected: true` |
| 1 | Seed invented cards and links | **not run**. Writes need the operator token, which by design can't be injected into an agent runtime (see below) |
| 2 | Agent run on a firefly-events / dostal-tech ticket sees only its own client | **fail, filed as PANT-3559**. No agent runtime can hold a per-client contacts token. The negative half holds: the shared runtime token reads nothing |
| 3 | Forged or expired token is refused | **pass, with a deviation**. A forged token gets **401** (`invalid operator token`), not 403. A real but ungranted token gets 403 |
| 4 | Operator in Janus sees all cards, with `same_as` across both scopes | **not run**. Needs an operator Janus session |
| 5 | Upsert triggers `contacts:upserted` on SSE within 2 s, with ids only | **not run**. Needs an operator write |
| 6 | `rolodex:4180` unreachable from the agents network | **pass for what an agent can see**. Rolodex doesn't resolve, and no 10.89.0-20.1-12 address answers on 4180. Not verified: that rolodex is running at this moment (no unauthenticated health signal through core-api) |
| 7 | Desktop app (`npm run shell`) opens a v0.5 database unchanged | **not run**. Needs a desktop session on dragon |

No cards were seeded, so there's nothing to clean up. The only secret file written
(`/pantheon-secrets/multica-runtime/pant1421-ra.secret`, the shared `runtime-agent` token) was
deleted right after it was read.

## Evidence

### 0. Slot

```
$ curl -s http://core-api:3012/api/slots      # contacts entry
{"name":"contacts","description":"People, interactions, follow-ups and links between them, per client or user scope (PANT-1413).",
 "contract":"contracts/l2/slots/contacts.ts","max_active":1,"default_implementation":"rolodex",
 "implementations":[{"id":"rolodex","source":"registry","enabled":true}],"active":["rolodex"],"primary":"rolodex","selected":true}
```

### 2 and 3. Tokens

The secrets facade refuses the per-client token and the operator token in an agent runtime's dir:

```
POST /api/secrets/inject tags=provider=pantheon,kind=caller-token,caller=runtime-agent                -> 200 (file 0640 root:10002)
POST /api/secrets/inject tags=provider=pantheon,kind=caller-token,caller=runtime-agent-firefly-events -> 403
  "secrets facade: selector caller=…,kind=caller-token,provider=pantheon is not on the allow-list for /pantheon-secrets/multica-runtime (runtime-agent, …"
POST /api/secrets/inject tags=provider=pantheon,kind=operator-token                                   -> 403
  "secrets facade: the operator token is never injected into a caller's own dir (/pantheon-secrets/multica-runtime, runtime-agent, multica-runtime)"
```

Contacts routes, each called with `x-pantheon-operator-token` set as listed:

```
no header             POST /api/contacts/search   -> 401 {"error":"operator token required"}
forged random token   POST /api/contacts/search   -> 401 {"error":"invalid operator token"}
runtime-agent (len 64) POST /api/contacts/search      -> 403 {"error":"caller runtime-agent may not POST /api/contacts/search"}
runtime-agent         POST /api/contacts/get          -> 403 (same message)
runtime-agent         POST /api/contacts/connections  -> 403
runtime-agent         POST /api/contacts/summary      -> 403
runtime-agent         POST /api/contacts/upsert       -> 403
runtime-agent         POST /api/contacts/link         -> 403
runtime-agent         POST /api/contacts/search {"client":"firefly-events","scopes":{"read":["client:firefly-events"]}} -> 403
```

Why step 2 can't pass: `config/pantheon-callers.yaml:159-185` declares `runtime-agent-firefly-events`
without an `inject` dir. This is deliberate: it stays inert until that client has its own runtime.
There is no `runtime-agent-dostal-tech` caller at all. PANT-3559 covers building the per-client
runtimes.

About step 3's deviation: core-api's auth middleware answers 401 for a token it doesn't know, before
it looks up the route or the contacts grant. It answers 403 for a known caller without the grant
(`core/tenants/client-contacts.ts`). `core/agents/runtime-contacts.ts` documents exactly this
("without it: 401; with another token: 403"). Caller tokens have no expiry. The closest thing to an
expired token is a token disabled in Portunus, which core-api treats as unknown (401). That case
wasn't tested live, because disabling a token needs the operator. Neither case returns data. The
story's "403" is a wording difference, not a leak, so no ticket was filed for it.

### 6. Network

```
$ getent hosts core-api              -> 10.89.9.3, 10.89.6.6   (agents-side networks only)
$ getent hosts rolodex / rolodex.dns.podman / pantheon-rolodex-1  -> none
$ bash -c 'echo > /dev/tcp/rolodex/4180'                          -> Name or service not known
$ curl http://rolodex:4180/                                       -> 000 (no connection)
$ sweep 10.89.{0..20}.{1..12}:4180, 0.3 s timeout                 -> nothing open
```

## What's left (operator)

Run these on dragon with the operator token. Use only invented data, and delete it afterwards:

1. Seed two cards in `client:firefly-events`, two in `client:dostal-tech` and one in `user:operator`.
   Add a `same_as` link `user:operator` <-> `client:firefly-events` and a `knows` link inside
   `client:dostal-tech` (`POST /api/contacts/upsert` / `link`, with `scopes.write` set).
2. In Janus, open the Contacts card: all five cards should show, and the `same_as` link should show with both scopes.
3. Keep `GET /api/events` open, upsert one card, and check that `contacts:upserted` arrives within 2 s with ids only.
4. Run `podman exec pantheon-rolodex-1 wget -qO- localhost:4180/v1/health` to confirm rolodex is up while step 6 holds.
5. Open a v0.5 database copy with `npm run shell` in the rolodex checkout. It should open unchanged.
6. Delete the seeded cards (`POST /api/contacts/delete`) and confirm a search finds none of them.
