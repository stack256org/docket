import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A reply is dated when it is written, not when its upload started. Otherwise a
// slow upload lands earlier than a reply the customer already has on screen, and
// gets marked as seen along with it (lib/tickets/reply-seen.ts).

const START = new Date("2026-05-01T10:00:00.000Z");
const UPLOAD_MS = 30_000;

const insertReply = vi.fn();

vi.mock("@/lib/db", () => {
  const ticket = {
    status: "open",
    customerToken: "tok",
    awaitingReply: false,
    waitingSince: null,
    firstRespondedAt: START,
  };
  return {
    db: {
      select: () => ({
        from: () => ({
          innerJoin: () => ({
            where: () => ({ limit: async () => [ticket] }),
          }),
        }),
      }),
      update: () => ({ set: () => ({ where: async () => undefined }) }),
      insert: () => ({ values: async () => undefined }),
    },
  };
});
vi.mock("@/lib/auth", () => ({
  auth: {
    api: {
      getSession: async () => ({
        user: { id: "u1", name: "Agent", role: "agent" },
      }),
    },
  },
}));
vi.mock("@/lib/storage", () => ({
  storage: {
    upload: async () => {
      vi.advanceTimersByTime(UPLOAD_MS);
    },
    delete: async () => undefined,
  },
}));
vi.mock("@/lib/tickets/merge", () => ({
  forwardMergedTicket: async (ticketId: string, token?: string) => ({
    ticketId,
    token,
  }),
  insertReplyUnlessMerged: (...args: unknown[]) => insertReply(...args),
  MERGED_DURING_REPLY_MESSAGE: "merged",
}));
vi.mock("@/lib/settings", () => ({
  getAttachmentLimits: async () => ({
    maxPerMessage: 5,
    maxFileSizeBytes: 1_000_000,
    maxFileSizeMb: 1,
    maxPerTicketSizeBytes: 1_000_000,
  }),
}));
vi.mock("@/lib/tickets/attachment-usage", () => ({
  getTicketAttachmentBytes: async () => 0,
}));
vi.mock("@/lib/ticket-config", () => ({
  isClosedStatusSlug: async () => false,
}));
vi.mock("@/lib/tickets/reply-drafts", () => ({
  deleteReplyDraft: async () => undefined,
}));
vi.mock("@/lib/realtime", () => ({
  publishTicketCommentCreated: async () => undefined,
}));
vi.mock("@/lib/webhooks/dispatch", () => ({
  dispatchWebhookEvent: async () => undefined,
  ticketPayloadData: (data: unknown) => data,
}));
vi.mock("@/lib/tickets/portal-url", () => ({
  resolveTicketPortalUrl: async () => "http://localhost/ticket",
}));
vi.mock("@/lib/email", () => ({ enqueueEmail: async () => undefined }));
vi.mock("@/lib/email/templates/ticket-replied", () => ({
  ticketRepliedTemplate: async () => ({ subject: "s", html: "h", text: "t" }),
}));
vi.mock("@/lib/notifications", () => ({ createNotifications: vi.fn() }));
vi.mock("@/lib/push", () => ({ publishPushToUsers: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: async () => ({ allowed: true }),
  getClientIp: () => "1.2.3.4",
}));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  insertReply.mockReset().mockResolvedValue({ status: "ok" });
});
afterEach(() => vi.useRealTimers());

describe("POST /api/tickets/[id]/comments", () => {
  it("dates a reply and its files after the upload", async () => {
    const { POST } = await import("@/app/api/tickets/[id]/comments/route");
    const form = new FormData();
    form.set("content", "See the attached file");
    form.set(
      "attachments",
      new File(["hello"], "a.txt", { type: "text/plain" })
    );

    const response = await POST(
      new NextRequest("http://localhost/api/tickets/t1/comments", {
        method: "POST",
        body: form,
      }),
      { params: Promise.resolve({ id: "t1" }) }
    );

    expect(response.status).toBe(201);
    const [, comment, attachments] = insertReply.mock.calls[0];
    const written = new Date(START.getTime() + UPLOAD_MS);
    expect(comment.createdAt).toEqual(written);
    expect(attachments[0].createdAt).toEqual(written);
  });
});
