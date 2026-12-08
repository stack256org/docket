import { inspect } from "node:util";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// POST /api/v1/customers/change-email: the HTTP shell around
// changeCustomerEmail (tested in customer-email-change.test.ts). Covers auth,
// the rate limit, body validation and that the lib's answer goes out unchanged.

const requireApiKey = vi.fn();
const checkRateLimit = vi.fn();
const changeCustomerEmail = vi.fn();

vi.mock("@/lib/api-auth", () => ({
  requireApiKey: (...args: unknown[]) => requireApiKey(...args),
}));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => checkRateLimit(...args),
}));
vi.mock("@/lib/customer-email-change", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/customer-email-change")>()),
  changeCustomerEmail: (...args: unknown[]) => changeCustomerEmail(...args),
}));
vi.mock("@/lib/db", () => ({ db: {} }));

function call(body: unknown, raw?: string) {
  return import("@/app/api/v1/customers/change-email/route").then(({ POST }) =>
    POST(
      new NextRequest("http://localhost/api/v1/customers/change-email", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: raw ?? JSON.stringify(body),
      })
    )
  );
}

beforeEach(() => {
  requireApiKey.mockReset();
  requireApiKey.mockResolvedValue({
    id: "key_1",
    name: "Debutify",
    canChangeCustomerEmail: true,
  });
  checkRateLimit.mockReset();
  checkRateLimit.mockResolvedValue({ allowed: true });
  changeCustomerEmail.mockReset();
  changeCustomerEmail.mockResolvedValue({ result: "none" });
});

describe("POST /api/v1/customers/change-email", () => {
  it("returns the auth guard's response without touching anything", async () => {
    requireApiKey.mockRejectedValue(
      new Response(JSON.stringify({ error: "Invalid or revoked API key." }), {
        status: 401,
      })
    );

    const response = await call({ from: "a@x.co", to: "b@x.co" });

    expect(response.status).toBe(401);
    expect(checkRateLimit).not.toHaveBeenCalled();
    expect(changeCustomerEmail).not.toHaveBeenCalled();
  });

  it.each([
    [{ id: "key_1", name: "Debutify", canChangeCustomerEmail: false }],
    [{ id: "key_1", name: "Debutify" }],
  ])("answers 403 for a key without the permission: %j", async (key) => {
    requireApiKey.mockResolvedValue(key);

    const response = await call({ from: "a@x.co", to: "b@x.co" });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: "This API key can't change customer emails.",
    });
    expect(checkRateLimit).not.toHaveBeenCalled();
    expect(changeCustomerEmail).not.toHaveBeenCalled();
  });

  it("rate limits per API key", async () => {
    checkRateLimit.mockResolvedValue({ allowed: false });

    const response = await call({ from: "a@x.co", to: "b@x.co" });

    expect(response.status).toBe(429);
    expect(checkRateLimit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "api_customer_change_email",
        key: "key_1",
      })
    );
    expect(changeCustomerEmail).not.toHaveBeenCalled();
  });

  it("answers 400 for a body that is not JSON", async () => {
    const response = await call(null, "{not json");

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid JSON body." });
  });

  it("answers 400 for an invalid address", async () => {
    const response = await call({ from: "nope", to: "b@x.co" });

    expect(response.status).toBe(400);
    expect(typeof (await response.json()).error).toBe("string");
    expect(changeCustomerEmail).not.toHaveBeenCalled();
  });

  it("answers 400 when from equals to", async () => {
    const response = await call({ from: "a@x.co", to: "A@x.co" });

    expect(response.status).toBe(400);
    expect(changeCustomerEmail).not.toHaveBeenCalled();
  });

  it.each([
    [{ result: "none" }],
    [{ result: "renamed", customerId: "c1" }],
    [{ result: "merged", customerId: "c2", moved: 3 }],
    [{ result: "already", customerId: "c1" }],
  ])("passes the answer through as 200: %j", async (answer) => {
    changeCustomerEmail.mockResolvedValue(answer);

    const response = await call({ from: " A@x.co ", to: "b@x.co" });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(answer);
    expect(changeCustomerEmail).toHaveBeenCalledWith(
      { from: "a@x.co", to: "b@x.co" },
      expect.objectContaining({ id: "key_1", name: "Debutify" })
    );
  });

  it("answers 400 when the lib refuses the change", async () => {
    changeCustomerEmail.mockResolvedValue({
      result: "refused",
      error: "This change can't be undone.",
    });

    const response = await call({ from: "a@x.co", to: "b@x.co" });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "This change can't be undone.",
    });
  });

  it("answers 500 without leaking the error when the change throws", async () => {
    changeCustomerEmail.mockRejectedValue(new Error("secret db detail"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = await call({ from: "a@x.co", to: "b@x.co" });
    spy.mockRestore();

    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain("secret");
  });

  it("logs only the error code and constraint, never the message or an address", async () => {
    // A unique violation's message names the offending value: (email)=(a@x.co).
    const failure = Object.assign(
      new Error('duplicate key value (email)=(a@x.co) failed for "b@x.co"'),
      { code: "23505", constraint: "customer_aliases_email_idx" }
    );
    changeCustomerEmail.mockRejectedValue(
      Object.assign(new Error("Failed query: insert ... params: a@x.co"), {
        cause: failure,
      })
    );
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await call({ from: "a@x.co", to: "b@x.co" });
    // inspect() prints an Error's message and stack too, which JSON.stringify
    // would hide, so this sees everything the console would have shown.
    const logged = inspect(spy.mock.calls, { depth: 10 });
    spy.mockRestore();

    expect(logged).toContain("23505");
    expect(logged).toContain("customer_aliases_email_idx");
    expect(logged).not.toContain("a@x.co");
    expect(logged).not.toContain("b@x.co");
    expect(logged).not.toContain("duplicate key");
  });
});
