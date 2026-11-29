import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { resetDb, testDb, createWorkspace, backfillSaleInstallments } from "@/test/db";

let mcpSessionResult: { userId: string } | null;
vi.mock("@/lib/auth", () => ({
  auth: { api: { getMcpSession: async () => mcpSessionResult } },
}));

const { GET, POST } = await import("./route");

async function seedMember() {
  const member = await testDb.user.create({ data: { id: "u1", name: "Ana", email: "ana@example.com" } });
  const owner = await testDb.user.create({ data: { id: "u2", name: "Bruno", email: "bruno@example.com" } });
  const ws = await createWorkspace("Loja 1");
  await testDb.member.create({ data: { userId: member.id, workspaceId: ws.id, role: "MEMBER" } });
  await testDb.member.create({ data: { userId: owner.id, workspaceId: ws.id, role: "OWNER" } });
  await testDb.subscription.create({
    data: { userId: owner.id, plan: "corre", status: "TRIALING", provider: "INTERPIX" },
  });
  mcpSessionResult = { userId: member.id };
  return { user: member, ws };
}

function getReq(query = ""): NextRequest {
  return new NextRequest(`http://localhost/api/v1/sales${query}`);
}

function postReq(body: unknown): NextRequest {
  return new NextRequest("http://localhost/api/v1/sales", { method: "POST", body: JSON.stringify(body) });
}

describe("GET /api/v1/sales", () => {
  beforeEach(async () => {
    await resetDb();
    mcpSessionResult = null;
  });

  it("filtra por customerId e status, e soma o resumo pendente", async () => {
    const { user, ws } = await seedMember();
    const customer = await testDb.customer.create({ data: { name: "Maria", workspaceId: ws.id } });
    await testDb.sale.create({
      data: {
        userId: user.id,
        workspaceId: ws.id,
        customerId: customer.id,
        status: "PENDING",
        totalCents: 5000,
        soldAt: new Date(),
      },
    });
    await testDb.sale.create({
      data: {
        userId: user.id,
        workspaceId: ws.id,
        customerId: customer.id,
        status: "PAID",
        totalCents: 3000,
        soldAt: new Date(),
      },
    });

    await backfillSaleInstallments();

    const res = await GET(getReq(`?customerId=${customer.id}&status=PENDING`));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.sales).toHaveLength(1);
    expect(body.summary.pendingCents).toBe(5000);
  });

  it("ignora filtros de data inválidos em vez de retornar erro", async () => {
    const { user, ws } = await seedMember();
    await testDb.sale.create({
      data: { userId: user.id, workspaceId: ws.id, status: "PAID", totalCents: 1000, soldAt: new Date() },
    });

    await backfillSaleInstallments();

    const res = await GET(getReq(`?from=não-é-uma-data&to=também-inválido`));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.sales).toHaveLength(1);
  });

  it("devolve o nome da variação com o campo novo e o antigo, para clientes que ainda leem flavorNameSnapshot", async () => {
    const { user, ws } = await seedMember();
    const item = await testDb.item.create({ data: { name: "Camiseta", unit: "UN", sellable: true, workspaceId: ws.id } });
    await testDb.sale.create({
      data: {
        userId: user.id, workspaceId: ws.id, status: "PAID", totalCents: 5000, soldAt: new Date(),
        items: {
          create: [{
            itemId: item.id, quantity: 1, unitPriceSnapshot: 5000,
            productNameSnapshot: "Camiseta", variantNameSnapshot: "Azul", workspaceId: ws.id,
          }],
        },
      },
    });

    await backfillSaleInstallments();

    const body = await (await GET(getReq())).json();

    expect(body.sales[0].items[0].variantNameSnapshot).toBe("Azul");
    expect(body.sales[0].items[0].flavorNameSnapshot).toBe("Azul");
  });
});

describe("POST /api/v1/sales", () => {
  let customerId: string;

  beforeEach(async () => {
    await resetDb();
    mcpSessionResult = null;
  });

  async function seedSaleMember() {
    const membership = await seedMember();
    customerId = (await testDb.customer.create({ data: { name: "Ana", workspaceId: membership.ws.id } })).id;
    return membership;
  }

  it("grava o nome da variação vindo de variantName ou do campo antigo flavorName", async () => {
    const { ws } = await seedSaleMember();
    const item = await testDb.item.create({ data: { name: "Camiseta", unit: "UN", sellable: true, workspaceId: ws.id } });
    const azul = await testDb.variant.create({ data: { name: "Azul", itemId: item.id, workspaceId: ws.id } });
    const verde = await testDb.variant.create({ data: { name: "Verde", itemId: item.id, workspaceId: ws.id } });

    const res = await POST(
      postReq({
        customerId,
        items: [
          { itemId: item.id, productName: "Camiseta", variantId: azul.id, variantName: "Azul", quantity: 1, unitPriceCents: 5000 },
          { itemId: item.id, productName: "Camiseta", variantId: verde.id, flavorName: "Verde", quantity: 1, unitPriceCents: 5000 },
        ],
      }),
    );
    const body = await res.json();
    expect(res.status).toBe(201);

    const names = await testDb.saleItem.findMany({
      where: { saleId: body.sale.id },
      select: { variantNameSnapshot: true },
      orderBy: { variantNameSnapshot: "asc" },
    });
    expect(names.map((n) => n.variantNameSnapshot)).toEqual(["Azul", "Verde"]);
  });

  it("cria uma venda com itens e desconta do estoque", async () => {
    const { ws } = await seedSaleMember();
    const item = await testDb.item.create({ data: { name: "Bolo", unit: "UN", sellable: true, workspaceId: ws.id } });

    const res = await POST(
      postReq({
        customerId,
        customerName: "Nome enviado externamente",
        items: [
          { itemId: item.id, productName: "Bolo", variantId: null, flavorName: null, quantity: 2, unitPriceCents: 1500 },
        ],
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(body.sale.totalCents).toBe(3000);
    expect(await testDb.sale.findUnique({ where: { id: body.sale.id } })).toMatchObject({ customerId, customerName: "Ana" });

    const movement = await testDb.stockMovement.findFirst({ where: { saleId: body.sale.id } });
    expect(movement?.quantity).toBe(-2);
  });

  it("recusa nome avulso sem cadastro e não grava movimentos ou parcelas", async () => {
    await seedSaleMember();
    const res = await POST(postReq({ customerName: "Vanessa Passos" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Selecione um cliente cadastrado para a venda." });
    expect(await testDb.sale.count()).toBe(0);
    expect(await testDb.saleInstallment.count()).toBe(0);
    expect(await testDb.stockMovement.count()).toBe(0);
  });

  it("recusa item sem nome antes de gravar ou registrar dados pessoais", async () => {
    const { ws } = await seedSaleMember();
    const item = await testDb.item.create({ data: { name: "Bolo", unit: "UN", sellable: true, workspaceId: ws.id } });
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await POST(postReq({
        customerId, notes: "nota privada de teste",
        items: [{ itemId: item.id, quantity: 1, unitPriceCents: 500 }],
      }));
      expect(response.status).toBe(400);
      expect(await testDb.sale.count()).toBe(0);
      expect(errorLog).not.toHaveBeenCalled();
    } finally {
      errorLog.mockRestore();
    }
  });

  it("recusa venda sem itens", async () => {
    await seedSaleMember();

    const res = await POST(postReq({ customerId, items: [] }));
    expect(res.status).toBe(400);
  });

  it("soldAt no formato YYYY-MM-DD cai no dia calendário correto (sem deslocamento de fuso)", async () => {
    const { ws } = await seedSaleMember();
    const item = await testDb.item.create({ data: { name: "Bolo", unit: "UN", sellable: true, workspaceId: ws.id } });

    const res = await POST(
      postReq({
        customerId,
        customerName: "Nome enviado externamente",
        soldAt: "2026-09-17",
        items: [
          { itemId: item.id, productName: "Bolo", variantId: null, flavorName: null, quantity: 1, unitPriceCents: 1000 },
        ],
      }),
    );
    const body = await res.json();
    expect(res.status).toBe(201);

    const sale = await testDb.sale.findUnique({ where: { id: body.sale.id } });
    expect(sale?.soldAt.getFullYear()).toBe(2026);
    expect(sale?.soldAt.getMonth()).toBe(8);
    expect(sale?.soldAt.getDate()).toBe(17);
  });

  it("recusa soldAt inválido com 400 em vez de estourar erro", async () => {
    await seedSaleMember();

    const res = await POST(
      postReq({
        customerId,
        soldAt: "não-é-uma-data",
        items: [
          { itemId: "algum-id", productName: "Bolo", variantId: null, flavorName: null, quantity: 1, unitPriceCents: 1000 },
        ],
      }),
    );
    const body = await res.json();
    expect(res.status).toBe(400);
    expect(body.error).toBe("Data inválida.");
  });

  it("recusa customerId pertencente a outro workspace", async () => {
    const { ws } = await seedSaleMember();
    const otherWs = await createWorkspace("Loja 2");
    const foreignCustomer = await testDb.customer.create({ data: { name: "Estranho", workspaceId: otherWs.id } });
    const item = await testDb.item.create({ data: { name: "Bolo", unit: "UN", sellable: true, workspaceId: ws.id } });

    const res = await POST(
      postReq({
        customerId: foreignCustomer.id,
        items: [
          { itemId: item.id, productName: "Bolo", variantId: null, flavorName: null, quantity: 1, unitPriceCents: 1000 },
        ],
      }),
    );
    const body = await res.json();
    expect(res.status).toBe(400);
    expect(body.error).toBe("Cliente não encontrado neste workspace.");

    const sales = await testDb.sale.findMany({ where: { workspaceId: ws.id } });
    expect(sales).toHaveLength(0);
  });

  it("cria venda parcelada em 3x com vencimentos mensais", async () => {
    const { ws } = await seedSaleMember();
    const item = await testDb.item.create({
      data: { name: "Bolo", unit: "UN", sellable: true, productionInput: false, workspaceId: ws.id },
    });

    const res = await POST(
      postReq({
        customerId,
        installments: 3,
        forecastPreset: "CUSTOM",
        forecastDate: "2026-10-20",
        items: [{ itemId: item.id, productName: "Bolo", variantId: null, quantity: 1, unitPriceCents: 10000 }],
      }),
    );

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.sale.installments.map((i: { amountCents: number; dueDate: string }) => [i.amountCents, i.dueDate.slice(0, 10)])).toEqual([
      [3333, expect.stringMatching(/^2026-10-2/)],
      [3333, expect.stringMatching(/^2026-11-2/)],
      [3334, expect.stringMatching(/^2026-12-2/)],
    ]);
    const sale = await testDb.sale.findUniqueOrThrow({ where: { id: body.sale.id } });
    expect([sale.status, sale.openCents, sale.installmentCount]).toEqual(["PENDING", 10000, 3]);
  });

  it.each([30, 25, 0, -2, 2.5, "abc", null])("recusa installments inválido (%s)", async (installments) => {
    const { ws } = await seedSaleMember();
    const item = await testDb.item.create({
      data: { name: "Bolo", unit: "UN", sellable: true, productionInput: false, workspaceId: ws.id },
    });
    const res = await POST(
      postReq({ customerId, installments, items: [{ itemId: item.id, productName: "Bolo", variantId: null, quantity: 1, unitPriceCents: 100 }] }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "installments deve ser um inteiro de 1 a 24." });
    expect(await testDb.sale.count({ where: { workspaceId: ws.id } })).toBe(0);
  });
});
