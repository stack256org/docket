import { beforeEach, describe, expect, it, vi } from "vitest";

// The "we received your ticket" email goes to the customer's CURRENT address.
// When the form was filled in with a former address (an alias, see
// POST /api/v1/customers/change-email), the customer still reads mail at the
// new one, so that is where the email must go.

const mocks = vi.hoisted(() => {
  const thenable = (value: unknown) => {
    const chain: Record<string, unknown> = {
      returning: async () => value,
      from: () => chain,
      where: () => chain,
      values: () => chain,
    };
    // biome-ignore lint/suspicious/noThenProperty: mimics Drizzle's awaitable builders.
    chain.then = (resolve: (v: unknown) => unknown) =>
      Promise.resolve(value).then(resolve);
    return chain;
  };
  return {
    enqueueEmail: vi.fn(async () => undefined),
    findOrCreateCustomer: vi.fn(),
    db: {
      insert: vi.fn(() => thenable([{ ticketNumber: 5 }])),
      select: vi.fn(() => thenable([])),
    },
  };
});

vi.mock("@/lib/db", () => ({ db: mocks.db }));
vi.mock("@/lib/email", () => ({ enqueueEmail: mocks.enqueueEmail }));
vi.mock("@/lib/email/templates/ticket-created", () => ({
  ticketCreatedTemplate: async () => ({
    subject: "Ticket received",
    html: "<p>hi</p>",
    text: "hi",
  }),
}));
vi.mock("@/lib/customers", () => ({
  findOrCreateCustomer: (...args: unknown[]) =>
    mocks.findOrCreateCustomer(...args),
}));
vi.mock("@/lib/custom-fields", () => ({
  getCustomFields: async () => [],
  setCustomFieldValues: async () => undefined,
  validateCustomFieldInput: () => ({ ok: true, values: [] }),
}));
vi.mock("@/lib/env", () => ({
  env: { NEXT_PUBLIC_APP_URL: "http://localhost:3000" },
}));
vi.mock("@/lib/notifications", () => ({
  createNotifications: async () => undefined,
}));
vi.mock("@/lib/push", () => ({ publishPushToUsers: async () => undefined }));
vi.mock("@/lib/realtime", () => ({
  publishTicketCreated: async () => undefined,
}));
vi.mock("@/lib/storage", () => ({
  storage: { delete: async () => undefined },
}));
vi.mock("@/lib/ticket-config", () => ({
  getTicketCategories: async () => [{ slug: "general" }],
  getTicketPriorities: async () => [{ slug: "normal" }],
  getDefaultStatus: async () => ({ slug: "open" }),
  getDefaultPriority: async () => ({ slug: "normal" }),
}));
vi.mock("@/lib/tickets/portal-url", () => ({
  resolveTicketPortalUrl: async () => "http://localhost:3000/ticket/t1",
}));
vi.mock("@/lib/webhooks/dispatch", () => ({
  dispatchWebhookEvent: async () => undefined,
  ticketPayloadData: (data: unknown) => data,
}));

import { createTicketFromSubmission } from "@/lib/tickets/create-ticket";

const submission = {
  name: "Jane Doe",
  email: "old@example.com",
  subject: "Cannot log in",
  description: "I cannot log in to my account since yesterday.",
  category: "general",
  source: "portal" as const,
};

beforeEach(() => {
  mocks.enqueueEmail.mockClear();
  mocks.findOrCreateCustomer.mockReset();
});

describe("createTicketFromSubmission: confirmation email", () => {
  it("goes to the customer's current email when the form used a former address", async () => {
    mocks.findOrCreateCustomer.mockResolvedValue({
      id: "c1",
      email: "new@example.com",
    });

    const result = await createTicketFromSubmission(submission);

    expect(result.ok).toBe(true);
    await vi.waitFor(() => expect(mocks.enqueueEmail).toHaveBeenCalled());
    expect(mocks.enqueueEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: "new@example.com", category: "ticket" })
    );
  });

  it("goes to the address typed when it is the customer's own", async () => {
    mocks.findOrCreateCustomer.mockResolvedValue({
      id: "c1",
      email: "old@example.com",
    });

    await createTicketFromSubmission(submission);

    await vi.waitFor(() => expect(mocks.enqueueEmail).toHaveBeenCalled());
    expect(mocks.enqueueEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: "old@example.com" })
    );
  });
});
