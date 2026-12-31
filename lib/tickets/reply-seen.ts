import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lte,
  type SQL,
  sql,
} from "drizzle-orm";
import { ADMIN_ROLE, AGENT_ROLE } from "@/config/platform";
import { ticketComments, tickets } from "@/db/schema";
import { db } from "@/lib/db";
import { publishTicketSeen } from "@/lib/realtime";

export type ReplySeenState = "seen" | "not-seen" | "none";

const SUPPORT_ROLES = [AGENT_ROLE, ADMIN_ROLE];

/** The most reply ids one portal report may carry. */
export const MAX_SHOWN_REPLY_IDS = 100;

/** A reply the customer can read that came from the support team. */
export function isPublicSupportReply(comment: {
  authorRole: string;
  isInternal?: boolean | null;
}): boolean {
  return !comment.isInternal && SUPPORT_ROLES.includes(comment.authorRole);
}

export function replySeenState(comment: {
  authorRole: string;
  isInternal: boolean;
  customerSeenAt: Date | null;
  customerSeenTracked: boolean;
}): ReplySeenState {
  if (!isPublicSupportReply(comment)) {
    return "none";
  }
  if (comment.customerSeenAt) {
    return "seen";
  }
  return comment.customerSeenTracked ? "not-seen" : "none";
}

/** The replies the portal page still has to report: its public support replies
 * not yet seen, oldest first as given, limited to the newest ones. */
export function unseenSupportReplyIds(
  comments: {
    id: string;
    authorRole: string;
    isInternal: boolean;
    customerSeenAt: Date | null;
  }[]
): string[] {
  return comments
    .filter((c) => isPublicSupportReply(c) && !c.customerSeenAt)
    .map((c) => c.id)
    .slice(-MAX_SHOWN_REPLY_IDS);
}

/** Stamps the unseen public support replies on the ticket that match `which`.
 * The first seen time is never overwritten, and nothing else about the ticket
 * changes.
 *
 * Returns how many replies were newly stamped, or null when no public support
 * reply on this ticket matches `reported`. */
async function stampSeen(
  ticketId: string,
  reported: SQL,
  which: SQL
): Promise<number | null> {
  const supportReplyOnTicket = [
    eq(ticketComments.ticketId, ticketId),
    eq(ticketComments.isInternal, false),
    inArray(ticketComments.authorRole, SUPPORT_ROLES),
  ];

  const [found] = await db
    .select({ id: ticketComments.id })
    .from(ticketComments)
    .where(and(reported, ...supportReplyOnTicket))
    .limit(1);
  if (!found) {
    return null;
  }

  const stamped = await db
    .update(ticketComments)
    .set({ customerSeenAt: sql`now()` })
    .where(
      and(...supportReplyOnTicket, isNull(ticketComments.customerSeenAt), which)
    )
    .returning({ id: ticketComments.id });

  if (stamped.length > 0) {
    await publishTicketSeen(ticketId).catch((err) =>
      console.error("[realtime.ticket_seen]", err)
    );
  }
  return stamped.length;
}

/** For the public API: the customer was shown the support reply `commentId`,
 * and so every earlier one on the ticket. Later replies are left alone: they
 * may have arrived after the integrator's page was rendered. */
export function markRepliesSeen(
  ticketId: string,
  commentId: string
): Promise<number | null> {
  return stampSeen(
    ticketId,
    eq(ticketComments.id, commentId),
    // Compared inside SQL: a JS Date would drop the microseconds and could
    // miss the reported reply itself.
    lte(
      ticketComments.createdAt,
      sql`(select ${ticketComments.createdAt} from ${ticketComments} where ${ticketComments.id} = ${commentId})`
    )
  );
}

/** For the portal: stamps only the replies its page rendered. Going by date
 * would also stamp older replies that a merge moved in while the tab was open,
 * which the customer was never shown. */
export function markShownRepliesSeen(
  ticketId: string,
  commentIds: string[]
): Promise<number | null> {
  const shown = inArray(ticketComments.id, commentIds);
  return stampSeen(ticketId, shown, shown);
}

/** Drives the Seen / Not seen label on the /tickets list: only tickets whose
 * newest public message is a support reply with a known state are returned. */
export async function getReplySeenMarkers(
  ticketIds: string[]
): Promise<Map<string, Exclude<ReplySeenState, "none">>> {
  const markers = new Map<string, Exclude<ReplySeenState, "none">>();
  if (ticketIds.length === 0) {
    return markers;
  }
  const newest = await db
    .selectDistinctOn([ticketComments.ticketId], {
      ticketId: ticketComments.ticketId,
      authorRole: ticketComments.authorRole,
      isInternal: ticketComments.isInternal,
      customerSeenAt: ticketComments.customerSeenAt,
      customerSeenTracked: ticketComments.customerSeenTracked,
    })
    .from(ticketComments)
    .innerJoin(tickets, eq(ticketComments.ticketId, tickets.id))
    .where(
      and(
        inArray(ticketComments.ticketId, ticketIds),
        eq(ticketComments.isInternal, false),
        // A merge can bring in replies older than the ticket's own opening
        // message; that message is then the newest one.
        gte(ticketComments.createdAt, tickets.createdAt)
      )
    )
    .orderBy(ticketComments.ticketId, desc(ticketComments.createdAt));

  for (const comment of newest) {
    const state = replySeenState(comment);
    if (state !== "none") {
      markers.set(comment.ticketId, state);
    }
  }
  return markers;
}
