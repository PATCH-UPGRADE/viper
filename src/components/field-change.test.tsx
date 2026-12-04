import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  FieldValueChange,
  PLAIN_VALUE_MAX_LENGTH,
  plainFieldRenderer,
} from "./field-change";

describe("FieldValueChange", () => {
  it("shows a field with no renderer by its name, in full when it is short", () => {
    render(
      <FieldValueChange field="title" from="Old" to="New" renderers={{}} />,
    );

    expect(screen.getByText("title")).toBeTruthy();
    expect(screen.getByText("Old")).toBeTruthy();
    expect(screen.getByText("New")).toBeTruthy();
  });

  it("cuts a long plain value with an ellipsis, and keeps the full value for screen readers", () => {
    const long = "a".repeat(PLAIN_VALUE_MAX_LENGTH + 20);
    const { container } = render(
      <FieldValueChange field="title" to={long} renderers={{}} />,
    );

    const shown = container.querySelector('[aria-hidden="true"]');
    expect(shown?.textContent).toBe(
      `${"a".repeat(PLAIN_VALUE_MAX_LENGTH - 1)}…`,
    );
    expect(screen.getByText(long).className).toContain("sr-only");
    expect(screen.getByTitle(long)).toBeTruthy();
  });

  it("doesn't cut a value at the limit", () => {
    const exact = "b".repeat(PLAIN_VALUE_MAX_LENGTH);
    const { container } = render(
      <FieldValueChange field="title" to={exact} renderers={{}} />,
    );

    expect(container.querySelector('[aria-hidden="true"]')).toBeNull();
    expect(screen.getByText(exact)).toBeTruthy();
  });

  it("uses a plain renderer's label", () => {
    render(
      <FieldValueChange
        field="summary"
        to="A new summary"
        renderers={{ summary: plainFieldRenderer("Summary") }}
      />,
    );

    expect(screen.getByText("Summary")).toBeTruthy();
    expect(screen.queryByText("summary")).toBeNull();
  });
});
