import { Prisma } from "@prisma/client";

export const CUSTOMER_REQUIRED = "Selecione um cliente cadastrado para a venda.";

export class SaleCustomerError extends Error {}

export function isSaleCustomerLinkError(error: unknown) {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2003" &&
    JSON.stringify(error.meta ?? {}).includes("sale_customerId_fkey")
  );
}

export const CUSTOMER_NOT_FOUND = "Cliente não encontrado neste workspace.";

export async function requireSaleCustomer(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  customerId: string,
) {
  const customer = await tx.customer.findFirst({
    where: { id: customerId, workspaceId },
    select: { id: true, name: true },
  });
  if (!customer) throw new SaleCustomerError(CUSTOMER_NOT_FOUND);
  return customer;
}
