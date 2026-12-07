// @vitest-environment node
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockIsEnabled, mockRedirect, mockRequireUnauth } = vi.hoisted(() => ({
  mockIsEnabled: vi.fn<(key: string) => boolean>(),
  mockRedirect: vi.fn((_url: string) => {
    throw new Error("NEXT_REDIRECT");
  }),
  mockRequireUnauth: vi.fn(),
}));

vi.mock("@/lib/features/server", () => ({ isEnabled: mockIsEnabled }));
vi.mock("next/navigation", () => ({ redirect: mockRedirect }));
vi.mock("@/lib/auth-utils", () => ({ requireUnauth: mockRequireUnauth }));

vi.mock("@/features/auth/components/login-form", () => ({
  LoginForm: () => null,
}));
vi.mock("@/features/auth/components/register-form", () => ({
  RegisterForm: () => null,
}));

import LoginPage from "../login/page";
import SignupPage from "../signup/page";

const setEmailPassword = (on: boolean) =>
  mockIsEnabled.mockImplementation((key) => key !== "auth.emailPassword" || on);

beforeEach(() => {
  vi.clearAllMocks();
});

describe("/login", () => {
  it.each([true, false])(
    "passes auth.emailPassword = %s to the form",
    async (on) => {
      setEmailPassword(on);

      const element = (await LoginPage({
        searchParams: Promise.resolve({}),
      })) as ReactElement<{ emailPassword: boolean }>;

      expect(element.props.emailPassword).toBe(on);
    },
  );
});

describe("/signup", () => {
  it("with email/password on, renders the sign-up form", async () => {
    setEmailPassword(true);

    const element = await SignupPage({ searchParams: Promise.resolve({}) });

    expect(element).toBeTruthy();
    expect(mockRedirect).not.toHaveBeenCalled();
  });

  it("with email/password off, redirects to /login and keeps next", async () => {
    setEmailPassword(false);

    await expect(
      SignupPage({ searchParams: Promise.resolve({ next: "/inbox" }) }),
    ).rejects.toThrow("NEXT_REDIRECT");

    expect(mockRedirect).toHaveBeenCalledWith("/login?next=%2Finbox");
  });

  it("with email/password off, drops an unsafe next", async () => {
    setEmailPassword(false);

    await expect(
      SignupPage({
        searchParams: Promise.resolve({ next: "https://evil.example" }),
      }),
    ).rejects.toThrow("NEXT_REDIRECT");

    expect(mockRedirect).toHaveBeenCalledWith("/login");
  });

  it("sends a signed-in user on before checking the flag", async () => {
    setEmailPassword(false);
    mockRequireUnauth.mockRejectedValueOnce(new Error("NEXT_REDIRECT"));

    await expect(
      SignupPage({ searchParams: Promise.resolve({ next: "/inbox" }) }),
    ).rejects.toThrow("NEXT_REDIRECT");

    expect(mockRequireUnauth).toHaveBeenCalledWith("/inbox");
    expect(mockRedirect).not.toHaveBeenCalled();
  });
});
