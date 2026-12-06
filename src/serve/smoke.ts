import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { signRequest } from "./auth.js";
import { CONTRACT_SCHEMA } from "./contract.js";
import { loadServeConfig } from "./config.js";

/**
 * Deploy smoke checks for `rolodex serve` (PANT-1629, Pantheon tb-04).
 *
 * `.pantheon/smoke.yaml` runs these inside the running container after every
 * new deploy:
 *
 *   node dist/serve/smoke.js health       GET /v1/health: 200, ok:true, our contract schema
 *   node dist/serve/smoke.js auth-gate    an unsigned POST /v1/search is refused with 401
 *   node dist/serve/smoke.js signed-read  a signed POST /v1/search reaches SQLite and returns 200
 *
 * Every check is read-only: `search` is a single SELECT, run in a scope
 * (`client:pantheon-smoke`) that no caller writes to. Exit 0 passes.
 *
 * The output lands on the deploy ticket, so it is status codes and short
 * reasons only: never the token, a signature, headers or contact data.
 */

export const SMOKE_CHECKS = ["health", "auth-gate", "signed-read"] as const;
export type SmokeCheck = (typeof SMOKE_CHECKS)[number];

/** The scope the signed read runs in. Nothing writes here, so it reads nothing. */
export const SMOKE_SCOPE = { kind: "client", id: "pantheon-smoke" } as const;

export interface SmokeTarget {
  /** e.g. http://127.0.0.1:4180 */
  baseUrl: string;
  /** Read lazily: `health` and `auth-gate` need no token. */
  token: () => string;
  now?: () => number;
}

export interface SmokeResult {
  ok: boolean;
  message: string;
}

const TIMEOUT_MS = 10_000;

async function request(url: string, init: RequestInit): Promise<{ status: number; text: string }> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  return { status: res.status, text: await res.text() };
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function health(t: SmokeTarget): Promise<SmokeResult> {
  const { status, text } = await request(`${t.baseUrl}/v1/health`, { method: "GET" });
  const body = parse(text) as { ok?: unknown; version?: unknown; schema?: unknown } | undefined;
  if (status !== 200) return { ok: false, message: `GET /v1/health: HTTP ${status}, expected 200` };
  if (body?.ok !== true) return { ok: false, message: "GET /v1/health: body is not {ok:true}" };
  if (body.schema !== CONTRACT_SCHEMA) {
    return { ok: false, message: `GET /v1/health: schema ${JSON.stringify(body.schema)}, expected ${CONTRACT_SCHEMA}` };
  }
  return { ok: true, message: `GET /v1/health: HTTP 200, version ${String(body.version)}, schema ${CONTRACT_SCHEMA}` };
}

async function authGate(t: SmokeTarget): Promise<SmokeResult> {
  const { status } = await request(`${t.baseUrl}/v1/search`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: "", limit: 1 }),
  });
  if (status !== 401) return { ok: false, message: `unsigned POST /v1/search: HTTP ${status}, expected 401` };
  return { ok: true, message: "unsigned POST /v1/search: HTTP 401" };
}

async function signedRead(t: SmokeTarget): Promise<SmokeResult> {
  const token = t.token();
  const path = "/v1/search";
  const body = JSON.stringify({ query: "", limit: 1 });
  const scopes = JSON.stringify({ read: [SMOKE_SCOPE] });
  const ts = String((t.now ?? Date.now)());
  const sig = signRequest(token, { method: "POST", path, body, scopes, ts });
  const { status, text } = await request(t.baseUrl + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
      "x-rolodex-scopes": scopes,
      "x-rolodex-ts": ts,
      "x-rolodex-sig": sig,
    },
    body,
  });
  if (status !== 200) return { ok: false, message: `signed POST /v1/search: HTTP ${status}, expected 200` };
  const parsed = parse(text) as { contacts?: unknown } | undefined;
  if (!Array.isArray(parsed?.contacts)) return { ok: false, message: "signed POST /v1/search: body has no contacts array" };
  return { ok: true, message: "signed POST /v1/search: HTTP 200" };
}

const RUNNERS: Record<SmokeCheck, (t: SmokeTarget) => Promise<SmokeResult>> = {
  health,
  "auth-gate": authGate,
  "signed-read": signedRead,
};

export async function runSmokeCheck(check: string, target: SmokeTarget): Promise<SmokeResult> {
  if (!(SMOKE_CHECKS as readonly string[]).includes(check)) {
    return { ok: false, message: `unknown check ${JSON.stringify(check)}; one of ${SMOKE_CHECKS.join(", ")}` };
  }
  try {
    return await RUNNERS[check as SmokeCheck](target);
  } catch (err) {
    // Errors from fetch or config loading carry no secrets (config.ts never puts the token in one).
    // fetch's own message is just "fetch failed"; the cause's code (ECONNREFUSED, ...) says why.
    const cause = err instanceof Error ? (err.cause as { code?: unknown } | undefined) : undefined;
    const why = typeof cause?.code === "string" ? ` (${cause.code})` : "";
    return { ok: false, message: `${check}: ${err instanceof Error ? err.message : "error"}${why}` };
  }
}

async function main(argv: string[]): Promise<number> {
  const check = argv[0] ?? "";
  const port = process.env.PORT?.trim() || "4180";
  const result = await runSmokeCheck(check, {
    baseUrl: `http://127.0.0.1:${port}`,
    token: () => loadServeConfig(process.env).token,
  });
  process.stdout.write(`${result.ok ? "ok" : "FAIL"} ${check}: ${result.message}\n`);
  return result.ok ? 0 : 1;
}

function isMain(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    () => process.exit(1),
  );
}
