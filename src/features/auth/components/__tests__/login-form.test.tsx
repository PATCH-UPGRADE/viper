import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth-client", () => ({
  authClient: { signIn: { email: vi.fn() } },
}));

vi.mock("../social-login-buttons", () => ({
  SocialLoginButtons: () => <div>social buttons</div>,
}));

import { LoginForm } from "../login-form";

describe("LoginForm", () => {
  it("with email/password on, shows the fields, the sign-up link and the social buttons", () => {
    render(<LoginForm emailPassword />);

    expect(screen.getByLabelText("Email")).toBeInTheDocument();
    expect(screen.getByLabelText("Password")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Login" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Sign up" })).toBeInTheDocument();
    expect(screen.getByText("social buttons")).toBeInTheDocument();
  });

  it("with email/password off, shows only the social buttons", () => {
    render(<LoginForm emailPassword={false} />);

    expect(screen.queryByLabelText("Email")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Login" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "Sign up" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("social buttons")).toBeInTheDocument();
  });

  it("with email/password off, doesn't show the email verification banner", () => {
    render(<LoginForm emailPassword={false} isVerified />);

    expect(
      screen.queryByText(/your email has been verified/i),
    ).not.toBeInTheDocument();
  });

  it("with email/password on, still shows the email verification banner", () => {
    render(<LoginForm emailPassword isVerified />);

    expect(
      screen.getByText(/your email has been verified/i),
    ).toBeInTheDocument();
  });
});
