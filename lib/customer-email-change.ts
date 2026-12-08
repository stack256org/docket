import { eq, inArray, sql } from "drizzle-orm";
import { auditLogs, customerAliases, customers, tickets } from "@/db/schema";
import { type CustomerHit, findCustomerByEmail } from "@/lib/customers";
import { db } from "@/lib/db";

// POST /api/v1/customers/change-email: an integrating backend tells Docket that
// a person changed their email, so their tickets follow. The decision is pure
// (planEmailChange) and the writes run in one transaction (changeCustomerEmail).

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** The longest address SMTP allows (RFC 5321 path limit, as used by RFC 3696). */
const MAX_EMAIL_LENGTH = 254;

const isValidEmail = (email: string) =>
  email.length <= MAX_EMAIL_LENGTH && EMAIL_RE.test(email);

export type ParsedEmailChange =
  | { ok: true; from: string; to: string }
  | { ok: false; error: string };

/** Trims and lower-cases both addresses and checks them. */
export function parseEmailChange(body: unknown): ParsedEmailChange {
  const input = (typeof body === "object" && body !== null ? body : {}) as {
    from?: unknown;
    to?: unknown;
  };
  const from =
    typeof input.from === "string" ? input.from.trim().toLowerCase() : "";
  const to = typeof input.to === "string" ? input.to.trim().toLowerCase() : "";
  if (!(isValidEmail(from) && isValidEmail(to))) {
    return {
      ok: false,
      error: "'from' and 'to' must both be valid email addresses.",
    };
  }
  if (from === to) {
    return {
      ok: false,
      error: "'from' and 'to' must be different email addresses.",
    };
  }
  return { ok: true, from, to };
}

export const CANNOT_UNDO_MESSAGE = "This change can't be undone.";

export type EmailChangePlan =
  | { kind: "none" }
  | { kind: "already"; customerId: string }
  /** The swapped call after a merge: it would rename the surviving customer. */
  | { kind: "cannot_undo" }
  | {
      kind: "rename";
      customerId: string;
      /** True when `to` was a rename alias of this very customer: the rename
       * back deletes that alias and records no new one. */
      undo: boolean;
      /** Former addresses to record as aliases of the customer. */
      aliasEmails: string[];
    }
  | {
      kind: "merge";
      fromCustomerId: string;
      intoCustomerId: string;
      aliasEmails: string[];
    };

/** What the plan needs to know about whoever holds an address. */
export type AddressHolder = {
  customer: Pick<CustomerHit["customer"], "id" | "email">;
  via: CustomerHit["via"];
  /** How the matching alias was made; null (or absent) for a current email. */
  aliasKind?: CustomerHit["aliasKind"];
};

/** Which change applies, given who holds each address. Pure: no database. */
export function planEmailChange(input: {
  from: string;
  to: string;
  fromHit: AddressHolder | null;
  toHit: AddressHolder | null;
}): EmailChangePlan {
  const { from, to, fromHit, toHit } = input;
  if (!fromHit) {
    return { kind: "none" };
  }
  const customer = fromHit.customer;

  // Both addresses already belong to one customer.
  if (toHit && toHit.customer.id === customer.id) {
    // Applied before, or a chain (a -> b -> c, then a -> b again): the
    // customer's email is `to` or neither address, so nothing is to change.
    if (customer.email !== from) {
      return { kind: "already", customerId: customer.id };
    }
    // Here customer.email === from and `to` is a former address: the swapped
    // call. Only a rename can be taken back. After a merge the same call would
    // rename the surviving customer, which the merge never did.
    if (toHit.aliasKind === "rename") {
      return {
        kind: "rename",
        customerId: customer.id,
        undo: true,
        aliasEmails: [],
      };
    }
    return { kind: "cannot_undo" };
  }

  const aliasEmails = [...new Set([from, customer.email])].filter(
    (email) => email !== to
  );
  if (toHit && toHit.customer.id !== customer.id) {
    return {
      kind: "merge",
      fromCustomerId: customer.id,
      intoCustomerId: toHit.customer.id,
      aliasEmails,
    };
  }
  return { kind: "rename", customerId: customer.id, undo: false, aliasEmails };
}

export type EmailChangeResult =
  | { result: "none" }
  | { result: "renamed"; customerId: string }
  | { result: "merged"; customerId: string; moved: number }
  | { result: "already"; customerId: string }
  /** The change is not allowed; the route answers 400 with `error`. */
  | { result: "refused"; error: string };

/** `customers.note` with `text` added as new line(s), computed by Postgres from
 * the stored value in the same UPDATE, so a note an agent edited a moment ago is
 * never overwritten with a stale copy. Does nothing when the note already ends
 * with `text` (a repeated call adds no duplicate line). `chr(10)` is a newline. */
function noteWith(text: string) {
  const line = sql`${text}::text`;
  return sql`case
    when coalesce(${customers.note}, '') = '' then ${line}
    when ${customers.note} = ${line}
      or right(${customers.note}, char_length(${line}) + 1) = chr(10) || ${line}
      then ${customers.note}
    else ${customers.note} || chr(10) || ${line}
  end`;
}

/** Applies the change in one transaction. `from` and `to` come from
 * parseEmailChange (already normalized). An advisory lock serializes email
 * changes, so two concurrent calls can't race on the unique alias index. */
export async function changeCustomerEmail(
  { from, to }: { from: string; to: string },
  actor: { id: string; name: string }
): Promise<EmailChangeResult> {
  return await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext('docket:customer-email-change'))`
    );

    const fromHit = await findCustomerByEmail(from, tx);
    const toHit = fromHit ? await findCustomerByEmail(to, tx) : null;
    const plan = planEmailChange({ from, to, fromHit, toHit });

    if (plan.kind === "none") {
      return { result: "none" };
    }
    if (plan.kind === "already") {
      return { result: "already", customerId: plan.customerId };
    }
    if (plan.kind === "cannot_undo") {
      return { result: "refused", error: CANNOT_UNDO_MESSAGE };
    }

    const now = new Date();
    const noteLine = `Email changed from ${from} to ${to} on ${now.toISOString().slice(0, 10)} (API).`;
    let outcome: EmailChangeResult;
    let customerId: string;

    if (plan.kind === "rename") {
      customerId = plan.customerId;
      // Frees `to` (an alias, on undo) and drops stale rows before re-adding.
      await tx
        .delete(customerAliases)
        .where(inArray(customerAliases.email, [to, ...plan.aliasEmails]));
      await tx
        .update(customers)
        .set({
          email: to,
          note: noteWith(noteLine),
          updatedAt: now,
        })
        .where(eq(customers.id, customerId));
      if (plan.aliasEmails.length > 0) {
        await tx.insert(customerAliases).values(
          plan.aliasEmails.map((email) => ({
            email,
            customerId,
            kind: "rename" as const,
          }))
        );
      }
      outcome = { result: "renamed", customerId };
    } else {
      customerId = plan.intoCustomerId;
      const moved = await tx
        .update(tickets)
        .set({ customerId })
        .where(eq(tickets.customerId, plan.fromCustomerId))
        .returning({ id: tickets.id });
      // Aliases the from customer already had follow its tickets. They become
      // "merge" aliases: the surviving customer must never be renamed by one.
      await tx
        .update(customerAliases)
        .set({ customerId, kind: "merge", updatedAt: now })
        .where(eq(customerAliases.customerId, plan.fromCustomerId));
      await tx
        .delete(customerAliases)
        .where(inArray(customerAliases.email, plan.aliasEmails));
      await tx.insert(customerAliases).values(
        plan.aliasEmails.map((email) => ({
          email,
          customerId,
          kind: "merge" as const,
        }))
      );
      await tx.delete(customers).where(eq(customers.id, plan.fromCustomerId));
      const fromNote = fromHit?.customer.note;
      await tx
        .update(customers)
        .set({
          note: noteWith(
            fromNote ? `${noteLine}\nNote from ${from}:\n${fromNote}` : noteLine
          ),
          updatedAt: now,
        })
        .where(eq(customers.id, customerId));
      outcome = { result: "merged", customerId, moved: moved.length };
    }

    await tx.insert(auditLogs).values({
      action: "customer.email_changed",
      entityType: "customer",
      entityId: customerId,
      description: `Customer email changed from ${from} to ${to} via API (${outcome.result}).`,
      metadata: {
        from,
        to,
        result: outcome.result,
        ...(outcome.result === "merged" ? { moved: outcome.moved } : {}),
        apiKeyId: actor.id,
        apiKeyName: actor.name,
      },
    });
    return outcome;
  });
}
