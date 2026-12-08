import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { requireApiKey } from "@/lib/api-auth";
import type { AuthenticatedApiKey } from "@/lib/api-keys";
import {
  changeCustomerEmail,
  parseEmailChange,
} from "@/lib/customer-email-change";
import { checkRateLimit } from "@/lib/rate-limit";

/** The Postgres error code and constraint name behind a failure, and nothing
 * else (drizzle wraps the driver error in `cause`). */
function describeError(err: unknown): { code?: string; constraint?: string } {
  const read = (value: unknown, key: "code" | "constraint") => {
    const found =
      typeof value === "object" && value !== null
        ? (value as Record<string, unknown>)[key]
        : undefined;
    return typeof found === "string" ? found : undefined;
  };
  const cause =
    typeof err === "object" && err !== null
      ? (err as { cause?: unknown }).cause
      : undefined;
  return {
    code: read(cause, "code") ?? read(err, "code"),
    constraint: read(cause, "constraint") ?? read(err, "constraint"),
  };
}

// POST /api/v1/customers/change-email — public API, API-key authenticated.
// Tells Docket that a customer changed their email: the customer (and every
// ticket) moves to `to`, or merges into the customer that already has it. The
// old address stays as an alias, so replies from it reach the same tickets.
// Any active API key may call it, like every other /api/v1 route. See
// docs/api.md.
export async function POST(request: NextRequest) {
  let apiKey: AuthenticatedApiKey;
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
    if (result.result === "refused") {
      return NextResponse.json({ error: result.error }, { status: 400 });
    }
    return NextResponse.json(result);
  } catch (err) {
    // Never log the error itself: a database error's message and its query
    // parameters carry the customer's email addresses.
    console.error("[POST /api/v1/customers/change-email]", describeError(err));
    return NextResponse.json(
      { error: "Failed to change the customer's email." },
      { status: 500 }
    );
  }
}
