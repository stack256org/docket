import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// /api/admin/api-keys: create, list and edit keys. A key carries a name and an
// optional portal URL template, and no per-endpoint permission: every active key
// may call every /api/v1 route.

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
  });
});

describe("POST /api/admin/api-keys", () => {
  it("creates a key and returns its secret once", async () => {
    const { POST } = await import("@/app/api/admin/api-keys/route");

    const response = await POST(post({ name: "Debutify" }));

    expect(response.status).toBe(201);
    expect(createApiKey).toHaveBeenCalledWith({
      name: "Debutify",
      createdById: "u1",
      createdByName: "Admin",
      portalUrlTemplate: null,
    });
    expect(await response.json()).toMatchObject({
      id: "key_1",
      rawKey: "dk_live_secret",
    });
  });

  it("rejects a name that is too short", async () => {
    const { POST } = await import("@/app/api/admin/api-keys/route");

    const response = await POST(post({ name: "x" }));

    expect(response.status).toBe(400);
    expect(createApiKey).not.toHaveBeenCalled();
  });
});

describe("GET /api/admin/api-keys", () => {
  it("lists the keys without a permission field", async () => {
    listApiKeys.mockResolvedValue([
      {
        id: "key_1",
        name: "Debutify",
        keyPrefix: "dk_live_abcdefgh",
        createdByName: "Admin",
        portalUrlTemplate: null,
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

    const [key] = await response.json();
    expect(Object.keys(key).sort()).toEqual([
      "createdAt",
      "createdByName",
      "id",
      "keyPrefix",
      "lastUsedAt",
      "name",
      "portalUrlTemplate",
      "revokedAt",
    ]);
  });
});

describe("PATCH /api/admin/api-keys/:id", () => {
  it("renames a key", async () => {
    const { PATCH } = await import("@/app/api/admin/api-keys/[id]/route");

    const response = await PATCH(patch({ name: "Renamed key" }), params);

    expect(response.status).toBe(200);
    expect(updateApiKey).toHaveBeenCalledWith("key_1", { name: "Renamed key" });
  });
});
