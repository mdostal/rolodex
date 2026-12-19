# rolodex — architecture

## This doc supersedes the old MCP-first framing

Earlier versions of this document (and of README.md) described rolodex as
"a Pantheon plugin / MCP tool" first, with a UI listed as an optional,
last-priority line in a build-out roadmap. **That framing is no longer
accurate and this document explicitly supersedes it**, not just reorders it
quietly. As of the `standalone-app-foundation` epic, the primary interface to
rolodex is the **standalone local app** — a desktop shell + local server
hosting a real SQLite store, a first-run setup wizard, and a browser-tab UI.
The MCP server (`src/mcp/server.ts`) still exists and remains a secondary
integration surface — it is not, and is no longer treated as, the thing this
repo builds first. Its tool bodies are wired to the same real `Store`/
`GoogleSync` logic the standalone app uses (see "MCP surface" below); it just
isn't the primary way to use rolodex.

## What's actually built today

- A local Node HTTP server (`src/shell/server.ts`) that hosts `Store`
  in-process and serves a browser-tab UI (`src/shell/index.html`) plus a
  first-run setup wizard (`src/shell/wizard.html`).
- A real `Store` (`src/lib/store.ts`, `node:sqlite`/WAL) with working
  `list`, `upsert`, `get`, `setVerdict`, `setNextStep`, `logInteraction`,
  `listInteractions`, `search`, and `needsFollowUp` (surfaced as a "Needs
  follow-up" view in the UI, with a configurable follow-up window/grace
  period).
- A pluggable `SecretsAdapter` (`src/lib/secrets-adapter.ts`) backed by the
  macOS keychain, used by the wizard and by Google sync.
- Real two-way Google Contacts sync (`src/lib/google-sync.ts`) — pull and
  push, connected through a real OAuth 2.0 consent flow
  (`src/lib/google-oauth-flow.ts`) run from the setup wizard or
  re-triggered from Settings. Pull seeds/refreshes the rolodex from the
  owner's Google Contacts with local-only fields preserved across the
  merge; push creates/updates the owner's Google Contacts from local
  changes, with etag-based conflict detection so a contact that changed on
  Google since the last sync is reported clearly rather than silently
  overwritten.
- All 6 MCP tools (`src/mcp/server.ts`) wired to that same real `Store`/
  `GoogleSync` logic.
- A third, plain CLI surface (`src/cli/index.ts`, `rolodex <command>`) for
  non-MCP tooling/scripts — a thin argv wrapper around the exact same
  `RolodexMcpHandlers` the MCP server registers, not a separate
  implementation. JSON in, JSON out, same `ROLODEX_DB` env var as the other
  two surfaces.
- A packaged desktop app (`src/electron/main.ts`, the `electron-packaging`
  epic) — installable/downloadable builds for macOS (dmg), Windows (NSIS),
  and Linux (AppImage + deb), unsigned for now, published to GitHub
  Releases on a `v*` tag push. Electron's main process boots
  `src/shell/server.ts` in-process (unmodified — see "Desktop shell + local
  server" below) and points a `BrowserWindow` at its loopback URL; no
  preload script, no IPC bridge — the web UI is unaware it's inside
  Electron. A native launch-at-login toggle lives in Settings, backed by
  `app.setLoginItemSettings`.
- Search (FTS5-backed, with a LIKE-scan fallback) and interaction logging,
  reachable from the UI and the HTTP API.
- No login, no logout, no in-app access control of any kind. See below.

## Why standalone-app-first (not MCP-first)

The owner's north star (`.pHive/project-profile.yaml`) is a standalone
desktop app — own UI, own install/setup wizard — with the MCP/Pantheon
integration as a secondary layer added *after* the app exists, not before.
The planning trail for this (`.pHive/epics/standalone-app-foundation/docs/design-discussion.md`)
is explicit that shipping UI code without updating these docs would leave the
repo self-contradictory for new contributors — hence this rewrite.

## Layers
| Layer | Lives where | Contains |
|---|---|---|
| **Core (generic OSS)** | this repo, `src/` | types, SQLite store + FTS, SecretsAdapter, Google-sync adapter, desktop shell/server, wizard + UI, MCP server/tools, CLI, Electron packaging |
| **Your layer** | OS keychain + `~/.local/share/rolodex/` (outside the repo, gitignored) | resolved `ROLODEX_DB` path, your Google OAuth client credentials/token, your data |

The core knows nothing about any specific user. Adding your credentials or
moving your DB requires zero core edits — it's all resolved through the
wizard, the DB-path resolver, and `SecretsAdapter`, never hardcoded or
tracked in source.

## Data model (`src/lib/types.ts`)
- **Contact** — `name, org, role, emails, phones, handles, met, what, angle, verdict, nextStep, tags, googleResourceName, timestamps`. `verdict` = strong / watch / referral-only / pass / none. `googleResourceName` links to Google People for idempotent sync. `met`/`what`/`angle`/`nextStep`/`tags`/`verdict` are **local-only** — Google has no equivalent fields for any of them.
- **Interaction** — `contactId, at, note, channel` — the touch log that (eventually) powers follow-up detection.

## Desktop shell + local server (`src/shell/server.ts`)

Chosen shape (saf-01): a local Node HTTP server hosting `Store` in-process,
with an ordinary browser tab as the UI. `Store` already runs as ordinary
Node (it needs `node:sqlite`), so an ordinary Node process serving it needs
no IPC bridge, no renderer sandboxing story, and no native-module rebuild
risk. This file itself stays framework-agnostic — it's still exactly what
`npm run shell` runs today, unmodified.

The packaged desktop app (below) is Electron precisely *because* of this
shape: Electron's main process IS Node, so it imports and boots this exact
server in-process with zero changes here, no sidecar, no IPC. See
"Packaged desktop app" below for the full reasoning (including why not
Tauri) and what's actually built.

Run it with `npm run shell`. It:
- Binds to **127.0.0.1 only** — never `0.0.0.0`/all interfaces. This server
  carries OAuth secrets during the wizard flow and full contact data
  afterward, with zero authentication, so it must never be reachable from
  other devices on the network.
- Uses a fixed port (`ROLODEX_SHELL_PORT`, default 4173) as a de facto
  single-instance lock: a second launch can't bind the port, so it can't
  stand up a second server racing the first over the same SQLite file.
- Serves the setup wizard until `POST /api/wizard/complete` has run, then
  serves the main contact UI on every subsequent request. `Store` is not
  constructed — the SQLite file is not opened or created — until wizard
  completion (or, on an already-configured install, first request after
  boot), so a first-run user gets to confirm/change the DB location before
  any file is created.
- Opens the OS default browser automatically on macOS (`open <url>`) unless
  `ROLODEX_NO_OPEN` is set.

## First-run setup wizard (`src/shell/wizard.html`, saf-04)

Five screens, in order: **Welcome → Database location → Connect Google
Contacts → Checking secure storage (SecretsAdapter capability probe) →
Finish.** The Finish screen is what actually calls
`POST /api/wizard/complete`, which is the real commit point — it constructs
`Store` (opening/creating the SQLite file, running migrations) at whatever
path the Database screen resolved, and writes a `wizard.completed` sentinel
through `SecretsAdapter`. There is no "un-complete setup" affordance; once
the sentinel is set, wizard mode never comes back for that install.

The wizard's Google-connect step collects and stores the OAuth client
id/secret via `SecretsAdapter` (key `google.oauth.client`), then runs the
real OAuth exchange: `src/lib/google-oauth-flow.ts`'s `connectGoogleAccount()`
opens Google's consent screen in the system browser, catches the redirect on
a short-lived local `127.0.0.1` listener (Google's current "loopback IP
address" flow for a Desktop-app client), exchanges the code, and writes the
resulting token — and every later silent refresh — to `SecretsAdapter` (key
`google.oauth.token`). A working Cancel button tears the listener down
immediately rather than waiting out its 120s timeout. The same flow is
reachable again later from Settings ("Reconnect Google") if a connection is
ever revoked or expires, without rerunning the whole wizard.

## Packaged desktop app (`src/electron/main.ts`, `electron-packaging` epic)

Installable/downloadable builds — macOS (dmg), Windows (NSIS), Linux
(AppImage + deb) — as a real alternative to `npm run shell`, not a
replacement for it. Electron, not Tauri: Tauri's Rust core cannot reach
`node:sqlite` directly and would need `src/shell/server.ts` bundled and
spawned as a separate sidecar process; Electron's main process IS Node, so
`main.ts` imports and boots that exact server in-process instead — no
sidecar, no IPC bridge, no preload script. The web UI (`index.html`/
`wizard.html`) is unaware it's running inside Electron at all; `main.ts` is
the only file in this repo that imports `electron`.

**Electron 43.4.0, verified not assumed.** `node:sqlite` is a Node *core*
module, not an npm native addon, so the usual `asarUnpack` fix for native
deps doesn't apply to it — what actually matters is which Node version
Electron bundles (see the Node-version caveat below). Electron 43.4.0
bundles Node 24.18.1, confirmed via `ELECTRON_RUN_AS_NODE=1 electron -e
'...'` and a real `DatabaseSync` write/read inside the actual Electron
binary before this version was committed to.

Two platform-specific behaviors from the dev-server phase are handled at
the Electron call site, not by changing their source: `server.ts`'s own
"open the OS browser" step is suppressed (`ROLODEX_NO_OPEN=1`, the window
replaces it), and the real Google OAuth consent screen's browser-open is
redirected to Electron's own `shell.openExternal` via
`connectGoogleAccount`'s already-injectable `openBrowser` option — which
also fixes Windows/Linux for free, since the default opener
(`google-oauth-flow.ts`) is Darwin-`open`-only and silently no-ops
elsewhere.

**Native launch-at-login**, not an external launchd/systemd/registry
script: `GET/PUT /api/settings/autostart` on the shell server, backed by an
injectable `{isSupported, getEnabled, setEnabled}` pair on
`RolodexServerOptions` (same DI shape as `connectGoogleAccount`). Reports
unsupported outside the packaged app (a plain dev server has no OS concept
of autostart); `main.ts` injects the real implementation via
`app.setLoginItemSettings`/`getLoginItemSettings`. A toggle in the Settings
screen's Autostart section only renders when the route reports it's
supported.

**Packaging (`package.json`'s `build` key, electron-builder):** targets
macOS dmg, Windows NSIS, Linux AppImage + deb. Icons committed under
`build/` (generated from the app-icon epic's 1024px master via `iconutil`/
PIL). **Explicitly unsigned** — `mac.identity: null`, set deliberately
after discovering electron-builder auto-signs with whatever Apple
Development identity it finds in the local keychain otherwise, which would
silently differ between a local dev build and CI (which has no such
identity) and contradict the "unsigned for now" decision. `asar: true`
needs no `asarUnpack`, per the `node:sqlite` note above.

**Release publishing (`.github/workflows/release.yml`):** new, tag-
triggered (`v*`) — there was no release automation before this (version
bumps and `git tag` have been fully manual). A 3-runner matrix
(macos-latest/windows-latest/ubuntu-latest) each builds and publishes its
own native target via `electron-builder --publish always`, no
cross-compiling. electron-builder derives the expected tag from
`package.json`'s version by default, matching the existing manual-tag
convention — cutting a release is still "bump the version, tag `vX.Y.Z`,"
this workflow just does the packaging + upload that didn't exist.

**Verified for real**, beyond typecheck/tests: launched the actual
asar-packaged, unsigned `.app` binary (not `electron .` dev mode) against a
scratch `$HOME` and confirmed its in-process server booted and served the
real wizard UI; round-tripped the autostart toggle through the real
`app.setLoginItemSettings` call. Windows/Linux targets are configured but
not build-verified on this (macOS) development machine — real per-platform
verification happens the first time the release workflow actually runs on
a pushed tag, one native CI runner per OS.

## Store (`src/lib/store.ts`)
SQLite (`node:sqlite`, WAL) with an **FTS5** virtual table over
name/org/what/angle/tags so search is real, not just a LIKE scan — except see
the Node-version caveat below. DB defaults to
`~/.local/share/rolodex/rolodex.db` (outside the repo); override with
`ROLODEX_DB`, or let the wizard's Database screen resolve/persist a
different path. All access goes through the `Store` class — nothing else
writes SQL. `upsert` dedups by `googleResourceName`, email, phone and handle, and preserves
`createdAt`.

**Node-version caveat:** `node:sqlite`'s bundled SQLite build on Node 22.x
has no `fts5` module compiled in (`no such module: fts5`, even with
`--experimental-sqlite`). Node 23+ does have it. `Store` handles this
gracefully: `contacts`/`interactions` tables and every non-search method
(`list`, `get`, `upsert`, `setVerdict`, `setNextStep`, `logInteraction`,
`listInteractions`) work identically either way. `search()` tries an FTS5
`MATCH` query first and, if that throws (fts5 unavailable), transparently
falls back to a `LIKE`-based scan across the same fields — unranked, but
functionally complete. No feature is actually lost on Node 22.x; search just
degrades from ranked to unranked.

## SecretsAdapter (`src/lib/secrets-adapter.ts`)

Pluggable storage for this instance's Google OAuth credentials, shaped to
mirror the `GoogleSync` pattern below: **an interface, a factory, and a
swappable concrete implementation.**

```ts
export interface SecretsAdapter {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}
export function createSecretsAdapter(opts?: CreateSecretsAdapterOptions): SecretsAdapter;
export function createInMemorySecretsAdapter(): SecretsAdapter; // fake, and the fallback target
```

**Two real backends ship**, chosen via `createSecretsAdapter({ backend: "keychain" | "portunus" })`
(defaults to `"keychain"` for byte-identical behavior against every caller
that predates the `backend` option) — the setup wizard's Secrets screen
lets the user pick between them at install time, not just macOS Keychain:

- **Keychain:** macOS Keychain via the `security` CLI
  (`add/find/delete-generic-password`), invoked through
  `child_process.execFile` with an argv array (never a shell string).
  Deliberately **not** `keytar` (archived/unmaintained) and not a compiled
  native module like `@napi-rs/keyring` (per-platform prebuilds are an
  install-time risk this factory needs to avoid) — `security` ships with
  every macOS install and needs no dependency or compilation. Darwin-only —
  `createSecretsAdapter()` falls back to the in-memory fake immediately on
  any other platform (with a `console.warn`).
- **Portunus:** `createPortunusSecretsAdapter()` shells out to the real
  `portunus` CLI the same way (`execFile`, argv array, no shell string) —
  no `process.platform` guard, since Portunus itself is a cross-platform
  Python CLI rather than an OS-specific credential store. Whether Portunus
  is actually installed and working on a given machine is checked at wizard
  time (`isPortunusAvailable()`), and is outside this repo's control to
  guarantee on Windows/Linux.
- **Fake backend:** a plain in-memory `Map`, used by tests and as the
  automatic fallback target for both real backends.
- Either real backend, if it throws on its very first call (no `security`/
  `portunus` binary, sandboxed environment, wrong platform, etc.), makes the
  whole adapter permanently swap to the in-memory fake for the rest of the
  process rather than crashing the app — `withInMemoryFallback()` wraps
  both real backends identically, warning once with whichever backend
  actually failed named in the message.
- Errors thrown from either backend's `set()` path are deliberately
  sanitized before they can reach a log line — the underlying CLI's own
  error object can embed the full invoked argv (including the plaintext
  secret) in `.message`/`.cmd`; `sanitizeSetError()` (keychain) and
  `sanitizePortunusError()` (Portunus) both strip that before anything
  downstream (including the wizard's own error UI) can see it.
- The interface boundary that made adding Portunus possible without
  touching `Store`, the wizard's other screens, or the main UI is exactly
  why it was scoped as "swap the adapter," not a rewrite — same pattern any
  future third backend would follow.

## Google sync (`src/lib/google-sync.ts`)

Runs in *your* environment on *your* OAuth, so no third party ever holds your
token. Shape mirrors `SecretsAdapter`: an interface, a factory, one real
implementation.

```ts
export interface GoogleSync {
  pull(): Promise<Contact[]>;
  push(c: Contact): Promise<{ resourceName: string; etag?: string }>;
  deleteContact(resourceName: string): Promise<void>;
}
export function createGoogleSync(opts?: CreateGoogleSyncOptions): GoogleSync;
```

1. Enable the People API in your GCP project.
2. Create an OAuth client (Desktop); the wizard's Google-connect screen
   saves the client id/secret under `SecretsAdapter` key `google.oauth.client`.
3. Scope: `https://www.googleapis.com/auth/contacts`.
4. `pull()` reads the stored client credentials and OAuth token (key
   `google.oauth.token`) from `SecretsAdapter`, then pages through
   `people.connections.list`, mapping each `resourceName` to
   `Contact.googleResourceName` for idempotent re-sync.

**Real two-way sync.** `POST /api/sync/google` on the shell server (and
`rolodex_sync_google`'s `direction: "pull"`) calls `pull()`, then merges each
pulled contact with any existing local match (by `googleResourceName`, then
email) before handing it to `Store.upsert()` — this merge
(`mergeLocalOnlyFields()`) is what actually protects
verdict/angle/nextStep/tags/met/what/createdAt from being clobbered by a
resync; `Store.upsert()` itself has no notion of "leave this column alone"
and always writes every field it's given.

`push()` is real: `contactToPersonBody()` maps a `Contact` down to only the
fields Google People actually has (name/org/role/email/phone — local-only
fields are never sent), then either `people.createContact` (no
`googleResourceName` yet) or `people.updateContact` (already linked), and the
returned `resourceName`/`etag` are written back onto the local row.
Conflict detection rides Google's own optimistic-concurrency mechanism: every
pulled/pushed contact's `etag` is stored in `Contact.googleEtag`, and an
`updateContact` call sends it back — if the contact changed on Google since
the last pull, the People API responds `400 failedPrecondition` and `push()`
turns that into a clear, contact-named error (`"<name>" changed on Google
since your last sync — pull, then push again`) rather than silently
overwriting the remote edit. A stale link (`updateContact` 404s — deleted on
Google's side) falls back to `createContact` rather than treating the row as
orphaned. `pushAllToGoogle()` (`src/lib/google-sync.ts`) drives this across
every local contact, isolating each contact's failure into a per-contact
`errors` array instead of aborting the whole batch — the shell server exposes
this as its own explicit `POST /api/sync/google/push` action (a "Push to
Google" button, separate from "Sync now"), and `rolodex_sync_google`'s
`direction: "push"`/`"both"` call the same function.

**Deletes are intentionally asymmetric.** `Store.delete()` plus
`deleteContactEverywhere()` (`src/lib/google-sync.ts`) delete a contact
locally, then best-effort delete it on Google too (a 404 there — already
gone — is treated as success, not an error); a failure on the Google side
does not roll back the local delete, it's surfaced to the caller instead
(HTTP: `console.warn`; MCP: a `googleDeleteWarning` field in the response).
The reverse never happens automatically: a contact deleted on Google's side
is simply not returned by a future `pull()` — nothing removes it locally.
Auto-propagating a remote delete into a silent local delete was judged too
destructive for a personal contacts store (see the `google-two-way-sync`
epic's design discussion for the reasoning).

**Real OAuth exchange is built** (`src/lib/google-oauth-flow.ts`,
`connectGoogleAccount()`) — see "First-run setup wizard" above for the full
flow. `pull()` only fails with an actionable error if a real user genuinely
hasn't connected Google yet (or a refresh token was revoked and needs
reconnecting), not because the exchange doesn't exist.

## MCP surface (`src/mcp/server.ts`) — secondary, wired to the real logic

Stdio MCP server exposing `rolodex_upsert`, `rolodex_search`,
`rolodex_followups`, `rolodex_log_interaction`, `rolodex_sync_google`, and
`rolodex_delete`. Every tool is wired to the same `Store`/`GoogleSync` logic
the standalone app uses — JSON-stringified responses, `isError: true` on any
thrown error instead of crashing the stdio process. `rolodex_sync_google`'s
`direction: "pull" | "push" | "both"` is real two-way sync (see "Google
sync" above); `rolodex_delete` is destructive and permanent, guarded in its
tool description to only fire on an explicit, unambiguous user request. This
remains a secondary integration surface, not the primary way to use
rolodex — the standalone app is that. Run it with `npm run dev`. If you use
Claude Code, `.claude/skills/rolodex/SKILL.md` teaches an agent how to use
these tools well.

## Single-user, no in-app login — deliberate, not an oversight

**This app has no login/logout screen, no PIN gate, no session model, and no
in-app access control of any kind.** It is single-user-per-instance: each
person runs their own installation against their own SQLite file. Whatever
protection exists is **OS-account/filesystem-level** — i.e., outside this
app entirely. If rolodex is ever run somewhere the local machine/account
boundary isn't sufficient access control on its own (e.g. a shared host),
that is the responsibility of whatever "super-level" system wraps and
deploys per-user instances of it — not something this app implements
internally. This was a deliberate decision made by the owner during this
epic's planning (see
`.pHive/epics/standalone-app-foundation/docs/design-discussion.md` §3), not
an oversight or a placeholder for a later login feature. `SecretsAdapter`
exists purely to store this instance's Google OAuth credentials — it is not,
and does not become, a session/login mechanism.

One consequence: there is no at-rest database encryption either. The SQLite
file at `~/.local/share/rolodex/rolodex.db` (or wherever `ROLODEX_DB`/the
wizard resolved it to) is plain, unencrypted SQLite, protected only by
normal filesystem permissions.

### Scopes, and where service mode supersedes this (contacts-memory cm-02)

Every card now belongs to exactly one **scope**, written `kind:id`
(`src/lib/scope.ts`; kinds are `client` and `user`, an extensible enum that
mirrors, but never imports, the Pantheon contacts contract). Every `Store`
method takes a `ScopeSet` `{ read, write? }` and enforces it in SQL through
one helper, `scopeClause()`: reads see only `read` (plus `write`), writes
outside `write` throw `ScopeDenied`, interactions inherit their card's scope,
settings (including Google sync state) are keyed per scope, and cards never
move between scopes.

The standalone app described above is unchanged in behaviour: the shell,
MCP server, CLI and Electron all bind the Store through `localStore()`
(`src/lib/local-scope.ts`), i.e. `{ read: [user:local], write: user:local }`,
and opening a v0.5 database migrates every existing row into `user:local`.
The single-user model above therefore still holds for the standalone app.

**Service mode supersedes "single-user" for that mode only (C1).** When
rolodex runs as a service behind a host (Pantheon), one database holds many
books and the host passes a per-request `ScopeSet`; isolation between those
books is the Store's scope enforcement, not the OS account. Authentication
and deciding which scopes a caller may hold remain the host's job — rolodex
still has no login of its own. Known limitation: the Google OAuth token is
still one instance-wide `SecretsAdapter` key; only the connected account and
sync timestamps are per scope.

### Links between cards (contacts-memory cm-03)

Cards connect through a `links` table: `{from, to | toOrg, predicate, note,
assertedIn}`, with `predicate` one of `same_as`, `knows`,
`works_at`, `reports_to`, `colleague` (`toOrg`, a normalized org name, only
for `works_at`). A link may cross scopes; it is recorded in the scope it was
asserted in (the caller's write scope), and asserting one needs read on both
endpoint cards.

**A link is visible only when the caller can read `assertedIn` and both
endpoint cards' scopes.** Otherwise it is omitted — no stub, no count, no
"hidden" marker. All link reads go through one Store helper that applies
the three conditions in SQL (`scopeClause()` again, pointed at the link's
`assertedInKind`/`assertedInId` columns). `connections(depth ≤ 2)` walks
only visible links, so it can never pass through an unreadable card;
`candidates()` suggests possible `same_as` matches (normalized email, phone, typed handle,
or name+org) from readable scopes only and never creates links. An endpoint
that is missing and one that is unreadable fail identically (`NotFound`,
same message). Deleting a card deletes every link touching it, wherever the
link was asserted (H9).

### Organisations (PANT-2863)

An organisation is a record `{id, name, domain?, handles}` in one scope,
like a card. A `works_at` link to an organisation carries its id (`toOrgId`)
and its normalized name (`toOrg`), and is always asserted in the
organisation's own scope, so the link and the organisation are visible
together. A link request may name the organisation by id, or by name to find
or create it in the write scope.

Inside a scope an organisation is matched by domain first, then by
normalized name when the domains do not disagree (`Acme` at `acme.com` and
`Acme` at `acme.de` stay two records). Domains are bare host names, unique
per scope.

A card's `org` string stays on the card as typed. Saving the card also
resolves it, using the first work email domain (free mail such as gmail.com
and ISP mailboxes such as comcast.net are skipped), and keeps one `works_at`
link from the card, marked with source kind `contact-org`. Changing or
clearing the string moves or drops that link and never touches links asserted
by hand. While the string is unchanged the link stays, so renaming an
organisation keeps its members. Removing the link by hand lasts only until
the card's org string changes.

An `org` labelled untrusted (guest text, see `docs/provenance.md`) names no
organisation: organisations and links have no untrusted shape, so such a card
gets no `contact-org` link, and one it had is dropped. The same holds for a
request whose source kind is `guest`: a `works_at` link may name an
organisation that already exists in the write scope (direct or through
review), but an unknown name is a 404 and nothing is queued, and
`upsertOrganisation` refuses it with a 400.

The first open after upgrading turns every existing `toOrg` link and every
nonblank, unlabelled `org` string into organisation records in their own
scope, then leaves the strings as they were. A guest-sourced `toOrg` link
only joins an organisation that already exists; otherwise it stays
name-only, as before.

### Service mode: `rolodex serve` (contacts-memory cm-04)

`rolodex serve` (`src/serve/`) runs rolodex as a backend for a host
(Pantheon core-api): the host's L2 contacts-slot contract over HTTP. The
contract's schemas are copied, never imported, into
`src/serve/contract.ts` (source commit noted in the file). There is one
`POST /v1/<operation>` route per contract operation (`search`, `get`,
`connections`, `candidates`, `followups`, `summary`, `upsert`, `log`,
`link`, `unlink`, `delete`) and an open `GET /v1/health` that answers
`{ok, version, schema}`. Serve mode has no wizard, no static UI and no MCP.
The stdio MCP server is local-only and gets no remote mode (grill U5).
Standalone mode is unchanged.

**Rolodex does not decide who may see what; core-api does (grill U1).** The
ScopeSet travels in the signed `X-Rolodex-Scopes` header and goes to the
Store unchanged; the only conversion is from `{kind,id}` objects to
`kind:id` strings. Rolodex enforces whatever set it receives and never
widens, narrows or infers one. Which scopes a caller may hold is entirely
core-api's decision, signed with the shared service token. A body may
repeat the set as `scopes` (the contract's request shape), but it must
match the header or the call gets a 400. The unsigned body can never change
what is read.

**Request authentication** (`src/serve/auth.ts`). Every route except health
needs these headers:

```
Authorization:    Bearer <service token>
X-Rolodex-Scopes: <JSON ScopeSet, contract shape: {"read":[{"kind":"client","id":"a"}],"write":{...}}>
X-Rolodex-Ts:     <unix ms>
X-Rolodex-Sig:    hex(HMAC-SHA256(token, METHOD + "\n" + path + "\n" + sha256hex(body) + "\n" + scopes + "\n" + ts))
```

- `path` is the URL pathname, and `scopes` and `ts` are the raw header
  strings, so no JSON canonicalization is needed.
- A wrong or missing token, a missing header, a bad signature, a `ts` more
  than 60 s from the server clock in either direction, or a malformed
  ScopeSet all get **401** `{"error":"unauthorized"}`. Nothing is read
  before the request passes.
- The token and signature compares are constant-time (`timingSafeEqual`
  over SHA-256 digests, so length leaks nothing either).
- The token is held in memory only. It is never logged, never echoed, and
  never put in an error message. The log records method, path, status and
  a reason, but no headers or bodies.

Other answers:

| Status | When |
|---|---|
| 400 | Invalid request |
| 403 | No write scope, or a card or link outside the write scope |
| 404 | Unknown route, or an unreadable card |
| 405 | Wrong method |
| 413 | Body over 1 MB |
| 500 | Anything else, with no detail |

**Contract ↔ card mapping** (`src/serve/adapter.ts`):

- Field pairs are `title ↔ role`, `notes ↔ what` and `emails[0]/phones[0] ↔
  email/phone`. The SQLite migration backfills ordered lists from the
  standalone primary fields. Nonempty email and phone lists replace the
  corresponding list. Empty lists retain the v1 omission behavior.
- `contacts-slot/1.1` adds optional handles (linkedin, github, x, site,
  other). LinkedIn URLs use HTTPS, www.linkedin.com and a lowercase path
  without trailing slashes, query or fragment. A nameless update uses its
  handles to select a card in the write scope and retains its other handles.
  A miss returns 400. A named update may replace the handle list.
- Rolodex's `contacts-slot/1.2` adds `upsertEvent` and `listEvents`. Send
  `event` with a title, kind, ISO timestamp `at`, location `where`, optional
  URL and source, and the complete list of `{contactId, role}` attendees.
  Replacing a roster requires immediate write permission, like unlink.
  All attendees must belong to the write scope. Reuse the ID or source
  reference for edits. Listing returns names alongside IDs and roles.
- `contacts-slot/1.5` (PANT-2863) adds organisations: `listOrganisations` (optional
  `query` over name and domain), `getOrganisation` (the record and the
  readable cards with a visible `works_at` link to it, or
  `{organisation: null}`) and `upsertOrganisation` (immediate write only,
  like unlink; an id edits, otherwise find-or-create; a domain another record
  in the scope holds is a 400). Links carry `toOrgId`, and a link request
  names exactly one of `to`, `toOrg` and `toOrgId`; an unknown `toOrgId` is a
  404 before any review queueing.
- `contacts-slot/1.3` (PANT-2860) adds `upsertIntro` and `listIntros`.
  An intro is `{introducer, a, b, at, where: {event?, url?}, note, status,
  outcome}` with status `offered | made | followed_up | closed`; `b: null`
  means "introduced to me". It replaces the `introduced` link predicate:
  on open, each legacy `introduced` link becomes a `made` intro with the
  same ID (`from` → introducer, `to` → a). Every create and every status or
  outcome change appends to `intro_history` (status, outcome, at, by).
  Parties and the event must be in the write scope; an intro is hidden when
  any party is unreadable and deleted with a party card. A note written by
  a service caller is labelled `untrusted` (returned under
  `untrusted.note`) until an operator rewrites it. Cardea submits intros
  for [review](review.md); GigRadar writes them directly when its caller
  entry has an `intros` scope. The shell lists them on the networking page.
- A contact upsert accepts `met` (event ID), `angle` and `nextStep`.
  A detail read resolves `metAt`. Omitted fields survive edits, including
  verdict and Google IDs. Legacy notes have null time and location.
- `candidates`:
  - Computed from readable cards with the same rules as
    `Store.candidates()`.
  - Score is `1 − Π(1 − w)`, with weights email 0.9, handle 0.9, phone 0.8,
    name+org 0.6.
  - A visible `same_as` link confirms a pair. A stored rejection of a
    proposed `same_as` link marks an otherwise unconfirmed pair `rejected`.
    Other matches are `pending`. See [signed review](review.md).
- `followups` is the due list (`contacts-slot/1.3`, PANT-2861). It holds
  every open item whose `followUpAt` is at or before now, oldest first.
  - An interaction's `followUpAt` makes one item, `interaction:<id>`. A
    later interaction on the same card closes it.
  - An event's `followUpAt` makes one item per attendee,
    `event:<eventId>:<contactId>`. An interaction with that attendee
    logged after the event closes it.
  - An item carries `id`, `kind`, `contactId`, `dueAt`, the interaction or
    event ID, a `summary` (the note or event title), and `notifiedAt` once
    claimed.
  - Intros join the list once they exist (PANT-2860).
  - Cardea or GigRadar close an item by logging an interaction. A proposed
    log closes it only once accepted, because proposals stay out of the
    interaction history until then.
- `claimFollowups` returns the due items never claimed before and records
  them in `followup_notices`, keyed by item and due time. A claim runs in
  one write transaction, so every process sharing the database fires an
  item once. Moving the due time makes the item fire again. Only the core
  token may claim; scoped callers get 403. Pantheon core polls it and emits
  one `contacts:followup-due` per returned item. Rolodex never calls out.
  Standalone, the shell claims every minute and shows a toast and a system
  notification per item.
- `summary.lastSync` is the later of a scope's Google `lastPullAt` and
  `lastPushAt`.

**Configuration** (`src/serve/config.ts`) comes from the environment only:

| Variable | Default | Notes |
|---|---|---|
| `ROLODEX_DB` | `/data/rolodex.db` | |
| `ROLODEX_SERVICE_TOKEN_FILE` | `/pantheon-secrets/rolodex/service-token` | The token is always read from a file; a set `ROLODEX_SERVICE_TOKEN` env var is refused. Minimum 16 characters. |
| `ROLODEX_SECRETS_DIR` | `/pantheon-secrets/rolodex` | |
| `PORT` | `4180` | |

Serve mode binds `0.0.0.0`; the standalone shell still binds loopback.

**Secrets in serve mode (grill H5).** Google OAuth material comes from
files the platform injects under `ROLODEX_SECRETS_DIR`, one file per
`SecretsAdapter` key, via `createFileSecretsAdapter()`. It never comes from
the keychain or the portunus CLI. That adapter is read-only (`set` and
`delete` throw) and refuses keys that could leave the directory. Serve mode
does not expose Google sync yet. Wiring sync in later must handle the
read-only adapter: `google-sync.ts` persists refreshed tokens with
`secrets.set`.

**Container** (`Dockerfile`):

- `node:24-slim`, whose bundled SQLite has FTS5; the build fails if it
  doesn't.
- Runs as the non-root `node` user.
- The only writable path is the `/data` volume, so the image works with
  `--read-only`. Give SQLite a tmpfs `/tmp`.
- A plain Dockerfile, so `podman build` works without buildx.

## Data-integrity and security posture (non-negotiable)
1. **You own the data** — local SQLite, exportable, no lock-in.
2. **OAuth secrets only ever go through `SecretsAdapter`** — the OS keychain
   via the macOS `security` CLI (not `keytar`, not a compiled native
   module). They are never written to an environment variable, a log line,
   or a file. `server.ts`'s wizard-Google route and `secrets-adapter.ts`'s
   own error-sanitization both exist specifically to hold this line even on
   the error path.
3. **The local server binds to `127.0.0.1` only** — never reachable from
   another device on the network, since it has zero authentication of its
   own.
4. **Local-only fields survive a Google sync** — `verdict`/`angle`/
   `nextStep`/`tags`/`met`/`what`/`createdAt` are never overwritten by a
   Google pull; `google-sync.ts`'s `mergeLocalOnlyFields()` re-attaches them
   before every `Store.upsert()` call a sync makes.
5. **No silent guesses** — a sync or the UI leaves a field blank rather than
   inventing org/angle/verdict.
6. **No in-app access control** — see above; this is deliberate, not a gap.

## Build-out status

Done (across `standalone-app-foundation`, `followups-view`,
`mcp-tool-bodies`, `google-oauth-flow`, `electron-packaging`,
`google-two-way-sync`, `settings-account-screen`,
`ui-feedback-states`, and `ui-visual-cleanup`):
- [x] Desktop shell + local server, bound to loopback, real `Store` wired in.
- [x] `Store` bodies: `list`, `upsert`, `get`, `setVerdict`, `setNextStep`,
      `logInteraction`, `listInteractions`, `search` (FTS5 + LIKE fallback),
      `needsFollowUp` — with a "Needs follow-up" UI view and a configurable
      follow-up window/grace period.
- [x] `SecretsAdapter`: interface + factory + **two** real backends
      (macOS Keychain and Portunus, user-selectable in the wizard's Secrets
      screen) + in-memory fake, with automatic fallback and error
      sanitization for both.
- [x] Five-screen first-run setup wizard, no login/logout anywhere.
- [x] A real Google OAuth 2.0 consent flow (loopback IP address flow,
      `src/lib/google-oauth-flow.ts`), reachable from the wizard and from a
      "Reconnect Google" action in Settings, with a working Cancel button.
- [x] Real two-way Google Contacts sync (`google-two-way-sync` epic):
      `push()`/`pushAllToGoogle()` (create-or-update, etag-based conflict
      detection, per-contact error isolation), `Store.delete()` +
      best-effort delete-on-Google, all wired through the shell UI ("Push to
      Google" button), MCP (`rolodex_sync_google` push/both,
      `rolodex_delete`), and the CLI — alongside the pre-existing pull, still
      with the local-only-fields-survive-sync guarantee, and a refreshed
      token persisted back to the keychain.
- [x] All 6 MCP tools wired to the same real `Store`/`GoogleSync` logic.
- [x] A third plain CLI surface (`rolodex <command>`) wrapping the same
      handlers, for non-MCP tooling/scripts — including a fix for the
      `isMainModule` symlink bug that made a global `npm link`/`npm i -g`
      install of the CLI (or the MCP server) silently do nothing.
- [x] Search (UI + API) and interaction logging (UI + API).
- [x] Docs rewrite (this file + README.md) and CI.
- [x] A packaged, installable Electron desktop app for macOS/Windows/Linux
      (unsigned), native launch-at-login, and a tag-triggered CI release
      workflow publishing to GitHub Releases (`electron-packaging` epic) —
      see "Packaged desktop app" above.
- [x] A pre-release security/correctness review (this section reflects its
      output) — caught and fixed a critical bug where the packaged
      Electron app bound its server to all network interfaces instead of
      loopback-only, plus a missing single-instance lock and unhandled
      boot-error path in the same file.
- [x] A dedicated Settings screen (`#/settings`, `settings-account-screen`
      epic) — a real route in the shell's own client-side router, not a
      separate served page, replacing the old gear-icon popover entirely.
      Consolidates Follow-up window, Appearance, Autostart, and Google
      account status/reconnect (migrated as-is), plus two genuinely new
      sections: **Database location** and **Secrets backend** (Keychain vs
      Portunus), both previously wizard-only and unreachable after first
      run. Neither can take effect live — `Store`/`secrets` are memoized
      for the server process's lifetime — so both show a persistent
      "restart to apply" notice on a successful change instead of implying
      anything happened immediately. The Google section also gained a real
      three-state status check (Not configured / Client configured, not
      signed in yet / Signed in), replacing a bare Reconnect button with no
      status at all.
- [x] Comprehensive loading/error/toast UI states (`ui-feedback-states`
      epic) — a shared toast component (`showToast(message, kind)`,
      success/error/info, ~4s auto-dismiss + manual close, correct ARIA:
      `role="alert"` for errors so they interrupt regardless of focus,
      `role="status"` for success/info) for transient one-off events —
      Sync/Push results, delete failure (replacing the app's one native
      `alert()`), verdict/next-step save success. Standing state (form
      validation, the Database/Secrets-backend "restart to apply" notes,
      the Google account status line) stays inline by design — see the
      epic's design discussion for the full toast-vs-inline split. Three
      previously `console.error`-only failures (the needs-follow-up count
      fetch, Autostart save, Secrets-backend save) now surface visibly.
      The contact detail view and edit form gained real loading states
      (previously showed nothing while their fetch was in flight). Fixed
      a real bug where a failed verdict/next-step autosave rendered in
      the *success* color (three near-duplicate status CSS classes
      unified into one `.status-line` component), and a dead-code bug
      where the "contact not found" banner was set then immediately
      discarded by an unconditional `navigate()` on the very next line.
- [x] UI styling/token cleanup (`ui-visual-cleanup` epic, paired with and
      sequenced after `ui-feedback-states`) — `index.html` and
      `wizard.html` (two self-contained files, no shared stylesheet)
      now define the same named CSS custom-property superset; a
      duplicated-in-both-files hardcoded disabled-button color and two
      duplicated error-banner-background literals in `index.html`
      replaced with tokens (`--disabled`, `--danger-bg`); an
      `aria-label` audit across both files (found already-complete —
      every icon-only control already had one); and a documented,
      audited-compliant focus-management convention (leave focus alone
      after a same-view action, with three named legitimate exceptions:
      disclosure open/close, verdict-picker reselect, and
      validation-failure refocus). Real `getComputedStyle` verification
      against a live server confirmed every token swap renders
      byte-identical to its prior hardcoded value.

Remaining gaps:
- [ ] Code signing / notarization — explicitly deferred as part of the
      `electron-packaging` epic's confirmed scope, not an oversight.
      Unsigned installs show a Gatekeeper "unidentified developer" warning
      on macOS (right-click → Open works around it) and a Windows
      SmartScreen equivalent.
- [ ] An auto-updater for the packaged app — a real product decision on its
      own, not decided as part of `electron-packaging`.
- [ ] Real per-platform verification of the Windows/Linux packaged builds —
      configured and CI-wired, but only the macOS build has actually been
      launched and smoke-tested so far (no cross-build tooling on the
      development machine); this resolves the first time the release
      workflow runs on a real pushed tag.
- [ ] Enrichment-on-add as a *product feature* (a built-in public-info
      lookup) is still deferred. What exists today is a skill-level
      reconciliation instead: `.claude/skills/rolodex/SKILL.md` tells an
      agent it MAY use its own web-search tool to deep-dive a person/company
      on request, but must always propose sourced fields back to the user
      for confirmation before `rolodex_upsert` — the "no silent guesses"
      convention holds because the write step still requires a human yes,
      not because enrichment doesn't happen. No new Store/MCP/CLI code
      backs this; it's agent behavior on top of the existing tools.
- [ ] Full at-rest database encryption — see "Single-user, no in-app login"
      above; not planned as an in-app feature.
- [ ] Pantheon plugin integration — a dormant, unwired stub exists (see
      [`docs/PANTHEON.md`](PANTHEON.md)) with no real wiring into either
      repo; explicitly deferred until Pantheon's own plugin system settles.

## Owner note (Mathew)
This is the "DIY, owns-your-data" answer from the contacts CBA
(`command-center/dostal-tech/CRM-CBA.md`) — cheaper and more integrable than
a hosted CRM, and it doubles as the People-API bridge to me@mdostal's Google
Contacts. Run `npm run shell`, complete the wizard, then use "Sync now" (or
`POST /api/sync/google`) to pull in your Google Contacts once Google sign-in
is connected.
