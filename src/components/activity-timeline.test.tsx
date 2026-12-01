import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  ActivityTimelineBody,
  actorFromObservation,
  type TimelineEntry,
} from "./activity-timeline";

// Entry n is n minutes after the first, so entry 0 is the oldest.
const entries = (count: number): TimelineEntry[] =>
  Array.from({ length: count }, (_, n) => ({
    id: `e${n}`,
    kind: `Activity: ${n}`,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, n)),
    actor: { name: "Ada", isAgent: false },
    body: `event ${n}`,
  }));

const shownEvents = () =>
  screen.queryAllByText(/^event \d+$/).map((node) => node.textContent);

describe("ActivityTimelineBody", () => {
  it("shows every entry, newest first, without a page size", () => {
    render(<ActivityTimelineBody entries={entries(8)} />);

    expect(shownEvents()).toHaveLength(8);
    expect(shownEvents()[0]).toBe("event 7");
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("shows a page of the newest, then the oldest, and loads more", () => {
    render(<ActivityTimelineBody entries={entries(9)} pageSize={3} />);

    expect(shownEvents()).toEqual(["event 8", "event 7", "event 6", "event 0"]);
    expect(screen.getByText("5 earlier events")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(shownEvents()).toHaveLength(7);
    expect(screen.getByText("2 earlier events")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(shownEvents()).toHaveLength(9);
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("has no gap when only the oldest entry is past the page", () => {
    render(<ActivityTimelineBody entries={entries(4)} pageSize={3} />);

    expect(shownEvents()).toHaveLength(4);
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });
});

describe("actorFromObservation", () => {
  it("tags an integration and an API key", () => {
    const actor = { name: "Ada", image: null };
    expect(
      actorFromObservation({
        source: "INTEGRATION",
        integrationName: "Fleet",
        actor: null,
      }),
    ).toEqual({
      name: "Fleet",
      isAgent: false,
      isIntegration: true,
      tag: "Integration",
    });
    expect(
      actorFromObservation({
        source: "API_CLIENT",
        integrationName: null,
        actor,
      }),
    ).toEqual({ name: "Ada", image: null, isAgent: false, tag: "API key" });
    expect(
      actorFromObservation({ source: "MANUAL", integrationName: null, actor }),
    ).toEqual({ name: "Ada", image: null, isAgent: false });
  });
});
