import { createId } from "@paralleldrive/cuid2";
import { pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { customers } from "@/db/schema/customers";

// A customer's former email addresses, recorded when POST
// /api/v1/customers/change-email renames or merges them. A lookup by an alias
// address resolves to the customer (lib/customers.ts findCustomerByEmail), so an
// old address still reaches the same tickets and never creates a duplicate
// customer. An address is never both a customer's email and an alias.
//
// `kind` records how the alias came to be: "rename" (the customer simply changed
// their address) or "merge" (the customer was folded into another one). Only a
// rename can be undone by calling the endpoint with `from` and `to` swapped; a
// merge cannot be split, so its aliases never rename the surviving customer.
export const CUSTOMER_ALIAS_KINDS = ["rename", "merge"] as const;
export type CustomerAliasKind = (typeof CUSTOMER_ALIAS_KINDS)[number];

export const customerAliases = pgTable(
  "customer_aliases",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    email: text("email").notNull(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: CUSTOMER_ALIAS_KINDS })
      .notNull()
      .default("rename"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [uniqueIndex("customer_aliases_email_idx").on(t.email)]
);
