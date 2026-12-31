import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { requireApiKey } from "@/lib/api-auth";
import { resolveMergedTicketId } from "@/lib/tickets/merge";
import { markRepliesSeen } from "@/lib/tickets/reply-seen";

// POST /api/v1/tickets/:id/seen — public API, API-key authenticated. For an
// integrator that shows replies to the customer in its own product: it reports
// the newest support reply the customer was shown.
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await requireApiKey(request);
  } catch (e) {
    return e as Response;
  }

  const { id: requestedId } = await params;

  let body: { commentId?: unknown };
  try {
    body = ((await request.json()) as typeof body | null) ?? {};
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }
  const { commentId } = body;
  if (typeof commentId !== "string" || !commentId) {
    return NextResponse.json(
      { error: "Field 'commentId' is required." },
      { status: 400 }
    );
  }

  try {
    // A merged ticket forwards to the ticket it was merged into (lib/tickets/merge.ts).
    const id = await resolveMergedTicketId(requestedId);
    const seen = await markRepliesSeen(id, commentId);
    if (seen === null) {
      return NextResponse.json({ error: "Not found." }, { status: 404 });
    }
    return NextResponse.json({ seen });
  } catch (err) {
    console.error("[POST /api/v1/tickets/:id/seen]", err);
    return NextResponse.json(
      { error: "Failed to record the view." },
      { status: 500 }
    );
  }
}
