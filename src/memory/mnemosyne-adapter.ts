// The Mnemosyne memory backend (mdostal/mnemosyne#79/#80).
//
// Rolodex stays the source of truth: remember() writes the local store
// first, then mirrors each changed record into the layer's own Mnemosyne
// scope as Markdown with YAML frontmatter (POST /remember). recall() asks
// Mnemosyne (POST /recall), parses Rolodex records back out of the hits,
// keeps only the newest version of each, and runs them through the same
// isolation enforcement as the local backend. When Mnemosyne is
// unreachable or errors, recall() answers from the local store instead and
// says so in `fallback`. Mirroring failures never fail the local write.
//
// Only Mnemosyne's existing HTTP API is used (src/server.mjs on
// mnemosyne `dev`): POST /recall, POST /remember, GET /scopes, POST /lanes.
// Auth follows Mnemosyne's own clients (src/api-auth.mjs): one Bearer token
// on every request, the admin token when held (it passes both the read and
// the write gate), else the API token. Writes with only the API token work
// only where Mnemosyne runs with MNEMOSYNE_OPEN_REMEMBER.
// There is no Mnemosyne plug-in SDK yet; when #79 ships one, this class is
// where it plugs in.

import type {
  ExportedFile,
  IsolationCheck,
  IsolationReport,
  MemoryAdapter,
  MemoryRecord,
  RecallHit,
  RecallQuery,
  RecallResult,
  RememberInput,
  RememberResult,
} from "./adapter.js";
import { enforce } from "./isolation.js";
import { getLayer, mnemosyneScopeFor, type LayerDefinition, type LayerId } from "./layers.js";
import type { LocalMemoryAdapter } from "./local-adapter.js";
import { parseMarkdown, renderMarkdown } from "./records.js";

export interface MnemosyneAdapterOptions {
  /** e.g. http://127.0.0.1:8477 */
  baseUrl: string;
  /** MNEMOSYNE_API_TOKEN: passes Mnemosyne's read gate (every non-health
   * route needs a token unless Mnemosyne runs tokenless on loopback). */
  apiToken?: string;
  /** MNEMOSYNE_ADMIN_TOKEN: passes the read gate and the write gate. */
  adminToken?: string;
  /** The local backend: source of truth and recall fallback. */
  local: LocalMemoryAdapter;
  fetch?: typeof fetch;
  /** Per-request timeout. Default 5000 ms. */
  timeoutMs?: number;
  /** Answer recall from the local store when Mnemosyne fails. Default true. */
  fallback?: boolean;
}

/** One hit as Mnemosyne's /recall returns it (fields Rolodex reads). */
interface MnemosyneHit {
  text?: string;
  score?: number;
  ref?: string;
  source?: string;
  full_path?: string;
  location?: string;
}

interface MnemosyneRecallResponse {
  total_hits?: number;
  scopes?: Array<{ scope?: string; hits?: MnemosyneHit[] }>;
}

export class MnemosyneUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MnemosyneUnavailable";
  }
}

export class MnemosyneMemoryAdapter implements MemoryAdapter {
  readonly backend = "mnemosyne";
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly opts: MnemosyneAdapterOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.fetchFn = opts.fetch ?? fetch;
  }

  get local(): LocalMemoryAdapter {
    return this.opts.local;
  }

  listLayers(): LayerDefinition[] {
    return this.local.listLayers();
  }

  validateIsolation(check: IsolationCheck): IsolationReport {
    return this.local.validateIsolation(check);
  }

  async exportLayer(layer: LayerId): Promise<ExportedFile[]> {
    return this.local.exportLayer(layer);
  }

  /** The Mnemosyne scope a record mirrors into. */
  scopeFor(record: Pick<MemoryRecord, "layer" | "scope">): string {
    return mnemosyneScopeFor(getLayer(this.local.manifest, record.layer), record.scope);
  }

  async remember(input: RememberInput): Promise<RememberResult> {
    const result = await this.local.remember(input);
    return { ...result, mirror: await this.mirror(result.records) };
  }

  /** Mirrors records into Mnemosyne. Never throws: failures are counted. */
  async mirror(records: MemoryRecord[]): Promise<{ mirrored: number; failed: number; errors: string[] }> {
    let mirrored = 0;
    const errors: string[] = [];
    for (const record of records) {
      try {
        await this.post(
          "/remember",
          {
            text: renderMarkdown(record),
            scope: this.scopeFor(record),
            tag: getLayer(this.local.manifest, record.layer).mnemosyne.tag,
            // No git checkout behind these writes: explicit flight status.
            status: "confirmed",
            source_ref: { branch: "rolodex" },
          });
        mirrored++;
      } catch (err) {
        errors.push(`${record.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { mirrored, failed: errors.length, errors };
  }

  /** Mirrors every record of every layer (a first sync, or a re-sync). */
  async mirrorAll(): Promise<Record<LayerId, { mirrored: number; failed: number; errors: string[] }>> {
    const out = {} as Record<LayerId, { mirrored: number; failed: number; errors: string[] }>;
    for (const layer of this.listLayers()) out[layer.id] = await this.mirror(this.local.records(layer.id));
    return out;
  }

  async recall(q: RecallQuery): Promise<RecallResult> {
    const t0 = performance.now();
    const { consumer, layers } = this.local.resolveLayers(q);
    let raw: RecallHit[];
    try {
      raw = (await Promise.all(layers.map((layer) => this.recallLayer(layer, q)))).flat();
    } catch (err) {
      if (this.opts.fallback === false) throw err;
      const local = await this.local.recall(q);
      const reason = err instanceof Error ? err.message : String(err);
      return { ...local, fallback: { from: this.backend, reason }, tookMs: performance.now() - t0 };
    }
    const scores = new Map(raw.map((h) => [`${h.record.layer}\u0000${h.record.id}`, h.score]));
    const { records, report } = enforce(this.local.manifest, this.local.readableScopes(), consumer, layers, raw.map((h) => h.record));
    const hits = records
      .map((record) => ({ record, score: scores.get(`${record.layer}\u0000${record.id}`) ?? 0 }))
      .sort((a, b) => b.score - a.score);
    return { query: q.query, consumer, layers, hits, backend: this.backend, isolation: report, tookMs: performance.now() - t0 };
  }

  /**
   * One layer's hits from Mnemosyne, for every readable Rolodex scope's
   * Mnemosyne scope (one call per distinct scope). Text that is not a
   * Rolodex record is dropped; several chunks or versions of one record
   * collapse to its newest version.
   */
  private async recallLayer(layer: LayerId, q: RecallQuery): Promise<RecallHit[]> {
    const def = getLayer(this.local.manifest, layer);
    const scopes = [...new Set(this.local.readableScopes().map((s) => mnemosyneScopeFor(def, s)))];
    const best = new Map<string, RecallHit>();
    for (const scope of scopes) {
      const body = (await this.post("/recall", { query: q.query, scope, hits: q.limit ?? 10 })) as MnemosyneRecallResponse;
      for (const group of body.scopes ?? []) {
        for (const h of group.hits ?? []) {
          const record = parseMarkdown(String(h.text ?? ""), this.backend, h.ref ?? h.full_path ?? h.location ?? h.source);
          if (!record) continue;
          const key = `${record.layer}\u0000${record.id}`;
          const prev = best.get(key);
          const newer = !prev || (record.provenance.updatedAt ?? "") > (prev.record.provenance.updatedAt ?? "");
          const score = Math.max(Number(h.score ?? 0), prev?.score ?? 0);
          if (newer) best.set(key, { record, score });
          else prev.score = score;
        }
      }
    }
    return [...best.values()];
  }

  /** Which layer scopes Mnemosyne has registered (GET /scopes). */
  async status(): Promise<{ reachable: boolean; scopes: Record<string, boolean>; error?: string }> {
    const wanted = new Set<string>();
    for (const layer of this.listLayers()) {
      for (const s of this.local.readableScopes()) wanted.add(mnemosyneScopeFor(layer, s));
    }
    try {
      const body = (await this.request("GET", "/scopes")) as { scopes?: Record<string, unknown> };
      const have = new Set(Object.keys(body.scopes ?? {}));
      return { reachable: true, scopes: Object.fromEntries([...wanted].map((s) => [s, have.has(s)])) };
    } catch (err) {
      return {
        reachable: false,
        scopes: Object.fromEntries([...wanted].map((s) => [s, false])),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /** Registers each missing layer scope as a Mnemosyne lane (POST /lanes,
   * add-only; needs the admin token). Collection name = scope name. */
  async registerScopes(): Promise<{ added: string[]; existing: string[] }> {
    const st = await this.status();
    if (!st.reachable) throw new MnemosyneUnavailable(st.error ?? "mnemosyne unreachable");
    const added: string[] = [];
    const existing: string[] = [];
    for (const [scope, present] of Object.entries(st.scopes)) {
      if (present) {
        existing.push(scope);
        continue;
      }
      await this.post("/lanes", { name: scope, collection: scope });
      added.push(scope);
    }
    return { added, existing };
  }

  private post(path: string, body: unknown): Promise<unknown> {
    return this.request("POST", path, body);
  }

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    const token = this.opts.adminToken || this.opts.apiToken;
    if (token) headers.authorization = `Bearer ${token}`;
    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 5000),
      });
    } catch (err) {
      throw new MnemosyneUnavailable(`${method} ${path}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const text = await res.text();
    if (!res.ok) throw new MnemosyneUnavailable(`${method} ${path}: HTTP ${res.status} ${text.slice(0, 200)}`);
    try {
      return text ? JSON.parse(text) : {};
    } catch {
      throw new MnemosyneUnavailable(`${method} ${path}: response is not JSON`);
    }
  }
}
