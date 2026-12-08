import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// /api/admin/api-keys: the admin sets the per-key permission to change
// customer emails when creating or editing a key. It must be a real boolean.

const listApiKeys = vi.fn();
const createApiKey = vi.fn();
const updateApiKey = vi.fn();

vi.mock("@/lib/api-keys", () => ({
  listApiKeys: (...args: unknown[]) => listApiKeys(...args),
  createApiKey: (...args: unknown[]) => createApiKey(...args),
  updateApiKey: (...args: unknown[]) => updateApiKey(...args),
  revokeApiKey: vi.fn(),
}));
vi.mock("@/lib/audit", () => ({ audit: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: { api: {} } }));
vi.mock("@/lib/db", () => ({ db: {} }));

const adminHeaders = {
  "x-user-id": "u1",
  "x-user-role": "admin",
  "x-user-name": "Admin",
  "x-user-email": "admin@example.com",
};

function post(body: unknown) {
  return new NextRequest("http://localhost/api/admin/api-keys", {
    method: "POST",
    headers: { ...adminHeaders, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function patch(body: unknown) {
  return new NextRequest("http://localhost/api/admin/api-keys/key_1", {
    method: "PATCH",
    headers: { ...adminHeaders, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const params = { params: Promise.resolve({ id: "key_1" }) };

beforeEach(() => {
  listApiKeys.mockReset();
  createApiKey.mockReset();
  createApiKey.mockResolvedValue({
    record: {
      id: "key_1",
      name: "Debutify",
      keyPrefix: "dk_live_abcdefgh",
      portalUrlTemplate: null,
      canChangeCustomerEmail: true,
      createdAt: new Date(),
    },
    rawKey: "dk_live_secret",
  });
  updateApiKey.mockReset();
  updateApiKey.mockResolvedValue({
    id: "key_1",
    name: "Debutify",
    keyPrefix: "dk_live_abcdefgh",
    portalUrlTemplate: null,
    canChangeCustomerEmail: true,
  });
});

describe("POST /api/admin/api-keys", () => {
  it("creates a key with the permission when the body says so", async () => {
    const { POST } = await import("@/app/api/admin/api-keys/route");

    const response = await POST(
      post({ name: "Debutify", canChangeCustomerEmail: true })
    );

    expect(response.status).toBe(201);
    expect(createApiKey).toHaveBeenCalledWith(
      expect.objectContaining({ canChangeCustomerEmail: true })
    );
    expect(await response.json()).toMatchObject({
      canChangeCustomerEmail: true,
    });
  });

  it("creates a key without it when the body says nothing", async () => {
    const { POST } = await import("@/app/api/admin/api-keys/route");

    await POST(post({ name: "Marketing site" }));

    expect(createApiKey).toHaveBeenCalledWith(
      expect.objectContaining({ canChangeCustomerEmail: false })
    );
  });

  it.each(["yes", 1, null])("rejects %j as the permission", async (value) => {
    const { POST } = await import("@/app/api/admin/api-keys/route");

    const response = await POST(
      post({ name: "Debutify", canChangeCustomerEmail: value })
    );

    expect(response.status).toBe(400);
    expect(createApiKey).not.toHaveBeenCalled();
  });
});

describe("GET /api/admin/api-keys", () => {
  it("lists the permission of every key", async () => {
    listApiKeys.mockResolvedValue([
      {
        id: "key_1",
        name: "Debutify",
        keyPrefix: "dk_live_abcdefgh",
        createdByName: "Admin",
        portalUrlTemplate: null,
        canChangeCustomerEmail: true,
        lastUsedAt: null,
        revokedAt: null,
        createdAt: new Date(),
      },
    ]);
    const { GET } = await import("@/app/api/admin/api-keys/route");

    const response = await GET(
      new NextRequest("http://localhost/api/admin/api-keys", {
        headers: adminHeaders,
      })
    );

    expect(await response.json()).toMatchObject([
      { id: "key_1", canChangeCustomerEmail: true },
    ]);
  });
});

describe("PATCH /api/admin/api-keys/:id", () => {
  it("turns the permission on or off", async () => {
    const { PATCH } = await import("@/app/api/admin/api-keys/[id]/route");

    const response = await PATCH(
      patch({ canChangeCustomerEmail: false }),
      params
    );

    expect(response.status).toBe(200);
    expect(updateApiKey).toHaveBeenCalledWith("key_1", {
      canChangeCustomerEmail: false,
    });
  });

  it("leaves the permission alone when the body does not mention it", async () => {
    const { PATCH } = await import("@/app/api/admin/api-keys/[id]/route");

    await PATCH(patch({ name: "Renamed key" }), params);

    expect(updateApiKey).toHaveBeenCalledWith("key_1", { name: "Renamed key" });
  });

  it("rejects a permission that is not a boolean", async () => {
    const { PATCH } = await import("@/app/api/admin/api-keys/[id]/route");

    const response = await PATCH(
      patch({ canChangeCustomerEmail: "true" }),
      params
    );

    expect(response.status).toBe(400);
    expect(updateApiKey).not.toHaveBeenCalled();
  });
});
