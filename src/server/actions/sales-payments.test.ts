import { beforeEach, describe, expect, it, vi } from "vitest";
import { testDb, resetDb, createWorkspace } from "@/test/db";
import { markSaleLost, seedParceledSale } from "@/test/sales";
import { scopedDb } from "@/server/tenant/extension";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const context = { workspaceId: "", userId: "" };

vi.mock("@/server/tenant/context", () => ({
  getScopedDb: async () => ({ ...context, role: "OWNER", db: scopedDb(context.workspaceId) }),
  writeBlocked: async () => null,
}));

const { payInstallments, receivePayment, unpayInstallments, unpayLastInstallment, unpayLastCollection } = await import("./sales");
const { syncSaleSummary } = await import("@/server/sales/installments");

const due = (m: number) => new Date(2026, m, 5, 12);

describe("pagamento por parcela", () => {
  beforeEach(async () => {
    await resetDb();
    context.workspaceId = (await createWorkspace("Cookies")).id;
  });

  async function threeParcels() {
    return seedParceledSale({
      workspaceId: context.workspaceId,
      parcels: [
        { amountCents: 3333, dueDate: due(10) },
        { amountCents: 3333, dueDate: due(11) },
        { amountCents: 3334, dueDate: due(12) },
      ],
    });
  }

  it("pagar uma parcela não quita a venda", async () => {
    const sale = await threeParcels();
    const res = await payInstallments([sale.installments[0].id]);
    expect(res).toEqual({ ok: true, data: { count: 1, totalCents: 3333 } });
    const saved = await testDb.sale.findUniqueOrThrow({ where: { id: sale.id } });
    expect([saved.status, saved.openCents, saved.paymentForecastDate]).toEqual(["PENDING", 6667, due(11)]);
  });

  it("pagar todas quita a venda", async () => {
    const sale = await threeParcels();
    await payInstallments(sale.installments.map((i) => i.id));
    const saved = await testDb.sale.findUniqueOrThrow({ where: { id: sale.id } });
    expect([saved.status, saved.openCents, saved.paidAt !== null]).toEqual(["PAID", 0, true]);
  });

  it("pagar de novo a mesma parcela não muda a data nem soma valor", async () => {
    const sale = await threeParcels();
    await payInstallments([sale.installments[0].id]);
    const first = await testDb.saleInstallment.findUniqueOrThrow({ where: { id: sale.installments[0].id } });
    const res = await payInstallments([sale.installments[0].id]);
    expect(res).toEqual({ ok: false, error: "Nenhuma parcela em aberto selecionada." });
    const again = await testDb.saleInstallment.findUniqueOrThrow({ where: { id: sale.installments[0].id } });
    expect(again.paidAt).toEqual(first.paidAt);
  });

  it("desfazer reabre a parcela e a venda", async () => {
    const sale = await threeParcels();
    await payInstallments(sale.installments.map((i) => i.id));
    expect(await unpayInstallments([sale.installments[2].id])).toEqual({ ok: true });
    const saved = await testDb.sale.findUniqueOrThrow({ where: { id: sale.id } });
    expect([saved.status, saved.openCents, saved.paymentForecastDate]).toEqual(["PENDING", 3334, due(12)]);
  });

  it("unpayLastInstallment reabre a última parcela paga", async () => {
    const sale = await threeParcels();
    await payInstallments(sale.installments.map((i) => i.id));
    const res = await unpayLastInstallment(sale.id);
    expect(res).toEqual({
      ok: true,
      data: { installmentId: sale.installments[2].id, number: 3, installmentCount: 3, hadPartial: false },
    });
    const saved = await testDb.sale.findUniqueOrThrow({ where: { id: sale.id } });
    expect([saved.status, saved.openCents]).toEqual(["PENDING", 3334]);
  });

  it("unpayLastInstallment recusa venda sem parcela paga", async () => {
    const sale = await threeParcels();
    expect(await unpayLastInstallment(sale.id)).toEqual({ ok: false, error: "Esta venda não tem parcela paga." });
  });

  it("unpayLastCollection reabre só o último lote recebido do cliente", async () => {
    const customer = await testDb.customer.create({ data: { name: "Ana", workspaceId: context.workspaceId } });
    const old = new Date(2026, 8, 1, 12);
    const recent = new Date(2026, 9, 1, 12);
    const a = await seedParceledSale({
      workspaceId: context.workspaceId,
      customerId: customer.id,
      parcels: [{ amountCents: 1000, dueDate: due(10), paidAt: old }],
    });
    const b = await seedParceledSale({
      workspaceId: context.workspaceId,
      customerId: customer.id,
      parcels: [
        { amountCents: 2000, dueDate: due(10), paidAt: recent },
        { amountCents: 3000, dueDate: due(11), paidAt: recent },
      ],
    });
    const res = await unpayLastCollection(customer.id);
    expect(res).toEqual({
      ok: true,
      data: {
        installmentIds: expect.arrayContaining(b.installments.map((i) => i.id)),
        count: 2,
        totalCents: 5000,
        hadPartial: false,
      },
    });
    const savedA = await testDb.sale.findUniqueOrThrow({ where: { id: a.id } });
    const savedB = await testDb.sale.findUniqueOrThrow({ where: { id: b.id } });
    expect([savedA.status, savedB.status, savedB.openCents]).toEqual(["PAID", "PENDING", 5000]);
  });

  it("unpayLastCollection recusa cliente sem recebimento", async () => {
    const customer = await testDb.customer.create({ data: { name: "Bia", workspaceId: context.workspaceId } });
    expect(await unpayLastCollection(customer.id)).toEqual({ ok: false, error: "Nenhum recebimento para desfazer." });
  });

  it("não paga parcela de outro workspace", async () => {
    const other = await createWorkspace("Outra");
    const foreign = await seedParceledSale({ workspaceId: other.id, parcels: [{ amountCents: 1000, dueDate: due(10) }] });
    const res = await payInstallments([foreign.installments[0].id]);
    expect(res).toEqual({ ok: false, error: "Nenhuma parcela em aberto selecionada." });
  });

  it("recusa lista vazia", async () => {
    expect(await payInstallments([])).toEqual({ ok: false, error: "Selecione ao menos uma parcela." });
  });
});

describe("venda perdida fica travada para pagamento", () => {
  let customerId = "";

  beforeEach(async () => {
    await resetDb();
    context.workspaceId = (await createWorkspace("Cookies")).id;
    customerId = (await testDb.customer.create({ data: { name: "Ana", workspaceId: context.workspaceId } })).id;
  });

  async function lostSale() {
    const sale = await seedParceledSale({
      workspaceId: context.workspaceId,
      customerId,
      parcels: [
        { amountCents: 1000, dueDate: due(9), paidAt: due(9) },
        { amountCents: 2000, dueDate: due(10) },
      ],
    });
    await markSaleLost(sale.id);
    return sale;
  }

  async function unchanged(sale: Awaited<ReturnType<typeof lostSale>>) {
    const saved = await testDb.sale.findUniqueOrThrow({ where: { id: sale.id }, include: { installments: { orderBy: { number: "asc" } } } });
    expect([saved.status, saved.openCents, saved.lostAt !== null]).toEqual(["LOST", 2000, true]);
    expect(saved.installments.map((i) => i.paidAt !== null)).toEqual([true, false]);
  }

  it("não recebe parcela de venda perdida", async () => {
    const sale = await lostSale();
    expect(await payInstallments([sale.installments[1].id])).toEqual({ ok: false, error: "Venda perdida. Reabra a venda antes de alterar." });
    expect(await receivePayment({ installmentIds: [sale.installments[1].id], amountCents: 2000 })).toEqual({ ok: false, error: "Venda perdida. Reabra a venda antes de alterar." });
    await unchanged(sale);
  });

  it("não desfaz recebimento de venda perdida", async () => {
    const sale = await lostSale();
    expect(await unpayInstallments([sale.installments[0].id])).toEqual({ ok: false, error: "Venda perdida. Reabra a venda antes de alterar." });
    expect(await unpayLastInstallment(sale.id)).toEqual({ ok: false, error: "Venda perdida. Reabra a venda antes de alterar." });
    expect(await unpayLastCollection(customerId)).toEqual({ ok: false, error: "Venda perdida. Reabra a venda antes de alterar." });
    await unchanged(sale);
  });

  it("desfazer o último recebimento do cliente não pula para um recebimento mais antigo de outra venda", async () => {
    const older = await seedParceledSale({
      workspaceId: context.workspaceId,
      customerId,
      parcels: [{ amountCents: 500, dueDate: due(8), paidAt: due(8) }],
    });
    const sale = await lostSale();

    expect(await unpayLastCollection(customerId)).toEqual({ ok: false, error: "Venda perdida. Reabra a venda antes de alterar." });
    const kept = await testDb.saleInstallment.findUniqueOrThrow({ where: { id: older.installments[0].id } });
    expect(kept.paidAt).toEqual(due(8));
    await unchanged(sale);
  });

  it("recalcular o resumo mantém a venda perdida", async () => {
    const sale = await lostSale();
    await testDb.$transaction((tx) => syncSaleSummary(tx, [sale.id]));
    await unchanged(sale);
  });

  it("recalcular o resumo de venda perdida com tudo pago continua perdida", async () => {
    const sale = await lostSale();
    await testDb.saleInstallment.update({ where: { id: sale.installments[1].id }, data: { paidAt: due(10) } });
    await testDb.$transaction((tx) => syncSaleSummary(tx, [sale.id]));
    const saved = await testDb.sale.findUniqueOrThrow({ where: { id: sale.id } });
    expect([saved.status, saved.openCents, saved.lostAt !== null, saved.paidAt]).toEqual(["LOST", 0, true, null]);
  });
});
