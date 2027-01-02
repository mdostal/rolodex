# Changelog

## [Unreleased]

### Added

- **Every page and screen is measured (PANT-4780).** `docs/ariadne/pages.json` lists the site, the docs pages and every dashboard and setup screen with its empty, error and not-found states, on made-up sample data. The report in `docs/ariadne/2026-12-31-pages/` holds contrast, page-load and motion figures measured in the browser.
- **A caller takes back what it created (PANT-3057).** A signed caller may now send `delete` for a contact or pending proposal it created itself in its own write scope: a proposal is withdrawn, an accepted card is deleted with the caller's own logs, links and review rows. A card someone else created answers 403; one the operator or another writer has changed since answers 409. Granted (auto-accept) callers are held to the same rule; before, they could delete any card in their scope. The operator still deletes any card.
- **Scoped Store (contacts-memory cm-02).** Every card belongs to one scope (`client:<id>` or `user:<id>`); every `Store` method takes a `ScopeSet` `{read, write?}` enforced in SQL, with `ScopeDenied` for writes outside the write scope. Existing databases migrate in place (idempotently) with every row in `user:local`, which is the only scope the standalone shell, MCP server, CLI and Electron app use. Settings and Google sync state are per scope. Dedupe now matches normalized email and phone digits, within the write scope only.
- **Links between cards (contacts-memory cm-03).** `Store.link()/unlink()/links()/connections()/candidates()` connect cards (or a card and an org) across scopes with `same_as`, `knows`, `introduced`, `works_at`, `reports_to` or `colleague`. A link is visible only when the caller can read the scope it was asserted in and both endpoint cards; otherwise it is omitted entirely. `connections` walks visible links up to depth 2; `candidates` suggests possible `same_as` matches from readable scopes without creating links. Deleting a card deletes every link touching it. Not yet exposed in the standalone UI, MCP or CLI.
- **Deploy smoke checks (`.pantheon/smoke.yaml`, PANT-1629).** Pantheon runs three read-only checks inside the container after every new deploy, all through `node dist/serve/smoke.js <check>`: `health` (`GET /v1/health` is 200 with `ok:true` and the contract schema), `auth-gate` (an unsigned call gets 401) and `signed-read` (a search signed with the mounted service token, in an empty `client:pantheon-smoke` scope, gets 200). If any check fails, the deploy rolls back. The output is status codes only, never the token.
- **Service mode, `rolodex serve` (contacts-memory cm-04).**
  - Implements the host's contacts contract over signed HTTP: one
    `POST /v1/<operation>` route per operation, plus an open
    `GET /v1/health`.
  - Authentication is a bearer service token plus
    `X-Rolodex-Scopes`/`X-Rolodex-Ts`/`X-Rolodex-Sig` (HMAC-SHA256 over
    method, path, body hash, scopes and timestamp). Compares are
    constant-time, and the timestamp must be within 60 s.
  - The signed ScopeSet goes to the Store unchanged; core-api decides who
    may see what.
  - Config is env only, and the token is read from a file only. Google
    OAuth material comes from injected files (`createFileSecretsAdapter`).
  - A `Dockerfile` (node:24-slim, non-root, `/data` volume, works with a
    read-only rootfs) is included.
  - Store additions: `upsertDetailed`, `scopesOf`, `followupsDue`,
    `allCandidates`, and an optional interaction `followUpAt`.
  - Standalone mode and the stdio MCP are unchanged.

### Fixed

- **Docs pages stay still while they load and read well (PANT-4780).** Fonts load first and never swap late, so text no longer jumps. Code colours and footer text reach 4.5:1. The repository facts no longer slide in with reduced motion, and the brand and token pages fit a phone.
- **Setup wizard: navigating while a screen is still loading (PANT-2096).** Each wizard screen waits on a request, and going Back (or editing the hash) before it answered let the abandoned screen act on the one you had moved to: Back on Finish went to Secrets instead of Google, Back on Secrets could go to Welcome, a late secrets check replaced the Finish screen with an error, and a late "Skip for now" or backend-choice save pulled you forward again. Screens now ignore their own late responses once you have left them, and Back is wired as soon as a screen is shown.

### Changed

- **UI overhaul: one brand, clearer primary flows.** The app, setup wizard and Pages site share one palette (paper, ledger green, brass) and type (Fraunces headings), with light and dark themes that follow the OS. Tokens live in `.pHive/brand/tokens.json`.
  - A persistent top bar holds Contacts, Follow-ups (with a due count), Settings, Sync now and Add contact on every screen.
  - Contacts: a large search bar (`/` focuses it from anywhere), whole-row links, a Last touch column, and a phone layout without sideways scrolling.
  - A contact page opens with the log-a-touchpoint form ready (Cmd/Ctrl+Enter saves), first on phones too. Verdict and next step are editable in place, and "What the verdicts mean" explains all five. The history is a timeline.
  - Add and Edit contact keep the essentials up front: name, organization, role, verdict and next step. Email, phone and tags fold into Contact info, and how you met, what they do and the angle fold into Context. When editing, each folded section previews what it holds. On phones, Save and Cancel stay pinned to the bottom.
  - Follow-ups is its own view (`/follow-ups`). Push to Google moved into Settings, and Delete moved to the edit form, below it and apart from Save.
  - Settings has a Help card with links to the docs site and the issue tracker. The desktop app opens https links like these in the system browser and never opens a second app window.
  - Screens have real paths (`/settings`, `/contact/:id`, …), so links, reloads and bookmarks land on the right screen. Older `#/…` links are rewritten to the matching path. The server serves the shell for exactly those paths; anything else is still a 404.
  - New `GET /api/contacts/last-touch` for the list's Last touch column. The shell server accepts an injected `googleSync` so tests and sandboxes can stub Google.
- **Pages site rebuilt** (`docs/`): an interactive preview with made-up people, a how-it-works diagram, a quickstart for the app, desktop, MCP, CLI and service mode, and a download link to the latest desktop release. Fonts are self-hosted. Stale copy is fixed: sync is two-way, there are six MCP tools, and the CLI and service mode are listed.

### Removed

- **Appearance settings.** The Brass theme toggle and the 10-candidate icon picker are gone, along with `GET/PUT /api/settings/appearance` and the server's theme and icon injection. The shipped icon (candidate 6) is now the only icon, redrawn as `assets/favicon.svg`. The unused `Store.getAppearance()/setAppearance()` methods remain for now.

## [0.5.0] - 2026-08-20

### Changed

- **Release finalization.** Applied a `minor` version bump (`0.4.0` → `0.5.0`) bundling everything below — the Electron packaging, Portunus, and CLI work along with real two-way Google sync, the new Settings screen, and the toast/loading-state work, none of which had been tagged/published before this release.

### Added

- **Packaged desktop app.** rolodex now installs as a real Electron app for macOS (dmg), Windows (NSIS), and Linux (AppImage + deb) — `npm run electron` to run from source, `npm run electron:package` to build locally. Unsigned for now (Gatekeeper/SmartScreen show an "unidentified developer" warning; documented workaround in the README). A tag-triggered CI workflow (`.github/workflows/release.yml`) publishes builds to GitHub Releases.
- **Native launch-at-login**, in the packaged app's Settings screen — backed by the OS's own login-item mechanism (`app.setLoginItemSettings`), not an external launchd/systemd script.
- **A real generated app icon**, replacing the original hand-drawn placeholder favicon, plus a **selectable "Brass" appearance theme** and a 10-candidate icon picker in Settings.
- **A third, plain CLI surface** (`rolodex <command>`) for non-MCP tooling/scripts — `upsert`, `search`, `followups`, `log`, `sync-google`, `delete`, all wired to the exact same handlers the MCP server registers.
- **A real second `SecretsAdapter` backend: Portunus.** The setup wizard now offers a Keychain/Portunus choice, not just macOS Keychain — also switchable later from Settings.
- **Real two-way Google Contacts sync.** Push every local contact to Google (creating new ones, updating linked ones), with etag-based conflict detection — a contact that changed on Google since your last sync is reported clearly instead of silently overwritten. Deleting a contact (`Store`/HTTP/MCP/CLI/UI, all new: rolodex had no delete at all before this) now best-effort deletes it on Google too when it was linked.
- **A dedicated Settings screen** (`#/settings`), replacing the old gear-icon popover entirely — consolidates Follow-up window, Appearance, Autostart, and Google account status/reconnect (with a real three-state status check, not just a bare Reconnect button), plus two sections previously reachable only during first-run setup: **Database location** and **Secrets backend**.
- **A shared toast/notification component** for one-off events (sync/push results, delete failures, save confirmations) — auto-dismiss with a manual close, correct ARIA roles (errors interrupt regardless of focus). Real loading states added to the contact detail view and edit form, which previously showed nothing while their data was loading.
- MCP tool descriptions rewritten to work identically across any MCP-compatible host, not just Claude Code.
- The GitHub Pages site rebuilt to match the rest of the tool portfolio's bar (stats, tech stack, support links).
- The rolodex skill (`.claude/skills/rolodex/SKILL.md`) gained explicit guidance for filing multi-person call notes, for deep-diving/pre-filling a contact from a web search (always confirming sourced fields with the user before writing them), and for the real two-way sync and delete tools.

### Fixed

- **Security:** the packaged Electron app was binding its local HTTP server to all network interfaces instead of loopback-only, exposing the unauthenticated contacts API and Google OAuth credential routes to anyone on the same network. Fixed before any release shipped it.
- A global install (`npm link`/`npm i -g`) of the MCP server or CLI silently did nothing when invoked through the resulting symlinked bin — `isMainModule`'s path comparison didn't resolve symlinks.
- A failed verdict/next-step autosave rendered its error message in the *success* color — three near-duplicate status CSS classes, one of them with no error variant defined at all, unified into one shared component.
- Navigating to a deleted/unknown contact silently bounced back to the contact list before the "not found" message could ever actually be seen (it was set, then instantly discarded by an unconditional redirect on the very next line) — now shown for real, with a working back-link.
- The delete-contact failure path used the browser's native `alert()`, the only one anywhere in the app — replaced with the same toast every other error uses.
- The first real v0.5.0 release build failed on two platforms before anything public shipped: a tracked audit-log filename containing a colon made `git checkout` fail outright on Windows runners (NTFS reserves `:`), and the Linux `.deb` build failed for lacking an author email in `package.json`. Fixed before any release shipped it.
- `npm run dev`/`cli`/`shell`/`test` used Unix-only `NODE_OPTIONS=... <cmd>` shell syntax, which doesn't work on Windows — CI never caught it because `ci.yml` only runs on `ubuntu-latest`; the release workflow's first-ever Windows run of `npm test` did. Switched to `cross-env` for all four.
- With the syntax fix above, `npm test` ran for real on Windows for the first time and surfaced genuine platform-specific test bugs (SQLite file handles not closed before test cleanup unlinks the db; a few permission/backend-default checks assuming POSIX or macOS). Rather than block this release on a full Windows test-compat pass, the release workflow now only runs the test suite on `ubuntu-latest` (already the OS `ci.yml` gates on) — `windows-latest` and `macos-latest` still build/package the app, just without re-running tests there. Real Windows test support is follow-up work, not done here.
- `npm run shell:build` used Unix-only `cp`/`mkdir -p` shell commands, which don't work as invoked under Windows' PowerShell — switched to the cross-platform `shx` wrapper.
- The release workflow's three OS build jobs run in parallel, and each independently asked electron-builder to publish to GitHub — with no release for the tag yet exising, they raced to create their own, splitting one release's assets across two or three separate draft releases instead of one. A new job now creates the (draft) release for the tag before the platform matrix starts, so every platform finds and uploads to the same one. Windows is also now non-blocking (`continue-on-error`) so its still-being-worked-out platform issues don't hold up macOS/Linux, which are verified and working.

## [0.4.0] - 2026-08-12

### Changed

- **`google-oauth-flow` release finalization.** Applied the planned `minor` version bump (`0.3.0` → `0.4.0`) for the real Google OAuth consent flow.

### Added

- A real Google OAuth 2.0 "loopback IP address" consent flow (`src/lib/google-oauth-flow.ts`) — the current Google-required mechanism for a Desktop-app client, replacing the dead out-of-band flow. Google sync is now actually reachable by a real user: the wizard's Google-connect step completes a real sign-in instead of stopping at a placeholder, and a token refreshed during a routine sync is now persisted back to the keychain instead of silently re-derived every time.
- A working Cancel button on the wizard's Google-connect step, genuinely tearing down the local OAuth listener instead of running out a 120-second timeout.
- A "Reconnect Google" action in the shell's settings popover, for re-establishing a revoked/expired connection without rerunning the first-run wizard.

## [0.3.0] - 2026-08-12

First tagged release.

### Changed

- **`mcp-tool-bodies` release finalization.** Applied the planned `minor` version bump (`0.2.1` → `0.3.0`) for wiring the MCP tool bodies.
- **`followups-view` release finalization.** Applied the planned `patch` version bump (`0.2.0` → `0.2.1`) for the follow-up tracking epic.
- **`standalone-app-foundation` release finalization.** Applied the planned `minor` version bump (`0.1.0` → `0.2.0`) for the standalone-app foundation epic.

### Added

- Standalone desktop app: local shell + server hosting the SQLite store directly (`npm run shell`), superseding the MCP-only pre-1.0 shape as the primary way to run rolodex.
- Full contact CRUD (add, view, edit, verdict, next-step) through a real UI, backed by real `Store` methods.
- A pluggable `SecretsAdapter` (macOS Keychain via the `security` CLI, with an in-memory fallback) for OAuth credential storage — no environment-variable fallback, ever.
- A 5-screen first-run setup wizard (welcome, database location, Google connect, secrets check, finish) with no login/logout anywhere — this app is single-user-per-instance.
- One-shot Google Contacts sync (`pull()`), preserving local-only fields (verdict, angle, next step) across a sync.
- Full-text search (FTS5 with a LIKE-based fallback on Node builds without the fts5 module) and interaction logging with history.
- CI (typecheck + test on push/PR).

### Added (followups-view)

- `Store.needsFollowUp()` implemented for real — the last unimplemented piece of the original `Store` interface — surfacing contacts with an overdue next step.
- A configurable follow-up window and grace period, backed by a new `settings` table, rather than hardcoded numbers — editable from a settings panel in the app.

### Added (mcp-tool-bodies)

- All 5 `rolodex_*` MCP tools (`upsert`, `search`, `followups`, `log_interaction`, `sync_google`) wired to real `Store`/`GoogleSync` logic — the last unimplemented surface in the project. An agent host (Claude Desktop, another agent) can now actually read/write the owner's rolodex through MCP, not just get placeholder text back.
- A real favicon (`assets/favicon.svg`, index-card motif in the paper/brass palette) and Open Graph meta tags for the shell app.

### Documentation

- `docs/ARCHITECTURE.md` and `README.md` rewritten to describe the standalone-app-first architecture, explicitly superseding the prior MCP-first framing.
- `README.md`'s MCP section updated to reflect the tool bodies are now real, not stubbed.
