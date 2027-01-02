# npm release preparation

Publication requires the owner's approval for the final package name and each
registry submission. This change does not publish anything or reserve a name.
The proposed npm name lives in `package.json` (`name`); `package-lock.json` is
its generated mirror. Change the manifest and run `npm install --package-lock-only
--ignore-scripts` when the owner chooses a scope. Scripts read the manifest
rather than maintaining another copy of the scope or version.

`mcpName` is the proposed MCP Registry identity, independent of the npm scope.
It follows the [registry's npm ownership metadata requirements](https://modelcontextprotocol.org/registry/package-types).
The MCP handshake reads the version from the installed package manifest.

## Validate before approval

Use Node 22.13+ on the 22.x line, or Node 24+. Earlier Node 22 releases require
a SQLite flag that the plain npx install command does not supply. See the
[Node SQLite history](https://nodejs.org/download/release/v22.13.0/docs/api/all.html).

On the designated test worker (dragon):

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run test:package
```

There is currently no lint script or linter configuration in this repository;
do not report lint as passing. Resolve that validation requirement with the
owner before opening the release PR.

`test:package` runs `npm pack` (whose `prepack` builds JavaScript and shell
assets), checks the file list, then starts the tarball through npx from a fresh
directory with an isolated npm cache and SQLite database. It verifies MCP
initialization/version, tool discovery, and a tool call without publishing.

Repeat the same validation in a disposable Node 22.13+ or Node 24 container.
The tarball test proves the package launch path; it does not prove a public
registry install or Claude Code registration.

## After owner-approved publication

Read the chosen package name from the release manifest and register it with
Claude Code in a clean container that has Node and Claude Code installed:

```sh
PACKAGE_NAME=$(node -p 'JSON.parse(require("node:fs").readFileSync("package.json", "utf8")).name')
claude mcp add rolodex -- npx -y -p "$PACKAGE_NAME" rolodex-mcp
claude mcp get rolodex
claude mcp list
```

Registration alone is not an MCP health check: confirm the server connects and
offers its tools. Set `ROLODEX_DB` in the host configuration for a persistent
database location. Google sync additionally requires the user's OAuth setup.
MCP directory submission is separate work tracked by PANT-4176.
