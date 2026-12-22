import "server-only";
import { tool } from "@langchain/core/tools";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type { Features } from "@/config/features";
import { ASSET_SORT_DESCRIPTION } from "@/features/assets/server/routers";
import { NOTIFICATION_SORT_DESCRIPTION } from "@/features/inbox/server/routers";
import {
  MAX_LISTED_DEVICES,
  UTILIZATION_RANGE_DESCRIPTION,
} from "@/features/integrations/core/utilization";
import { VULNERABILITY_SORT_DESCRIPTION } from "@/features/vulnerabilities/server/routers";
import { getFeatures } from "@/lib/features/server";
import { createAgentCaller } from "@/trpc/agent-caller";

export type CatalogFeatures = Pick<Features, "workflows">;
/**
 * Read-only tRPC procedures the agent may call on demand. Being a fixed enum of
 * query procedures, mutations are not representable — the agent cannot write.
 * Keep PLATFORM_CATALOG (below) in sync with this list.
 */
// TODO: VW-409 -- Considering a progressive disclosure API endpoint to show
// which issues affect which assets
export const PLATFORM_QUERY_PROCEDURES = [
  "assets.getMany",
  "assets.getOne",
  "assets.getManyByWorkflow",
  "assets.getManyByVersion",
  "assets.getUtilization",
  "vulnerabilities.getMany",
  "vulnerabilities.getOne",
  "vulnerabilities.getManyByAsset", // TODO: VW-409
  "vulnerabilities.getManyByVersion",
  "remediations.getMany",
  "remediations.getOne",
  "deviceTypes.getMany",
  "deviceTypes.getUtilization",
  "manufacturers.getMany",
  "manufacturers.getOne",
  "products.getManyByManufacturer",
  "products.getOne",
  "versions.getManyByProduct",
  "versions.getOne",
  "workflows.getManyByAsset",
  "workflows.getManyForLlm",
  "notifications.getMany",
  "notifications.getOne",
  "tracking.getManyForLlm",
  "tracking.getOneForLlm",
] as const;

/** Shared with the debrief writer, which never sees the catalog. */
export const WORK_ORDER_STATUS_GUIDE = `Report a work order's status exactly: only
IN_PROGRESS means work has started, TO_DO means it is open but not started, and
REQUIRES_APPROVAL means it waits for sign-off. A work order with "relation":
"sharedVulnerability" addresses a vulnerability that the item also names, so call it
related work, not work filed for that item. "direct" means it was filed for that item.`;

const WORKFLOW_PROCEDURES: ReadonlySet<PlatformProcedure> =
  new Set<PlatformProcedure>([
    "assets.getManyByWorkflow",
    "workflows.getManyByAsset",
    "workflows.getManyForLlm",
  ]);

export function platformQueryProcedures(
  features: CatalogFeatures,
): PlatformProcedure[] {
  const allowed: PlatformProcedure[] = [];
  for (const procedure of PLATFORM_QUERY_PROCEDURES) {
    if (!features.workflows && WORKFLOW_PROCEDURES.has(procedure)) continue;
    allowed.push(procedure);
  }
  return allowed;
}

const ASSETS_BY_WORKFLOW_LINE =
  "- assets.getManyByWorkflow — assets used in a clinical workflow. input: { id } (workflow id)\n";
const WORKFLOW_PROCEDURE_LINE =
  "- workflows.getManyByAsset — clinical workflows that use an asset. input: { id } (asset id)\n- workflows.getManyForLlm — list/search all clinical workflows. input: { search?, page?, pageSize? }\n";
const WORKFLOWS_DEFINITION =
  "'Workflows' represent how devices are used in clinical contexts/for patient care.";

/** Condensed, prompt-injectable catalog of the allowlisted read procedures. */
export function platformCatalog(features: CatalogFeatures): string {
  return `Paging, sorting, and dates for query_platform_data:
A getMany returns one page: { items, page, pageSize, totalCount, totalPages, hasNextPage }.
pageSize is 10 by default and at most 100 unless a procedure says otherwise. totalCount
counts every matching row, not only this page.
sort is a comma-separated list of fields, with "-" in front of a field for descending.
Each procedure below lists the sort fields it accepts. Severity and priority sort from
most to least urgent in ascending order: "severity" puts Critical first and "-severity"
puts Low first; "priority" puts Critical first and Unsorted last.
lastUpdatedStartTime and lastUpdatedEndTime are ISO 8601 datetimes, for example
"2026-10-20T00:00:00Z". They keep only rows whose updatedAt is in that range; a row
counts as updated when it is created. Work out the datetime from the current date or
time you were given. If you have only a date, use whole UTC days: "since yesterday"
starts at 00:00 UTC on the day before today.
For a highest, lowest, most, newest, or "since" question, send sort or the date fields
and read page 1. Do not rank an unsorted page yourself, and do not page through
everything to find the top rows. Page 1 of a sorted query is the answer: the rows after
it are never higher or lower. If page 1 ends in a tie and you need every tied row, ask
again with a larger pageSize: one call returns them, where reading the next pages takes
several. Only notifications.getMany (at
10) and tracking.getManyForLlm (at 20) cap pageSize below 100. If a tie, or the number
of rows you need, runs past the largest pageSize a procedure allows, read the next pages
with the same sort until you have them all. Leave search out to rank across the whole
hospital.

Available read-only procedures for query_platform_data:
- assets.getMany — list/search hospital device assets. input: { search?, page?, pageSize?, sort?, lastUpdatedStartTime?, lastUpdatedEndTime? }
  search matches hostname, ip, serial number, device type, manufacturer or product,
  never the role. To find an asset you know by its role, search its device type.
  Each row carries "affectedIssueCounts": { total, Critical, High, Medium, Low }, the
  vulnerabilities that affect the asset, by severity.
  sort: ${ASSET_SORT_DESCRIPTION}
  Most issues: { sort: "-affectedIssues" }. Most critical issues:
  { sort: "-severity_Critical,-severity_High,-severity_Medium" }.
- assets.getOne — one asset by id. input: { id }
  Both carry "managedBy": who services the asset, as a vendor or a department, with
  their responsibilities. An entry whose "workOrderIntegration" is set names the
  platform their work orders are filed on — use list_work_order_targets to file one.
  An entry with a "contract" is serviced under that agreement: cite its title when you
  say who owns the work, and do not schedule past its "effectiveTo" date without
  saying that the contract ends first. A null contract still means a real manager.
${features.workflows ? ASSETS_BY_WORKFLOW_LINE : ""}- assets.getManyByVersion — assets that run one product version. input: { id, search?, page?, pageSize? } (version id)
- assets.getUtilization — how much one asset was in use, as an average percentage. input: { id, startTime?, endTime? } (asset id)
  Here and in deviceTypes.getUtilization: ${UTILIZATION_RANGE_DESCRIPTION}
  "range" in the result is the exact range used.
  Each entry in "sources" is one connected integration. Read its "guidance" before you
  interpret its numbers, and name the integration when you give one. An "error" means
  that source has no answer: tell the user why, and do not guess a number. An empty
  "sources" means no connected integration reports utilization.

- vulnerabilities.getMany — list/search vulnerabilities (CVEs). input: { search?, page?, pageSize?, sort?, lastUpdatedStartTime?, lastUpdatedEndTime? }
  sort: ${VULNERABILITY_SORT_DESCRIPTION}
  Most severe: { sort: "severity,-epss" }. Least severe: { sort: "-severity,epss" }.
  Known exploited first: { sort: "-inKEV,severity" }.
- vulnerabilities.getOne — one vulnerability by id. input: { id }
- vulnerabilities.getManyByAsset — vulnerabilities whose matching rules apply to an asset's manufacturer, product, and version. input: { id, search?, page?, pageSize?, sort? } (asset id) — sort fields as for vulnerabilities.getMany.
- vulnerabilities.getManyByVersion — vulnerabilities whose matching rules apply to one product version. input: { id, search?, page?, pageSize?, sort? } (version id) — sort fields as for vulnerabilities.getMany.
  For the vulnerabilities of several assets on the same version, call this once with
  their version.id, not vulnerabilities.getManyByAsset for each asset.
- remediations.getMany — list/search remediations. input: { search?, page?, pageSize? }
- remediations.getOne — one remediation by id. input: { id }
- deviceTypes.getMany — every device type (id, slug, displayName${features.workflows ? "; a workflow node's deviceTypeIds are these ids" : ""}) with its assetCount, the hospital's number of assets of that type, whatever their status. untypedAssetCount is the assets with no device type; while it is above 0, a count is only a minimum. input: {}
- deviceTypes.getUtilization — how much the devices of one type were in use: the average, and the ${MAX_LISTED_DEVICES} most used devices with their asset ids. input: { id, startTime?, endTime? } (device type id from deviceTypes.getMany)
  Use this for a group, not assets.getUtilization for each asset. The integration
  decides which devices have the type, so deviceCount can differ from assetCount. A
  deviceCount of 0 means it knows no device of that type, not that the devices are idle.
- manufacturers.getMany — list/search device manufacturers. input: { search?, page?, pageSize? } — search matches a name or an alias.
- manufacturers.getOne — one manufacturer by id. input: { id }
- products.getManyByManufacturer — list/search one manufacturer's products, each with its device type. input: { id, search?, page?, pageSize? } (manufacturer id)
  id is required: no call searches products across manufacturers. To find a product
  by name, search assets.getMany, or find its manufacturer with manufacturers.getMany first.
- products.getOne — one product by id, with its device type and manufacturer. input: { id }
- versions.getManyByProduct — list/search one product's versions. input: { id, search?, page?, pageSize? } (product id)
- versions.getOne — one version by id, with its UDI-DI and product. input: { id }
  An asset's manufacturer, product, and version carry their ids. For the full record,
  send an id to manufacturers.getOne, products.getOne, or versions.getOne.
${features.workflows ? WORKFLOW_PROCEDURE_LINE : ""}
- notifications.getMany — list/search inbox notifications. input: { search?, page?, pageSize?, priority?, type?, sort?, assetId?, vulnerabilityId?, lastUpdatedStartTime?, lastUpdatedEndTime? } — priority and type are optional arrays; omit them for everything. priority values: Critical, High, Monitor, Defer, Unsorted. type values: Advisory, Recall, UpdateAvailable, Other. assetId keeps the notifications that name that asset or a matching rule that applies to it; vulnerabilityId keeps the notifications that name that vulnerability. A link a user rejected does not count. sort: ${NOTIFICATION_SORT_DESCRIPTION} pageSize is capped at 10 here and a larger request is clamped, so read totalCount and step through with page. Most urgent: { sort: "priority" }. New or changed since a time: { lastUpdatedStartTime: "<ISO datetime>", sort: "priority" }.
- notifications.getOne — one notification by id, with the affected-asset counts per matching rule and the ids of the vulnerabilities it references. input: { id }
- tracking.getManyForLlm — list top-level work orders (the hospital's tickets for work being done). A sub-ticket is listed in its parent's "children", not as its own row, except with a departmentId that its parent does not have. input: { notificationId?, vulnerabilityId?, assetId?, departmentId?, status?, search?, page?, pageSize? } — status is an optional array of TO_DO, IN_PROGRESS, REQUIRES_APPROVAL, DONE; omit it to get every work order that is not DONE. pageSize is capped at 20. Each row lists at most 5 vulnerabilities (_count.vulnerabilities is the total) and up to 10 sub-tickets that are not DONE (_count.children counts every sub-ticket).
- tracking.getOneForLlm — one work order by id, with its description, sub-tickets, up to 20 assets (each with its own status and external ticket ids; _count.assets is the total), remediations, external ticket ids, and its 5 newest comments, newest first. input: { id }

${features.workflows ? WORKFLOWS_DEFINITION : ""}
'Notifications' are the hospital's inbox: vendor advisories, recalls, and update
announcements for devices the hospital owns (matched on manufacturer and product, not version), plus any this user has already read.
An advisory about a device the hospital does not own is not in the inbox, so "no notification found" does not mean no such advisory exists.
Each carries a triaged priority and the matching rules it was matched to.

A notification's "deviceGroupsMatchings" and "affectedAssets" entries are matching RULES
(manufacturer/product/version), not assets. They give asset COUNTS per triage bucket,
not asset records, and their ids are NOT asset ids — never send one as an asset id. To
get the assets themselves, search assets.getMany on the matching's manufacturer and
product names. That search does not filter on a version or a version range, so compare
each asset's version with the matching before you call the asset affected. The one
exception is an "affectedAssets" entry that has "directAssets": those are the asset
records that a source names itself, and each "id" there is an asset id. A
notification's "vulnerabilities" array holds vulnerabilityId values; send one to
vulnerabilities.getOne for the CVE.

A matching rule with no version and no versionRange covers every version of its
product. Its "versionStatus" says why: KNOWN means the source said every version,
UNKNOWN means the source named no version, and NOT_APPLICABLE means the product has
no versions. When you say what a vulnerability affects, say which one applies.

'Work orders' show whether anyone is already working an item. Notifications, assets,
and vulnerabilities carry "_links.workOrders"; follow it before you say whether an item
is being worked. An empty result means no open work order was found — say that, and
never claim a work order you did not retrieve. Rows returned for a notificationId carry
a "relation".
${WORK_ORDER_STATUS_GUIDE}

Assets, vulnerabilities, and remediations each include a "notes" array of resolved,
entity-specific notes ({ id, text }) — device/vuln/remediation caveats a human recorded
(e.g. "this asset moved its password store to SSO"). Read them; they are authoritative and
may change your recommendation. (Hospital-wide persistent notes are provided separately.)

Some returned objects include a "_links" map — each entry is a follow-up call you can make.
To follow one, call query_platform_data again with that entry's "procedure" and "input"
verbatim. Use only ids that appear in retrieved data (e.g. an asset's id); never
invent them. When a patch/service window matters, call assets.getUtilization.`;
}

const workOrdersLink = (input: Record<string, string>) => ({
  procedure: "tracking.getManyForLlm",
  input,
});

/**
 * Merge navigation hints into an object's `_links` map.
 *
 * Always merge, never assign. A single object can match more than one shape
 * rule below, and a plain assignment silently drops the links an earlier rule
 * added. The "does not clobber links added by another transform" test pins
 * this; keeping the merge in one place stops a new entity from regressing it.
 */
function addLinks(
  obj: Record<string, unknown>,
  links: Record<string, unknown>,
): void {
  // Narrow before spreading: the walker types values as unknown, and an object
  // reached here may already carry links from an earlier shape rule.
  const existing = (obj._links ?? {}) as Record<string, unknown>;
  obj._links = { ...existing, ...links };
}

/**
 * Point the model at an asset's related records, and drop Asset.utilization: no
 * platform fills that column, so the model must never read it as real usage.
 */
// biome-ignore lint/suspicious/noExplicitAny: walking arbitrary tRPC result JSON
function linkifyAsset(
  asset: Record<string, any>,
  features: CatalogFeatures,
): void {
  delete asset.utilization;
  const id = asset.id;
  if (typeof id !== "string") return;
  delete asset.vulnerabilitiesUrl;
  addLinks(asset, {
    ...(features.workflows
      ? {
          workflows: {
            procedure: "workflows.getManyByAsset",
            input: { id },
          },
        }
      : {}),
    vulnerabilities: {
      procedure: "vulnerabilities.getManyByAsset",
      input: { id },
    },
    workOrders: workOrdersLink({ assetId: id }),
  });
}

/**
 * Add a hint for model to get assets in a workflow by inserting a HATEOAS-style
 * `_links` object
 */
// biome-ignore lint/suspicious/noExplicitAny: walking arbitrary tRPC result JSON
function linkifyWorkflow(workflow: Record<string, any>): void {
  const id = workflow.id;
  if (typeof id !== "string") return;
  addLinks(workflow, {
    assets: {
      procedure: "assets.getManyByWorkflow",
      input: { id },
    },
  });
}

/** The REST URLs that the Prisma result extensions add to catalog records. */
const API_URL_KEYS = [
  "url",
  "productsUrl",
  "versionsUrl",
  "vulnerabilitiesUrl",
  "assetsUrl",
  "deviceArtifactsUrl",
] as const;

/**
 * Manufacturer, Product, Version, and Vendor are canonical reference records.
 * Their audit columns and internal flags never change an answer, and the same
 * record repeats once per row that references it. One vendor advisory carries
 * 18 device group matchings, so the identical manufacturer arrives 18 times.
 *
 * Keep the id and the names. The catalog tells the model to find assets by
 * searching these names, so they are load-bearing.
 *
 * Every key below is a scalar or a string array, so the order against the child
 * walk does not matter.
 */
const CANONICAL_NOISE_KEYS = [
  "nameMappings",
  "versScheme",
  "createdAt",
  "updatedAt",
  ...API_URL_KEYS,
] as const;

/**
 * Turn a catalog record's list URLs into `_links`, then trim it. The REST URLs
 * are for API clients: the model cannot follow them.
 */
// biome-ignore lint/suspicious/noExplicitAny: walking arbitrary tRPC result JSON
function trimCanonicalRecord(record: Record<string, any>): void {
  const id = record.id;
  if (typeof id === "string") {
    if ("productsUrl" in record)
      addLinks(record, {
        products: {
          procedure: "products.getManyByManufacturer",
          input: { id },
        },
      });
    if ("versionsUrl" in record)
      addLinks(record, {
        versions: { procedure: "versions.getManyByProduct", input: { id } },
      });
    if ("assetsUrl" in record)
      addLinks(record, {
        assets: { procedure: "assets.getManyByVersion", input: { id } },
        vulnerabilities: {
          procedure: "vulnerabilities.getManyByVersion",
          input: { id },
        },
      });
  }
  for (const key of CANONICAL_NOISE_KEYS) delete record[key];
}

/**
 * A source record carries `raw`: the entire inbound payload, e.g. a whole
 * Resend email. It is worth tens of KB of context per row, and the model
 * never needs it — `markdown` and the parent's own summary already carry the
 * content.
 *
 * Matched on the row's own shape, not its parent: Notification and
 * WorkOrderTicket both hold `sources`, so the parent is not a reliable signal.
 *
 * Stripped before the child walk, so the payload is never recursed into.
 */
function stripSourcePayload(source: Record<string, unknown>): void {
  delete source.raw;
}

/**
 * Notifications are the hospital's inbox items. getMany returns list rows without
 * the affected-asset breakdown, so point the model at the detail call.
 */
// biome-ignore lint/suspicious/noExplicitAny: walking arbitrary tRPC result JSON
function linkifyNotification(notification: Record<string, any>): void {
  const id = notification.id;
  if (typeof id !== "string") return;
  addLinks(notification, {
    detail: { procedure: "notifications.getOne", input: { id } },
    workOrders: workOrdersLink({ notificationId: id }),
  });
}

type PlatformCall = { procedure: string; input: Record<string, unknown> };

const sameCall = (link: unknown, call: PlatformCall): boolean => {
  if (typeof link !== "object" || link === null) return false;
  const { procedure, input } = link as Partial<PlatformCall>;
  if (procedure !== call.procedure || !input) return false;
  const keys = Object.keys(input);
  return (
    keys.length === Object.keys(call.input).length &&
    keys.every((k) => input[k] === call.input[k])
  );
};

/**
 * Only the top-level record can point back at the call that produced it (a
 * detail result's "detail" link), so the check runs there and not in the walk.
 */
function dropSelfLinks(value: unknown, call: PlatformCall): void {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return;
  const obj = value as Record<string, unknown>;
  const links = obj._links as Record<string, unknown> | undefined;
  if (!links) return;
  for (const [name, link] of Object.entries(links))
    if (sameCall(link, call)) delete links[name];
  if (Object.keys(links).length === 0) delete obj._links;
}

/**
 * Deep-walk a tRPC result and add tRPC "_links" navigation hints to each
 * entity. Also drops payloads too expensive to put in context.
 *
 * Entities are matched by shape, not by the procedure that produced them, so a
 * nested entity is linkified too (e.g. the asset inside a work order result).
 *
 * Exported for tests; the tool itself is the only production caller.
 */
export function addNavigationLinks(
  value: unknown,
  call?: PlatformCall,
  features: CatalogFeatures = getFeatures(),
): unknown {
  linkEntities(value, features);
  if (call) dropSelfLinks(value, call);
  return value;
}

function linkEntities(value: unknown, features: CatalogFeatures): void {
  if (Array.isArray(value)) {
    for (const item of value) linkEntities(item, features);
    return;
  }
  if (value === null || typeof value !== "object") return;
  // biome-ignore lint/suspicious/noExplicitAny: walking arbitrary tRPC result JSON
  const obj = value as Record<string, any>;
  if ("raw" in obj && "channel" in obj) stripSourcePayload(obj);
  for (const key of Object.keys(obj)) linkEntities(obj[key], features);
  if ("canonicalName" in obj && "canonicalDisplayName" in obj)
    trimCanonicalRecord(obj);
  if ("utilization" in obj) linkifyAsset(obj, features);
  // hospitalImpact exists only on Notification
  if ("hospitalImpact" in obj) linkifyNotification(obj);

  const id = typeof obj.id === "string" ? obj.id : undefined;
  if (!id) return;
  // Full vulnerabilities only. The { id, displayId } stubs nested in work
  // orders and notifications have no records.
  if ("displayId" in obj && "records" in obj)
    addLinks(obj, { workOrders: workOrdersLink({ vulnerabilityId: id }) });
  // Only WorkOrderTicket has all three.
  if ("summary" in obj && "category" in obj && "status" in obj)
    addLinks(obj, {
      detail: { procedure: "tracking.getOneForLlm", input: { id } },
    });
  if (Array.isArray(obj.nodes) && !("type" in obj)) linkifyWorkflow(obj);
}

type PlatformProcedure = (typeof PLATFORM_QUERY_PROCEDURES)[number];

/**
 * Hard page-size limits for procedures whose cost grows faster than their row
 * count. `paginationInputSchema` accepts up to 100, and prose in the catalog is
 * advisory — the model can ignore it and often will.
 *
 * notifications.getMany runs one asset count query per matching per row, with
 * no batching. A vendor advisory carries ~18 matchings, so a page of 100 is
 * ~1800 concurrent queries against a Prisma pool of roughly 17. The overflow
 * throws P2024, which reaches the model as "an unexpected error occurred", and
 * the pool is starved for the live UI while it happens.
 *
 * Capped here rather than in `paginationInputSchema`, because the routers are
 * shared with the UI and this limit is about the agent caller only.
 */
const PAGE_SIZE_CAPS: Partial<Record<PlatformProcedure, number>> = {
  "notifications.getMany": 10,
  "tracking.getManyForLlm": 20,
};

/**
 * Clamp an over-large page request. The response still carries `totalCount` and
 * `hasNextPage`, so the model can see that more rows exist and page for them.
 *
 * Exported for tests.
 */
export function capPageSize(
  procedure: PlatformProcedure,
  input: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const cap = PAGE_SIZE_CAPS[procedure];
  if (cap === undefined) return input;
  const requested = input?.pageSize;
  if (typeof requested !== "number" || requested <= cap) return input;
  return { ...input, pageSize: cap };
}

/**
 * Look up platform data on demand via the in-process authenticated tRPC caller.
 */
/** This turn's lookup outputs, still pending if a call runs in parallel. */
export type Retrieval = Promise<string>[];

export function makeQueryPlatformDataTool(
  userId: string,
  retrieval?: Retrieval,
  features: CatalogFeatures = getFeatures(),
) {
  const procedures = platformQueryProcedures(features);
  const lookup = async (
    procedure: PlatformProcedure,
    input: Record<string, unknown> | undefined,
  ) => {
    try {
      const caller = createAgentCaller(userId);
      const fn = procedure
        .split(".")
        // biome-ignore lint/suspicious/noExplicitAny: navigating the caller tree by dot-path
        .reduce<any>((obj, key) => obj?.[key], caller);
      if (typeof fn !== "function") {
        return `Unknown procedure: ${procedure}`;
      }
      const callInput = capPageSize(procedure, input) ?? {};
      const result = addNavigationLinks(
        await fn(callInput),
        {
          procedure,
          input: callInput,
        },
        features,
      );
      return JSON.stringify(result);
    } catch (error) {
      const message =
        error instanceof TRPCError
          ? error.message
          : "an unexpected error occurred";
      return `Error calling ${procedure}: ${message}`;
    }
  };
  return tool(
    ({ procedure, input }) => {
      const work = lookup(procedure, input);
      retrieval?.push(work);
      return work;
    },
    {
      name: "query_platform_data",
      description: `Read-only lookup of Viper platform data (assets, vulnerabilities, remediations, device type counts, device utilization, manufacturers, products, and versions, ${features.workflows ? "clinical workflows, " : ""}inbox notifications, work orders) on demand. Never invent data (ids, CVSS scores, versions, hostnames); if you need a value, look it up here. Returned objects may carry a "_links" map of follow-up calls — call this tool again with a link's procedure and input to navigate (e.g. from an asset to its vulnerabilities${features.workflows ? " or workflows" : ""}).
${platformCatalog(features)}`,
      schema: z.object({
        procedure: z
          .enum(procedures as [PlatformProcedure, ...PlatformProcedure[]])
          .describe(
            "Which read-only procedure to call (see the catalog in the description).",
          ),
        input: z
          .record(z.string(), z.any())
          .optional()
          .describe(
            "Procedure input. getOne: { id }. getMany: { search?, page?, pageSize?, sort?, lastUpdatedStartTime?, lastUpdatedEndTime? } plus the fields its catalog line lists — all optional; omit to get the first page of everything. Use sort, not paging, to find the top or bottom rows.",
          ),
      }),
    },
  );
}
