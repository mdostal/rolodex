// `rolodex memory ...`: the memory layers, the Mnemosyne plug-in, the
// benchmark, and the Cardea / GigRadar sync hooks, as plain commands.
// JSON on stdout (or `{"error"}` on stderr + non-zero exit), like the rest
// of the CLI.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Store, type ScopedStore } from "../lib/store.js";
import {
  createMemoryAdapter,
  isLayerId,
  loadLayerManifest,
  LocalMemoryAdapter,
  memoryConfigFromEnv,
  MnemosyneMemoryAdapter,
  type LayerId,
  type LayerManifest,
  type MemoryAdapter,
} from "../memory/index.js";
import { DEFAULT_BENCH_DIR, loadBenchSuite, runBenchmark, scorecardMarkdown, seedBenchStore } from "../memory/bench.js";
import { ingestFromCardea, lookupTrustTier } from "../sync/cardea.js";
import { checkProspects, exportStakeholderGraph, importStakeholderMap } from "../sync/gigradar.js";
import { parseArgs } from "./args.js";

export const MEMORY_USAGE = `rolodex memory <command> [options]

Memory layers (see mnemosyne.layers.yaml):
  layers               List the layers, when to use each, and who may read them
  recall <query>       Recall across layers
                       --layers <id,id>   default: all the consumer may read
                       --consumer <name>  default operator
                       --limit <n>        hits per layer, default 10
  export --out <dir>   Write layers as Markdown + YAML frontmatter files
                       --layer <id>       one layer only

Mnemosyne plug-in (ROLODEX_MEMORY_BACKEND=mnemosyne, MNEMOSYNE_URL, and
MNEMOSYNE_API_TOKEN / MNEMOSYNE_ADMIN_TOKEN or their _FILE variants; writes
need the admin token):
  mnemosyne status     Which layer scopes Mnemosyne has registered
  mnemosyne register   Register the missing layer scopes (POST /lanes)
  mnemosyne mirror     Mirror every record of every layer into Mnemosyne

Benchmark (mnemosyne#80). Always runs on a fresh in-memory copy of the
synthetic seed, never on your rolodex:
  bench                --dir <fixtures>   default bench/rolodex-memory
                       --backend <local|mnemosyne>  default local; mnemosyne
                                          mirrors the seed into *-bench scopes
                       --text-only        ignore structured query params
                       --format <json|markdown>     default json

Cardea:
  cardea-ingest <file.json>   File one screening (or an array of them)
  cardea-tier                 Trust tier for --email <e> and/or --phone <p>

GigRadar / DealFrame:
  prospects <file.json>       Check a prospect array before outreach
  stakeholders-export         --orgs <a,b>   default: every readable card
  stakeholders-import <file.json>   File a funnel's stakeholder map

<file.json> may be - for stdin.
`;

export interface MemoryCliDeps {
  store: ScopedStore;
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  /** Overrides the env-configured adapter (tests). */
  adapter?: MemoryAdapter;
  manifest?: LayerManifest;
  readInput?: (file: string) => string;
}

function readJson(file: string | undefined, read: (f: string) => string): unknown {
  if (!file) throw new Error("expected a JSON file argument (or - for stdin)");
  return JSON.parse(read(file));
}

function parseLayers(raw: string | undefined): LayerId[] | undefined {
  if (raw === undefined) return undefined;
  const ids = raw.split(",").map((s) => s.trim()).filter(Boolean);
  for (const id of ids) if (!isLayerId(id)) throw new Error(`unknown layer ${id}`);
  return ids as LayerId[];
}

function positiveInt(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${flag} must be a positive integer`);
  return n;
}

/** A copy of the manifest whose Mnemosyne scopes end in `-bench`, so the
 * synthetic benchmark seed never lands in the real layer scopes. */
export function benchManifest(manifest: LayerManifest): LayerManifest {
  return {
    ...manifest,
    layers: manifest.layers.map((l) => ({ ...l, mnemosyne: { ...l.mnemosyne, scope: `${l.mnemosyne.scope}-bench` } })),
  };
}

export async function runMemory(argv: string[], deps: MemoryCliDeps): Promise<number> {
  const [command, ...rest] = argv;
  const read = deps.readInput ?? ((f: string) => readFileSync(f === "-" ? 0 : f, "utf8"));
  if (!command || command === "help" || command === "--help" || command === "-h") {
    deps.stdout(MEMORY_USAGE);
    return command ? 0 : 1;
  }
  try {
    const manifest = deps.manifest ?? loadLayerManifest();
    const adapter = () => deps.adapter ?? createMemoryAdapter(deps.store, memoryConfigFromEnv(), manifest);
    const { positionals, flags } = parseArgs(rest.filter((a) => a !== "--text-only"));
    let result: unknown;
    switch (command) {
      case "layers":
        result = manifest.layers.map((l) => ({
          id: l.id,
          description: l.description,
          whenToUse: l.whenToUse,
          deterministic: l.deterministic,
          backend: l.backend,
          consumers: Object.keys(l.consumers),
        }));
        break;
      case "recall": {
        const query = positionals.join(" ").trim();
        if (!query) throw new Error('recall requires a query, e.g. rolodex memory recall "intro to Globex"');
        result = await adapter().recall({
          query,
          layers: parseLayers(flags.layers),
          consumer: flags.consumer,
          limit: positiveInt(flags.limit, "limit"),
        });
        break;
      }
      case "export": {
        if (!flags.out) throw new Error("export requires --out <dir>");
        const layers = flags.layer ? parseLayers(flags.layer)! : manifest.layers.map((l) => l.id);
        const a = adapter();
        let files = 0;
        for (const layer of layers) {
          for (const f of await a.exportLayer(layer)) {
            const target = path.join(flags.out, f.path);
            mkdirSync(path.dirname(target), { recursive: true });
            writeFileSync(target, f.content);
            files++;
          }
        }
        result = { out: flags.out, layers, files };
        break;
      }
      case "mnemosyne": {
        const a = adapter();
        if (!(a instanceof MnemosyneMemoryAdapter)) {
          throw new Error("the Mnemosyne backend is not configured: set ROLODEX_MEMORY_BACKEND=mnemosyne and MNEMOSYNE_URL");
        }
        const sub = positionals[0];
        if (sub === "status") result = await a.status();
        else if (sub === "register") result = await a.registerScopes();
        else if (sub === "mirror") result = await a.mirrorAll();
        else throw new Error("mnemosyne needs one of: status, register, mirror");
        break;
      }
      case "bench": {
        const textOnly = rest.includes("--text-only");
        const suite = loadBenchSuite(flags.dir ?? DEFAULT_BENCH_DIR);
        const benchStore = new Store(":memory:");
        const scope = seedBenchStore(benchStore, suite.seed);
        const bound = benchStore.scoped({ read: [scope], write: scope });
        const backend = flags.backend ?? "local";
        let a: MemoryAdapter;
        if (backend === "local") {
          a = new LocalMemoryAdapter(bound, manifest);
        } else if (backend === "mnemosyne") {
          const cfg = memoryConfigFromEnv({ ...process.env, ROLODEX_MEMORY_BACKEND: "mnemosyne" });
          const m = new MnemosyneMemoryAdapter({
            baseUrl: cfg.mnemosyneUrl!,
            apiToken: cfg.apiToken,
            adminToken: cfg.adminToken,
            local: new LocalMemoryAdapter(bound, benchManifest(manifest)),
            // A benchmark must measure Mnemosyne, not silently the local store.
            fallback: false,
          });
          await m.registerScopes();
          const mirrored = await m.mirrorAll();
          const failed = Object.values(mirrored).reduce((n, r) => n + r.failed, 0);
          if (failed) throw new Error(`mirroring the bench seed into Mnemosyne failed for ${failed} record(s)`);
          a = m;
        } else {
          throw new Error("--backend must be local or mnemosyne");
        }
        const card = await runBenchmark(a, suite.queries, { useParams: !textOnly });
        if (flags.format === "markdown") {
          deps.stdout(scorecardMarkdown(card));
          return card.overall.passRate === 1 ? 0 : 3;
        }
        result = card;
        break;
      }
      case "cardea-ingest": {
        const input = readJson(positionals[0], read);
        const items = Array.isArray(input) ? input : [input];
        result = items.map((item) => ingestFromCardea(deps.store, item as Parameters<typeof ingestFromCardea>[1]));
        if (!Array.isArray(input)) result = (result as unknown[])[0];
        break;
      }
      case "cardea-tier":
        result = lookupTrustTier(deps.store, { email: flags.email, phone: flags.phone });
        break;
      case "prospects": {
        const input = readJson(positionals[0], read);
        if (!Array.isArray(input)) throw new Error("prospects expects a JSON array");
        result = checkProspects(deps.store, input);
        break;
      }
      case "stakeholders-export":
        result = exportStakeholderGraph(deps.store, {
          orgs: flags.orgs?.split(",").map((s) => s.trim()).filter(Boolean),
        });
        break;
      case "stakeholders-import":
        result = importStakeholderMap(deps.store, readJson(positionals[0], read) as Parameters<typeof importStakeholderMap>[1]);
        break;
      default:
        deps.stderr(`Unknown memory command: ${command}\n\n${MEMORY_USAGE}`);
        return 2;
    }
    deps.stdout(JSON.stringify(result, null, 2));
    return 0;
  } catch (err) {
    deps.stderr(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    return 1;
  }
}
