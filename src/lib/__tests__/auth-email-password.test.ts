// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockIsEnabled } = vi.hoisted(() => ({
  mockIsEnabled: vi.fn<(key: string) => boolean>(),
}));
vi.mock("@/lib/features/server", () => ({ isEnabled: mockIsEnabled }));
vi.mock("@/lib/db", () => ({ default: {} }));
vi.mock("@/lib/mail", () => ({ sendEmail: vi.fn() }));

const loadAuth = async (emailPasswordOn: boolean) => {
  mockIsEnabled.mockImplementation(
    (key) => key !== "auth.emailPassword" || emailPasswordOn,
  );
  vi.resetModules();
  const { auth } = await import("@/lib/auth");
  return auth;
};

const credentials = {
  email: "user@example.com",
  password: "a-password-long-enough",
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("auth.emailPassword", () => {
  it("with the flag on, enables email/password in Better Auth", async () => {
    const auth = await loadAuth(true);

    expect(mockIsEnabled).toHaveBeenCalledWith("auth.emailPassword");
    expect(auth.options.emailAndPassword?.enabled).toBe(true);
  });

  it("with the flag off, disables email/password in Better Auth", async () => {
    const auth = await loadAuth(false);

    expect(auth.options.emailAndPassword?.enabled).toBe(false);
  });

  it("with the flag off, Better Auth rejects an email sign-in request", async () => {
    const auth = await loadAuth(false);

    await expect(auth.api.signInEmail({ body: credentials })).rejects.toThrow(
      "Email and password is not enabled",
    );
  });

  it("with the flag on, auto sign-in after email verification is on", async () => {
    const auth = await loadAuth(true);
    expect(auth.options.emailVerification?.autoSignInAfterVerification).toBe(
      true,
    );
  });
  it("with the flag off, auto sign-in after email verification is off", async () => {
    const auth = await loadAuth(false);
    expect(auth.options.emailVerification?.autoSignInAfterVerification).toBe(
      false,
    );
  });
});
