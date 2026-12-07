import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { testDb, resetDb, createWorkspace } from "@/test/db";
import { seedParceledSale } from "@/test/sales";
import { scopedDb } from "@/server/tenant/extension";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const context = { workspaceId: "", userId: "" };
const race = { saleId: "" };

vi.mock("@/server/tenant/context", () => ({
  getScopedDb: async () => ({ ...context, role: "OWNER", db: scopedDb(context.workspaceId) }),
  getWorkspaceDb: async () => scopedDb(context.workspaceId),
  writeBlocked: async () => null,
}));

vi.mock("@/server/sales/partial-payment", async (original) => {
  const actual = await original<typeof import("@/server/sales/partial-payment")>();
  return {
    ...actual,
    lockSales: async (...args: Parameters<typeof actual.lockSales>) => {
      if (race.saleId) {
        await testDb.sale.update({ where: { id: race.saleId }, data: { status: "LOST", lostAt: new Date() } });
        race.saleId = "";
      }
      return actual.lockSales(...args);
    },
  };
});

let mcpSessionResult: { userId: string } | null = null;
vi.mock("@/lib/auth", () => ({
  auth: { api: { getMcpSession: async () => mcpSessionResult } },
}));

const { payInstallments, receivePayment, unpayInstallments } = await import("./sales");
const { getSalesCounts } = await import("@/server/queries/sales");
const { POST } = await import("@/app/api/v1/sales/mark-paid/route");

const LOCKED = "Venda perdida. Reabra a venda antes de alterar.";
const due = (m: number) => new Date(2026, m, 5, 12);

describe("venda que vira perdida entre a checagem e o lock", () => {
  beforeEach(async () => {
    await resetDb();
    race.saleId = "";
    const user = await testDb.user.create({ data: { id: "u-race", name: "Ana", email: "ana-race@example.com" } });
    const owner = await testDb.user.create({ data: { id: "u-race-o", name: "Bruno", email: "bruno-race@example.com" } });
    const ws = await createWorkspace("Corrida");
    await testDb.member.create({ data: { userId: user.id, workspaceId: ws.id, role: "MEMBER" } });
    await testDb.member.create({ data: { userId: owner.id, workspaceId: ws.id, role: "OWNER" } });
    await testDb.subscription.create({ data: { userId: owner.id, plan: "corre", status: "TRIALING", provider: "INTERPIX" } });
    context.workspaceId = ws.id;
    context.userId = user.id;
    mcpSessionResult = { userId: user.id };
  });

  async function sale(paidFirst = false) {
    return seedParceledSale({
      workspaceId: context.workspaceId,
      parcels: [
        { amountCents: 1000, dueDate: due(9), paidAt: paidFirst ? due(9) : null },
        { amountCents: 2000, dueDate: new Date(Date.now() - 86400000) },
      ],
    });
  }

  async function stillLostAndUnpaid(saleId: string, paidFirst = false) {
    const saved = await testDb.sale.findUniqueOrThrow({ where: { id: saleId }, include: { installments: { orderBy: { number: "asc" } } } });
    expect(saved.status).toBe("LOST");
    expect(saved.installments.map((i) => i.paidAt !== null)).toEqual([paidFirst, false]);
  }

  it("payInstallments não paga", async () => {
    const s = await sale();
    race.saleId = s.id;
    expect(await payInstallments([s.installments[1].id])).toEqual({ ok: false, error: LOCKED });
    await stillLostAndUnpaid(s.id);
  });

  it("receivePayment sem confirmação de parcial não recebe", async () => {
    const s = await sale();
    race.saleId = s.id;
    expect(await receivePayment({ installmentIds: [s.installments[1].id], amountCents: 2000 })).toEqual({ ok: false, error: LOCKED });
    await stillLostAndUnpaid(s.id);
  });

  it("receivePayment parcial com confirmação não recebe", async () => {
    const s = await sale();
    race.saleId = s.id;
    const res = await receivePayment({
      installmentIds: [s.installments[1].id],
      amountCents: 500,
      remainder: { mode: "SPREAD" },
      expected: { partialId: s.installments[1].id, paidCents: 500, remainderCents: 1500 },
    });
    expect(res).toEqual({ ok: false, error: LOCKED });
    await stillLostAndUnpaid(s.id);
  });

  it("unpayInstallments não desfaz", async () => {
    const s = await sale(true);
    race.saleId = s.id;
    expect(await unpayInstallments([s.installments[0].id])).toMatchObject({ ok: false });
    await stillLostAndUnpaid(s.id, true);
  });

  it("API mark-paid devolve 409 e não paga", async () => {
    const s = await sale();
    race.saleId = s.id;
    const res = await POST(
      new NextRequest("http://localhost/api/v1/sales/mark-paid", { method: "POST", body: JSON.stringify({ saleId: s.id }) }),
    );
    expect(res.status).toBe(409);
    await stillLostAndUnpaid(s.id);
  });

  it("contagem de vendas separa as perdidas e inclui na aba todas", async () => {
    const lost = await sale();
    await testDb.sale.update({ where: { id: lost.id }, data: { status: "LOST", lostAt: new Date() } });
    await sale();
    expect(await getSalesCounts()).toEqual({ all: 2, paid: 0, pending: 1, lost: 1 });
  });
});
