import { describe, expect, it, vi } from "vitest";
import { searchCustomersPage } from "./customers";

const { findMany } = vi.hoisted(() => ({ findMany: vi.fn() }));

vi.mock("@/server/tenant/context", () => ({
  getWorkspaceDb: async () => ({ customer: { findMany } }),
}));

describe("searchCustomersPage", () => {
  it("avança além dos primeiros 20 nomes e identifica a última página", async () => {
    const customers = Array.from({ length: 20 }, (_, index) => ({
      id: `ana-${index}`,
      name: "Ana",
      email: null,
      phone: null,
      sector: null,
    }));
    const bruno = { ...customers[0], id: "bruno", name: "Bruno" };
    const rows = [...customers, bruno];
    findMany.mockImplementation(async ({ skip, take }) => rows.slice(skip, skip + take));

    expect(await searchCustomersPage(undefined)).toEqual({ items: customers, hasMore: true });
    expect(await searchCustomersPage(undefined, 2)).toEqual({ items: [bruno], hasMore: false });
    expect(findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      orderBy: [{ name: "asc" }, { id: "asc" }],
    }));
  });
});
