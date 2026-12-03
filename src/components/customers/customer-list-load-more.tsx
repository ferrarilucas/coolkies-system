"use client";

import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";

export function CustomerListLoadMore({
  loadMore,
  loading = false,
  error = false,
}: {
  loadMore: () => void;
  loading?: boolean;
  error?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!ref.current || loading || error || typeof IntersectionObserver === "undefined") return;
    let active = true;
    const observer = new IntersectionObserver((entries) => {
      if (active && entries.some((entry) => entry.isIntersecting)) loadMore();
    });
    observer.observe(ref.current);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [error, loading, loadMore]);

  return (
    <div ref={ref} className="p-2 text-center">
      {error && <p role="status" className="text-xs text-muted-foreground">Erro ao carregar clientes.</p>}
      <Button type="button" variant="ghost" size="sm" onClick={loadMore} disabled={loading}>
        {error ? "Tentar novamente" : loading ? "Carregando clientes…" : "Carregar mais clientes"}
      </Button>
    </div>
  );
}
