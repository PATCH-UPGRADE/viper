import { describe, expect, it } from "vitest";
import { assetEntity } from "@/lib/provenance/asset";
import type { HistoryItem, ObservationItem } from "@/lib/provenance/read";
import {
  type AssetGolden,
  type AssetProvenance,
  type AssetSourceMapping,
  assetActivity,
  assetSources,
  displayAssetValue,
  fieldSetters,
  fieldsBySource,
  rowDiffers,
  sameAssetValue,
  sourceDescription,
  sourceSays,
  sourceStatusText,
  TRACKED_ASSET_FIELDS,
  writerLabel,
} from "../provenance";

const day = (n: number) => new Date(Date.UTC(2026, 10, n));

const ada = { id: "u1", name: "Ada Lovelace", image: null };
const ct = { id: "p1", label: "SOMATOM go.Up" };
const ctRenamed = { id: "p1", label: "SOMATOM go.Up (2025)" };
const mri = { id: "p2", label: "MAGNETOM" };

let nextId = 0;
const observation = (
  overrides: Partial<ObservationItem> & Pick<ObservationItem, "kind">,
): ObservationItem => ({
  id: `o${++nextId}`,
  source: "INTEGRATION",
  integrationId: "fleet",
  integrationName: "Fleet",
  observedAt: day(1),
  fields: {},
  actor: null,
  integration: { name: "teamplay Fleet", platform: "FLEET" },
  ...overrides,
});

const fleet = (
  kind: ObservationItem["kind"],
  at: number,
  fields: ObservationItem["fields"],
) => observation({ kind, observedAt: day(at), fields });

const manual = (at: number, fields: ObservationItem["fields"]) =>
  observation({
    kind: "PATCH",
    source: "MANUAL",
    integrationId: null,
    integrationName: null,
    integration: null,
    actor: ada,
    observedAt: day(at),
    fields,
  });

/** The history item an observation wrote, with its changes. */
const wrote = (
  o: ObservationItem,
  changes: [field: string, newValue: unknown, oldValue?: unknown][],
  reason: string | null = null,
): HistoryItem => ({
  id: o.id,
  kind: o.kind,
  source: o.source,
  integrationName: o.integrationName,
  observedAt: o.observedAt,
  actor: o.actor,
  reason,
  changes: changes.map(([field, newValue, oldValue = null]) => ({
    field,
    newValue: newValue as never,
    oldValue: oldValue as never,
    changedAt: o.observedAt,
  })),
});

const golden = (overrides: Partial<AssetGolden> = {}): AssetGolden => ({
  manufacturer: null,
  product: { id: "p1", canonicalDisplayName: "SOMATOM go.Up" },
  version: null,
  versionStatus: "UNKNOWN",
  serialNumber: "SN-1",
  location: { building: "Imaging", room: "CT 3" },
  hostname: null,
  ip: "10.0.0.2",
  macAddress: null,
  ...overrides,
});

const fleetMapping: AssetSourceMapping = {
  externalId: "tp-1",
  webUrl: "https://fleet.example/tp-1",
  upstreamApi: null,
  lastSynced: day(20),
  integration: { id: "fleet", name: "teamplay Fleet", platform: "FLEET" },
};

describe("TRACKED_ASSET_FIELDS", () => {
  // The drawer can't import the server-only entity map, so it lists the
  // fields again. A field marked tracked there must show up here.
  it("lists every tracked field of the asset entity", () => {
    const tracked = Object.entries(assetEntity.fields)
      .filter(([, mark]) => mark === "tracked")
      .map(([field]) => field);
    expect(TRACKED_ASSET_FIELDS.map(({ field }) => field).sort()).toEqual(
      tracked.sort(),
    );
  });
});

describe("sameAssetValue", () => {
  it("compares a foreign key by its id only, so a rename changes nothing", () => {
    expect(sameAssetValue("productId", ct, ctRenamed)).toBe(true);
    expect(sameAssetValue("productId", ct, mri)).toBe(false);
    expect(sameAssetValue("productId", null, undefined)).toBe(true);
  });

  it("treats an empty string as null, and ignores key order in JSON", () => {
    expect(sameAssetValue("hostname", "", null)).toBe(true);
    expect(
      sameAssetValue(
        "location",
        { room: "CT 3", building: "Imaging" },
        { building: "Imaging", room: "CT 3" },
      ),
    ).toBe(true);
  });
});

describe("displayAssetValue", () => {
  it("shows labels, locations and version statuses, and null when empty", () => {
    expect(displayAssetValue("productId", ct)).toBe("SOMATOM go.Up");
    expect(
      displayAssetValue("location", { building: "Imaging", floor: "1" }),
    ).toBe("Imaging / Floor 1");
    expect(displayAssetValue("versionStatus", "NOT_APPLICABLE")).toBe(
      "Not applicable",
    );
    expect(displayAssetValue("ip", "")).toBeNull();
    expect(displayAssetValue("ip", null)).toBeNull();
  });
});

describe("sourceSays", () => {
  it("is the newest snapshot with newer patches on top, and finds when each value was first reported", () => {
    const mine = [
      fleet("CREATE", 1, { ip: "10.0.0.1", serialNumber: "SN-1" }),
      fleet("SNAPSHOT", 5, { ip: "10.0.0.2", serialNumber: "SN-1" }),
      fleet("PATCH", 8, { hostname: "ct-3" }),
    ];

    const said = sourceSays(mine);

    expect(Object.keys(said).sort()).toEqual([
      "hostname",
      "ip",
      "serialNumber",
    ]);
    expect(said.ip).toMatchObject({ value: "10.0.0.2", since: day(5) });
    expect(said.serialNumber).toMatchObject({ value: "SN-1", since: day(1) });
    expect(said.hostname.observation.id).toBe(mine[2].id);
  });

  it("forgets what a source said before its TOMBSTONE", () => {
    const mine = [
      fleet("CREATE", 1, { ip: "10.0.0.1" }),
      fleet("TOMBSTONE", 2, {}),
    ];
    expect(sourceSays(mine)).toEqual({});
  });

  it("keeps a person's edits since, field by field", () => {
    const mine = [
      manual(3, { serialNumber: "SN-9" }),
      manual(4, { location: { room: "CT 3" } }),
    ];
    expect(Object.keys(sourceSays(mine)).sort()).toEqual([
      "location",
      "serialNumber",
    ]);
  });
});

describe("assetSources", () => {
  it("lists integrations first, then people; adds mapped integrations; marks removed ones", () => {
    const observations = [
      fleet("CREATE", 1, { ip: "10.0.0.1" }),
      observation({
        kind: "SNAPSHOT",
        integrationId: null,
        integrationName: "Old CSV",
        integration: null,
        observedAt: day(2),
        fields: { serialNumber: "SN-0" },
      }),
      manual(3, { serialNumber: "SN-1" }),
    ];
    const servicenow: AssetSourceMapping = {
      externalId: "sn-1",
      webUrl: null,
      upstreamApi: "https://sn.example/api/sn-1",
      lastSynced: day(10),
      integration: { id: "sn", name: "ServiceNow", platform: "SERVICENOW" },
    };

    const sources = assetSources(observations, [fleetMapping, servicenow]);

    expect(
      sources.map(({ key, label, removed, lastSynced }) => ({
        key,
        label,
        removed,
        lastSynced,
      })),
    ).toEqual([
      {
        key: "INTEGRATION:fleet",
        label: "teamplay Fleet",
        removed: false,
        lastSynced: day(20),
      },
      {
        key: "INTEGRATION:sn",
        label: "ServiceNow",
        removed: false,
        lastSynced: day(10),
      },
      {
        key: "INTEGRATION:Old CSV",
        label: "Old CSV",
        removed: true,
        lastSynced: null,
      },
      {
        key: "MANUAL:u1",
        label: "Ada Lovelace",
        removed: false,
        lastSynced: null,
      },
    ]);
    expect(sources[0].links).toEqual([
      { label: "Web", href: "https://fleet.example/tp-1" },
    ]);
    expect(sources[1].says).toEqual({});
  });
});

describe("assetSources with spreadsheet uploads", () => {
  const upload = (
    id: string,
    name: string,
    at: number,
    fields: ObservationItem["fields"],
  ) =>
    observation({
      kind: at === 1 ? "CREATE" : "SNAPSHOT",
      integrationId: id,
      integrationName: name,
      integration: { name, platform: "CSV_UPLOAD" },
      observedAt: day(at),
      fields,
    });
  const csvMapping = (id: string, name: string, at: number) => ({
    externalId: `${id}-row`,
    webUrl: null,
    upstreamApi: null,
    lastSynced: day(at),
    integration: { id, name, platform: "CSV_UPLOAD" as const },
  });

  it("merges every upload into one source, as the dashboard does", () => {
    const views = assetSources(
      [
        upload("nov", "Nov inventory", 1, {
          serialNumber: "SN-1",
          location: { room: "CT 3" },
        }),
        upload("dec", "Dec inventory", 5, { serialNumber: "SN-2" }),
      ],
      [
        csvMapping("nov", "Nov inventory", 1),
        csvMapping("dec", "Dec inventory", 5),
      ],
    );

    expect(views).toHaveLength(1);
    const [csv] = views;
    expect(csv).toMatchObject({
      key: "INTEGRATION:CSV_UPLOAD",
      label: "Spreadsheet Upload",
      lastSynced: day(5),
    });
    // The newer file states the serial number, and leaves the older file's
    // location standing.
    expect(csv.says.serialNumber.value).toBe("SN-2");
    expect(csv.says.serialNumber.observation.integrationName).toBe(
      "Dec inventory",
    );
    expect(csv.says.location.value).toEqual({ room: "CT 3" });
  });
});

describe("sourceDescription", () => {
  it("gives each person and each API key a source of their own", () => {
    const grace = { id: "u2", name: "Grace Hopper", image: null };
    const blueflow = { id: "k1", name: "Blueflow Service", image: null };
    const views = assetSources(
      [
        manual(1, { serialNumber: "SN-1" }),
        { ...manual(2, { serialNumber: "SN-2" }), actor: grace },
        {
          ...manual(3, { ip: "10.0.0.3" }),
          source: "API_CLIENT",
          actor: blueflow,
        },
        { ...manual(4, { serialNumber: "SN-4" }), actor: null },
      ],
      [],
    );

    expect(views.map(({ key, label }) => [key, label])).toEqual([
      ["MANUAL:deleted", "Deleted user"],
      ["MANUAL:u2", "Grace Hopper"],
      ["MANUAL:u1", "Ada Lovelace"],
      ["API_CLIENT:k1", "Blueflow Service"],
    ]);
    expect(views.map(sourceDescription)).toEqual([
      "User: Deleted user",
      "User: Grace Hopper",
      "User: Ada Lovelace",
      "API key: Blueflow Service",
    ]);
  });

  it("names an integration, and says VIPER for its own writes", () => {
    const [fleetView, automationView] = assetSources(
      [
        fleet("CREATE", 1, { ip: "10.0.0.1" }),
        observation({
          kind: "PATCH",
          source: "AUTOMATION",
          integrationId: null,
          integrationName: null,
          integration: null,
          observedAt: day(2),
          fields: { ip: "10.0.0.2" },
        }),
      ],
      [],
    );

    expect(sourceDescription(fleetView)).toBe("Integration: teamplay Fleet");
    expect(sourceDescription({ ...fleetView, removed: true })).toBe(
      "Integration: teamplay Fleet (removed)",
    );
    expect(sourceDescription(automationView)).toBe("Automation: VIPER");
  });
});

describe("sourceStatusText", () => {
  const ago = (date: Date) => `day ${date.getUTCDate()}`;
  const [fleetView, removed, person] = assetSources(
    [
      fleet("CREATE", 1, {}),
      observation({
        kind: "SNAPSHOT",
        integrationId: null,
        integrationName: "Gone",
        integration: null,
        observedAt: day(2),
      }),
      manual(3, { ip: "1" }),
    ],
    [fleetMapping],
  );

  it("says when a source last synced or wrote", () => {
    expect(sourceStatusText(fleetView, ago)).toBe("Last synced day 20");
    expect(sourceStatusText(removed, ago)).toBe(
      "Integration removed · last wrote day 2",
    );
    expect(sourceStatusText(person, ago)).toBe("Last wrote day 3");
  });
});

describe("fieldSetters and writerLabel", () => {
  it("finds the newest change of each field, and names its writer", () => {
    const create = fleet("CREATE", 1, { ip: "10.0.0.1" });
    const edit = manual(3, { ip: "10.0.0.2" });
    const setters = fieldSetters([
      wrote(create, [["ip", "10.0.0.1"]]),
      wrote(edit, [["ip", "10.0.0.2", "10.0.0.1"]]),
    ]);

    expect(setters.ip.item.id).toBe(edit.id);
    expect(writerLabel(setters.ip.item)).toBe("User · Ada Lovelace");
    expect(writerLabel({ ...setters.ip.item, actor: null })).toBe(
      "User · Deleted user",
    );
    expect(
      writerLabel({
        source: "INTEGRATION",
        integrationName: "Fleet",
        actor: null,
      }),
    ).toBe("Fleet");
  });
});

describe("fieldsBySource", () => {
  const create = fleet("CREATE", 1, {
    productId: ctRenamed,
    ip: "10.0.0.1",
    serialNumber: "SN-1",
  });
  const csv = observation({
    kind: "SNAPSHOT",
    integrationId: "csv",
    integrationName: "Spreadsheet Upload",
    integration: { name: "inventory.csv", platform: "CSV_UPLOAD" },
    observedAt: day(2),
    fields: { productId: mri, serialNumber: "SN-1" },
  });
  const edit = manual(3, { ip: "10.0.0.2" });
  const provenance: AssetProvenance = {
    observations: [create, csv, edit],
    history: [
      wrote(create, [
        ["productId", ct],
        ["ip", "10.0.0.1"],
        ["serialNumber", "SN-1"],
      ]),
      wrote(edit, [["ip", "10.0.0.2", "10.0.0.1"]]),
    ],
    productDeviceTypes: { p1: "CT Scanner", p2: "MRI Scanner" },
  };
  const sources = assetSources(provenance.observations, [fleetMapping]);
  const rows = fieldsBySource({
    asset: golden(),
    deviceType: "CT Scanner",
    sources,
    setters: fieldSetters(provenance.history),
    provenance,
  });
  const row = (field: string) => {
    const found = rows.find((r) => r.field === field);
    if (!found) throw new Error(`no row ${field}`);
    return found;
  };

  it("has a row per tracked field, with the device type after the product", () => {
    expect(rows.map((r) => r.field)).toEqual([
      "manufacturerId",
      "productId",
      "deviceType",
      "versionId",
      "versionStatus",
      "serialNumber",
      "location",
      "hostname",
      "ip",
      "macAddress",
    ]);
  });

  it("marks the value that differs, and the source that set the current one", () => {
    const ip = row("ip");
    expect(ip.currentText).toBe("10.0.0.2");
    expect(ip.setter?.item.id).toBe(edit.id);
    expect(ip.cells["INTEGRATION:fleet"]).toMatchObject({
      text: "10.0.0.1",
      differs: true,
      applied: true,
      setsCurrent: false,
    });
    expect(ip.cells["MANUAL:u1"]).toMatchObject({
      differs: false,
      setsCurrent: true,
      via: null,
    });
    expect(ip.cells["INTEGRATION:CSV_UPLOAD"]).toBeUndefined();
  });

  it("compares the product by id, and says a report that never applied wasn't", () => {
    const product = row("productId");
    expect(product.cells["INTEGRATION:fleet"].differs).toBe(false);
    expect(product.cells["INTEGRATION:CSV_UPLOAD"]).toMatchObject({
      text: "MAGNETOM",
      differs: true,
      applied: false,
      via: "inventory.csv",
    });
  });

  it("derives each source's device type from its product", () => {
    const type = row("deviceType");
    expect(type.derived).toBe(true);
    expect(type.cells["INTEGRATION:fleet"]).toMatchObject({
      text: "CT Scanner",
      differs: false,
    });
    expect(type.cells["INTEGRATION:CSV_UPLOAD"]).toMatchObject({
      text: "MRI Scanner",
      differs: true,
    });
  });

  it("treats an unset version status as the column default", () => {
    expect(row("versionStatus")).toMatchObject({
      isDefault: true,
      currentText: "Unknown",
    });
  });

  it("counts the rows where a source disagrees", () => {
    expect(rows.filter(rowDiffers).map((r) => r.field)).toEqual([
      "productId",
      "deviceType",
      "ip",
    ]);
  });
});

describe("assetActivity", () => {
  it("lists writes newest first, each with its source's key", () => {
    const create = fleet("CREATE", 1, { ip: "1" });
    const edit = manual(3, { ip: "2" });
    const activity = assetActivity({
      observations: [create, edit],
      history: [wrote(create, [["ip", "1"]]), wrote(edit, [["ip", "2", "1"]])],
      productDeviceTypes: {},
    });
    expect(activity.map((e) => [e.item.id, e.sourceKey])).toEqual([
      [edit.id, "MANUAL:u1"],
      [create.id, "INTEGRATION:fleet"],
    ]);
  });
});
