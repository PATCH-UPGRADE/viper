# Integrations

How VIPER connects to outside systems. Read this before adding or changing a platform.

## The one rule

**Adding a platform means adding a directory under `platforms/` and two lines elsewhere.**
Nothing in `core/`, `src/inngest/functions/sync-integrations.ts`, or `server/routers.ts` should
ever branch on which platform it is holding. They reach platforms only through the registry. If
you find yourself writing `if (platform === ...)` outside `platforms/`, the design has been
misunderstood.

## Platform vs Integration

- A **Platform** is *code*: a `ConnectorModule` that handles everything about one kind of
  connection — auth, what it syncs, where its records land. Platforms live in `platforms/<name>/`
  and are named by `PlatformEnum`
- An **Integration** is a *database row* — one instance of a platform, holding that instance's
  settings. `Integration.platform` names the platform module; everything the platform *does*
  lives in the module, not the row.

## Where platform code goes

Everything a platform needs lives in `src/features/integrations/platforms/<platform>/`, as
contained as possible:

```
platforms/<platform>/
├── index.ts       # the ConnectorModule — the only file core imports
├── config.ts      # configSchema + credentialSchema (+ inferred types)
├── sync.ts        # the SyncStrategy — only for a platform with no resource modules
├── on-create.ts   # optional: one-time setup after the row is created
├── session.ts     # optional: this platform's auth helpers
└── urls.ts        # optional: hosts / URL builders
```

**A platform whose protocol we speak has no root `sync.ts`.** Each resource gets a directory
that owns its own sync, and the root holds only what every resource shares:

```
platforms/teamplay-fleet/
├── index.ts                    # the ConnectorModule — no `sync`, just `assets`
├── config.ts
├── session.ts                  # shared: every resource logs in the same way
├── on-create.ts
├── urls.ts
└── assets/
    ├── index.ts                # the ResourceModule
    ├── sync.ts                 # how assets sync, end to end
```

`index.ts` and `sync.ts` name each other, so nothing they *share* can live in either: put the
schemas, canonical types and pull helpers in a third leaf module and have both import from it.

Anything only one resource needs belongs in that resource's directory, not the root. Adding
work orders should mean adding `work-orders/`, not editing anything under `assets/`.

Do not scatter platform code into `core/`, into other features, or into a sibling directory.
`core/` is platform-agnostic machinery; a platform is a leaf.

## The ConnectorModule contract

Defined in `core/types.ts`:

```ts
export interface ConnectorModule<TConfig = unknown, TCreds = unknown> {
  definition: ConnectorDefinition<TConfig, TCreds>;  // platform, displayName, configSchema, credentialSchema
  sync?: SyncStrategy<TConfig, TCreds>;
  onCreate?(): Promise<void>;
  suggest?(ctx: SuggestCtx): Promise<Suggestion | null>;
  workOrders?: ResourceModule<unknown, unknown, TConfig, TCreds>;
  assets?: ResourceModule<unknown, unknown, TConfig, TCreds>;
  remediations?: ResourceModule<unknown, unknown, TConfig, TCreds>;
  notifications?: ResourceModule<unknown, unknown, TConfig, TCreds>;
  utilization?: UtilizationModule;
}
```

**A platform must supply either `sync` or at least one resource module.** Those are the two
ways to sync, and which one you pick follows from whose protocol is being spoken.

Core dispatches per attempt: the resource module that owns this resource, else the platform's
`sync`, else the attempt is recorded as `Error` — a platform with neither is a registration bug,
and saying so beats a resource that looks perpetually up to date. **Nothing branches on which
platform it is**, only on what the module declares.

A platform-level `sync` owns one `(integration, resource)` attempt end to end and receives a
`SyncCtx`. A resource module's `sync` gets the same base fields without `resource` — it already
knows which one it is — plus the `session` that core opens with the platform's `createSession`:

```ts
interface BaseSyncCtx<TConfig, TCreds> {
  integrationId: string;
  config: TConfig;                    // parsed by your configSchema
  creds: TCreds;                      // decrypted, parsed by your credentialSchema
  observedAt: Date;                   // when this attempt started: pass it to every write
  cursor: Cursor | null;              // whatever you returned last time
  lastSuccessfulSync: Date | null;    // watermark, if you'd rather use one
  callback(): Promise<CallbackConfig>; // mint a one-time upload URL + JSON Schema
}

interface ResourceSyncCtx<TConfig, TCreds> extends BaseSyncCtx<TConfig, TCreds> {
  session: Session;                   // opened by core; sign-in happens on the first request
}

interface SyncCtx<TConfig, TCreds> extends BaseSyncCtx<TConfig, TCreds> {
  resource: ResourceType;
}
```

Either returns `{ cursor, pending?, warning? }`. **Whether you pull or hand off is your business:** a
puller loops and returns the cursor it reached; a pusher fires one request and returns
`pending: true` so the row stays `Pending` until the callback lands.

Return `warning` when the sync succeeded but its result looks wrong, for example when the platform
hides rows from the integration user. The connectors page then shows "Needs attention" instead of
"Healthy", with the warning in a tooltip. The next attempt clears it.

`onCreate?()` runs once, after the row is created (`server/routers.ts`).

`suggest?(ctx)` puts the platform in the "Suggested for you" section of the connectors page. It
returns `{ reason }`, one sentence that tells the user why the platform fits, or `null`. The
platform owns every condition, including "an integration of it already exists". `ctx.integrations`
holds every Integration row, so a hook does not need to load them. `core/suggestions.ts` calls each
hook and never branches on the platform. If a hook throws, core reports the error to Sentry and
shows the other suggestions.

Set `definition.singleton: true` if a hospital needs only one Integration of the platform. The
`create` procedure rejects a second one with `CONFLICT`.

Set `definition.feature` to a key from `src/config/features.ts` to put a platform behind a feature
flag. While the flag is off, the catalog and the suggestions leave the platform out, `create` and
"Sync Now" refuse it with `NOT_FOUND`, and the cron skips its integrations. Rows that exist stay.

Set `definition.unscheduled: true` for a platform whose records arrive only when someone imports
them (CSV Upload). The cron never schedules its resource rows, "Sync Now" refuses it with
`BAD_REQUEST`, and it needs no `createSession` even though it declares a resource module. Its
`IntegrationResourceSync` rows are still created, and its resource module's `sync` throws if anyone
ever dispatches it.

## Resource modules

A **resource module** is the per-resource half of a platform whose protocol *we* speak — where we
call their API directly rather than asking them to push to us. One module per resource, each in
its own directory, each syncing itself.

```ts
export interface ResourceModule<TCanonical, TRaw, TConfig, TCreds>
  extends UrlBuilders<TConfig> {
  sync(ctx: ResourceSyncCtx<TConfig, TCreds>): Promise<SyncOutcome>;

  // we pull from their platform
  listChanged?(session: Session, cursor: Cursor | null): AsyncIterable<Page<TRaw>>;
  get?(session: Session, externalId: string): Promise<TRaw>;
  toCanonical?(raw: TRaw, config: TConfig): TCanonical;

  // we push to their platform
  update?(session: Session, externalId: string, patch: Partial<TCanonical>): Promise<...>;

  // only for a notifications module
  sourceRecords?: SourceRecordAdapter;

  defaultSyncEvery: number | null;
}
```

**`sync` is the contract; everything else is optional.** Declaring a resource module means that
module knows how to sync itself — the pull and push helpers are the pieces a `sync` is usually
built out of, not obligations. A resource we only ever write to needs none of them.

### Sessions

A platform with resource modules must declare `createSession` on its `ConnectorModule`:

```ts
createSession?(input: { integrationId: string; config: TConfig; creds: TCreds }): Session;
```

Core calls it through `openSession` (`core/session.ts`) and gives the result to the module:
`ctx.session` in `sync`, and the `session` argument of `create`. A module never signs in by
itself. A platform-level `sync` (ai, partner) gets no session: partner pushes to us, and ai crawls
with its own fetch tool, which sends the credentials to the integration URL's origin only.

Rules for an implementation:

- Return at once, and sign in on the first `request`. Core opens a session before it knows
  whether it will send anything.
- Keep login reuse inside `createSession`. Only the platform knows what a login is and when it
  goes stale. See `teamplay-fleet/cookie-cache.ts`: one cookie per integration, in process
  memory, replaced on a credential change, an expiry, or a 401/403.
- Do not save a session to the database. A session cookie or token is a live credential.

### Filing work orders

A work order module extends `ResourceModule` with the push half:

```ts
export interface WorkOrderModule<TRaw, TConfig, TCreds, TDraft>
  extends ResourceModule<PulledWorkOrder, TRaw, TConfig, TCreds, TDraft> {
  create(session: Session, draft: TDraft, config: TConfig): Promise<{ externalId: string; raw: unknown }>;
  payloadSchema: z.ZodObject<any>;
  toDraft(input: WorkOrderDraftInput, config: TConfig): TDraft;
  assertSubmittable?(payload: Record<string, unknown>): void;
}
```

Core opens one session per submission and calls `create` once per asset, because one work order
covers N assets. **Do not sign in inside `create`.** A Fleet login drives a headless browser, so
a login per call costs one browser launch per asset.

### Edits to a synced work order

A work order module can also take user edits and own fields:

```ts
update?(session: Session, externalId: string, patch: WorkOrderPatch, config: TConfig): Promise<...>;
pushedFields?: readonly EditableWorkOrderField[];
lockedFields?: readonly EditableWorkOrderField[];
```

`WorkOrderPatch` uses VIPER field names (`summary`, `description`, `scheduledAt` and so on). The
module maps them onto its own fields. `src/features/work-orders/server/push-edit.ts` runs before
the edit is saved:

- If the edit changes a field in `lockedFields`, VIPER refuses it, and the edit form disables that
  field.
- Each module gets only the changed fields in its `pushedFields`. If the platform refuses, VIPER
  saves nothing.

Declare `pushedFields` together with `update`. `registry.test.ts` fails on one without the other,
and on a field that is both pushed and locked.

`update` returns the record as the platform has it after the edit. Core turns it into a
`PulledWorkOrder` with `toCanonical` and records it as the integration's `SNAPSHOT`, so the next
pull doesn't count the pushed values as a change on the platform. Declare `toCanonical` with
`update`: `registry.test.ts` fails without it.

## Device utilization

A platform that knows how much devices are used declares `utilization` on its `ConnectorModule`,
in `platforms/<platform>/utilization.ts`. It is not a resource: it never syncs, and VIPER stores
nothing. `core/utilization.ts` calls it when the chat agent or an API client asks
(`assets.getUtilization`, `deviceTypes.getUtilization`).

```ts
interface UtilizationModule {
  guidance: string;
  forAsset(session: Session, device: { externalId; macAddress }, range: UtilizationRange): Promise<number>;
  forDeviceType(session: Session, names: string[], range: UtilizationRange): Promise<UtilizationReading[]>;
}
```

- Core parses the time range and asks every enabled integration that has the module. The platform
  converts the asset and the range to what its API needs. ORDR needs a MAC address and milliseconds.
- `names` holds the device type's `displayName` and `nameMappings`. If a platform uses another name
  for a type, add that name to `nameMappings` in `src/features/device-types/device-types.ts`.
- Throw an `Error` if the platform cannot answer. Core returns its message as that source's `error`,
  and the other sources still answer. Never put a device detail or a credential in the message.
- `guidance` tells the model how to read the numbers, for example what a `0` means.

## Writing what a sync returns: provenance

`Asset`, `WorkOrderTicket` and `Notification` are tracked: every write records what its source
said (`Observation`) and which fields changed (`FieldChange`). `docs/provenance-schema.md` has the
full design. **A platform never writes a tracked row itself.** The client from `@/lib/db` has no
write methods for them, and Biome blocks importing `@/lib/db-raw` outside the provenance module.

- **Assets: `processIntegrationSync` with `entityType: "ASSET"`.** It writes through the
  provenance functions. Untracked models, like remediations, still pass their `model` and
  `mappingModel` delegates.
- **Work orders: `ingestPulledWorkOrders` and `deletePulledWorkOrders`**
  (`core/sync/work-order-sources.ts`), never `processIntegrationSync` directly. Each delete writes
  a `TOMBSTONE`.
- **Notifications: no sync writes them.** The inbox pipeline does, from the `SourceRecord`.

A tracked `transformInputItem` returns a `TrackedWrite`:

- `create`: the fields of a new row, or `null` if this source may not create one.
- `update.fields`: everything the item states, even what may not be applied. The observation keeps
  it all.
- `update.apply`: the fields and field groups that may be applied, if not all of them. Fleet
  applies only `serialNumber` and `location` to an asset it didn't create.
- `update.applyAs`: the value to write for an applied field, if it is not the stated one. It can
  be a function of the transaction, which runs before the item is locked.
  `ingestPulledWorkOrders` uses it to keep a null field of an asset sub-ticket null when the
  platform states the parent ticket's value.
- `raw`: the exact payload, only for a work order.

Pass `{ integrationId: ctx.integrationId, observedAt: ctx.observedAt }` as the `SyncRun`. Every
write of one attempt shares that `observedAt`. Only a CSV import sets `actorUserId` (the uploader)
and `integrationName`.

Each item is the integration's `SNAPSHOT`, compared to what the same integration said last. A
value it keeps sending doesn't overwrite a user's newer edit. A missing key means the item said
nothing about that field, and `null` means the field is empty. So send the same fields on every
sync, or a field you send again overwrites an edit once.

Integrations have no user. A row that an integration creates has a null owner (`userId`,
`creatorId`). To learn who created or wrote an entity, read its observations (`attachSources`,
or the `CREATE`, as `createdAssetExternalIds` does), never an owner column.

Values that an LLM extracts from a source record are a `PATCH` with `sourceRecordOrigin`, never a
`SNAPSHOT`. A `SNAPSHOT` would become the integration's newest one, and its next sync would
overwrite user edits.

## Registering a new platform

Inside `platforms/<name>/` — write these three:

1. **`config.ts`** — export `configSchema` and `credentialSchema` plus their inferred types. For a
   generic platform, build on `genericConfigSchema` so `resource` is present. Reuse
   `authCredentialSchema` if basic/bearer/header auth is enough.
2. **The sync**, in whichever of the two shapes fits:
   - *They push to us* → `sync.ts` at the root, a `SyncStrategy<TConfig, TCreds>`, and no
     resource modules.
   - *We call their API* → a directory per resource, each with an `index.ts` exporting its
     `ResourceModule` and a `sync.ts` exporting that module's sync. No root `sync.ts`.
3. **`index.ts`** — the `ConnectorModule`, with `definition.platform` set to your enum member,
   and either `sync` or your resource modules wired in. With resource modules, also declare
   `createSession` (see [Sessions](#sessions)).

Outside the directory — **two edits**:

1. `prisma/schema.prisma` — add the member to `enum PlatformEnum`, then migrate.
2. `core/registry.ts` — add the import and the `registry` entry.

**Do not touch** for a new platform: the Inngest sync functions, `core/callback.ts`,
`core/sync/cadence.ts`, `server/routers.ts`, or the UI. They are already generic.

The UI has two special cases, for platforms that the generic "Add" form and the generic row do
not fit. CSV Upload is the only platform that uses them today.

1. **A platform with its own "Add" button.** Register a component for the platform in
   `components/platform-add-overrides.ts`. The catalog card shows that component in place of the
   generic `CreateIntegrationDialog`. CSV Upload uses this to open its import overlay.
2. **A platform that never syncs on a schedule** (`definition.unscheduled: true`). The Configured
   integrations table shows one row for the whole platform, not one row per integration
   (`configuredRowsFor` in `components/configured-rows.ts`):
   - The row shows the latest upload's status and when it ran, and adds up every upload's
     records. It has no "Pause Sync".
   - The row expands to list each upload. An upload's menu has "Edit Name" and "Remove", and no
     "Sync Now". "Edit Name" only renames the upload; there is no sync interval to set.
   - An integration that never started an upload (`lastAttemptAt` is null) is left out.

Only if you are also introducing a brand-new `ResourceType` do you additionally touch
`integrationsMapping` (`../types.ts`), `MODULE_FIELDS` (`core/sync/resources.ts`), and
`ENVELOPE_SCHEMAS` (`core/callback.ts`) — plus add the matching `integrationUpload` procedure.

## A notifications resource: recording snapshots

A `notifications` module records `SourceRecord` snapshots rather than mirroring rows. Turning one
into a `Notification` is the inbox pipeline's job, not the platform's, so the platform declares
`sourceRecords: SourceRecordAdapter` (`@/features/inbox/source-adapter`) and stops there:

```ts
prepare(raw: unknown): { doc: InboundEmail; linkEntities: LinkEntities }
```

`doc` is the sender, subject and body every agent reads. `linkEntities` attaches what the document
names, and owns its own step ids. A source that states its device outright resolves it directly; a
source that only describes it in prose needs the extract and match agents, which is what the email
path does.

`process-source-record` reads the snapshot, walks mapping to integration to platform, and asks the
registry for that platform's adapter. **It never branches on which platform it is holding**, so a
second advisory source needs no change there. A `notifications` module without an adapter is a
registration bug, and `registry.test.ts` fails on it.

## Authentication

**Each platform owns its own auth helpers**, built to be reused by that platform's resource
modules. `core/` deliberately provides only generic storage, not a per-platform auth scheme.

**Storage** (`core/credentials.ts`): AES-256-GCM, laid out as `iv (12) || auth tag (16) ||
ciphertext`, keyed by `CREDENTIAL_ENCRYPTION_KEY` (base64, must decode to exactly 32 bytes —
`openssl rand -base64 32`). `encryptCredentials` / `decryptCredentials` know nothing about
`AuthType` and will encrypt any JSON-serializable blob, so a platform with a credential shape of
its own reuses them unchanged. GCM authenticates, so a bad key is a decryption failure rather than
garbage plaintext.

`credentialSchema` is what a user provides about authentication (i.e, an API key header, username/password)
