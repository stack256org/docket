import type { SQL, SQLWrapper } from "drizzle-orm";
import { getTableName, sql as sqlTag } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ticketComments } from "@/db/schema";

// The read-receipt rules: which replies carry a state, what one "seen" report
// stamps, and what the ticket list shows. The SQL itself is rendered by
// Drizzle's own dialect, so a wrong WHERE clause or SET list fails here.

const publishTicketSeen = vi.fn();

let anchorRows: { id: string }[] = [];
let stampedRows: { id: string }[] = [];
let markerRows: Record<string, unknown>[] = [];
const updates: { table: string; set: Record<string, unknown>; where: SQL }[] =
  [];
const selectWheres: SQL[] = [];
const orderBys: unknown[][] = [];
const inserted: Record<string, unknown>[] = [];

vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: (condition: SQL) => {
          selectWheres.push(condition);
          return { limit: async () => anchorRows };
        },
      }),
    }),
    selectDistinctOn: () => ({
      from: () => ({
        innerJoin: () => ({
          where: (condition: SQL) => {
            selectWheres.push(condition);
            return {
              orderBy: async (...columns: unknown[]) => {
                orderBys.push(columns);
                return markerRows;
              },
            };
          },
        }),
      }),
    }),
    update: (table: typeof ticketComments) => ({
      set: (set: Record<string, unknown>) => ({
        where: (where: SQL) => {
          updates.push({ table: getTableName(table), set, where });
          return { returning: async () => stampedRows };
        },
      }),
    }),
    transaction: async (fn: (tx: unknown) => unknown) =>
      fn({
        select: () => ({
          from: () => ({
            where: () => ({ for: async () => [{ mergedIntoTicketId: null }] }),
          }),
        }),
        insert: () => ({
          values: async (values: Record<string, unknown>) => {
            inserted.push(values);
          },
        }),
      }),
  },
}));
vi.mock("@/lib/realtime", () => ({
  publishTicketSeen: (...args: unknown[]) => publishTicketSeen(...args),
  publishTicketCommentCreated: vi.fn(),
  publishTicketCreated: vi.fn(),
}));

const dialect = new PgDialect();
const render = (value: unknown) => dialect.sqlToQuery(value as SQL);

const reply = {
  authorRole: "agent",
  isInternal: false,
  customerSeenAt: null as Date | null,
  customerSeenTracked: true,
};

beforeEach(() => {
  anchorRows = [{ id: "c1" }];
  stampedRows = [];
  markerRows = [];
  updates.length = 0;
  selectWheres.length = 0;
  orderBys.length = 0;
  inserted.length = 0;
  publishTicketSeen.mockReset();
  publishTicketSeen.mockResolvedValue(undefined);
});

describe("replySeenState", () => {
  it.each(["agent", "admin"])(
    "is not-seen for a tracked %s reply",
    async (role) => {
      const { replySeenState } = await import("@/lib/tickets/reply-seen");
      expect(replySeenState({ ...reply, authorRole: role })).toBe("not-seen");
    }
  );

  it("is seen once stamped, tracked or not", async () => {
    const { replySeenState } = await import("@/lib/tickets/reply-seen");
    const customerSeenAt = new Date();
    expect(replySeenState({ ...reply, customerSeenAt })).toBe("seen");
    expect(
      replySeenState({ ...reply, customerSeenAt, customerSeenTracked: false })
    ).toBe("seen");
  });

  it("claims nothing about an untracked, unstamped reply", async () => {
    const { replySeenState } = await import("@/lib/tickets/reply-seen");
    expect(replySeenState({ ...reply, customerSeenTracked: false })).toBe(
      "none"
    );
  });

  it("is none for internal notes and customer messages", async () => {
    const { replySeenState } = await import("@/lib/tickets/reply-seen");
    const stamped = { ...reply, customerSeenAt: new Date() };
    expect(replySeenState({ ...stamped, isInternal: true })).toBe("none");
    expect(replySeenState({ ...stamped, authorRole: "customer" })).toBe("none");
  });
});

describe("markRepliesSeen", () => {
  it("answers null and writes nothing when the comment is not a public support reply on the ticket", async () => {
    anchorRows = [];
    const { markRepliesSeen } = await import("@/lib/tickets/reply-seen");

    expect(await markRepliesSeen("t1", "note")).toBeNull();
    expect(updates).toHaveLength(0);
    expect(publishTicketSeen).not.toHaveBeenCalled();

    const { sql, params } = render(selectWheres[0]);
    expect(sql).toContain('"ticket_comments"."ticket_id" = ');
    expect(sql).toContain('"ticket_comments"."is_internal" = ');
    expect(sql).toContain('"ticket_comments"."author_role" in ');
    expect(params).toEqual(["note", "t1", false, "agent", "admin"]);
  });

  it("stamps only unseen public support replies up to the reported one", async () => {
    stampedRows = [{ id: "c0" }, { id: "c1" }];
    const { markRepliesSeen } = await import("@/lib/tickets/reply-seen");

    expect(await markRepliesSeen("t1", "c1")).toBe(2);

    expect(updates).toHaveLength(1);
    expect(updates[0].table).toBe("ticket_comments");
    // First-seen time only: no updated_at, nothing else touched.
    expect(Object.keys(updates[0].set)).toEqual(["customerSeenAt"]);
    expect(render(updates[0].set.customerSeenAt).sql).toBe("now()");

    const { sql, params } = render(updates[0].where);
    expect(sql).toContain('"ticket_comments"."customer_seen_at" is null');
    expect(sql).toContain('"ticket_comments"."is_internal" = ');
    expect(sql).toContain('"ticket_comments"."author_role" in ');
    expect(sql).toMatch(
      /"ticket_comments"\."created_at" <= \(select "ticket_comments"\."created_at" from "ticket_comments" where "ticket_comments"\."id" = \$\d+\)/
    );
    expect(params).toContain("t1");
    expect(params).toContain("c1");
  });

  it("publishes ticket.seen only when something was stamped", async () => {
    const { markRepliesSeen } = await import("@/lib/tickets/reply-seen");

    expect(await markRepliesSeen("t1", "c1")).toBe(0);
    expect(publishTicketSeen).not.toHaveBeenCalled();

    stampedRows = [{ id: "c1" }];
    await markRepliesSeen("t1", "c1");
    expect(publishTicketSeen).toHaveBeenCalledWith("t1");
  });

  it("still succeeds when the realtime publish fails", async () => {
    stampedRows = [{ id: "c1" }];
    publishTicketSeen.mockRejectedValue(new Error("pusher down"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { markRepliesSeen } = await import("@/lib/tickets/reply-seen");

    expect(await markRepliesSeen("t1", "c1")).toBe(1);
    spy.mockRestore();
  });
});

describe("unseenSupportReplyIds", () => {
  const comment = (id: string, over: Record<string, unknown> = {}) => ({
    ...reply,
    id,
    ...over,
  });

  it("keeps only public support replies not yet seen, in page order", async () => {
    const { unseenSupportReplyIds } = await import("@/lib/tickets/reply-seen");

    expect(
      unseenSupportReplyIds([
        comment("old", { customerSeenTracked: false }),
        comment("read", { customerSeenAt: new Date() }),
        comment("mine", { authorRole: "customer" }),
        comment("note", { isInternal: true }),
        comment("new", { authorRole: "admin" }),
      ])
    ).toEqual(["old", "new"]);
  });

  it("is empty when every support reply has been seen", async () => {
    const { unseenSupportReplyIds } = await import("@/lib/tickets/reply-seen");

    expect(
      unseenSupportReplyIds([
        comment("read", { customerSeenAt: new Date() }),
        comment("mine", { authorRole: "customer" }),
      ])
    ).toEqual([]);
  });

  it("keeps the newest ones when there are more than one report can carry", async () => {
    const { MAX_SHOWN_REPLY_IDS, unseenSupportReplyIds } = await import(
      "@/lib/tickets/reply-seen"
    );
    const replies = Array.from({ length: MAX_SHOWN_REPLY_IDS + 2 }, (_, i) =>
      comment(`c${i}`)
    );

    const ids = unseenSupportReplyIds(replies);

    expect(ids).toHaveLength(MAX_SHOWN_REPLY_IDS);
    expect(ids[0]).toBe("c2");
    expect(ids.at(-1)).toBe(`c${MAX_SHOWN_REPLY_IDS + 1}`);
  });
});

describe("markShownRepliesSeen", () => {
  it("answers null and writes nothing when no id is a public support reply on the ticket", async () => {
    anchorRows = [];
    const { markShownRepliesSeen } = await import("@/lib/tickets/reply-seen");

    expect(await markShownRepliesSeen("t1", ["note", "other"])).toBeNull();
    expect(updates).toHaveLength(0);
    expect(publishTicketSeen).not.toHaveBeenCalled();

    const { sql, params } = render(selectWheres[0]);
    expect(sql).toContain('"ticket_comments"."id" in ');
    expect(params).toEqual(["note", "other", "t1", false, "agent", "admin"]);
  });

  it("stamps the listed replies only, never by date", async () => {
    stampedRows = [{ id: "c1" }, { id: "c3" }];
    const { markShownRepliesSeen } = await import("@/lib/tickets/reply-seen");

    expect(await markShownRepliesSeen("t1", ["c1", "c3"])).toBe(2);

    expect(updates).toHaveLength(1);
    expect(Object.keys(updates[0].set)).toEqual(["customerSeenAt"]);
    const { sql, params } = render(updates[0].where);
    expect(sql).toContain('"ticket_comments"."id" in ');
    expect(sql).toContain('"ticket_comments"."ticket_id" = ');
    expect(sql).toContain('"ticket_comments"."customer_seen_at" is null');
    expect(sql).toContain('"ticket_comments"."is_internal" = ');
    expect(sql).toContain('"ticket_comments"."author_role" in ');
    expect(sql).not.toContain("created_at");
    expect(params).toEqual(["t1", false, "agent", "admin", "c1", "c3"]);
    expect(publishTicketSeen).toHaveBeenCalledWith("t1");
  });
});

describe("getReplySeenMarkers", () => {
  it("runs no query for an empty page", async () => {
    const { getReplySeenMarkers } = await import("@/lib/tickets/reply-seen");
    expect((await getReplySeenMarkers([])).size).toBe(0);
    expect(selectWheres).toHaveLength(0);
  });

  it("takes each ticket's row from the newest message down", async () => {
    const { getReplySeenMarkers } = await import("@/lib/tickets/reply-seen");

    await getReplySeenMarkers(["t1"]);

    // DISTINCT ON keeps the first row per ticket, so this order picks the reply.
    expect(
      render(sqlTag.join(orderBys[0] as SQLWrapper[], sqlTag`, `)).sql
    ).toBe(
      '"ticket_comments"."ticket_id", "ticket_comments"."created_at" desc'
    );
  });

  it("marks only tickets whose newest public message is a support reply with a state", async () => {
    markerRows = [
      { ...reply, ticketId: "open", customerSeenAt: null },
      { ...reply, ticketId: "read", customerSeenAt: new Date() },
      { ...reply, ticketId: "customer-last", authorRole: "customer" },
      { ...reply, ticketId: "old", customerSeenTracked: false },
    ];
    const { getReplySeenMarkers } = await import("@/lib/tickets/reply-seen");

    const markers = await getReplySeenMarkers([
      "open",
      "read",
      "customer-last",
      "old",
    ]);

    expect([...markers]).toEqual([
      ["open", "not-seen"],
      ["read", "seen"],
    ]);
    const { sql } = render(selectWheres[0]);
    expect(sql).toContain('"ticket_comments"."is_internal" = ');
    // A merged-in reply older than the ticket's own description is not the
    // newest message.
    expect(sql).toContain(
      '"ticket_comments"."created_at" >= "tickets"."created_at"'
    );
  });
});

describe("insertReplyUnlessMerged tracking flag", () => {
  const comment = {
    id: "c1",
    ticketId: "t1",
    authorName: "A",
    content: "x",
  };

  it.each([
    ["agent", false, true],
    ["admin", false, true],
    ["agent", true, false],
    ["customer", false, false],
  ])(
    "role %s, internal %s: tracked %s",
    async (authorRole, isInternal, tracked) => {
      const { insertReplyUnlessMerged } = await import("@/lib/tickets/merge");

      await insertReplyUnlessMerged(
        "t1",
        { ...comment, authorRole, isInternal },
        [],
        1000
      );

      expect(inserted[0]).toMatchObject({ customerSeenTracked: tracked });
    }
  );
});
