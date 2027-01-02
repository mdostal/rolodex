import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Exercise the shipped tarball via npx, outside the checkout, with a fresh cache
// and database. Never publishes or registers a package name.
const root = fileURLToPath(new URL("../", import.meta.url));
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const scratch = mkdtempSync(path.join(tmpdir(), "rolodex-package-"));
const client = new Client({ name: "package-smoke", version: "1.0.0" });
let transport;
try {
  const output = execFileSync("npm", ["pack", "--json", "--pack-destination", scratch], {
    cwd: root, encoding: "utf8", timeout: 180_000,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const [pack] = JSON.parse(output);
  assert.equal(pack.name, pkg.name);
  assert.equal(pack.version, pkg.version);
  const files = pack.files.map(({ path: name }) => name);
  for (const file of ["package.json", "dist/mcp/server.js", "dist/cli/index.js", "dist/shell/index.html", "LICENSE"]) {
    assert.ok(files.includes(file), `Missing package file: ${file}`);
  }
  assert.ok(!files.some((file) => /\.test\.|\.(db|sqlite)$/.test(file)), "Package includes tests or databases");
  transport = new StdioClientTransport({
    command: "npx",
    args: ["--yes", "--package", path.join(scratch, pack.filename), "rolodex-mcp"],
    cwd: scratch,
    env: {
      PATH: process.env.PATH,
      HOME: scratch,
      USERPROFILE: scratch,
      npm_config_cache: path.join(scratch, "npm-cache"),
      npm_config_userconfig: path.join(scratch, ".npmrc"),
      ROLODEX_DB: path.join(scratch, "smoke.db"),
    },
    stderr: "inherit",
  });
  await client.connect(transport, { timeout: 120_000 });
  assert.deepEqual(client.getServerVersion(), { name: "rolodex", version: pkg.version });
  const { tools } = await client.listTools();
  assert.ok(tools.some(({ name }) => name === "rolodex_upsert"));
  const result = await client.callTool({ name: "contacts_get", arguments: { id: "package-smoke-missing" } });
  assert.ok(!result.isError, JSON.stringify(result));
  assert.deepEqual(result.structuredContent, { contact: null });
  console.log(`Package smoke passed: ${pkg.name}@${pkg.version} via npx (isolated cache, MCP initialize/list/call).`);
} finally {
  await client.close();
  await transport?.close();
  rmSync(scratch, { recursive: true, force: true });
}
