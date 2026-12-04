import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ usePathname: () => "/overview" }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/features/chat/context/chat-panel-context", () => ({
  useChatUI: () => ({ toggleChatPanel: vi.fn() }),
}));
vi.mock("@/components/nav-user", () => ({ NavUser: () => null }));

import { SidebarProvider } from "@/components/ui/sidebar";
import type { Features } from "@/config/features";
import { withFeatures } from "@/test/features";
import { AppSidebar } from "../app-sidebar";

function renderSidebar(overrides: Partial<Features> = {}) {
  return render(
    <SidebarProvider>
      <AppSidebar />
    </SidebarProvider>,
    { wrapper: withFeatures(overrides) },
  );
}

describe("AppSidebar — feature flags", () => {
  it("shows Ask VIPER and the Reports link with every flag on", () => {
    renderSidebar();

    expect(screen.getByText("Ask VIPER")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Reports" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Workflows" })).toBeInTheDocument();
  });

  it("hides Ask VIPER with chat off", () => {
    renderSidebar({ chat: false, reports: false }); // reports requires chat

    expect(screen.queryByText("Ask VIPER")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "Reports" }),
    ).not.toBeInTheDocument();
  });

  it("hides only the Reports link with reports off", () => {
    renderSidebar({ reports: false });

    expect(
      screen.queryByRole("link", { name: "Reports" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Ask VIPER")).toBeInTheDocument();
    // Items without a flag are untouched
    expect(
      screen.getByRole("link", { name: "Asset Dashboard" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Settings" })).toBeInTheDocument();
  });

  it("hides only the Workflows link with workflows off", () => {
    renderSidebar({ workflows: false });

    expect(
      screen.queryByRole("link", { name: "Workflows" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Reports" })).toBeInTheDocument();
    expect(screen.getByText("Ask VIPER")).toBeInTheDocument();
  });
});
