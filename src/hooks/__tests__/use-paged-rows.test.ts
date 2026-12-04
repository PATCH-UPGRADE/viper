import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { usePagedRows } from "../use-paged-rows";

type Page = { page: number; items: string[] } | undefined;

const render = (initial: Page) =>
  renderHook((data: Page) => usePagedRows(data), { initialProps: initial });

describe("usePagedRows", () => {
  it("appends pages in page order", () => {
    const { result, rerender } = render({ page: 1, items: ["a"] });
    rerender({ page: 2, items: ["b"] });
    rerender({ page: 3, items: ["c"] });
    expect(result.current).toEqual(["a", "b", "c"]);
  });

  it("replaces a refetched page and keeps the others", () => {
    const { result, rerender } = render({ page: 1, items: ["a"] });
    rerender({ page: 2, items: ["b"] });
    rerender({ page: 2, items: ["b2", "b3"] });
    expect(result.current).toEqual(["a", "b2", "b3"]);
  });

  it("starts over on page 1", () => {
    const { result, rerender } = render({ page: 1, items: ["a"] });
    rerender({ page: 2, items: ["b"] });
    rerender({ page: 1, items: ["c"] });
    expect(result.current).toEqual(["c"]);
  });

  it("keeps the rows while the data is missing", () => {
    const { result, rerender } = render({ page: 1, items: ["a"] });
    rerender(undefined);
    expect(result.current).toEqual(["a"]);
  });
});
