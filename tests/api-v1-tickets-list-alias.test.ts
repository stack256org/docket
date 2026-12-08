import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// GET /api/v1/tickets?email= resolves an alias address (a customer's old email
// after a change) to the same customer, so the old address still lists tickets.

const requireApiKey = vi.fn();
const findCustomerByEmail = vi.fn();
const wheres: SQL[] = [];

vi.mock("@/lib/api-auth", () => ({
  requireApiKey: (...args: unknown[]) => requireApiKey(...args),
}));
vi.mock("@/lib/customers", () => ({
  findCustomerByEmail: (...args: unknown[]) => findCustomerByEmail(...args),
}));
vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: (condition: SQL) => {
          wheres.push(condition);
          return {
            orderBy: () => ({
              limit: () => ({ offset: async () => [] }),
            }),
            // Intentionally a thenable, like Drizzle's query builders.
            // biome-ignore lint/suspicious/noThenProperty: mimics Drizzle.
            then: (resolve: (rows: unknown[]) => unknown) =>
              resolve([{ total: 0 }]),
          };
        },
      }),
    }),
  },
}));

const dialect = new PgDialect();

function call(email: string) {
  return import("@/app/api/v1/tickets/route").then(({ GET }) =>
    GET(
      new NextRequest(
        `http://localhost/api/v1/tickets?email=${encodeURIComponent(email)}`
      )
    )
  );
}

beforeEach(() => {
  requireApiKey.mockReset();
  requireApiKey.mockResolvedValue({ id: "key_1", name: "k" });
  findCustomerByEmail.mockReset();
  wheres.length = 0;
});

describe("GET /api/v1/tickets?email=", () => {
  it("lists the tickets of the customer an alias address resolves to", async () => {
    findCustomerByEmail.mockResolvedValue({
      via: "alias",
      customer: { id: "c1", email: "new@example.com" },
    });

    const response = await call("Old@Example.com");

    expect(response.status).toBe(200);
    expect(findCustomerByEmail).toHaveBeenCalledWith("Old@Example.com");
    const { params } = dialect.sqlToQuery(wheres[0]);
    expect(params).toContain("c1");
  });

  it("answers an empty list when no customer or alias matches", async () => {
    findCustomerByEmail.mockResolvedValue(null);

    const response = await call("nobody@example.com");

    expect(await response.json()).toEqual({
      tickets: [],
      pagination: { page: 1, perPage: 50, total: 0, totalPages: 0 },
    });
    expect(wheres).toHaveLength(0);
  });
});
