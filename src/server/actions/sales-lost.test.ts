import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDb, resetDb, createWorkspace } from "@/test/db";
import { seedParceledSale } from "@/test/sales";
import { scopedDb } from "@/server/tenant/extension";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const context = { workspaceId: "", userId: "", blocked: null as { ok: false; error: string } | null };
const race = { beforeLock: null as null | (() => Promise<unknown>) };

vi.mock("@/server/tenant/context", () => ({
  getScopedDb: async () => ({ workspaceId: context.workspaceId, userId: context.userId, role: "OWNER", db: scopedDb(context.workspaceId) }),
  writeBlocked: async () => context.blocked,
}));

vi.mock("@/server/sales/partial-payment", async (original) => {
  const actual = await original<typeof import("@/server/sales/partial-payment")>();
  return {
    ...actual,
    lockSales: async (...args: Parameters<typeof actual.lockSales>) => {
      const hook = race.beforeLock;
      race.beforeLock = null;
      if (hook) await hook();
      return actual.lockSales(...args);
    },
  };
});

const { markSaleLost, reopenSale, markCustomerOpenSalesLost } = await import("./sales-lost");
const { LOST_SALES_DISABLED } = await import("@/lib/lost-sales");
const { payInstallments } = await import("./sales");

const NOT_PENDING = "Só dá para marcar como perdida uma venda com valor em aberto.";
const NOT_FOUND = "Venda não encontrada.";
const INVALID = "Dados inválidos. Confira de novo.";
const READ_ONLY = { ok: false, error: "Somente leitura." } as const;

const past = new Date(Date.now() - 10 * 86400000);
const future = new Date(Date.now() + 20 * 86400000);

async function partialSale(customerId: string | null = null) {
  return seedParceledSale({
    workspaceId: context.workspaceId,
    customerId,
    parcels: [
      { amountCents: 1000, dueDate: past, paidAt: past },
      { amountCents: 2000, dueDate: past },
      { amountCents: 3000, dueDate: future },
    ],
  });
}

async function paidSale(customerId: string | null = null) {
  return seedParceledSale({ workspaceId: context.workspaceId, customerId, parcels: [{ amountCents: 4000, dueDate: past, paidAt: past }] });
}

async function saved(saleId: string) {
  return testDb.sale.findUniqueOrThrow({ where: { id: saleId }, include: { installments: { orderBy: { number: "asc" } } } });
}

beforeEach(async () => {
  await resetDb();
  race.beforeLock = null;
  context.blocked = null;
  context.workspaceId = (await createWorkspace("Perdas")).id;
  context.userId = "u-perdas";
  vi.stubEnv("LOST_SALES_ENABLED", "true");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("flag LOST_SALES_ENABLED", () => {
  it.each(["", "false", "1", "TRUE", " true"])("com valor %j as três actions recusam e nada muda", async (value) => {
    vi.stubEnv("LOST_SALES_ENABLED", value);
    const customer = await testDb.customer.create({ data: { name: "Ana", workspaceId: context.workspaceId } });
    const sale = await partialSale(customer.id);
    const lost = await partialSale();
    await testDb.sale.update({ where: { id: lost.id }, data: { status: "LOST", lostAt: new Date() } });

    expect(await markSaleLost({ saleId: sale.id, expectedOpenCents: 5000 })).toEqual({ ok: false, error: LOST_SALES_DISABLED });
    expect(await reopenSale(lost.id)).toEqual({ ok: false, error: LOST_SALES_DISABLED });
    expect(await markCustomerOpenSalesLost({ customerId: customer.id, expected: { count: 1, totalCents: 5000 } })).toEqual({
      ok: false,
      error: LOST_SALES_DISABLED,
    });
    expect((await saved(sale.id)).status).toBe("PENDING");
    expect((await saved(lost.id)).status).toBe("LOST");
  });

  it("variável ausente também desliga", async () => {
    vi.stubEnv("LOST_SALES_ENABLED", undefined);
    const sale = await partialSale();
    expect(await markSaleLost({ saleId: sale.id, expectedOpenCents: 5000 })).toEqual({ ok: false, error: LOST_SALES_DISABLED });
  });
});

describe("markSaleLost", () => {
  it("marca a venda pendente como perdida sem mexer nas parcelas nem no valor em aberto", async () => {
    const sale = await partialSale();

    const res = await markSaleLost({ saleId: sale.id, expectedOpenCents: 5000 });

    expect(res).toEqual({ ok: true, data: { lostCents: 5000 } });
    const after = await saved(sale.id);
    expect(after.status).toBe("LOST");
    expect(after.lostAt).toBeInstanceOf(Date);
    expect(after.openCents).toBe(5000);
    expect(after.paidAt).toBeNull();
    expect(after.installments.map((i) => [i.amountCents, i.paidAt !== null])).toEqual([
      [1000, true],
      [2000, false],
      [3000, false],
    ]);
  });

  it("recusa venda paga", async () => {
    const sale = await paidSale();
    expect(await markSaleLost({ saleId: sale.id, expectedOpenCents: 0 })).toEqual({ ok: false, error: NOT_PENDING });
    expect((await saved(sale.id)).status).toBe("PAID");
  });

  it("recusa venda já perdida e mantém o lostAt original", async () => {
    const sale = await partialSale();
    await markSaleLost({ saleId: sale.id, expectedOpenCents: 5000 });
    const first = (await saved(sale.id)).lostAt;

    expect(await markSaleLost({ saleId: sale.id, expectedOpenCents: 5000 })).toEqual({ ok: false, error: "Esta venda já está perdida." });
    expect((await saved(sale.id)).lostAt).toEqual(first);
  });

  it("recusa quando o valor em aberto mudou desde a confirmação", async () => {
    const sale = await partialSale();
    expect(await markSaleLost({ saleId: sale.id, expectedOpenCents: 6000 })).toEqual({
      ok: false,
      error: "O valor em aberto desta venda mudou. Confira de novo.",
    });
    expect((await saved(sale.id)).status).toBe("PENDING");
  });

  it("recusa venda de outro workspace", async () => {
    const other = await createWorkspace("Outro");
    const sale = await seedParceledSale({ workspaceId: other.id, parcels: [{ amountCents: 2000, dueDate: past }] });
    expect(await markSaleLost({ saleId: sale.id, expectedOpenCents: 2000 })).toEqual({ ok: false, error: NOT_FOUND });
    expect((await saved(sale.id)).status).toBe("PENDING");
  });

  it("recusa quando a conta está só leitura", async () => {
    context.blocked = { ok: false, error: "Somente leitura." };
    const sale = await partialSale();
    expect(await markSaleLost({ saleId: sale.id, expectedOpenCents: 5000 })).toEqual({ ok: false, error: "Somente leitura." });
    expect((await saved(sale.id)).status).toBe("PENDING");
  });

  it("pagamento que comita antes do lock deixa a venda paga e a perda é recusada", async () => {
    const sale = await partialSale();
    race.beforeLock = async () => {
      await testDb.saleInstallment.updateMany({ where: { saleId: sale.id }, data: { paidAt: new Date() } });
      await testDb.sale.update({ where: { id: sale.id }, data: { status: "PAID", openCents: 0, paidAt: new Date() } });
    };

    expect(await markSaleLost({ saleId: sale.id, expectedOpenCents: 5000 })).toEqual({ ok: false, error: NOT_PENDING });
    const after = await saved(sale.id);
    expect(after.status).toBe("PAID");
    expect(after.lostAt).toBeNull();
  });

  it("recebimento parcial que comita antes do lock muda o em aberto e a perda é recusada", async () => {
    const sale = await partialSale();
    race.beforeLock = async () => {
      await testDb.saleInstallment.update({ where: { id: sale.installments[1].id }, data: { paidAt: new Date() } });
      await testDb.sale.update({ where: { id: sale.id }, data: { openCents: 3000 } });
    };

    expect(await markSaleLost({ saleId: sale.id, expectedOpenCents: 5000 })).toEqual({
      ok: false,
      error: "O valor em aberto desta venda mudou. Confira de novo.",
    });
    expect((await saved(sale.id)).status).toBe("PENDING");
  });
});

describe("reopenSale", () => {
  it("devolve a venda perdida para pendente com as mesmas parcelas", async () => {
    const sale = await partialSale();
    await markSaleLost({ saleId: sale.id, expectedOpenCents: 5000 });

    expect(await reopenSale(sale.id)).toEqual({ ok: true });
    const after = await saved(sale.id);
    expect(after.status).toBe("PENDING");
    expect(after.lostAt).toBeNull();
    expect(after.openCents).toBe(5000);
    expect(after.installments.map((i) => [i.amountCents, i.dueDate?.getTime(), i.paidAt !== null])).toEqual(
      sale.installments.map((i) => [i.amountCents, i.dueDate?.getTime(), i.paidAt !== null]),
    );
  });

  it("recusa venda que não está perdida", async () => {
    const pending = await partialSale();
    const paid = await paidSale();
    expect(await reopenSale(pending.id)).toEqual({ ok: false, error: "Esta venda não está perdida." });
    expect(await reopenSale(paid.id)).toEqual({ ok: false, error: "Esta venda não está perdida." });
    expect((await saved(paid.id)).status).toBe("PAID");
  });

  it("recusa venda de outro workspace", async () => {
    const other = await createWorkspace("Outro");
    const sale = await seedParceledSale({ workspaceId: other.id, parcels: [{ amountCents: 2000, dueDate: past }] });
    await testDb.sale.update({ where: { id: sale.id }, data: { status: "LOST", lostAt: new Date() } });
    expect(await reopenSale(sale.id)).toEqual({ ok: false, error: NOT_FOUND });
    expect((await saved(sale.id)).status).toBe("LOST");
  });

  it("reabertura que comita antes do lock faz a segunda recusar", async () => {
    const sale = await partialSale();
    await markSaleLost({ saleId: sale.id, expectedOpenCents: 5000 });
    race.beforeLock = async () => {
      await testDb.sale.update({ where: { id: sale.id }, data: { status: "PENDING", lostAt: null } });
    };
    expect(await reopenSale(sale.id)).toEqual({ ok: false, error: "Esta venda não está perdida." });
  });

  it("ciclo perde, reabre e perde de novo", async () => {
    const sale = await partialSale();
    for (let round = 0; round < 2; round += 1) {
      expect(await markSaleLost({ saleId: sale.id, expectedOpenCents: 5000 })).toMatchObject({ ok: true });
      expect((await saved(sale.id)).status).toBe("LOST");
      expect(await reopenSale(sale.id)).toEqual({ ok: true });
      expect((await saved(sale.id)).status).toBe("PENDING");
    }
    expect(await markSaleLost({ saleId: sale.id, expectedOpenCents: 5000 })).toMatchObject({ ok: true });
    expect((await saved(sale.id)).status).toBe("LOST");
  });
});

describe("markCustomerOpenSalesLost", () => {
  it("marca todas as vendas pendentes do cliente e só elas", async () => {
    const ana = await testDb.customer.create({ data: { name: "Ana", workspaceId: context.workspaceId } });
    const bia = await testDb.customer.create({ data: { name: "Bia", workspaceId: context.workspaceId } });
    const a1 = await partialSale(ana.id);
    const a2 = await seedParceledSale({ workspaceId: context.workspaceId, customerId: ana.id, parcels: [{ amountCents: 700, dueDate: future }] });
    const aPaid = await paidSale(ana.id);
    const aLost = await partialSale(ana.id);
    await testDb.sale.update({ where: { id: aLost.id }, data: { status: "LOST", lostAt: past } });
    const b1 = await partialSale(bia.id);

    const res = await markCustomerOpenSalesLost({ customerId: ana.id, expected: { count: 2, totalCents: 5700 } });

    expect(res).toEqual({ ok: true, data: { count: 2, totalCents: 5700 } });
    expect((await saved(a1.id)).status).toBe("LOST");
    expect((await saved(a2.id)).status).toBe("LOST");
    expect((await saved(aPaid.id)).status).toBe("PAID");
    expect((await saved(aLost.id)).lostAt).toEqual(past);
    expect((await saved(b1.id)).status).toBe("PENDING");
  });

  it("recusa quando o cliente não tem venda em aberto", async () => {
    const ana = await testDb.customer.create({ data: { name: "Ana", workspaceId: context.workspaceId } });
    await paidSale(ana.id);
    expect(await markCustomerOpenSalesLost({ customerId: ana.id, expected: { count: 0, totalCents: 0 } })).toEqual({
      ok: false,
      error: "Este cliente não tem vendas em aberto.",
    });
  });

  it("recusa quando as vendas mudaram desde a confirmação e não marca nenhuma", async () => {
    const ana = await testDb.customer.create({ data: { name: "Ana", workspaceId: context.workspaceId } });
    const a1 = await partialSale(ana.id);
    const a2 = await partialSale(ana.id);

    expect(await markCustomerOpenSalesLost({ customerId: ana.id, expected: { count: 1, totalCents: 5000 } })).toEqual({
      ok: false,
      error: "As vendas em aberto deste cliente mudaram. Confira de novo.",
    });
    expect(await markCustomerOpenSalesLost({ customerId: ana.id, expected: { count: 2, totalCents: 9000 } })).toEqual({
      ok: false,
      error: "As vendas em aberto deste cliente mudaram. Confira de novo.",
    });
    expect((await saved(a1.id)).status).toBe("PENDING");
    expect((await saved(a2.id)).status).toBe("PENDING");
  });

  it("pagamento que comita antes do lock faz recusar tudo", async () => {
    const ana = await testDb.customer.create({ data: { name: "Ana", workspaceId: context.workspaceId } });
    const a1 = await partialSale(ana.id);
    const a2 = await partialSale(ana.id);
    race.beforeLock = async () => {
      await testDb.saleInstallment.updateMany({ where: { saleId: a1.id }, data: { paidAt: new Date() } });
      await testDb.sale.update({ where: { id: a1.id }, data: { status: "PAID", openCents: 0, paidAt: new Date() } });
    };

    expect(await markCustomerOpenSalesLost({ customerId: ana.id, expected: { count: 2, totalCents: 10000 } })).toEqual({
      ok: false,
      error: "As vendas em aberto deste cliente mudaram. Confira de novo.",
    });
    expect((await saved(a1.id)).status).toBe("PAID");
    expect((await saved(a2.id)).status).toBe("PENDING");
  });

  it("nova venda criada antes do lock faz recusar", async () => {
    const ana = await testDb.customer.create({ data: { name: "Ana", workspaceId: context.workspaceId } });
    const a1 = await partialSale(ana.id);
    race.beforeLock = async () => {
      await partialSale(ana.id);
    };

    expect(await markCustomerOpenSalesLost({ customerId: ana.id, expected: { count: 1, totalCents: 5000 } })).toEqual({
      ok: false,
      error: "As vendas em aberto deste cliente mudaram. Confira de novo.",
    });
    expect((await saved(a1.id)).status).toBe("PENDING");
  });

  it("recusa cliente de outro workspace", async () => {
    const other = await createWorkspace("Outro");
    const stranger = await testDb.customer.create({ data: { name: "Zé", workspaceId: other.id } });
    const sale = await seedParceledSale({ workspaceId: other.id, customerId: stranger.id, parcels: [{ amountCents: 2000, dueDate: past }] });
    expect(await markCustomerOpenSalesLost({ customerId: stranger.id, expected: { count: 1, totalCents: 2000 } })).toEqual({
      ok: false,
      error: "Este cliente não tem vendas em aberto.",
    });
    expect((await saved(sale.id)).status).toBe("PENDING");
  });
});

describe("gates comuns", () => {
  it("só leitura recusa as três actions e nada muda", async () => {
    context.blocked = READ_ONLY;
    const ana = await testDb.customer.create({ data: { name: "Ana", workspaceId: context.workspaceId } });
    const pending = await partialSale(ana.id);
    const lost = await partialSale();
    await testDb.sale.update({ where: { id: lost.id }, data: { status: "LOST", lostAt: past } });

    expect(await reopenSale(lost.id)).toEqual(READ_ONLY);
    expect(await markCustomerOpenSalesLost({ customerId: ana.id, expected: { count: 1, totalCents: 5000 } })).toEqual(READ_ONLY);
    expect((await saved(lost.id)).status).toBe("LOST");
    expect((await saved(pending.id)).status).toBe("PENDING");
  });

  it("entrada malformada é recusada como inválida", async () => {
    const sale = await partialSale();
    expect(await markSaleLost({ saleId: sale.id, expectedOpenCents: 1.5 })).toEqual({ ok: false, error: INVALID });
    expect(await markSaleLost({ saleId: "", expectedOpenCents: 5000 })).toEqual({ ok: false, error: INVALID });
    expect(await reopenSale("")).toEqual({ ok: false, error: INVALID });
    expect(
      await markCustomerOpenSalesLost({ customerId: "c", expected: { count: 1.5, totalCents: 5000 } }),
    ).toEqual({ ok: false, error: INVALID });
    expect((await saved(sale.id)).status).toBe("PENDING");
  });
});

describe("corrida real entre perder e receber", () => {
  it.each([1, 2, 3])("rodada %i: só uma das duas vence e o estado fica coerente", async () => {
    const sale = await partialSale();
    const openIds = sale.installments.filter((i) => i.paidAt === null).map((i) => i.id);

    const [lost, paid] = await Promise.all([
      markSaleLost({ saleId: sale.id, expectedOpenCents: 5000 }),
      payInstallments(openIds),
    ]);

    expect([lost.ok, paid.ok].filter(Boolean)).toHaveLength(1);
    const after = await saved(sale.id);
    if (lost.ok) {
      expect(paid).toEqual({ ok: false, error: "Venda perdida. Reabra a venda antes de alterar." });
      expect(after.status).toBe("LOST");
      expect(after.installments.filter((i) => i.paidAt === null)).toHaveLength(2);
    } else {
      expect(lost).toEqual({ ok: false, error: NOT_PENDING });
      expect(after.status).toBe("PAID");
      expect(after.lostAt).toBeNull();
    }
  });
});
