/**
 * A Platform is a module of code that handles everything about one kind of
 * integration — auth, what it syncs, where its records live. An `Integration`
 * row is just an instance of one, naming its platform via `PlatformEnum`.
 */

import type { z } from "zod";
import type { FeatureKey } from "@/config/features";
import type { SourceRecordAdapter } from "@/features/inbox/source-adapter";
import type {
  PlatformEnum,
  Priority,
  Prisma,
  ResourceType,
  TicketCategory,
  TicketStatus,
} from "@/generated/prisma";
import type { Category } from "../types";

/**
 * Opaque to core: round-tripped through `IntegrationResourceSync.cursor` and
 * interpreted only by the platform that produced it.
 */
// TODO: VW-431, use a cursor to store pagination logic when polling data from fleet?
// if you use it, great, keep it, if not, just delete it
export type Cursor = unknown;

export interface Page<TRaw> {
  items: TRaw[];
  /** The cursor to resume from *after* this page. null = end of stream. */
  cursor: Cursor | null;
}

/**
 * Where a platform pushes data back to us, and in what shape. Minted per sync
 * attempt by `core/callback.ts`; the token in `path` is single-use.
 */
export interface CallbackConfig {
  /** `${getBaseUrl()}/api/v1` */
  baseApiUrl: string;
  /** `/assets/integrationUpload/<raw-token>` */
  path: string;
  /** `baseApiUrl + path` */
  url: string;
  /** JSON Schema of the upload envelope for this resource. */
  schema: Record<string, unknown>;
}

// TODO: VW-433 Fleet should use this on resource modules
export interface UrlBuilders<TConfig = unknown> {
  /** What's the API URL for this record on their platform? */
  apiUrlFor?(externalId: string, config: TConfig): string | null;
  /** Where does a human look to find this record? */
  webUrlFor?(externalId: string, config: TConfig): string | null;
}

/**
 * An authenticated client for one platform whose protocol *we* speak (Fleet,
 * ServiceNow). Only that platform's `createSession` makes one.
 */
export interface Session {
  request(url: string, init?: RequestInit): Promise<Response>;
}

/**
 * What a platform's `createSession` gets. `integrationId` is there so a platform
 * that caches a login can key it per integration.
 */
export interface SessionInput<TConfig = unknown, TCreds = unknown> {
  integrationId: string;
  config: TConfig;
  /** `ai` sends these to the upstream it crawls, on that origin only. */
  creds: TCreds;
}

/** The fields every sync attempt carries, whichever shape runs it. */
export interface BaseSyncCtx<TConfig = unknown, TCreds = unknown>
  extends SessionInput<TConfig, TCreds> {
  /** When this attempt started. Everything it ingests gets this time. */
  observedAt: Date;
  cursor: Cursor | null;
  /** Where `partner`'s `since` comes from. */
  lastSuccessfulSync: Date | null;
  /** Mints a one-time upload token scoped to the integration + resource. */
  callback(): Promise<CallbackConfig>;
}

/**
 * Everything one resource-module sync attempt needs. Core opens `session` with
 * the platform's `createSession`, so a module never signs in by itself.
 */
export interface ResourceSyncCtx<TConfig = unknown, TCreds = unknown>
  extends BaseSyncCtx<TConfig, TCreds> {
  session: Session;
}

/**
 * Everything one platform-level `(integration, resource)` sync attempt needs.
 * There is no session: these platforms push to us.
 */
export interface SyncCtx<TConfig = unknown, TCreds = unknown>
  extends BaseSyncCtx<TConfig, TCreds> {
  resource: ResourceType;
}

/**
 * What a strategy reports back.
 */
export interface SyncOutcome {
  cursor: Cursor | null;
  pending?: boolean;
  /**
   * The sync succeeded, but its result looks wrong. The user sees "Needs
   * attention" with this text in a tooltip. Ignored while `pending`.
   */
  warning?: string;
}

/**
 * A platform-level strategy owns one `(integration, resource)` sync attempt end
 * to end. Only for platforms with no resource modules — a platform that has them
 * syncs per resource instead.
 */
export type SyncStrategy<TConfig = unknown, TCreds = unknown> = (
  ctx: SyncCtx<TConfig, TCreds>,
) => Promise<SyncOutcome>;

/**
 * The per-resource half of a platform whose protocol *we* speak.
 *
 * `TDraft` is what we send when we create a record, and it defaults to
 * `TCanonical` for a resource that reads and writes the same shape. They differ
 * whenever the canonical shape carries facts that only exist after the record
 * does — an external id, or the raw record the platform returned.
 */
export interface ResourceModule<
  TCanonical,
  TRaw = unknown,
  TConfig = unknown,
  TCreds = unknown,
  TDraft = TCanonical,
> extends UrlBuilders<TConfig> {
  /** How this resource syncs, end to end. May use the below as helpers */
  sync(ctx: ResourceSyncCtx<TConfig, TCreds>): Promise<SyncOutcome>;

  // we pull from their platform
  listChanged?(
    session: Session,
    cursor: Cursor | null,
  ): AsyncIterable<Page<TRaw>>;
  get?(session: Session, externalId: string): Promise<TRaw>;
  toCanonical?(raw: TRaw, config: TConfig): TCanonical;

  // we push to their platform
  update?(
    session: Session,
    externalId: string,
    patch: Partial<TDraft>,
    config: TConfig,
  ): Promise<{ externalId: string; raw: unknown }>;

  /**
   * Only for a `notifications` module: how a snapshot this resource recorded
   * becomes a Notification. Declaring it is what lets the generic
   * `process-source-record` job handle this platform without naming it.
   */
  sourceRecords?: SourceRecordAdapter;

  /** how often this resource should sync, in seconds. null = no opinion. */
  defaultSyncEvery: number | null;
}

/**
 * One VIPER work order, for one asset, in terms every platform understands.
 * The generic submitter builds this; the platform turns it into its own draft.
 */
export interface WorkOrderDraftInput {
  summary: string;
  description: string;
  category: TicketCategory;
  /** ISO-8601 with offset, or null when no window was proposed. */
  scheduledAt: string | null;
  /** ISO-8601 with offset, or null when the window has no end. */
  scheduledEndTime: string | null;
  asset: {
    id: string;
    hostname: string | null;
    ip: string | null;
    /** The platform's own id for this asset, from its ExternalAssetMapping. */
    externalId: string | null;
  };
  /** Who approved the order. Platforms that dispatch an engineer need a contact. */
  actor: { name: string; email: string };
  /** Platform-specific fields, already validated against `payloadSchema`. */
  payload: Record<string, unknown>;
  /** Our reference, echoed on their record so an order traces back to us. */
  reference: string;
}

/**
 * The VIPER work order fields that a user edit can change, with their values in
 * terms every platform understands. Each work order module declares which of
 * them it pushes and which it owns.
 */
export interface WorkOrderFieldValues {
  summary: string;
  description: string;
  status: TicketStatus;
  category: TicketCategory;
  priority: Priority;
  /** ISO-8601 with offset, or null to clear the time. */
  scheduledAt: string | null;
  /** ISO-8601 with offset, or null to clear the time. */
  scheduledEndTime: string | null;
}

export type EditableWorkOrderField = keyof WorkOrderFieldValues;

/** The words VIPER uses for each field in messages to the user. */
export const EDITABLE_WORK_ORDER_FIELD_LABELS = {
  summary: "summary",
  description: "description",
  status: "status",
  category: "category",
  priority: "priority",
  scheduledAt: "start time",
  scheduledEndTime: "end time",
} as const satisfies Record<EditableWorkOrderField, string>;

export const EDITABLE_WORK_ORDER_FIELDS = Object.keys(
  EDITABLE_WORK_ORDER_FIELD_LABELS,
) as EditableWorkOrderField[];

/** The fields of one edit that changed. */
export type WorkOrderPatch = Partial<WorkOrderFieldValues>;

/**
 * A work order as a platform states it, mapped onto the ticket fields. It is
 * what `toCanonical` returns, for a pull and for the response to an edit.
 */
export interface PulledWorkOrder {
  externalId: string;
  /** The exact payload. */
  raw: Prisma.InputJsonValue;
  summary: string;
  body: string;
  status: TicketStatus;
  /**
   * Leave it out if VIPER owns the category. A new ticket then gets the column
   * default, and a re-sync keeps the category that a user chose.
   */
  category?: TicketCategory;
  scheduledAt: string | null;
  scheduledEndTime: string | null;
}

/**
 * A resource module that can also be filed *into* from VIPER.
 *
 * `payloadSchema` is the only part a model fills in, so it holds the platform's
 * own choices and nothing VIPER already knows. `toDraft` joins the two halves.
 *
 * `update` takes a `WorkOrderPatch`, not a partial draft: an edit has no asset,
 * actor or payload, so core cannot call `toDraft` for it.
 */
export interface WorkOrderModule<
  TRaw = unknown,
  TConfig = unknown,
  TCreds = unknown,
  TDraft = unknown,
> extends Omit<
    ResourceModule<PulledWorkOrder, TRaw, TConfig, TCreds, TDraft>,
    "update"
  > {
  /**
   * Called after a user edits a work order that maps to this platform. The
   * patch holds only the changed fields that `pushedFields` names.
   */
  update?(
    session: Session,
    externalId: string,
    patch: WorkOrderPatch,
    config: TConfig,
  ): Promise<{ externalId: string; raw: unknown }>;
  /** The fields that `update` writes. Required with `update`. */
  pushedFields?: readonly EditableWorkOrderField[];
  /** The fields that the platform owns. VIPER refuses an edit that changes one. */
  lockedFields?: readonly EditableWorkOrderField[];
  /** Called once per asset, all with one session. */
  create(
    session: Session,
    draft: TDraft,
    config: TConfig,
  ): Promise<{ externalId: string; raw: unknown }>;
  // biome-ignore lint/suspicious/noExplicitAny: a zod object of unknown shape; `unknown` loses `.shape`, which the catalog and JSON Schema generation both read.
  payloadSchema: z.ZodObject<any>;
  toDraft(input: WorkOrderDraftInput, config: TConfig): TDraft;
  /**
   * Refuse a payload this platform will not accept, before anything is claimed
   * or sent. The reason is shown to the user and handed back to the model.
   */
  assertSubmittable?(payload: Record<string, unknown>): void;
}

export interface UtilizationRange {
  start: Date;
  end: Date;
}

/** How much one device was in use, as an average over the range. */
export interface UtilizationReading {
  /** The platform's id for the device, as its ExternalAssetMapping has it. */
  externalId: string;
  /** 0 to 100. */
  utilizationPercent: number;
}

/**
 * How VIPER asks a platform for device utilization. Each call is live, and
 * nothing is stored. The message of a thrown error reaches the user and the
 * model.
 */
export interface UtilizationModule {
  /** What the platform's numbers mean. The chat model reads it with each answer. */
  guidance: string;
  forAsset(
    session: Session,
    device: {
      /** Null if the platform did not sync this asset. */
      externalId: string | null;
      macAddress: string | null;
    },
    range: UtilizationRange,
  ): Promise<number>;
  /** `names` are the names that the VIPER device type can have on a platform. */
  forDeviceType(
    session: Session,
    names: string[],
    range: UtilizationRange,
  ): Promise<UtilizationReading[]>;
}

export interface ConnectorDefinition<TConfig, TCreds> {
  platform: PlatformEnum;
  displayName: string;
  /** Shown on the platform's catalog card. */
  description: string;
  /** Which connectors-dashboard sections this platform shows under. */
  categories: Category[];
  /** At most one Integration of this platform can exist. */
  singleton?: boolean;
  unscheduled?: boolean;
  /**
   * A user can add and sync the platform only while this flag is on. If not, the
   * catalog hides it, `create` refuses it, and its integrations do not sync.
   */
  feature?: FeatureKey;
  /** Validates `Integration.config`. */
  configSchema: z.ZodType<TConfig>;
  /** Validates the decrypted `Integration.credentials`. */
  credentialSchema: z.ZodType<TCreds>;
}

export interface SuggestCtx {
  /** Every Integration row, loaded once and shared by all platforms. */
  integrations: { platform: PlatformEnum; enabled: boolean }[];
}

export interface Suggestion {
  /** One sentence for the "Suggested for you" card: why this platform fits this hospital. */
  reason: string;
}

/**
 * A platform must supply *either* `sync` or at least one resource module. With
 * resource modules, core dispatches to the one that owns the resource; without
 * them, it falls back to `sync`.
 */
export interface ConnectorModule<TConfig = unknown, TCreds = unknown> {
  definition: ConnectorDefinition<TConfig, TCreds>;

  /**
   * How this platform syncs, end to end, when it has no resource modules. A
   * pusher fires one request and returns `pending: true` so the row stays
   * `Pending` until the callback lands.
   */
  sync?: SyncStrategy<TConfig, TCreds>;
  /** How often `sync` should run, in seconds. A resource module's own value wins. */
  defaultSyncEvery?: number | null;
  onCreate?(): Promise<void>;

  /**
   * Returns a suggestion when this hospital's data shows a need for the
   * platform, else null. The platform owns every condition, including whether
   * an integration of it already exists.
   */
  suggest?(ctx: SuggestCtx): Promise<Suggestion | null>;

  /**
   * Required when the platform has resource modules. Core calls it and hands
   * the session to every module method.
   *
   * Must return at once and sign in on the first `request`: a caller opens a
   * session before it knows whether it will send anything. Reuse of a login
   * across calls belongs here too, since only the platform knows what a login
   * is and when it goes stale.
   */
  createSession?(input: SessionInput<TConfig, TCreds>): Session;

  // biome-ignore lint/suspicious/noExplicitAny: TRaw/TDraft vary per platform and are erased here, exactly as `AnyConnectorModule` erases TConfig/TCreds.
  workOrders?: WorkOrderModule<any, TConfig, TCreds, any>;
  assets?: ResourceModule<unknown, unknown, TConfig, TCreds>;
  remediations?: ResourceModule<unknown, unknown, TConfig, TCreds>;
  notifications?: ResourceModule<unknown, unknown, TConfig, TCreds>;

  /** Not a resource: core calls it on demand, and it never syncs. */
  utilization?: UtilizationModule;
}

/**
 * The erased module type, for the registry and for core helpers that must hold
 * modules of differing `TConfig`/`TCreds` side by side.
 */
// biome-ignore lint/suspicious/noExplicitAny: see above — `unknown` does not erase zod's invariant internals.
export type AnyConnectorModule = ConnectorModule<any, any>;
