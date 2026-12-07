export const LOST_SALES_DISABLED = "Recurso indisponível.";

export function lostSalesEnabled(): boolean {
  return process.env.LOST_SALES_ENABLED === "true";
}

export function logLostSalesFlag(): void {
  const raw = process.env.LOST_SALES_ENABLED;
  console.info(`[venda-perdida] LOST_SALES_ENABLED: ${lostSalesEnabled() ? "ligada" : "desligada"}`);
  if (raw !== undefined && raw !== "" && raw !== "true" && raw !== "false") {
    console.warn('[venda-perdida] LOST_SALES_ENABLED tem um valor não reconhecido; use "true" ou "false".');
  }
}
