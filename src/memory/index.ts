// Rolodex memory layers: public surface and the backend factory.

import { readFileSync } from "node:fs";
import type { ScopedStore } from "../lib/store.js";
import type { MemoryAdapter } from "./adapter.js";
import { loadLayerManifest, type LayerManifest } from "./layers.js";
import { LocalMemoryAdapter } from "./local-adapter.js";
import { MnemosyneMemoryAdapter } from "./mnemosyne-adapter.js";

export * from "./adapter.js";
export * from "./layers.js";
export * from "./trust.js";
export { enforce, grantFor, readableLayers, redact, validateIsolation } from "./isolation.js";
export { LocalMemoryAdapter, findByHandle } from "./local-adapter.js";
export { MnemosyneMemoryAdapter, MnemosyneUnavailable, type MnemosyneAdapterOptions } from "./mnemosyne-adapter.js";
export { parseMarkdown, renderMarkdown } from "./records.js";

export interface MemoryBackendConfig {
  backend: "local" | "mnemosyne";
  mnemosyneUrl?: string;
  apiToken?: string;
  adminToken?: string;
}

/** `NAME` from the env, else the trimmed contents of the file `NAME_FILE`
 * names (Mnemosyne's own convention). A named but unreadable or empty
 * file is an error: a silently missing token would look like an outage. */
function tokenFromEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name]?.trim();
  if (direct) return direct;
  const file = env[`${name}_FILE`]?.trim();
  if (!file) return undefined;
  const token = readFileSync(file, "utf8").trim();
  if (!token) throw new Error(`${name}_FILE=${file} is empty`);
  return token;
}

/**
 * Backend selection from the environment. Standalone (nothing set) is
 * always `local`. `ROLODEX_MEMORY_BACKEND=mnemosyne` plus `MNEMOSYNE_URL`
 * attaches Mnemosyne, with `MNEMOSYNE_API_TOKEN` / `MNEMOSYNE_ADMIN_TOKEN`
 * (or their `_FILE` variants) for its read and write gates.
 */
export function memoryConfigFromEnv(env: NodeJS.ProcessEnv = process.env): MemoryBackendConfig {
  const backend = (env.ROLODEX_MEMORY_BACKEND ?? "local").trim();
  if (backend !== "local" && backend !== "mnemosyne") {
    throw new Error(`ROLODEX_MEMORY_BACKEND must be local or mnemosyne, got ${JSON.stringify(backend)}`);
  }
  if (backend === "local") return { backend };
  const mnemosyneUrl = env.MNEMOSYNE_URL?.trim();
  if (!mnemosyneUrl) throw new Error("ROLODEX_MEMORY_BACKEND=mnemosyne needs MNEMOSYNE_URL");
  const apiToken = tokenFromEnv(env, "MNEMOSYNE_API_TOKEN");
  const adminToken = tokenFromEnv(env, "MNEMOSYNE_ADMIN_TOKEN");
  return { backend, mnemosyneUrl, ...(apiToken ? { apiToken } : {}), ...(adminToken ? { adminToken } : {}) };
}

/** The configured memory adapter over a bound store. */
export function createMemoryAdapter(
  store: ScopedStore,
  config: MemoryBackendConfig = memoryConfigFromEnv(),
  manifest: LayerManifest = loadLayerManifest(),
): MemoryAdapter {
  const local = new LocalMemoryAdapter(store, manifest);
  if (config.backend === "local") return local;
  return new MnemosyneMemoryAdapter({ baseUrl: config.mnemosyneUrl!, apiToken: config.apiToken, adminToken: config.adminToken, local });
}
