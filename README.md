# rolodex

<!-- shared:tagline -->
> A local-first contact manager with an MCP server. Free & open source.
<!-- /shared:tagline -->
<!-- shared:byline -->
Built by [Mathew Dostal](https://mdostal.com) — fractional CTO, Dostal Technology.
<!-- /shared:byline -->

**Docs:** [mdostal.github.io/rolodex/start/](https://mdostal.github.io/rolodex/start/)
covers usage, architecture and the integration contracts, plus a
[Process / Design](https://mdostal.github.io/rolodex/process/) section with the
design briefs, wireframes, brand guide and the decision behind each epic.

**Your relationship rolodex, as a standalone app you run locally.** Own your
contacts (local SQLite), sync them with your Google Contacts, and keep track
of who you met, the verdict, and the next step — searchable, with a logged
history of every touchpoint.

## Why this exists
A static contacts file is a goldfish — nothing maintains it. Rolodex gives
you a working contact list you actually use: log who you met, set a verdict
and next step, search it, and see who's gone cold. Because it syncs
with Google Contacts on *your* credentials, it also reaches your Gmail
contacts without anyone else holding your token.

## Download the app

[v0.5.0](https://github.com/mdostal/rolodex/releases/tag/v0.5.0) includes
installable Electron desktop builds for macOS, Windows, and Linux:

| Platform | Download | Testing status |
| --- | --- | --- |
| macOS (Apple silicon) | [`.dmg`](https://github.com/mdostal/rolodex/releases/download/v0.5.0/rolodex-0.5.0-arm64.dmg) | macOS is the only platform with a documented end-to-end build and launch test. |
| Windows | [Setup `.exe`](https://github.com/mdostal/rolodex/releases/download/v0.5.0/rolodex-Setup-0.5.0.exe) | Published; installer and app launch remain untested on real Windows hardware. |
| Linux | [`.AppImage`](https://github.com/mdostal/rolodex/releases/download/v0.5.0/rolodex-0.5.0.AppImage), [`.deb`](https://github.com/mdostal/rolodex/releases/download/v0.5.0/rolodex_0.5.0_amd64.deb) | Published; both package formats and app launch remain untested on real Linux hardware. |

These are the recorded platform testing results, not a fresh verification
of each v0.5.0 installer. Publishing a package does not establish that it
installs and runs correctly. See
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)'s "Remaining gaps" for
outstanding platform verification work.

**Builds are currently unsigned.** That means:
- **macOS:** Gatekeeper will say the app is from an "unidentified
  developer." Right-click the app → **Open** (once) instead of
  double-clicking, and it'll launch normally from then on.
- **Windows:** SmartScreen will show "Windows protected your PC." Click
  **More info** → **Run anyway**.

This is a known, deliberate tradeoff for now (see
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)'s "Remaining gaps") — not a
bug, and not a sign anything's wrong with the download.

Prefer to build it yourself instead of trusting a binary? Same repo, same
code:
```sh
npm install
npm run electron          # runs the app from source (same code the packaged build ships)
npm run electron:package  # builds an installable .dmg/.exe/.AppImage locally, unsigned
```

## Run it (dev server, no app install)
```sh
npm install
npm run shell
```
This starts a local server on `http://localhost:4173` (loopback only — never
reachable from other devices) and opens it in your browser. On first run
you'll walk through a five-screen setup wizard: pick where your database
lives, optionally connect Google Contacts (paste an OAuth client id/secret,
then sign in through Google's real consent screen in your browser), a quick
check that secure credential storage works, and finish — no account to
create, no login screen, straight into your (empty) contact list. From
there: add a contact, search, log interactions, and pull in your Google
Contacts once connected. A "Reconnect Google" action lives in Settings if a
connection ever needs re-establishing without rerunning the wizard.

**There is no login/logout in this app.** It's single-user-per-instance —
whatever access control you need is your OS account / filesystem
permissions, not anything rolodex enforces itself. See
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for why that's a deliberate
decision, not a gap.

### The shape
- **You own the data** — SQLite, stored at `~/.local/share/rolodex/rolodex.db`
  by default (changeable any time from Settings, not just during first-run
  setup, or via `ROLODEX_DB`). Export any time; no lock-in. Full-text search
  (FTS5) needs **Node 23+**; on Node 22.x it degrades gracefully to a slower
  but fully functional LIKE-based scan — contacts and interactions work
  identically either way.
- **Google Contacts sync, two-way** — pull, or push every local contact back
  to Google (create new, update linked ones), deduped by resource name/email.
  A real edit conflict (the contact changed on Google since your last sync)
  is reported clearly rather than silently overwritten. Verdict/angle/
  next-step are local-only and always survive a sync. Connects through a
  real OAuth 2.0 consent flow in your own browser (Google's current
  "loopback" mechanism for a desktop app), with the resulting token — and
  every later refresh — stored via the OS keychain (`SecretsAdapter`) and
  never an env var, log, or file.
- **Search + interaction logging** — find a contact by name/org/what-they-do/
  angle/tags, and log calls/emails/meetings against them.
- **Launch at login** — the packaged app (not the dev server) has a native
  "start at login" toggle in Settings, backed by the OS's own login-item
  mechanism, not a launchd/systemd script bolted on from outside.
- **A real Settings screen** — follow-up window, autostart, Google account
  status (and push-to-Google), database location, and secrets backend
  (Keychain vs Portunus, when available) all live in one place, reachable
  any time from the top bar — not just during first-run setup.
- **Real loading/error feedback** — a shared toast for one-off events
  (sync/push results, delete failures, save confirmations) and real
  loading states on every view.

### Relationship model
Each contact carries: `org`, `role`, how you `met` them, `what` they do, the
partnership `angle`, a **verdict** (`strong` / `watch` / `referral-only` /
`pass` / `none`), and a **next step**. Interactions are logged so you can see
the full touch history per contact.

## MCP server (secondary integration surface)
`src/mcp/server.ts` is a stdio MCP server exposing `rolodex_upsert`,
`rolodex_get`, `rolodex_upsert_event`, `rolodex_list_events`,
`rolodex_upsert_intro`, `rolodex_list_intros`,
`rolodex_search`, `rolodex_followups`, `rolodex_log_interaction`,
`rolodex_sync_google`, and `rolodex_delete` — add it to **any MCP-compatible
agent host** (Claude Desktop, Claude Code, or your own harness — this is the
standard `@modelcontextprotocol/sdk` stdio transport, nothing
Claude-specific) and the agent has a real rolodex it can read, search, and
update. Every tool's own description carries the guardrails an agent needs
(search before creating, never fabricate a match, delete is destructive and
permanent) directly in the MCP protocol response — not tucked away in a
Claude-specific file — so this works the same regardless of which host is
calling it. Every tool is wired to the same `Store`/`GoogleSync` logic the
standalone app uses — verdict/angle/next-step stay local-only through a
sync, and `rolodex_sync_google`'s `direction: "pull" | "push" | "both"` is
real two-way sync, not a stub. This remains a secondary integration surface,
not the primary way to use rolodex — the standalone app is that.

Run it directly with `npm run dev`, or point any MCP host's config at it:

```json
{
  "mcpServers": {
    "rolodex": {
      "command": "node",
      "args": ["--experimental-sqlite", "/path/to/rolodex/dist/mcp/server.js"],
      "env": { "ROLODEX_DB": "/path/to/your/rolodex.db" }
    }
  }
}
```

If your host supports Claude Code-style skills,
`.claude/skills/rolodex/SKILL.md` adds a bit more depth on top of the tool
descriptions above — but nothing here depends on it.

## CLI (third integration surface, for non-MCP tooling)

`rolodex <command>` (`src/cli/index.ts`) is a plain, scriptable command for
harnesses/scripts that shell out instead of speaking MCP — same
`Store`/`GoogleSync` logic as the app and the MCP server (it's a thin argv
wrapper around the exact same handlers `src/mcp/server.ts` registers, not a
separate implementation), same `ROLODEX_DB` env var, JSON on stdout,
`{"error": "..."}` on stderr with a non-zero exit code on failure:

```sh
rolodex upsert --name "Ezra Cohen" --org "Fieldnote Labs" --role Founder --verdict strong
rolodex search "Fieldnote"
rolodex log <contactId> "Had a work call, liked him a lot." --channel call
rolodex followups
rolodex sync-google --direction both
rolodex delete <contactId>
rolodex --help
```

## Service mode (`rolodex serve`, for a host such as Pantheon)

`rolodex serve` runs rolodex headless, as a backend that speaks the host's
contacts contract over signed HTTP:

- `POST /v1/<operation>` for each contract operation.
- An open `GET /v1/health`.
- No UI and no MCP.

Every call is authenticated with a bearer service token plus an HMAC
signature over the method, path, body, scopes and timestamp. The scopes a
call may read are signed by the host. Rolodex enforces them; it does not
decide them.

Configuration is env only: `ROLODEX_DB`, `ROLODEX_SERVICE_TOKEN_FILE` (the
token is only ever read from a file), `ROLODEX_SECRETS_DIR` and `PORT`
(default 4180).

```sh
podman build -t rolodex .
podman run --rm -p 4180:4180 --read-only --tmpfs /tmp \
  -v rolodex-data:/data -v ./secrets:/pantheon-secrets/rolodex:ro rolodex
curl localhost:4180/v1/health
```

Deploy smoke checks live in `.pantheon/smoke.yaml`. A host such as Pantheon
runs them inside the container after every new deploy:

```sh
node dist/serve/smoke.js health       # GET /v1/health is 200, ok:true, our contract schema
node dist/serve/smoke.js auth-gate    # an unsigned call is refused (401)
node dist/serve/smoke.js signed-read  # a call signed with the mounted token reads SQLite (200)
```

Each check is read-only. It prints only status codes, never the token.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) ("Service mode") for the
signature scheme, status codes and field mapping. The standalone app, MCP
server and CLI are unchanged.

## Development
```sh
npm run typecheck   # tsc --noEmit
npm test            # vitest
npm run build        # compile to dist/
```

The docs site is built with mkdocs-material from `docs/`, this README, the
changelog and the `.pHive/` design artifacts (see `mkdocs.yml` and
`docs-site/hooks.py`). Preview it locally with:
```sh
pip install -r docs-site/requirements.txt
mkdocs serve        # http://127.0.0.1:8000/rolodex/
```
Every push to `main` rebuilds and redeploys it to GitHub Pages
(`.github/workflows/docs.yml`); pull requests get a strict build check.

## Status
`v0.5.0` — the standalone app is the primary, working surface: shell +
server, setup wizard, contact CRUD, search, interaction logging, a real
two-way Google Contacts sync, and a "who's gone cold" follow-up view all
work end to end. The MCP server's tool bodies are wired to that same real
logic, and a plain CLI (`rolodex <command>`) wraps the same handlers for
non-MCP tooling. The app also packages as a real installable Electron
desktop app for macOS/Windows/Linux (unsigned for now), with a
tag-triggered CI workflow publishing releases. See
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the full architecture
and the list of remaining gaps (enrichment-on-add as a built-in feature,
code signing/notarization, an auto-updater).

A future Pantheon plugin tie-in exists only as a dormant, unwired stub —
see [`docs/PANTHEON.md`](docs/PANTHEON.md). Rolodex has zero Pantheon
dependency today and always will be usable standalone.

<!-- shared:support -->
## Support this project

Free and open source, always. A few ways to help — or just say hi:

- **Use it, star it, file an issue.** Honestly the best support an open-source project can get. → [this project](https://github.com/mdostal/rolodex)
- **Hire me.** I do fractional-CTO and consulting work — fixing and scaling tech stacks. → [mdostal.com/contact](https://mdostal.com/contact)
- **[Buy me a coffee](https://www.buymeacoffee.com/mdostal)** if it saved you time.
- **More tools like this** → [tools.mdostal.com](https://tools.mdostal.com)
- **Life outside the terminal** → [life.mdostal.com](https://life.mdostal.com)
- **What we're building at Firefly Events** — event discovery, 8,000+ events/day from 7+ sources → [ff.events](https://ff.events)

Always up for a conversation if any of it's useful to you.
<!-- /shared:support -->
## License
MIT © 2026 Mathew Dostal
