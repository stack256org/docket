import { and, eq } from "drizzle-orm";
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { tickets } from "@/db/schema";
import { db } from "@/lib/db";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import { getTicketAgent } from "@/lib/tickets/agent-session";
import { forwardMergedTicket } from "@/lib/tickets/merge";
import { markRepliesSeen } from "@/lib/tickets/reply-seen";

// POST /api/tickets/:id/seen — the customer portal reports the newest support
// reply it has had on screen. Token-gated like the other customer routes.
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: requestedTicketId } = await params;

  let body: { token?: unknown; commentId?: unknown };
  try {
    // `?? {}`: a literal `null` body would otherwise crash on body.token.
    body = ((await request.json()) as typeof body | null) ?? {};
  } catch {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }
  const { token: rawToken, commentId } = body;
  if (
    typeof rawToken !== "string" ||
    !rawToken ||
    typeof commentId !== "string" ||
    !commentId
  ) {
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

    const seen = await markRepliesSeen(ticket.id, commentId);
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
