// The memory plug-in contract (mdostal/mnemosyne#79's remember / recall /
// listLayers / validateIsolation / exportLayer), as Rolodex implements it.
//
// Two implementations:
//   - LocalMemoryAdapter (local-adapter.ts): answers from Rolodex's own
//     SQLite store. Zero dependencies; this is the standalone mode.
//   - MnemosyneMemoryAdapter (mnemosyne-adapter.ts): writes through the
//     local store (still the source of truth) and mirrors every record into
//     Mnemosyne; recalls from Mnemosyne and falls back to local.
// Both return records redacted for the calling consumer, per the manifest.

import type { LinkInput, ReferralAgreementInput, ReferralIntroInput } from "../lib/store.js";
import type { FavorDirection, Interaction, Sentiment, TrustTier } from "../lib/types.js";
import type { Scope } from "../lib/scope.js";
import type { LayerDefinition, LayerId } from "./layers.js";

/** One unit of memory in one layer, in one Rolodex scope. */
export interface MemoryRecord {
  layer: LayerId;
  /** Stable within the layer: the card, agreement or path it describes. */
  id: string;
  /** The Rolodex scope the record belongs to (`kind:id`). */
  scope: Scope;
  title: string;
  /** Keyed by the layer's manifest `fields`. Redacted per consumer. */
  facts: Record<string, unknown>;
  /** Human-readable Markdown body (no frontmatter). Empty after redaction
   * for a consumer that does not get every field. */
  body: string;
  provenance: {
    /** Where the facts came from (`manual`, `cardea:<id>`, ...). */
    sources: string[];
    /** ISO time of the newest fact in the record. */
    updatedAt?: string;
    /** Which backend answered: `local` or `mnemosyne`. */
    backend: string;
    /** Backend-specific locator, e.g. a Mnemosyne note ref. */
    ref?: string;
  };
}

export interface RecallQuery {
  /** Free text. Every backend gets this. */
  query: string;
  /** Layers to search. Default: every layer the consumer may read. */
  layers?: LayerId[];
  /** Who is asking (a manifest consumer). Default `operator`. */
  consumer?: string;
  /** Hits per layer. Default 10. */
  limit?: number;
  /**
   * Optional structured hints a deterministic backend can use exactly
   * (the local store does). Text-only backends ignore them.
   */
  params?: {
    email?: string;
    phone?: string;
    contactId?: string;
    /** warm-intro-paths: a person's name or an org to reach. */
    target?: string;
  };
}

export interface RecallHit {
  record: MemoryRecord;
  score: number;
}

export interface RecallResult {
  query: string;
  consumer: string;
  layers: LayerId[];
  hits: RecallHit[];
  /** The backend that produced the hits. */
  backend: string;
  /** Set when the requested backend failed and another answered. */
  fallback?: { from: string; reason: string };
  /** Hits dropped for isolation reasons (never returned to the caller). */
  isolation: IsolationReport;
  tookMs: number;
}

/** What remember() takes, one shape per layer. */
export type RememberInput =
  | {
      layer: "rolodex:contact-profiles";
      contact: {
        id?: string;
        name: string;
        org?: string;
        role?: string;
        email?: string;
        phone?: string;
        what?: string;
        tags?: string[];
      };
      /** Provenance of these facts, e.g. `manual`, `cardea:<receptionist>`. */
      source: string;
    }
  | {
      layer: "rolodex:relationship-history";
      contactId: string;
      interaction?: {
        note: string;
        at?: string;
        channel?: Interaction["channel"];
        sentiment?: Sentiment;
        favor?: FavorDirection;
        followUpAt?: string;
      };
      trustTier?: TrustTier;
      /** Who settled the tier. Default `operator`. */
      setBy?: string;
      reason?: string;
    }
  | {
      layer: "rolodex:warm-intro-paths";
      link?: LinkInput;
      /** Replace a card's overlap flags. */
      overlap?: { contactId: string; flags: string[] };
    }
  | {
      layer: "rolodex:referral-agreements";
      agreement?: ReferralAgreementInput;
      intro?: ReferralIntroInput;
    };

export interface RememberResult {
  layer: LayerId;
  /** The records that changed, as the consumer `operator` sees them. */
  records: MemoryRecord[];
  /** Mnemosyne mirroring outcome (mnemosyne adapter only). */
  mirror?: { mirrored: number; failed: number; errors: string[] };
}

export type IsolationViolationCode =
  | "consumer-not-allowed"
  | "layer-not-requested"
  | "scope-not-readable"
  | "field-not-allowed"
  | "foreign-record";

export interface IsolationViolation {
  code: IsolationViolationCode;
  layer?: string;
  recordId?: string;
  detail: string;
}

export interface IsolationReport {
  ok: boolean;
  violations: IsolationViolation[];
}

export interface IsolationCheck {
  consumer: string;
  layers: LayerId[];
  /** Records about to leave Rolodex. Checked before redaction. */
  records?: MemoryRecord[];
}

export interface ExportedFile {
  /** Relative path from the manifest's `exportable.path`. */
  path: string;
  content: string;
}

/** The plug-in contract. */
export interface MemoryAdapter {
  readonly backend: string;
  remember(input: RememberInput): Promise<RememberResult>;
  recall(query: RecallQuery): Promise<RecallResult>;
  listLayers(): LayerDefinition[];
  validateIsolation(check: IsolationCheck): IsolationReport;
  exportLayer(layer: LayerId): Promise<ExportedFile[]>;
}
