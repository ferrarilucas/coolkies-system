"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getScopedDb, writeBlocked } from "@/server/tenant/context";
import { syncSaleSummary } from "@/server/sales/installments";
import { isConcurrencyError, lockSales } from "@/server/sales/partial-payment";
import { LOST_SALES_DISABLED, lostSalesEnabled } from "@/lib/lost-sales";
import type { ActionResult } from "./sales";

const SALE_NOT_FOUND = "Venda não encontrada.";
const SALE_NOT_PENDING = "Só dá para marcar como perdida uma venda com valor em aberto.";
const SALE_ALREADY_LOST = "Esta venda já está perdida.";
const SALE_OPEN_CHANGED = "O valor em aberto desta venda mudou. Confira de novo.";
const SALE_NOT_LOST = "Esta venda não está perdida.";
const CUSTOMER_NO_OPEN = "Este cliente não tem vendas em aberto.";
const CUSTOMER_OPEN_CHANGED = "As vendas em aberto deste cliente mudaram. Confira de novo.";
const LOST_ERROR = "Não foi possível marcar como perdida.";
const REOPEN_ERROR = "Não foi possível reabrir a venda.";
const LOST_RACE = "A venda mudou enquanto você confirmava. Tente de novo.";
const INVALID_INPUT = "Dados inválidos. Confira de novo.";

const OPEN_SALE = { status: "PENDING", openCents: { gt: 0 } } as const;

class LostAbort extends Error {}

const cents = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const markSaleSchema = z.object({ saleId: z.string().min(1), expectedOpenCents: cents }).strict();
const markCustomerSchema = z
  .object({ customerId: z.string().min(1), expected: z.object({ count: cents, totalCents: cents }).strict() })
  .strict();

function revalidateLost() {
  revalidatePath("/sales");
  revalidatePath("/customers");
  revalidatePath("/dashboard");
}

async function guard(): Promise<{ ok: false; error: string } | null> {
  if (!lostSalesEnabled()) return { ok: false, error: LOST_SALES_DISABLED };
  return writeBlocked();
}

function failure(action: string, e: unknown, fallback: string): { ok: false; error: string } {
  if (e instanceof LostAbort) return { ok: false, error: e.message };
  if (isConcurrencyError(e)) {
    console.warn(`${action} concorrência:`, e instanceof Error ? e.message : e);
    return { ok: false, error: LOST_RACE };
  }
  console.error(`${action} error:`, e instanceof Error ? e.name : "UnknownError");
  return { ok: false, error: fallback };
}

export async function markSaleLost(input: {
  saleId: string;
  expectedOpenCents: number;
}): Promise<ActionResult<{ lostCents: number }>> {
  const denied = await guard();
  if (denied) return denied;
  const parsed = markSaleSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: INVALID_INPUT };
  const { saleId, expectedOpenCents } = parsed.data;

  const { db, workspaceId } = await getScopedDb();
  try {
    const data = await db.$transaction(
      async (tx) => {
        if ((await lockSales(tx, workspaceId, [saleId])) === 0) throw new LostAbort(SALE_NOT_FOUND);
        const sale = await tx.sale.findUniqueOrThrow({ where: { id: saleId }, select: { status: true, openCents: true } });
        if (sale.status === "LOST") throw new LostAbort(SALE_ALREADY_LOST);
        if (sale.status !== "PENDING" || sale.openCents <= 0) throw new LostAbort(SALE_NOT_PENDING);
        if (sale.openCents !== expectedOpenCents) throw new LostAbort(SALE_OPEN_CHANGED);
        await tx.sale.update({ where: { id: saleId }, data: { status: "LOST", lostAt: new Date() } });
        return { lostCents: sale.openCents };
      },
      { timeout: 15000 },
    );
    revalidateLost();
    return { ok: true, data };
  } catch (e) {
    return failure("markSaleLost", e, LOST_ERROR);
  }
}

export async function reopenSale(saleId: string): Promise<ActionResult> {
  const denied = await guard();
  if (denied) return denied;
  if (typeof saleId !== "string" || saleId.length === 0) return { ok: false, error: INVALID_INPUT };

  const { db, workspaceId } = await getScopedDb();
  try {
    await db.$transaction(
      async (tx) => {
        if ((await lockSales(tx, workspaceId, [saleId])) === 0) throw new LostAbort(SALE_NOT_FOUND);
        const sale = await tx.sale.findUniqueOrThrow({ where: { id: saleId }, select: { status: true } });
        if (sale.status !== "LOST") throw new LostAbort(SALE_NOT_LOST);
        await tx.sale.update({ where: { id: saleId }, data: { status: "PENDING", lostAt: null } });
        await syncSaleSummary(tx, [saleId]);
      },
      { timeout: 15000 },
    );
    revalidateLost();
    return { ok: true };
  } catch (e) {
    return failure("reopenSale", e, REOPEN_ERROR);
  }
}

export async function markCustomerOpenSalesLost(input: {
  customerId: string;
  expected: { count: number; totalCents: number };
}): Promise<ActionResult<{ count: number; totalCents: number }>> {
  const denied = await guard();
  if (denied) return denied;
  const parsed = markCustomerSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: INVALID_INPUT };
  const { customerId, expected } = parsed.data;

  const { db, workspaceId } = await getScopedDb();
  const candidates = await db.sale.findMany({ where: { customerId, ...OPEN_SALE }, select: { id: true } });
  if (candidates.length === 0) return { ok: false, error: CUSTOMER_NO_OPEN };

  try {
    const data = await db.$transaction(
      async (tx) => {
        const ids = candidates.map((s) => s.id);
        await lockSales(tx, workspaceId, ids);
        const open = await tx.sale.findMany({ where: { customerId, ...OPEN_SALE }, select: { id: true, openCents: true } });
        const totalCents = open.reduce((sum, s) => sum + s.openCents, 0);
        const sameSet = open.length === ids.length && open.every((s) => ids.includes(s.id));
        if (!sameSet || open.length !== expected.count || totalCents !== expected.totalCents) {
          throw new LostAbort(CUSTOMER_OPEN_CHANGED);
        }
        const updated = await tx.sale.updateMany({
          where: { id: { in: ids }, ...OPEN_SALE },
          data: { status: "LOST", lostAt: new Date() },
        });
        if (updated.count !== ids.length) throw new LostAbort(CUSTOMER_OPEN_CHANGED);
        return { count: open.length, totalCents };
      },
      { timeout: 15000 },
    );
    revalidateLost();
    return { ok: true, data };
  } catch (e) {
    return failure("markCustomerOpenSalesLost", e, LOST_ERROR);
  }
}
