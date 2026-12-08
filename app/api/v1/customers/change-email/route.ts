import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { requireApiKey } from "@/lib/api-auth";
import {
  changeCustomerEmail,
  parseEmailChange,
} from "@/lib/customer-email-change";
import { checkRateLimit } from "@/lib/rate-limit";

// POST /api/v1/customers/change-email — public API, API-key authenticated.
// Tells Docket that a customer changed their email: the customer (and every
// ticket) moves to `to`, or merges into the customer that already has it. The
// old address stays as an alias, so replies from it reach the same tickets.
// See docs/api.md.
export async function POST(request: NextRequest) {
  let apiKey: { id: string; name: string };
  try {
    apiKey = await requireApiKey(request);
  } catch (e) {
    return e as Response;
  }

  const { allowed } = await checkRateLimit({
    action: "api_customer_change_email",
    key: apiKey.id,
    limit: 60,
    windowMinutes: 1,
  });
  if (!allowed) {
    return NextResponse.json(
      { error: "Too many requests. Please try again later." },
      { status: 429 }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const parsed = parseEmailChange(body);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }

  try {
    const result = await changeCustomerEmail(
      { from: parsed.from, to: parsed.to },
      apiKey
    );
    return NextResponse.json(result);
  } catch (err) {
    console.error("[POST /api/v1/customers/change-email]", err);
    return NextResponse.json(
      { error: "Failed to change the customer's email." },
      { status: 500 }
    );
  }
}
