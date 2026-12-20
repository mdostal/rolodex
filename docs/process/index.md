# The story

rolodex started as a headless scaffold: a typed data model, a SQLite + FTS5
schema, a Google sync interface and five MCP tools, with every method body
throwing `not implemented`. This section is how it became a desktop app you
can install, told through the planning artifacts written along the way.

Every change ran the same loop: plan, pressure-test the plan, build in small
steps, test locally, then review. The artifacts below are what the plan and
grill steps left behind. They are published as written, including the parts
that later turned out wrong, because the corrections are part of the story.

## How a feature gets designed

1. **Design discussion.** Each epic opens by reading the code, not by
   guessing at it: what exists, what is missing, the options, and the call.
   These are collected under [Design decisions](decisions/index.md).
2. **Design brief and wireframe.** Anything with a screen gets a brief and a
   wireframe before any markup is written. Early wireframes are ASCII; later
   ones are rendered HTML you can click through. See
   [Design briefs](design/index.md).
3. **Brand.** The palette, type and mark came out of one dedicated pass, with
   every text colour checked for 4.5:1 contrast in both themes. See
   [Brand](brand.md).

## The arc

- **Standalone app foundation.** From MCP scaffold to an app with its own
  UI, setup wizard and login, keeping the MCP server as a secondary layer.
  [Discussion](../../.pHive/epics/standalone-app-foundation/docs/design-discussion.md).
- **Making the tools real.** The MCP tool bodies, the follow-ups view
  ("who has gone cold"), the real Google OAuth consent flow and two-way sync.
  [MCP tools](../../.pHive/epics/mcp-tool-bodies/docs/design-discussion.md) ·
  [Follow-ups](../../.pHive/epics/followups-view/docs/design-discussion.md) ·
  [OAuth](../../.pHive/epics/google-oauth-flow/docs/design-discussion.md) ·
  [Two-way sync](../../.pHive/epics/google-two-way-sync/docs/design-discussion.md).
- **Secrets and packaging.** A Portunus secrets backend next to the macOS
  Keychain, then an installable Electron build for three platforms.
  [Portunus](../../.pHive/epics/portunus-secrets-backend/docs/design-discussion.md) ·
  [Electron](../../.pHive/epics/electron-packaging/docs/design-discussion.md).
- **Polish.** Settings and account, feedback states, appearance and a visual
  cleanup that led to the brand system.
  [Settings](../../.pHive/epics/settings-account-screen/docs/design-discussion.md) ·
  [Feedback states](../../.pHive/epics/ui-feedback-states/docs/design-discussion.md) ·
  [Appearance](../../.pHive/epics/appearance-settings/docs/design-discussion.md) ·
  [Visual cleanup](../../.pHive/epics/ui-visual-cleanup/docs/design-discussion.md).
- **Contacts memory.** rolodex as the people memory for a wider agent suite:
  scoped cards, links between them, signed writes and review. The resulting
  contracts are under Integrations.
  [Discussion](../../.pHive/epics/contacts-memory/docs/design-discussion.md).

## What is left out

Grill records, research briefs, story specs and cycle state stay in the repo
under [`.pHive/`](../../.pHive/CONTEXT.md) rather than here: they are the
working notes behind each decision, useful when you are changing that part of
the code and noise when you are reading the story.
