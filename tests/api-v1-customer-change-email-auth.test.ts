import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// POST /api/v1/customers/change-email takes the same API key as every other
// /api/v1 route: any active key may call it, a revoked or unknown one gets 401.
// There is no per-key permission. This runs the real requireApiKey, with only
// the key lookup mocked (the route's other behavior is in
// api-v1-customer-change-email-route.test.ts).

const verifyApiKey = vi.fn();
const checkRateLimit = vi.fn();
const changeCustomerEmail = vi.fn();

vi.mock("@/lib/api-keys", () => ({
  verifyApiKey: (...args: unknown[]) => verifyApiKey(...args),
}));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => checkRateLimit(...args),
}));
vi.mock("@/lib/customer-email-change", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/customer-email-change")>()),
  changeCustomerEmail: (...args: unknown[]) => changeCustomerEmail(...args),
}));
vi.mock("@/lib/db", () => ({ db: {} }));

function call(authorization?: string) {
  return import("@/app/api/v1/customers/change-email/route").then(({ POST }) =>
    POST(
      new NextRequest("http://localhost/api/v1/customers/change-email", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(authorization ? { authorization } : {}),
        },
        body: JSON.stringify({ from: "a@x.co", to: "b@x.co" }),
      })
    )
  );
}

beforeEach(() => {
  verifyApiKey.mockReset();
  checkRateLimit.mockReset();
  checkRateLimit.mockResolvedValue({ allowed: true });
  changeCustomerEmail.mockReset();
  changeCustomerEmail.mockResolvedValue({
    result: "renamed",
    customerId: "c1",
  });
});

describe("POST /api/v1/customers/change-email, API key", () => {
  it("lets any active key change a customer's email", async () => {
    verifyApiKey.mockResolvedValue({ id: "key_1", name: "Site" });

    const response = await call("Bearer dk_live_active");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      result: "renamed",
      customerId: "c1",
    });
    expect(changeCustomerEmail).toHaveBeenCalledWith(
      { from: "a@x.co", to: "b@x.co" },
      { id: "key_1", name: "Site" }
    );
  });

  it("answers 401 for a revoked or unknown key", async () => {
    verifyApiKey.mockResolvedValue(null);

    const response = await call("Bearer dk_live_revoked");

    expect(response.status).toBe(401);
    expect(checkRateLimit).not.toHaveBeenCalled();
    expect(changeCustomerEmail).not.toHaveBeenCalled();
  });

  it("answers 401 without a key", async () => {
    const response = await call();

    expect(response.status).toBe(401);
    expect(verifyApiKey).not.toHaveBeenCalled();
    expect(changeCustomerEmail).not.toHaveBeenCalled();
  });
});
