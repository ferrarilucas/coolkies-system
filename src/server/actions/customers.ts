"use server";

import { revalidatePath } from "next/cache";
import { Prisma } from "@prisma/client";
import { writeBlocked, getScopedDb } from "@/server/tenant/context";
import type { CustomerSummary } from "@/server/queries/customers";

type ActionResult<T = undefined> = { ok: boolean; error?: string; data?: T };

export async function createCustomer(
  formData: FormData,
): Promise<ActionResult<CustomerSummary>> {
  const { db, workspaceId } = await getScopedDb();
  const blocked = await writeBlocked();
  if (blocked) return blocked;

  const name = String(formData.get("name") ?? "").trim();
  const email = String(formData.get("email") ?? "").trim() || null;
  const phone = String(formData.get("phone") ?? "").trim() || null;
  const sector = String(formData.get("sector") ?? "").trim() || null;
  const notes = String(formData.get("notes") ?? "").trim() || null;

  if (!name) return { ok: false, error: "Nome é obrigatório." };

  try {
    const customer = await db.customer.create({
      data: { name, email, phone, sector, notes, workspaceId },
      select: { id: true, name: true, email: true, phone: true, sector: true },
    });
    revalidatePath("/customers");
    return { ok: true, data: customer };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "";
    if (msg.includes("Unique constraint") && msg.includes("email")) {
      return { ok: false, error: "Este e-mail já está cadastrado." };
    }
    return { ok: false, error: "Erro ao criar cliente." };
  }
}

export async function updateCustomer(
  id: string,
  formData: FormData,
): Promise<ActionResult> {
  const { db } = await getScopedDb();
  const blocked = await writeBlocked();
  if (blocked) return blocked;

  const name = String(formData.get("name") ?? "").trim();
  const email = String(formData.get("email") ?? "").trim() || null;
  const phone = String(formData.get("phone") ?? "").trim() || null;
  const sector = String(formData.get("sector") ?? "").trim() || null;
  const notes = String(formData.get("notes") ?? "").trim() || null;

  if (!name) return { ok: false, error: "Nome é obrigatório." };

  try {
    await db.customer.update({ where: { id }, data: { name, email, phone, sector, notes } });
    revalidatePath("/customers");
    revalidatePath("/dashboard");
    return { ok: true };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "";
    if (msg.includes("Unique constraint") && msg.includes("email")) {
      return { ok: false, error: "Este e-mail já está cadastrado." };
    }
    return { ok: false, error: "Erro ao atualizar cliente." };
  }
}

export async function deleteCustomer(id: string): Promise<ActionResult> {
  const { db, workspaceId } = await getScopedDb();
  const blocked = await writeBlocked();
  if (blocked) return blocked;
  const linkedSalesError = "Este cliente tem vendas vinculadas e não pode ser excluído.";
  const deleteError = "Não foi possível excluir o cliente.";

  try {
    const result = await db.$transaction(async (tx): Promise<ActionResult> => {
      // Serializa a exclusão com a checagem da FK feita ao registrar uma venda.
      const customers = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "customer"
        WHERE "id" = ${id} AND "workspaceId" = ${workspaceId}
        FOR UPDATE
      `;
      if (!customers.length) return { ok: false, error: deleteError };

      const [references] = await tx.$queryRaw<{ hasSales: boolean }[]>`
        SELECT EXISTS (SELECT 1 FROM "sale" WHERE "customerId" = ${id}) AS "hasSales"
      `;
      if (references.hasSales) return { ok: false, error: linkedSalesError };

      await tx.customer.delete({ where: { id, workspaceId } });
      return { ok: true };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
    if (result.ok) revalidatePath("/customers");
    return result;
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003") {
      return { ok: false, error: linkedSalesError };
    }
    return { ok: false, error: deleteError };
  }
}
