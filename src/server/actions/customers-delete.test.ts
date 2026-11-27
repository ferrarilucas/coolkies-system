import { beforeEach, describe, expect, it, vi } from "vitest";
import { testDb, resetDb, createWorkspace } from "@/test/db";
import { scopedDb } from "@/server/tenant/extension";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const context = { workspaceId: "", userId: "" };

vi.mock("@/server/tenant/context", () => ({
  getScopedDb: async () => ({ ...context, role: "OWNER", db: scopedDb(context.workspaceId) }),
  writeBlocked: async () => null,
}));

const { deleteCustomer } = await import("./customers");

describe("deleteCustomer", () => {
  beforeEach(async () => {
    await resetDb();
    context.workspaceId = (await createWorkspace("Loja")).id;
  });

  it("recusa excluir cliente com vendas e preserva cadastro e venda", async () => {
    const workspaceId = context.workspaceId;
    const customer = await testDb.customer.create({ data: { name: "Nádia", workspaceId } });
    const sale = await testDb.sale.create({ data: { workspaceId, customerId: customer.id, customerName: "Nádia" } });

    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await deleteCustomer(customer.id)).toEqual({
        ok: false,
        error: "Este cliente tem vendas vinculadas e não pode ser excluído.",
      });
    }
    expect(await testDb.customer.findUnique({ where: { id: customer.id } })).not.toBeNull();
    expect(await testDb.sale.findUnique({ where: { id: sale.id } })).toMatchObject({ customerId: customer.id });
  });

  it("exclui cliente sem vendas", async () => {
    const customer = await testDb.customer.create({ data: { name: "Ana", workspaceId: context.workspaceId } });
    expect(await deleteCustomer(customer.id)).toEqual({ ok: true });
    expect(await testDb.customer.findUnique({ where: { id: customer.id } })).toBeNull();
  });

  it("o banco bloqueia a exclusão mesmo sem a checagem da aplicação", async () => {
    const workspaceId = context.workspaceId;
    const customer = await testDb.customer.create({ data: { name: "Ana", workspaceId } });
    await testDb.sale.create({ data: { workspaceId, customerId: customer.id } });
    await expect(testDb.customer.delete({ where: { id: customer.id } })).rejects.toMatchObject({ code: "P2003" });
  });
});
