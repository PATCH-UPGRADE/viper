import { describe, expect, it } from "vitest";
import { effectiveTicketField, withParentValues } from "./types";

const parentValues = {
  category: "PATCH",
  priority: "High",
  sourceLabel: "Fleet",
  scheduledAt: new Date("2026-06-01T14:00:00Z"),
} as const;

describe("effectiveTicketField", () => {
  it("takes the parent's value when the ticket has none", () => {
    expect(
      effectiveTicketField({ category: null, parentValues }, "category"),
    ).toEqual({ value: "PATCH", inherited: true });
  });

  it("keeps the ticket's own value as an override", () => {
    expect(
      effectiveTicketField({ priority: "Defer", parentValues }, "priority"),
    ).toEqual({ value: "Defer", inherited: false });
  });

  it("does not inherit on a ticket that is not an asset sub-ticket", () => {
    expect(
      effectiveTicketField(
        { scheduledAt: null, parentValues: null },
        "scheduledAt",
      ),
    ).toEqual({ value: null, inherited: false });
  });

  it("does not mark a value that the parent does not have", () => {
    expect(
      effectiveTicketField(
        {
          sourceLabel: null,
          parentValues: { ...parentValues, sourceLabel: null },
        },
        "sourceLabel",
      ),
    ).toEqual({ value: null, inherited: false });
  });
});

describe("withParentValues", () => {
  it("gives the parent's values of an asset sub-ticket", () => {
    expect(
      withParentValues({ id: "t1", ticket: { parentTicket: parentValues } }),
    ).toEqual({ id: "t1", parentValues });
  });

  it("gives null for any other ticket", () => {
    expect(withParentValues({ id: "t1", ticket: null })).toEqual({
      id: "t1",
      parentValues: null,
    });
  });
});
