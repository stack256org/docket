import { and, eq } from "drizzle-orm";
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { tickets } from "@/db/schema";
import { db } from "@/lib/db";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import { getTicketAgent } from "@/lib/tickets/agent-session";
import { forwardMergedTicket } from "@/lib/tickets/merge";
import {
  MAX_SHOWN_REPLY_IDS,
  markShownRepliesSeen,
} from "@/lib/tickets/reply-seen";

function isReplyIdList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_SHOWN_REPLY_IDS &&
    value.every((id) => typeof id === "string" && id.length > 0)
  );
}

// POST /api/tickets/:id/seen — the customer portal reports the unseen support
// replies its page rendered, once the newest of them has been on screen.
// Token-gated like the other customer routes.
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: requestedTicketId } = await params;

  let body: { token?: unknown; commentIds?: unknown };
  try {
    // `?? {}`: a literal `null` body would otherwise crash on body.token.
    body = ((await request.json()) as typeof body | null) ?? {};
  } catch {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }
  const { token: rawToken, commentIds } = body;
  if (typeof rawToken !== "string" || !rawToken || !isReplyIdList(commentIds)) {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }

  try {
    const { allowed } = await checkRateLimit({
      action: "ticket_seen",
      key: getClientIp(request),
      limit: 20,
      windowMinutes: 10,
    });
    if (!allowed) {
      return NextResponse.json(
        { error: "Too many requests. Please try again later." },
        { status: 429 }
      );
    }

    // A merged ticket forwards to the ticket it was merged into (lib/tickets/merge.ts).
    const forwarded = await forwardMergedTicket(requestedTicketId, rawToken);
    const [ticket] = await db
      .select({ id: tickets.id })
      .from(tickets)
      .where(
        and(
          eq(tickets.id, forwarded.ticketId),
          eq(tickets.customerToken, forwarded.token ?? "")
        )
      )
      .limit(1);
    if (!ticket) {
      return NextResponse.json({ error: "Ticket not found." }, { status: 404 });
    }

    // An agent trying out the portal link is not the customer.
    if (await getTicketAgent(request)) {
      return NextResponse.json({ seen: 0 });
    }

    const seen = await markShownRepliesSeen(ticket.id, commentIds);
    if (seen === null) {
      return NextResponse.json({ error: "Reply not found." }, { status: 404 });
    }
    return NextResponse.json({ seen });
  } catch (err) {
    console.error("[POST /api/tickets/[id]/seen]", err);
    return NextResponse.json(
      { error: "Failed to record the view." },
      { status: 500 }
    );
  }
}
