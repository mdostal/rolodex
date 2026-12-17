# Design: Rolodex memory layers + Mnemosyne plug-in + Cardea/GigRadar sync

Source: `/pantheon/state/gigradar/plans/ROLODEX-MNEMOSYNE-HANDOFF.md`, mdostal/mnemosyne#79, #80, mdostal/gigradar#459.
Built on `dev` after contacts-memory cm-02..cm-04 (scopes, links, serve).

## What I found

- **Mnemosyne SDK.** Mnemosyne has no plug-in SDK yet (#79 is open), so the
  adapter targets its existing HTTP API.
  - Routes: `POST /recall`, `POST /remember` (needs explicit
    `status` + `source_ref` when there's no git checkout), `GET /scopes`,
    `POST /lanes`.
  - Auth: one Bearer token on every non-health route. The admin token passes
    both gates; the API token only the read gate (`src/api-auth.mjs`). The
    live 0.16.0 enforces the read token.
- **Cardea.** Cardea has no trust-tier enum; Rolodex owns it. Cardea's
  vocabulary (verdicts, dispositions) comes from `cardea/.pHive/CONTEXT.md`.
- **GigRadar.** GigRadar's `FunnelAdapter` (#459) is not built yet, so the
  stakeholder map and prospect shapes here are Rolodex's proposal.

## Decisions (and the risk each answers)

1. **Tiers live beside the card, not on it.** Tier, overlap flags and
   provenance live in a `contact_memory` table, not as contact columns.
   Google pull, the edit form and `rolodex_upsert` replace the whole card, so
   new columns would silently wipe a trust tier.
2. **Each layer gets its own Mnemosyne scope.** Isolation is per collection,
   not per tag. Per-Rolodex-scope templating (`{scopeKind}`/`{scopeId}`) is
   available for hard per-client isolation.
3. **SQLite stays the source of truth.** Mnemosyne is a mirror, and recall
   falls back to local. Standalone must work with zero Mnemosyne, and a
   mirror failure never fails a write.
4. **Isolation is enforced on every record leaving Rolodex, whatever the
   backend.** Mnemosyne can return anything in a scope (old versions, other
   scopes' records, other apps' text). Records are parsed, deduped to the
   newest version, then dropped or redacted per the manifest.
5. **Cardea cannot escalate trust.** Receptionists face strangers, so
   `insider` and `active-client` are clamped, existing tiers are kept, and
   `blocked-scam` always applies. Lookups go by exact email/phone, and the
   most restrictive match wins.
6. **The bench never touches real data.** It runs on an in-memory seed. The
   Mnemosyne run uses `*-bench` scopes and has fallback off, so it measures
   Mnemosyne.

## Out of scope / follow-ups

- Serve-mode HTTP for these hooks. It needs a host contract change in
  pantheon-v2 (`src/serve/contract.ts` is a verbatim copy).
- A live Mnemosyne run. No Mnemosyne API/admin token is vaulted in Portunus.
- Trust tier and overlap flags in the standalone UI.
