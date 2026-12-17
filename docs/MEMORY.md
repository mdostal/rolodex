# Memory layers, the Mnemosyne plug-in, and the Cardea / GigRadar hooks

Rolodex keeps four memory layers, declared in
[`mnemosyne.layers.yaml`](../mnemosyne.layers.yaml) (the manifest
[mdostal/mnemosyne#79](https://github.com/mdostal/mnemosyne/issues/79) asks
each app for):

| Layer | What it holds | Deterministic | Cardea gets | GigRadar gets |
| --- | --- | --- | --- | --- |
| `rolodex:contact-profiles` | name, org, role, verified email/phone, what they do, source provenance | no | id, name, org, role | id, name, org, role, email, sources |
| `rolodex:relationship-history` | interactions, notes, favors given/received, sentiment, **trust tier** | **yes** | id, trust tier, booking tier | id, name, trust tier, last touch |
| `rolodex:warm-intro-paths` | intro paths (≤ 2 hops) over `knows` / `colleague` / `reports_to` / `introduced` / `works_at`, with overlap/conflict flags | no | nothing | everything |
| `rolodex:referral-agreements` | finder's-fee terms, exclusivity, partner specialties, intro outcomes | **yes** | nothing | partner, specialties, exclusivity, status (never fees or terms) |

The manifest is validated when it loads (`src/memory/layers.ts`). A consumer
granted a field its layer does not declare, an unknown consumer, a missing
layer or an unknown key all fail loudly. Every record that leaves Rolodex is
checked and redacted against it (`src/memory/isolation.ts`), whichever backend
produced it.

## Trust tiers

`insider | active-client | warm-peer | partner | outsider | blocked-scam`. They
are stored beside the card in their own table (`contact_memory`), so the
writers that replace the whole card (Google pull, the edit form,
`rolodex_upsert`) can never wipe them. A card with no tier counts as
`outsider`.

Cardea's booking-link tiers (`src/memory/trust.ts`) are the single mapping:

| Trust tier | Booking tier | Suggested Cardea verdict |
| --- | --- | --- |
| insider, active-client | 1 (instant link) | `FAST_TRACK` |
| warm-peer, partner | 2 (screened link) | `APPROVE` |
| outsider / unknown | 3 (screen first) | `CLARIFY` |
| blocked-scam | deny | `DECLINE_OR_REDIRECT` |

## Backends

`MemoryAdapter` (`src/memory/adapter.ts`) is the plug-in contract:
`remember`, `recall`, `listLayers`, `validateIsolation`, `exportLayer`.

- **`local`** (default, standalone): every layer is answered from the SQLite
  store through a `ScopedStore`, so the Rolodex scope model applies first.
  Lookups by email, phone or id are exact. Free text is token-scored, and
  warm intro paths are a ≤ 2-hop walk over visible links that never offers a
  blocked card or routes through one. It has zero extra dependencies.
- **`mnemosyne`**: `ROLODEX_MEMORY_BACKEND=mnemosyne`, `MNEMOSYNE_URL`, plus
  `MNEMOSYNE_API_TOKEN` and/or `MNEMOSYNE_ADMIN_TOKEN` (or the `_FILE`
  variants). Writes go to the local store first (still the source of truth),
  then each changed record is mirrored to the layer's own Mnemosyne scope as
  Markdown + YAML frontmatter (`POST /remember`, `status: confirmed`). Recall
  asks Mnemosyne (`POST /recall`), parses Rolodex records back out, keeps the
  newest version of each, and enforces isolation on them. Records from
  another Rolodex scope or another app's layer are dropped and reported. If
  Mnemosyne is down, recall answers from the local store and says so in
  `fallback`, and a failed mirror never fails the local write. Only
  Mnemosyne's existing HTTP API is used; there is no Mnemosyne SDK yet.

Layer scopes are `rolodex-<layer>`. Put `{scopeKind}` / `{scopeId}` in a
layer's `mnemosyne.scope` to get one Mnemosyne scope per Rolodex scope, for
hard per-client isolation.

```sh
rolodex memory layers
rolodex memory recall "who can introduce me to Globex"
rolodex memory export --out ./rolodex-layers           # Markdown + YAML corpus
rolodex memory mnemosyne status|register|mirror        # needs the env above
```

MCP tools: `rolodex_trust_tier`, `rolodex_set_trust_tier`,
`rolodex_memory_recall`, `rolodex_warm_intro_check`.

## Benchmark fixtures (mnemosyne#80)

`bench/rolodex-memory/seed.json` is a synthetic network (fictional people,
`.example` domains): trust tiers, a blocked impersonator, a big-firm overlap
flag, a second Rolodex scope that must never leak, and two referral
agreements. `queries.json` holds 19 queries across warm intros (including
2-hop paths and a blocked middle node), exact trust-tier lookups, isolation
negatives, profiles, referrals and history. Each query has a natural-language
`query` for text-only backends and optional structured `params`.

```sh
rolodex memory bench --format markdown              # local backend
rolodex memory bench --text-only --format markdown  # ignore params
rolodex memory bench --backend mnemosyne            # mirrors the seed into *-bench scopes
```

The bench always runs on a fresh in-memory copy of the seed, never on your
rolodex. The Mnemosyne run writes only to `rolodex-*-bench` scopes, and it
turns fallback off so it measures Mnemosyne rather than the local store.
The scorecard reports recall@k, precision@k, exact-fact rate (deterministic
layers must be 100%), isolation leaks, and p50/p95/p99 latency per layer. The
local backend passes 19/19 in both modes.

## Cardea

`src/sync/cardea.ts`, CLI `rolodex memory cardea-ingest <file>` /
`cardea-tier`, MCP `rolodex_trust_tier`.

- **Ingest:** a screened contact (receptionist id, contact with email or
  phone, category, proposed tier, summary, Cardea verdict/disposition) is
  filed into the bound scope. The card is upserted without clearing what it
  already has, provenance `cardea:<receptionist>` is added, and the
  screening is logged as an interaction. No calendar slot is used.
- **Tier rules:** a receptionist can never set `insider` or `active-client`;
  those proposals are clamped to `warm-peer`. A tier already on the card is
  kept, so Cardea fills gaps and does not overrule. `blocked-scam` always
  applies.
- **Lookup:** by exact email or phone only (names are spoofable). With
  several matches, the most restrictive tier wins. Unknown handles answer
  `outsider` / booking tier 3. `known` and `contactId` are for Cardea
  internally and must never reach a guest-facing template.

## GigRadar / DealFrame

`src/sync/gigradar.ts`, CLI `rolodex memory prospects|stakeholders-export|stakeholders-import`,
MCP `rolodex_warm_intro_check`.

- **`checkProspects`:** before outreach, each prospect gets one of these
  statuses:
  - `blocked`: do not contact;
  - `overlap-sensitive`: the card, or anyone known at the prospect's org,
    carries an overlap flag; hold for review;
  - `warm`: route through the relationship;
  - `known-cold` or `cold`: request an intro if a warm path exists,
    otherwise a cold pitch is fine.

  `suppressColdOutreach` is true for blocked, overlap-sensitive and warm.
- **`exportStakeholderGraph`:** cards, links and orgs, redacted to GigRadar's
  grant (no phones, notes or fee terms), optionally narrowed to some orgs
  plus their direct connections.
- **`importStakeholderMap`:** a funnel's org map comes back as cards
  (deduplicated by email/phone, then name + org), plus `works_at` and
  `reports_to` links and `gigradar:<source>` provenance. Trust tiers are
  never touched.

## Not done here

- Exposing these hooks through `rolodex serve`. That is the host-owned
  contacts contract (`src/serve/contract.ts` is a verbatim copy), so it is
  pantheon-v2 work first.
- A live run of the Mnemosyne adapter and benchmark against a real
  Mnemosyne. The adapter is tested against a stand-in for Mnemosyne's routes
  and auth (`src/memory/mnemosyne-adapter.test.ts`).
- Showing trust tiers and overlap flags in the standalone UI.
