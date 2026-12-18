// @vitest-environment node

import { generateOpenApiDocument } from "trpc-to-openapi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AFFECTED_ISSUE_SORT_KEYS } from "@/features/assets/server/effective-issue-sort";
import { ASSET_SORT_DESCRIPTION } from "@/features/assets/server/routers";
import { VULNERABILITY_SORT_DESCRIPTION } from "@/features/vulnerabilities/server/routers";
import { resetFeaturesForTest } from "@/lib/features/server";
import { createAgentCaller } from "@/trpc/agent-caller";
import { appRouter } from "@/trpc/routers/_app";
import {
  addNavigationLinks,
  capPageSize,
  makeQueryPlatformDataTool,
  PLATFORM_QUERY_PROCEDURES,
  platformCatalog,
  platformQueryProcedures,
} from "./query-platform-tool";

const PLATFORM_CATALOG = platformCatalog({ workflows: true });

beforeEach(() => {
  vi.stubEnv("VIPER_FEATURES", "all");
  resetFeaturesForTest();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** Every catalog bullet starts `- <router>.<procedure> — …`. */
const CATALOG_LINE = /^- ([a-zA-Z]+\.[a-zA-Z]+) —/gm;

function documentedProcedures(catalog = PLATFORM_CATALOG): string[] {
  return [...catalog.matchAll(CATALOG_LINE)].map((m) => m[1]);
}

/**
 * How each router prefix is named in prose. The tool description and both agent
 * `<tools>` blocks summarise the same domains in words, so a new prefix here is
 * a reminder that those sentences need updating too.
 */
const DOMAIN_PHRASES: Record<string, string> = {
  assets: "assets",
  vulnerabilities: "vulnerabilities",
  remediations: "remediations",
  deviceTypes: "device type counts",
  manufacturers: "manufacturers",
  products: "products",
  versions: "versions",
  workflows: "clinical workflows",
  notifications: "notifications",
  tracking: "work orders",
};

function allowlistedPrefixes(): string[] {
  return [...new Set(PLATFORM_QUERY_PROCEDURES.map((p) => p.split(".")[0]))];
}

describe("PLATFORM_CATALOG stays in sync with PLATFORM_QUERY_PROCEDURES", () => {
  // The allowlist is what the model *can* call; the catalog is what it is *told*
  // it can call. They are maintained by hand in the same file, so they drift
  // silently: an undocumented procedure is unreachable in practice, and a
  // documented one that isn't allowlisted makes the model retry a call that
  // can never succeed.
  // Array equality covers all three ways these drift: an allowlisted procedure
  // with no catalog entry, a catalog entry for something not allowlisted, and a
  // duplicate bullet. It also pins the catalog to the enum's order.
  it("documents exactly the allowlisted procedures, in order", () => {
    expect(documentedProcedures()).toEqual([...PLATFORM_QUERY_PROCEDURES]);
  });

  // The description opens with a prose list of domains before it pastes the
  // catalog. An agent that trusts a stale summary refuses a request the tool
  // would have served. Assert against the preamble only — testing the whole
  // string passes via the pasted catalog.
  it("names every allowlisted domain in the tool description preamble", () => {
    const description =
      makeQueryPlatformDataTool("test-user").description ?? "";
    const preamble = description.split(PLATFORM_CATALOG)[0];

    const missing = allowlistedPrefixes().filter((prefix) => {
      const phrase = DOMAIN_PHRASES[prefix];
      // An unmapped prefix is a new domain. Fail, so DOMAIN_PHRASES and the
      // prose summaries get updated together.
      return phrase === undefined || !preamble.includes(phrase);
    });

    expect(missing).toEqual([]);
  });

  it("says the inbox holds only notifications for owned devices, plus ones the user has read", () => {
    const flat = PLATFORM_CATALOG.replace(/\s/g, " ");
    expect(flat).toContain(
      "for devices the hospital owns (matched on manufacturer and product, not version), plus any this user has already read",
    );
    expect(flat).toContain(
      '"no notification found" does not mean no such advisory exists',
    );
  });

  // A matching id sent as an asset id finds nothing, so the model reports "no
  // assets affected" against a real count. The catalog is the only thing
  // standing between the agent and that answer today.
  //
  // Anchored on the two emphasised phrases, which appear once each and only in
  // that paragraph. Bare identifiers do not work: `assets.getMany` appears in
  // ordinary procedure bullets too, so asserting it passes even with the
  // warning deleted. Rewording this guidance will fail here, which is the intent.
  it("keeps the warning that matching ids are not asset ids", () => {
    expect(PLATFORM_CATALOG).toContain("matching RULES");
    expect(PLATFORM_CATALOG).toContain("NOT asset ids");
  });

  // A typo in a dot-path, or a procedure later renamed in its router, is
  // invisible until an agent calls it and gets back "Unknown procedure".
  // Resolve each path the same way the tool does, so drift fails here instead.
  it("resolves every allowlisted procedure on the tRPC caller", () => {
    const caller = createAgentCaller("test-user") as unknown as Record<
      string,
      unknown
    >;

    const unresolved = PLATFORM_QUERY_PROCEDURES.filter((procedure) => {
      const resolved = procedure
        .split(".")
        .reduce<unknown>(
          (obj, key) => (obj as Record<string, unknown> | undefined)?.[key],
          caller,
        );
      return typeof resolved !== "function";
    });

    expect(unresolved).toEqual([]);
  });
});

describe("capPageSize", () => {
  // notifications.getMany fans out one deviceGroup.findMany per matching per
  // row. At pageSize 100 with ~18 matchings an advisory that is ~1800
  // concurrent queries against a pool of ~17, which throws P2024 and starves
  // the UI. The catalog says the same thing, but prose does not bind a model.
  it("clamps an over-large page and keeps the rest of the input intact", () => {
    expect(
      capPageSize("notifications.getMany", {
        pageSize: 50,
        search: "siemens",
        priority: ["Critical"],
      }),
    ).toEqual({ pageSize: 10, search: "siemens", priority: ["Critical"] });
  });

  it("leaves a request at or under the cap alone", () => {
    const input = { pageSize: 10, page: 3 };

    expect(capPageSize("notifications.getMany", input)).toBe(input);
  });

  it("leaves uncapped procedures alone", () => {
    const input = { pageSize: 100 };

    expect(capPageSize("assets.getMany", input)).toBe(input);
  });

  it("passes through input with no pageSize, and undefined", () => {
    const input = { search: "pump" };

    expect(capPageSize("notifications.getMany", input)).toBe(input);
    expect(capPageSize("notifications.getMany", undefined)).toBeUndefined();
  });
});

describe("the tool applies the cap, not just the helper", () => {
  afterEach(() => {
    vi.doUnmock("@/trpc/agent-caller");
    vi.resetModules();
  });

  // Testing capPageSize alone leaves the wiring untested: deleting the call in
  // makeQueryPlatformDataTool keeps every other test green. Mock the caller and
  // assert what tRPC actually receives.
  it("clamps the input that reaches tRPC", async () => {
    vi.resetModules();
    const getMany = vi.fn().mockResolvedValue({ items: [], totalCount: 0 });
    vi.doMock("@/trpc/agent-caller", () => ({
      createAgentCaller: () => ({ notifications: { getMany } }),
    }));

    const { makeQueryPlatformDataTool } = await import("./query-platform-tool");
    await makeQueryPlatformDataTool("user_1").invoke({
      procedure: "notifications.getMany",
      input: { pageSize: 100, search: "siemens" },
    });

    expect(getMany).toHaveBeenCalledWith({ pageSize: 10, search: "siemens" });
  });

  it("hands each lookup's output to the report tools", async () => {
    vi.resetModules();
    const getMany = vi
      .fn()
      .mockResolvedValue({ items: [{ id: "n1", asset: { id: "a1" } }] });
    vi.doMock("@/trpc/agent-caller", () => ({
      createAgentCaller: () => ({ notifications: { getMany } }),
    }));

    const { makeQueryPlatformDataTool } = await import("./query-platform-tool");
    const retrieval: Promise<string>[] = [];
    const output = await makeQueryPlatformDataTool("user_1", retrieval).invoke({
      procedure: "notifications.getMany",
    });

    expect(retrieval).toHaveLength(1);
    expect(await retrieval[0]).toBe(output);
  });
});

describe("addNavigationLinks — notifications", () => {
  // hospitalImpact is the discriminator: it exists only on Notification.
  const notification = () => ({
    id: "notif_1",
    title: "Vendor advisory",
    hospitalImpact: { byline: "Two ICU pumps affected" },
  });

  it("points a notification at its detail call", () => {
    const result = addNavigationLinks(notification()) as {
      _links: { detail: { procedure: string; input: { id: string } } };
    };

    expect(result._links.detail).toEqual({
      procedure: "notifications.getOne",
      input: { id: "notif_1" },
    });
  });

  it("links notifications nested in a paginated list", () => {
    const page = { items: [notification()], meta: { page: 1 } };

    const result = addNavigationLinks(page) as {
      items: { _links: { detail: { input: { id: string } } } }[];
    };

    expect(result.items[0]._links.detail.input.id).toBe("notif_1");
  });

  it("does not point the detail result back at the call that produced it", () => {
    // A "detail" link on the getOne result returns what the model already holds.
    const result = addNavigationLinks(notification(), {
      procedure: "notifications.getOne",
      input: { id: "notif_1" },
    }) as { _links: Record<string, unknown> };

    expect(result._links).toEqual({
      workOrders: {
        procedure: "tracking.getManyForLlm",
        input: { notificationId: "notif_1" },
      },
    });
  });

  it("keeps a detail link that points at a different record", () => {
    const result = addNavigationLinks(notification(), {
      procedure: "notifications.getOne",
      input: { id: "notif_2" },
    }) as { _links: Record<string, unknown> };

    expect(Object.keys(result._links).sort()).toEqual(["detail", "workOrders"]);
  });

  it("leaves objects without hospitalImpact alone", () => {
    const remediation = { id: "rem_1", description: "Apply firmware M.02.07" };

    const result = addNavigationLinks(remediation) as {
      _links?: unknown;
    };

    expect(result._links).toBeUndefined();
  });

  it("does not clobber links added by another transform", () => {
    // An asset carries _links.workflows; a notification-shaped object should
    // only ever add to that map, never replace it.
    const hybrid = {
      id: "a_1",
      utilization: { "0": 10 },
      hospitalImpact: {},
    };

    const result = addNavigationLinks(hybrid) as {
      _links: Record<string, unknown>;
    };

    expect(Object.keys(result._links).sort()).toEqual([
      "detail",
      "vulnerabilities",
      "workOrders",
      "workflows",
    ]);
  });
});

describe("addNavigationLinks — source payload stripping", () => {
  // A source record's `raw` is the whole inbound email, tens of KB per row.
  // The notification's own title and summary carry what the model reads, and on
  // the detail call the source keeps its markdown.
  const source = () => ({
    id: "src_1",
    channel: "Email",
    raw: { from: "vendor@example.com", html: "<html>…40KB…</html>" },
    markdown: "Vendor advisory body",
    receivedAt: "2026-08-13T00:00:00.000Z",
  });

  it("drops raw but keeps the fields the model reads", () => {
    const result = addNavigationLinks(source()) as Record<string, unknown>;

    expect(result).not.toHaveProperty("raw");
    expect(result.markdown).toBe("Vendor advisory body");
    expect(result.channel).toBe("Email");
    expect(result.id).toBe("src_1");
  });

  it("strips raw from sources nested under a notification", () => {
    const notification = {
      id: "notif_1",
      hospitalImpact: {},
      sources: [source(), source()],
    };

    const result = addNavigationLinks(notification) as {
      sources: Record<string, unknown>[];
    };

    for (const s of result.sources) {
      expect(s).not.toHaveProperty("raw");
    }
  });

  it("strips raw from work order ticket sources too", () => {
    // WorkOrderTicket.sources holds the same shape under a
    // different parent, which is why this keys off the source, not the parent.
    const ticket = { id: "wot_1", summary: "Patch pumps", sources: [source()] };

    const result = addNavigationLinks(ticket) as {
      sources: Record<string, unknown>[];
    };

    expect(result.sources[0]).not.toHaveProperty("raw");
  });

  it("leaves a `raw` field alone when the object is not a source", () => {
    const notASource = { id: "x_1", raw: "keep me" };

    const result = addNavigationLinks(notASource) as { raw?: string };

    expect(result.raw).toBe("keep me");
  });
});

describe("addNavigationLinks — canonical record trimming", () => {
  // The same record repeats once per row that references it, so a vendor
  // advisory with 18 matchings sends the identical manufacturer 18 times. The
  // transform is shape-blind, so one fixture carrying every noise key covers
  // Manufacturer, Product, Version, and Vendor. `versScheme` lives on Version.
  const manufacturer = () => ({
    id: "mfr_1",
    canonicalName: "siemens healthineers",
    canonicalDisplayName: "Siemens Healthineers",
    nameMappings: [],
    versScheme: null,
    createdAt: "2026-08-13T14:23:04.179Z",
    updatedAt: "2026-08-13T14:23:04.179Z",
  });

  it("drops every noise key and keeps the id and both names", () => {
    const result = addNavigationLinks(manufacturer()) as Record<
      string,
      unknown
    >;

    for (const key of [
      "nameMappings",
      "versScheme",
      "createdAt",
      "updatedAt",
    ]) {
      expect(result).not.toHaveProperty(key);
    }
    // The catalog tells the model to find assets by these names.
    expect(result.id).toBe("mfr_1");
    expect(result.canonicalName).toBe("siemens healthineers");
    expect(result.canonicalDisplayName).toBe("Siemens Healthineers");
  });

  it("trims records nested inside a notification's matchings", () => {
    const notification = {
      id: "notif_1",
      hospitalImpact: {},
      deviceGroupsMatchings: [
        { deviceGroupMatching: { manufacturer: manufacturer() } },
        { deviceGroupMatching: { manufacturer: manufacturer() } },
      ],
    };

    const result = addNavigationLinks(notification) as {
      deviceGroupsMatchings: {
        deviceGroupMatching: { manufacturer: Record<string, unknown> };
      }[];
    };

    for (const m of result.deviceGroupsMatchings) {
      expect(m.deviceGroupMatching.manufacturer).not.toHaveProperty(
        "nameMappings",
      );
      expect(m.deviceGroupMatching.manufacturer.canonicalDisplayName).toBe(
        "Siemens Healthineers",
      );
    }
  });

  it("turns a manufacturer's REST URLs into a products link", () => {
    const result = addNavigationLinks({
      ...manufacturer(),
      url: "http://localhost:3000/api/v1/manufacturers/mfr_1",
      productsUrl: "http://localhost:3000/api/v1/manufacturers/mfr_1/products",
    }) as Record<string, unknown>;

    expect(result).not.toHaveProperty("url");
    expect(result).not.toHaveProperty("productsUrl");
    expect(result._links).toEqual({
      products: {
        procedure: "products.getManyByManufacturer",
        input: { id: "mfr_1" },
      },
    });
  });

  it("turns a product's REST URLs into a versions link", () => {
    const result = addNavigationLinks({
      id: "prod_1",
      canonicalName: "sigma spectrum",
      canonicalDisplayName: "Sigma Spectrum",
      url: "http://localhost:3000/api/v1/products/prod_1",
      versionsUrl: "http://localhost:3000/api/v1/products/prod_1/versions",
    }) as Record<string, unknown>;

    expect(result).not.toHaveProperty("versionsUrl");
    expect(result._links).toEqual({
      versions: {
        procedure: "versions.getManyByProduct",
        input: { id: "prod_1" },
      },
    });
  });

  it("turns a version's REST URLs into assets and vulnerabilities links", () => {
    const result = addNavigationLinks({
      id: "ver_1",
      canonicalName: "8.0",
      canonicalDisplayName: "8.0",
      url: "u",
      vulnerabilitiesUrl: "u",
      assetsUrl: "u",
      deviceArtifactsUrl: "u",
    }) as Record<string, unknown>;

    expect(result).toEqual({
      id: "ver_1",
      canonicalName: "8.0",
      canonicalDisplayName: "8.0",
      _links: {
        assets: {
          procedure: "assets.getManyByVersion",
          input: { id: "ver_1" },
        },
        vulnerabilities: {
          procedure: "vulnerabilities.getManyByVersion",
          input: { id: "ver_1" },
        },
      },
    });
  });

  it("leaves an object that is not a canonical record alone", () => {
    // An asset also has createdAt, but it is not a lookup record.
    const asset = { id: "a_1", hostname: "icu-01", createdAt: "2026-01-01" };

    const result = addNavigationLinks(asset) as Record<string, unknown>;

    expect(result.createdAt).toBe("2026-01-01");
  });
});

describe("addNavigationLinks — existing behaviour is preserved", () => {
  it("still linkifies assets", () => {
    const asset = {
      id: "a_1",
      hostname: "icu-01",
      utilization: { "0": 10 },
      vulnerabilitiesUrl:
        "http://localhost:3000/api/v1/assets/a_1/vulnerabilities",
    };

    const result = addNavigationLinks(asset) as {
      utilization?: unknown;
      vulnerabilitiesUrl?: unknown;
      _links: Record<string, { procedure: string }>;
    };

    expect(result.utilization).toBeUndefined();
    expect(result.vulnerabilitiesUrl).toBeUndefined();
    expect(result._links.workflows.procedure).toBe("workflows.getManyByAsset");
    expect(result._links.vulnerabilities).toEqual({
      procedure: "vulnerabilities.getManyByAsset",
      input: { id: "a_1" },
    });
    expect(result._links).not.toHaveProperty("utilization");
    expect(result._links.workOrders).toEqual({
      procedure: "tracking.getManyForLlm",
      input: { assetId: "a_1" },
    });
  });
});

describe("addNavigationLinks — Asset.utilization", () => {
  it("drops the column from an asset nested in another record, with or without an id", () => {
    const result = addNavigationLinks({
      items: [
        { asset: { id: "a_1", utilization: [{ "9": 80 }] } },
        { asset: { hostname: "icu-01", utilization: [{ "9": 80 }] } },
      ],
    });

    expect(JSON.stringify(result)).not.toContain("utilization");
  });
});

describe("addNavigationLinks — work orders", () => {
  const vulnerability = () => ({
    id: "v_1",
    displayId: "CVE-2017-0144",
    records: [],
  });

  const workOrderRow = () => ({
    id: "wo_1",
    summary: "Patch EternalBlue on the imaging network",
    status: "IN_PROGRESS",
    category: "PATCH",
    vulnerabilities: [{ id: "v_1", displayId: "CVE-2017-0144" }],
  });

  it("points a full vulnerability record at its work orders", () => {
    const result = addNavigationLinks(vulnerability()) as {
      _links: { workOrders: unknown };
    };

    expect(result._links.workOrders).toEqual({
      procedure: "tracking.getManyForLlm",
      input: { vulnerabilityId: "v_1" },
    });
  });

  it("leaves the { id, displayId } stubs nested in a work order alone", () => {
    const result = addNavigationLinks(workOrderRow()) as {
      vulnerabilities: { _links?: unknown }[];
    };

    expect(result.vulnerabilities[0]._links).toBeUndefined();
  });

  it("points a work-order list row at its detail call", () => {
    const page = { items: [workOrderRow()], meta: { page: 1 } };

    const result = addNavigationLinks(page) as {
      items: { _links: { detail: unknown } }[];
    };

    expect(result.items[0]._links.detail).toEqual({
      procedure: "tracking.getOneForLlm",
      input: { id: "wo_1" },
    });
  });

  it("drops the whole _links map when its only link is the current call", () => {
    const result = addNavigationLinks(workOrderRow(), {
      procedure: "tracking.getOneForLlm",
      input: { id: "wo_1" },
    }) as { _links?: unknown };

    expect(result._links).toBeUndefined();
  });
});

describe("PLATFORM_CATALOG teaches ranking", () => {
  it("names every asset sort key that needs effective issues", () => {
    for (const key of AFFECTED_ISSUE_SORT_KEYS) {
      expect(PLATFORM_CATALOG).toContain(key);
    }
    expect(PLATFORM_CATALOG).toContain("affectedIssueCounts");
  });

  it("names the date filter fields", () => {
    expect(PLATFORM_CATALOG).toContain("lastUpdatedStartTime");
    expect(PLATFORM_CATALOG).toContain("lastUpdatedEndTime");
  });

  // API clients read the sort fields from the OpenAPI spec, not from the
  // catalog.
  it.each([
    ["/assets", ASSET_SORT_DESCRIPTION],
    ["/vulnerabilities", VULNERABILITY_SORT_DESCRIPTION],
    ["/assets/{id}/vulnerabilities", VULNERABILITY_SORT_DESCRIPTION],
    ["/versions/{id}/vulnerabilities", VULNERABILITY_SORT_DESCRIPTION],
  ])(
    "documents the sort fields of GET %s in the OpenAPI spec",
    (path, text) => {
      const document = generateOpenApiDocument(appRouter, {
        title: "test",
        version: "1.0.0",
        baseUrl: "http://localhost/api/v1",
      });
      const sort = document.paths?.[path]?.get?.parameters?.find(
        (parameter) => "name" in parameter && parameter.name === "sort",
      );
      const schema = sort && "schema" in sort ? sort.schema : undefined;
      expect(
        schema && "description" in schema ? schema.description : undefined,
      ).toBe(text);
    },
  );

  // Postgres sorts the Severity and Priority enums in declaration order,
  // Critical first, which is the reverse of what a model guesses.
  it("says which direction puts Critical first", () => {
    expect(PLATFORM_CATALOG).toContain('"severity" puts Critical first');
    expect(PLATFORM_CATALOG).toContain('"priority" puts Critical first');
  });

  it("names exactly the procedures that cap pageSize, with their caps", () => {
    const capped = PLATFORM_QUERY_PROCEDURES.flatMap((procedure) => {
      const pageSize = capPageSize(procedure, { pageSize: 10_000 })?.pageSize;
      const name = procedure.replace(".", "\\.");
      return pageSize === 10_000 ? [] : [`${name} \\(at\\s+${pageSize}\\)`];
    });
    expect(capped).toHaveLength(2);
    expect(PLATFORM_CATALOG).toMatch(
      new RegExp(`Only ${capped.join(" and ")} cap pageSize`),
    );
  });

  it("answers a ranking from page 1 and widens pageSize for a tie", () => {
    expect(PLATFORM_CATALOG).toContain(
      "Page 1 of a sorted query is the answer",
    );
    expect(PLATFORM_CATALOG).toMatch(
      /larger pageSize: one call returns them, where reading the next pages takes\s+several/,
    );
  });

  it("pages on with the same sort past the largest pageSize", () => {
    expect(PLATFORM_CATALOG).toMatch(
      /runs past the largest pageSize a procedure allows, read the next pages\s+with the same sort/,
    );
  });

  // A system prompt gives only a date, so a rolling cutoff such as "the last
  // 24 hours" cannot be computed from it.
  it("tells a model with only a date to use whole UTC days", () => {
    expect(PLATFORM_CATALOG).toMatch(
      /If you have only a date, use whole UTC days/,
    );
  });
});

describe("workflows flag", () => {
  const ON = { workflows: true };
  const OFF = { workflows: false };
  const WORKFLOW_PROCEDURES = [
    "assets.getManyByWorkflow",
    "workflows.getManyByAsset",
    "workflows.getManyForLlm",
  ];

  afterEach(() => {
    vi.doUnmock("@/trpc/agent-caller");
    vi.resetModules();
  });

  it("with workflows on, the agent may call every procedure", () => {
    expect(platformQueryProcedures(ON)).toEqual([...PLATFORM_QUERY_PROCEDURES]);
  });

  it("with workflows off, leaves out exactly the three workflow procedures, in the same order", () => {
    const expected = PLATFORM_QUERY_PROCEDURES.filter(
      (procedure) => !WORKFLOW_PROCEDURES.includes(procedure),
    );
    expect(platformQueryProcedures(OFF)).toEqual(expected);
  });

  it("with workflows off, the catalog documents exactly the procedures the agent may call", () => {
    expect(documentedProcedures(platformCatalog(OFF))).toEqual(
      platformQueryProcedures(OFF),
    );
  });

  it("with workflows off, neither the catalog nor the tool description mentions workflows", () => {
    expect(platformCatalog(OFF).toLowerCase()).not.toContain("workflow");
    const description =
      makeQueryPlatformDataTool("test-user", undefined, OFF).description ?? "";
    expect(description.toLowerCase()).not.toContain("workflow");
  });

  it("with workflows off, refuses a workflow procedure before it reaches tRPC", async () => {
    vi.resetModules();
    const getManyForLlm = vi.fn();
    vi.doMock("@/trpc/agent-caller", () => ({
      createAgentCaller: () => ({ workflows: { getManyForLlm } }),
    }));

    const { makeQueryPlatformDataTool } = await import("./query-platform-tool");
    await expect(
      makeQueryPlatformDataTool("user_1", undefined, OFF).invoke({
        procedure: "workflows.getManyForLlm",
      }),
    ).rejects.toThrow();
    expect(getManyForLlm).not.toHaveBeenCalled();
  });
  it("with workflows off, the tool's own results carry no workflows link", async () => {
    vi.resetModules();
    const getOne = vi.fn().mockResolvedValue({ id: "a_1", utilization: null });
    vi.doMock("@/trpc/agent-caller", () => ({
      createAgentCaller: () => ({ assets: { getOne } }),
    }));

    const { makeQueryPlatformDataTool } = await import("./query-platform-tool");
    const output = await makeQueryPlatformDataTool(
      "user_1",
      undefined,
      OFF,
    ).invoke({
      procedure: "assets.getOne",
      input: { id: "a_1" },
    });
    expect(JSON.parse(output)._links).not.toHaveProperty("workflows");
  });
});
