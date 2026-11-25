"use client";

import { useEffect, useRef, useState } from "react";

/**
 * The rows of every page loaded so far, for a "load more" list that reads one
 * page at a time. Page 1 starts the list over, so a refetch of the first page
 * replaces stale rows instead of repeating them.
 */
export function usePagedRows<T>(
  data: { page: number; items: T[] } | undefined,
): T[] {
  const [rows, setRows] = useState<T[]>([]);
  const appendedPages = useRef(new Set<number>());

  useEffect(() => {
    if (!data) return;
    if (data.page === 1) {
      setRows(data.items);
      appendedPages.current = new Set([1]);
      return;
    }
    if (!appendedPages.current.has(data.page)) {
      appendedPages.current.add(data.page);
      setRows((prev) => [...prev, ...data.items]);
    }
  }, [data]);

  return rows;
}
