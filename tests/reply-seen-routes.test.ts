import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The two "seen" endpoints: the customer portal's (token) and the public API's
// (key). The stamping rules live in reply-seen.test.ts.

const markRepliesSeen = vi.fn();
const markShownRepliesSeen = vi.fn();
const checkRateLimit = vi.fn();
const forwardMergedTicket = vi.fn();
const resolveMergedTicketId = vi.fn();
const getTicketAgent = vi.fn();
const requireApiKey = vi.fn();
let ticketRows: { id: string }[] = [];

vi.mock("@/lib/tickets/reply-seen", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tickets/reply-seen")>()),
  markRepliesSeen: (...args: unknown[]) => markRepliesSeen(...args),
  markShownRepliesSeen: (...args: unknown[]) => markShownRepliesSeen(...args),
}));
vi.mock("@/lib/realtime", () => ({ publishTicketSeen: vi.fn() }));
vi.mock("@/lib/tickets/merge", () => ({
  forwardMergedTicket: (...args: unknown[]) => forwardMergedTicket(...args),
  resolveMergedTicketId: (...args: unknown[]) => resolveMergedTicketId(...args),
}));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => checkRateLimit(...args),
  getClientIp: () => "1.2.3.4",
}));
vi.mock("@/lib/tickets/agent-session", () => ({
  getTicketAgent: (...args: unknown[]) => getTicketAgent(...args),
}));
vi.mock("@/lib/api-auth", () => ({
  requireApiKey: (...args: unknown[]) => requireApiKey(...args),
}));
vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => ticketRows }) }),
    }),
  },
}));

const request = (url: string, body: unknown) =>
  new NextRequest(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const context = (id: string) => ({ params: Promise.resolve({ id }) });

async function portal(body: unknown, id = "t1") {
  const { POST } = await import("@/app/api/tickets/[id]/seen/route");
  return POST(
    request(`http://localhost/api/tickets/${id}/seen`, body),
    context(id)
  );
}

async function api(body: unknown, id = "t1") {
  const { POST } = await import("@/app/api/v1/tickets/[id]/seen/route");
  return POST(
    request(`http://localhost/api/v1/tickets/${id}/seen`, body),
    context(id)
  );
}

const valid = { token: "tok", commentIds: ["c1", "c2"] };

beforeEach(() => {
  ticketRows = [{ id: "t1" }];
  markRepliesSeen.mockReset().mockResolvedValue(1);
  markShownRepliesSeen.mockReset().mockResolvedValue(1);
  checkRateLimit.mockReset().mockResolvedValue({ allowed: true });
  forwardMergedTicket
    .mockReset()
    .mockImplementation(async (ticketId: string, token: string) => ({
      ticketId,
      token,
    }));
  resolveMergedTicketId
    .mockReset()
    .mockImplementation(async (id: string) => id);
  getTicketAgent.mockReset().mockResolvedValue(null);
  requireApiKey.mockReset().mockResolvedValue({ id: "key_1", name: "D" });
});

describe("POST /api/tickets/[id]/seen", () => {
  it("stamps for a valid token", async () => {
    const response = await portal(valid);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ seen: 1 });
    expect(markShownRepliesSeen).toHaveBeenCalledWith("t1", ["c1", "c2"]);
    expect(markRepliesSeen).not.toHaveBeenCalled();
  });

  it.each([
    ["{not json"],
    ["null"],
    [{}],
    [{ token: "tok" }],
    [{ commentIds: ["c1"] }],
    [{ token: "tok", commentId: "c1" }],
    [{ token: "tok", commentIds: "c1" }],
    [{ token: "tok", commentIds: [] }],
    [{ token: "tok", commentIds: ["c1", ""] }],
    [{ token: "tok", commentIds: ["c1", 7] }],
  ])("answers 400 for the body %j", async (body) => {
    const response = await portal(body);

    expect(response.status).toBe(400);
    expect(markShownRepliesSeen).not.toHaveBeenCalled();
  });

  it("takes as many ids as the page may send and no more", async () => {
    const { MAX_SHOWN_REPLY_IDS } = await import("@/lib/tickets/reply-seen");
    const ids = (count: number) =>
      Array.from({ length: count }, (_, i) => `c${i}`);

    const full = await portal({
      token: "tok",
      commentIds: ids(MAX_SHOWN_REPLY_IDS),
    });
    expect(full.status).toBe(200);

    markShownRepliesSeen.mockClear();
    const over = await portal({
      token: "tok",
      commentIds: ids(MAX_SHOWN_REPLY_IDS + 1),
    });
    expect(over.status).toBe(400);
    expect(markShownRepliesSeen).not.toHaveBeenCalled();
  });

  it("is rate limited per client", async () => {
    checkRateLimit.mockResolvedValue({ allowed: false });

    const response = await portal(valid);

    expect(response.status).toBe(429);
    expect(checkRateLimit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "ticket_seen", key: "1.2.3.4" })
    );
    expect(markShownRepliesSeen).not.toHaveBeenCalled();
  });

  it("refuses a wrong token", async () => {
    ticketRows = [];

    const response = await portal(valid);

    expect(response.status).toBe(404);
    expect(markShownRepliesSeen).not.toHaveBeenCalled();
  });

  it("stamps nothing for a signed-in agent", async () => {
    getTicketAgent.mockResolvedValue({ id: "u1", role: "agent" });

    const response = await portal(valid);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ seen: 0 });
    expect(markShownRepliesSeen).not.toHaveBeenCalled();
  });

  it("forwards a merged ticket", async () => {
    forwardMergedTicket.mockResolvedValue({ ticketId: "t2", token: "tok2" });
    ticketRows = [{ id: "t2" }];

    await portal(valid);

    expect(forwardMergedTicket).toHaveBeenCalledWith("t1", "tok");
    expect(markShownRepliesSeen).toHaveBeenCalledWith("t2", ["c1", "c2"]);
  });

  it("answers 404 for a comment that is not a support reply there", async () => {
    markShownRepliesSeen.mockResolvedValue(null);

    expect((await portal(valid)).status).toBe(404);
  });

  it("answers 500 without leaking the error", async () => {
    markShownRepliesSeen.mockRejectedValue(new Error("secret db detail"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = await portal(valid);
    spy.mockRestore();

    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain("secret");
  });
});

describe("POST /api/v1/tickets/:id/seen", () => {
  it("returns the auth guard's response without touching anything", async () => {
    requireApiKey.mockRejectedValue(new Response("{}", { status: 401 }));

    const response = await api({ commentId: "c1" });

    expect(response.status).toBe(401);
    expect(markRepliesSeen).not.toHaveBeenCalled();
  });

  it.each([
    ["{not json"],
    ["null"],
    [{}],
    [{ commentId: "" }],
    [{ commentId: 7 }],
  ])("answers 400 for the body %j", async (body) => {
    const response = await api(body);

    expect(response.status).toBe(400);
    expect(typeof (await response.json()).error).toBe("string");
    expect(markRepliesSeen).not.toHaveBeenCalled();
  });

  it("answers the number of replies newly marked", async () => {
    markRepliesSeen.mockResolvedValue(0);

    const response = await api({ commentId: "c1" });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ seen: 0 });
  });

  it("forwards a merged ticket", async () => {
    resolveMergedTicketId.mockResolvedValue("t2");

    await api({ commentId: "c1" });

    expect(markRepliesSeen).toHaveBeenCalledWith("t2", "c1");
  });

  it("answers 404 for an unknown ticket or reply", async () => {
    markRepliesSeen.mockResolvedValue(null);

    const response = await api({ commentId: "c1" });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Not found." });
  });
});

describe("API description", () => {
  it("lists the endpoint in the OpenAPI document", async () => {
    const { buildOpenApiSpec } = await import("@/lib/openapi-spec");
    const spec = buildOpenApiSpec("http://localhost") as {
      paths: Record<string, unknown>;
    };

    expect(spec.paths["/api/v1/tickets/{id}/seen"]).toBeDefined();
  });
});
