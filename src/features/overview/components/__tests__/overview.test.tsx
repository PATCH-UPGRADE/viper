import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Features } from "@/config/features";
import { withFeatures } from "@/test/features";

// Each card fetches its own data. Stubbing them keeps this test about which
// cards the overview shows, not about what is in them.
vi.mock("@/features/debrief/components/debrief-card", () => ({
  DebriefCard: () => <div>debrief card</div>,
}));
vi.mock("../suggested-inbox-card", () => ({
  SuggestedInboxCard: () => <div>suggested inbox card</div>,
}));
vi.mock("../suggested-work-orders-card", () => ({
  SuggestedWorkOrdersCard: () => <div>suggested work orders card</div>,
}));
vi.mock("../recent-updates-card", () => ({
  RecentUpdatesCard: () => <div>recent updates card</div>,
}));

import { OverviewPanels } from "../overview";

const OTHER_CARDS = [
  "suggested inbox card",
  "suggested work orders card",
  "recent updates card",
];

/** Renders the overview with every flag on except those in `features`. */
const renderOverview = (features: Partial<Features> = {}) =>
  render(<OverviewPanels />, { wrapper: withFeatures(features) });

describe("OverviewPanels", () => {
  it("shows the debrief card and the other three cards with every flag on", () => {
    renderOverview();

    expect(screen.getByText("debrief card")).toBeInTheDocument();
    for (const card of OTHER_CARDS) {
      expect(screen.getByText(card)).toBeInTheDocument();
    }
  });

  it("with debrief off, shows the other three cards and no debrief card", () => {
    renderOverview({ debrief: false });

    expect(screen.queryByText("debrief card")).not.toBeInTheDocument();
    for (const card of OTHER_CARDS) {
      expect(screen.getByText(card)).toBeInTheDocument();
    }
  });
});
