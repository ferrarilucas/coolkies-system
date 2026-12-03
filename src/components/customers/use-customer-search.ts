import { useCallback, useEffect, useState } from "react";
import { searchCustomersPage, type CustomerSummary } from "@/server/queries/customers";

export function useCustomerSearch(open: boolean) {
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<{
    page: number;
    items: CustomerSummary[];
    hasMore: boolean;
  } | null>(null);
  const [error, setError] = useState(false);
  const [retryCount, setRetryCount] = useState(0);

  function updateQuery(value: string) {
    setQuery(value);
    setPage(1);
    setResult(null);
    setError(false);
  }

  useEffect(() => {
    if (!open) return;

    let cancelled = false;
    async function fetchPage() {
      try {
        const response = await searchCustomersPage(query, page);
        if (cancelled) return;
        setResult((previous) => {
          if (page === 1 || !previous) return { page, ...response };
          const loadedIds = new Set(previous.items.map((customer) => customer.id));
          return {
            page,
            items: [...previous.items, ...response.items.filter((customer) => !loadedIds.has(customer.id))],
            hasMore: response.hasMore,
          };
        });
      } catch {
        if (!cancelled) setError(true);
      }
    }

    const timeout = setTimeout(fetchPage, page === 1 ? 200 : 0);
    return () => {
      cancelled = true;
      clearTimeout(timeout);
    };
  }, [open, query, page, retryCount]);

  const loading = open && !error && result?.page !== page;
  const hasMore = result?.hasMore ?? false;

  const loadMore = useCallback(() => {
    if (error) {
      setError(false);
      setRetryCount((count) => count + 1);
    } else if (!loading && hasMore) {
      setPage(page + 1);
    }
  }, [error, hasMore, loading, page]);

  return { query, updateQuery, results: result?.items ?? [], loading, error, hasMore, loadMore };
}
