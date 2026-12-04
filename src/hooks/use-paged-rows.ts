"use client";

import { useEffect, useMemo, useState } from "react";

/**
 * The rows of every page loaded so far, for a "load more" list that reads one
 * page at a time. A response replaces its own page, so a refetch of a later
 * page shows the fresh rows. Page 1 starts the list over.
 */
export function usePagedRows<T>(
  data: { page: number; items: T[] } | undefined,
): T[] {
  const [pages, setPages] = useState<Map<number, T[]>>(() => new Map());

  useEffect(() => {
    if (!data) return;
    setPages((prev) => {
      const next = data.page === 1 ? new Map<number, T[]>() : new Map(prev);
      next.set(data.page, data.items);
      return next;
    });
  }, [data]);

  return useMemo(
    () =>
      [...pages.keys()]
        .sort((a, b) => a - b)
        .flatMap((page) => pages.get(page) ?? []),
    [pages],
  );
}
