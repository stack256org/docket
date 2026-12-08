import { beforeEach, describe, expect, it, vi } from "vitest";

// A key may call POST /api/v1/customers/change-email only when an admin turned
// that on for it. The column is `api_keys.can_change_customer_email` (default
// false, so every existing key stays without it). Here: the lib reads and writes
// it; the route checks it (api-v1-customer-change-email-route.test.ts).

const mocks = vi.hoisted(() => {
  const state = {
    selected: [] as Record<string, unknown>[],
    inserted: undefined as Record<string, unknown> | undefined,
    updated: undefined as Record<string, unknown> | undefined,
  };
  const db = {
    select: vi.fn(() => ({
      from: () => ({ where: () => ({ limit: async () => state.selected }) }),
    })),
    insert: vi.fn(() => ({
      values: (values: Record<string, unknown>) => {
        state.inserted = values;
        return { returning: async () => [values] };
      },
    })),
    update: vi.fn(() => ({
      set: (values: Record<string, unknown>) => {
        state.updated = values;
        const result = [{ id: "key_1", ...values }];
        const where = Object.assign(Promise.resolve(result), {
          returning: async () => result,
        });
        return { where: () => where };
      },
    })),
  };
  return { state, db };
});

vi.mock("@/lib/db", () => ({ db: mocks.db }));

import { createApiKey, updateApiKey, verifyApiKey } from "@/lib/api-keys";

beforeEach(() => {
  mocks.state.selected = [];
  mocks.state.inserted = undefined;
  mocks.state.updated = undefined;
});

describe("verifyApiKey", () => {
  it("answers the key's permission to change customer emails", async () => {
    mocks.state.selected = [
      {
        id: "key_1",
        name: "Debutify",
        revokedAt: null,
        canChangeCustomerEmail: true,
      },
    ];

    expect(await verifyApiKey("dk_live_x")).toEqual({
      id: "key_1",
      name: "Debutify",
      canChangeCustomerEmail: true,
    });
  });

  it("answers false for a key without it", async () => {
    mocks.state.selected = [
      {
        id: "key_2",
        name: "Site",
        revokedAt: null,
        canChangeCustomerEmail: false,
      },
    ];

    expect(await verifyApiKey("dk_live_y")).toMatchObject({
      canChangeCustomerEmail: false,
    });
  });

  it("answers null for a revoked key", async () => {
    mocks.state.selected = [
      {
        id: "key_3",
        name: "Old",
        revokedAt: new Date(),
        canChangeCustomerEmail: true,
      },
    ];

    expect(await verifyApiKey("dk_live_z")).toBeNull();
  });
});

describe("createApiKey", () => {
  const base = { name: "Site", createdById: "u1", createdByName: "Admin" };

  it("creates a key without the permission by default", async () => {
    await createApiKey(base);

    expect(mocks.state.inserted).toMatchObject({
      canChangeCustomerEmail: false,
    });
  });

  it("stores the permission when asked", async () => {
    await createApiKey({ ...base, canChangeCustomerEmail: true });

    expect(mocks.state.inserted).toMatchObject({
      canChangeCustomerEmail: true,
    });
  });
});

describe("updateApiKey", () => {
  it("changes the permission and nothing else it was not given", async () => {
    await updateApiKey("key_1", { canChangeCustomerEmail: true });

    expect(mocks.state.updated).toEqual({ canChangeCustomerEmail: true });
  });
});
