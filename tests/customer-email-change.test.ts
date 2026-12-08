import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeDb } from "./helpers/fake-db";

// The customer email change behind POST /api/v1/customers/change-email. The
// decision (which of none / already / rename / undo / merge applies) is pure and
// tested on its own; the transaction around it runs against the in-memory fake
// db, which really filters and rolls back, so a wrong WHERE clause fails here.

vi.mock("@/lib/db", async () => ({
  db: (await import("./helpers/fake-db")).createFakeDb(),
}));

import { auditLogs, customerAliases, customers, tickets } from "@/db/schema";
import {
  changeCustomerEmail,
  parseEmailChange,
  planEmailChange,
} from "@/lib/customer-email-change";
import { findCustomerByEmail, findOrCreateCustomer } from "@/lib/customers";
import { db } from "@/lib/db";

const fakeDb = db as unknown as FakeDb;

const actor = { id: "key_1", name: "Debutify" };

function seedCustomer(id: string, email: string, note: string | null = null) {
  fakeDb.seed(customers, [{ id, name: `Name ${id}`, email, note }]);
}

function seedTickets(customerId: string, count: number, prefix = customerId) {
  fakeDb.seed(
    tickets,
    Array.from({ length: count }, (_, i) => ({
      id: `${prefix}_t${i}`,
      customerId,
    }))
  );
}

/** The fake db cannot run SQL, so a note written with SQL concatenation is kept
 * as its rendered `{ sql, params }`. The text appended to the note is the one
 * parameter the statement carries (every use of it is the same value). */
function appendedNote(note: unknown): { sql: string; text: string } {
  const { sql, params } = note as { sql: string; params: unknown[] };
  expect(new Set(params).size).toBe(1);
  return { sql, text: String(params[0]) };
}

beforeEach(() => {
  fakeDb.reset();
});

describe("parseEmailChange", () => {
  it("trims and lower-cases both addresses", () => {
    expect(
      parseEmailChange({ from: " Old@Example.com ", to: "NEW@example.com" })
    ).toEqual({ ok: true, from: "old@example.com", to: "new@example.com" });
  });

  it.each([
    [{ from: "nope", to: "new@example.com" }],
    [{ from: "old@example.com", to: "" }],
    [{ from: "old@example.com" }],
    [{ to: "new@example.com" }],
    [{ from: 5, to: "new@example.com" }],
  ])("rejects an invalid address: %j", (body) => {
    const parsed = parseEmailChange(body);
    expect(parsed.ok).toBe(false);
  });

  it("rejects equal addresses, even when only the case differs", () => {
    const parsed = parseEmailChange({
      from: "a@example.com",
      to: " A@Example.com",
    });
    expect(parsed).toEqual({
      ok: false,
      error: "'from' and 'to' must be different email addresses.",
    });
  });

  it("rejects a body that is not an object", () => {
    expect(parseEmailChange(null).ok).toBe(false);
    expect(parseEmailChange("a").ok).toBe(false);
  });

  it("accepts an address of exactly 254 characters and rejects 255", () => {
    const address = (length: number) =>
      `${"a".repeat(length - "@example.com".length)}@example.com`;

    expect(
      parseEmailChange({ from: address(254), to: "new@example.com" }).ok
    ).toBe(true);
    expect(
      parseEmailChange({ from: address(255), to: "new@example.com" }).ok
    ).toBe(false);
    expect(
      parseEmailChange({ from: "old@example.com", to: address(255) }).ok
    ).toBe(false);
  });
});

describe("planEmailChange", () => {
  const hit = (
    id: string,
    email: string,
    via: "email" | "alias" = "email",
    aliasKind: "rename" | "merge" | null = via === "alias" ? "rename" : null
  ) => ({
    customer: { id, email },
    via,
    aliasKind,
  });

  it("is none when nothing holds the from address", () => {
    expect(
      planEmailChange({
        from: "a@x.co",
        to: "b@x.co",
        fromHit: null,
        toHit: null,
      })
    ).toEqual({ kind: "none" });
  });

  it("renames when the to address is unused, keeping the old address as an alias", () => {
    expect(
      planEmailChange({
        from: "a@x.co",
        to: "b@x.co",
        fromHit: hit("c1", "a@x.co"),
        toHit: null,
      })
    ).toEqual({
      kind: "rename",
      customerId: "c1",
      undo: false,
      aliasEmails: ["a@x.co"],
    });
  });

  it("merges into the customer that already has the to address", () => {
    expect(
      planEmailChange({
        from: "a@x.co",
        to: "b@x.co",
        fromHit: hit("c1", "a@x.co"),
        toHit: hit("c2", "b@x.co"),
      })
    ).toEqual({
      kind: "merge",
      fromCustomerId: "c1",
      intoCustomerId: "c2",
      aliasEmails: ["a@x.co"],
    });
  });

  it("merges into the customer holding the to address as an alias", () => {
    expect(
      planEmailChange({
        from: "a@x.co",
        to: "b@x.co",
        fromHit: hit("c1", "a@x.co"),
        toHit: hit("c2", "z@x.co", "alias"),
      })
    ).toMatchObject({ kind: "merge", intoCustomerId: "c2" });
  });

  it("is already when from is an alias of the customer whose email is to", () => {
    expect(
      planEmailChange({
        from: "a@x.co",
        to: "b@x.co",
        fromHit: hit("c1", "b@x.co", "alias"),
        toHit: hit("c1", "b@x.co"),
      })
    ).toEqual({ kind: "already", customerId: "c1" });
  });

  it("undoes: to is an alias of the customer whose email is from", () => {
    expect(
      planEmailChange({
        from: "b@x.co",
        to: "a@x.co",
        fromHit: hit("c1", "b@x.co"),
        toHit: hit("c1", "b@x.co", "alias"),
      })
    ).toEqual({
      kind: "rename",
      customerId: "c1",
      undo: true,
      aliasEmails: [],
    });
  });

  it("refuses the swapped call after a merge: the survivor is never renamed", () => {
    // c2 absorbed c1 (alias a@x.co, kind merge). from = survivor, to = that alias.
    expect(
      planEmailChange({
        from: "b@x.co",
        to: "a@x.co",
        fromHit: hit("c2", "b@x.co"),
        toHit: hit("c2", "b@x.co", "alias", "merge"),
      })
    ).toEqual({ kind: "cannot_undo" });
  });

  it("is already when both addresses belong to one customer whose email is neither", () => {
    expect(
      planEmailChange({
        from: "a@x.co",
        to: "b@x.co",
        fromHit: hit("c1", "z@x.co", "alias"),
        toHit: hit("c1", "z@x.co", "alias"),
      })
    ).toEqual({ kind: "already", customerId: "c1" });
  });

  it("is already when neither address is the customer's email, whatever made the aliases", () => {
    expect(
      planEmailChange({
        from: "a@x.co",
        to: "b@x.co",
        fromHit: hit("c1", "z@x.co", "alias", "merge"),
        toHit: hit("c1", "z@x.co", "alias", "merge"),
      })
    ).toEqual({ kind: "already", customerId: "c1" });
  });

  it("merges into the holder of the to alias without renaming it", () => {
    expect(
      planEmailChange({
        from: "a@x.co",
        to: "b@x.co",
        fromHit: hit("c1", "a@x.co"),
        toHit: hit("c2", "z@x.co", "alias", "rename"),
      })
    ).toEqual({
      kind: "merge",
      fromCustomerId: "c1",
      intoCustomerId: "c2",
      aliasEmails: ["a@x.co"],
    });
  });

  it("also records the current address when from was only an alias", () => {
    expect(
      planEmailChange({
        from: "a@x.co",
        to: "c@x.co",
        fromHit: hit("c1", "b@x.co", "alias"),
        toHit: null,
      })
    ).toEqual({
      kind: "rename",
      customerId: "c1",
      undo: false,
      aliasEmails: ["a@x.co", "b@x.co"],
    });
  });
});

describe("changeCustomerEmail", () => {
  it("answers none and writes nothing when the from address is unknown", async () => {
    seedCustomer("c1", "other@example.com");

    const result = await changeCustomerEmail(
      { from: "old@example.com", to: "new@example.com" },
      actor
    );

    expect(result).toEqual({ result: "none" });
    expect(fakeDb.rows(customerAliases)).toEqual([]);
    expect(fakeDb.rows(auditLogs)).toEqual([]);
    expect(fakeDb.rows(customers)[0].email).toBe("other@example.com");
  });

  it("renames the customer, aliases the old address, notes and audits it", async () => {
    seedCustomer("c1", "old@example.com", "Prefers phone.");
    seedTickets("c1", 2);

    const result = await changeCustomerEmail(
      { from: "old@example.com", to: "new@example.com" },
      actor
    );

    expect(result).toEqual({ result: "renamed", customerId: "c1" });
    const [customer] = fakeDb.rows(customers);
    expect(customer.email).toBe("new@example.com");
    // The note is appended in SQL, so a note edited meanwhile is not overwritten.
    const note = appendedNote(customer.note);
    expect(note.sql).toContain("coalesce");
    expect(note.sql).toContain("||");
    expect(note.text).toMatch(
      /^Email changed from old@example\.com to new@example\.com on \d{4}-\d{2}-\d{2} \(API\)\.$/
    );
    expect(fakeDb.rows(customerAliases)).toMatchObject([
      { email: "old@example.com", customerId: "c1", kind: "rename" },
    ]);
    expect(fakeDb.rows(tickets).map((t) => t.customerId)).toEqual(["c1", "c1"]);
    expect(fakeDb.rows(auditLogs)).toMatchObject([
      {
        action: "customer.email_changed",
        entityType: "customer",
        entityId: "c1",
      },
    ]);
  });

  it("starts the note when the customer had none", async () => {
    seedCustomer("c1", "old@example.com");

    await changeCustomerEmail(
      { from: "old@example.com", to: "new@example.com" },
      actor
    );

    expect(appendedNote(fakeDb.rows(customers)[0].note).text).toMatch(
      /^Email changed from old@example\.com to new@example\.com on \d{4}-\d{2}-\d{2} \(API\)\.$/
    );
  });

  it("never reads the stored note to build the new one", async () => {
    // A note that is set to a plain string here would mean the lib read the old
    // note into memory and wrote it back: a note edited in between would be lost.
    seedCustomer("c1", "old@example.com", "Prefers phone.");

    await changeCustomerEmail(
      { from: "old@example.com", to: "new@example.com" },
      actor
    );

    expect(typeof fakeDb.rows(customers)[0].note).not.toBe("string");
    expect(appendedNote(fakeDb.rows(customers)[0].note).text).not.toContain(
      "Prefers phone."
    );
  });

  it("merges: moves every ticket, removes the from customer, aliases its address", async () => {
    seedCustomer("c1", "old@example.com", "Old note.");
    seedCustomer("c2", "new@example.com", "Keeps this.");
    seedTickets("c1", 3);
    seedTickets("c2", 1);

    const result = await changeCustomerEmail(
      { from: "old@example.com", to: "new@example.com" },
      actor
    );

    expect(result).toEqual({ result: "merged", customerId: "c2", moved: 3 });
    expect(fakeDb.rows(customers).map((c) => c.id)).toEqual(["c2"]);
    expect(fakeDb.rows(tickets).map((t) => t.customerId)).toEqual([
      "c2",
      "c2",
      "c2",
      "c2",
    ]);
    expect(fakeDb.rows(customerAliases)).toMatchObject([
      { email: "old@example.com", customerId: "c2", kind: "merge" },
    ]);
    const note = appendedNote(fakeDb.rows(customers)[0].note).text;
    expect(note).toContain(
      "Email changed from old@example.com to new@example.com"
    );
    expect(note).toContain("Note from old@example.com:\nOld note.");
    expect(fakeDb.rows(auditLogs)).toMatchObject([
      { action: "customer.email_changed", entityId: "c2" },
    ]);
  });

  it("merge keeps the aliases the from customer already had", async () => {
    seedCustomer("c1", "mid@example.com");
    seedCustomer("c2", "new@example.com");
    fakeDb.seed(customerAliases, [
      {
        id: "a1",
        email: "first@example.com",
        customerId: "c1",
        kind: "rename",
      },
    ]);

    await changeCustomerEmail(
      { from: "mid@example.com", to: "new@example.com" },
      actor
    );

    const aliases = fakeDb.rows(customerAliases);
    expect(aliases.map((a) => a.email).sort()).toEqual([
      "first@example.com",
      "mid@example.com",
    ]);
    expect(aliases.every((a) => a.customerId === "c2")).toBe(true);
    // Moved with the merge, so none of them can rename the survivor any more.
    expect(aliases.every((a) => a.kind === "merge")).toBe(true);
  });

  it("merging into the customer that holds `to` as an alias keeps that customer's own email", async () => {
    seedCustomer("c1", "old@example.com");
    seedCustomer("c2", "current@example.com");
    seedTickets("c1", 2);
    fakeDb.seed(customerAliases, [
      { id: "a1", email: "new@example.com", customerId: "c2", kind: "rename" },
    ]);

    const result = await changeCustomerEmail(
      { from: "old@example.com", to: "new@example.com" },
      actor
    );

    expect(result).toEqual({ result: "merged", customerId: "c2", moved: 2 });
    expect(fakeDb.rows(customers).map((c) => c.email)).toEqual([
      "current@example.com",
    ]);
    expect(
      fakeDb
        .rows(customerAliases)
        .map((a) => a.email)
        .sort()
    ).toEqual(["new@example.com", "old@example.com"]);
    // Tickets are still found by `to`, through the alias.
    expect((await findCustomerByEmail("new@example.com"))?.customer.id).toBe(
      "c2"
    );
  });

  it("refuses the swapped call after a merge and leaves the survivor alone", async () => {
    seedCustomer("c1", "old@example.com");
    seedCustomer("c2", "new@example.com");
    await changeCustomerEmail(
      { from: "old@example.com", to: "new@example.com" },
      actor
    );
    const before = {
      customers: fakeDb.rows(customers),
      aliases: fakeDb.rows(customerAliases),
      audit: fakeDb.rows(auditLogs),
    };

    const swapped = await changeCustomerEmail(
      { from: "new@example.com", to: "old@example.com" },
      actor
    );

    expect(swapped).toEqual({
      result: "refused",
      error: "This change can't be undone.",
    });
    expect(fakeDb.rows(customers)).toEqual(before.customers);
    expect(fakeDb.rows(customerAliases)).toEqual(before.aliases);
    expect(fakeDb.rows(auditLogs)).toEqual(before.audit);
  });

  it("answers already, with no rename, when the customer's email is neither address", async () => {
    // a@ -> b@ -> c@: the customer is now c@, with a@ and b@ as former addresses.
    seedCustomer("c1", "c@example.com");
    fakeDb.seed(customerAliases, [
      { id: "a1", email: "a@example.com", customerId: "c1", kind: "rename" },
      { id: "a2", email: "b@example.com", customerId: "c1", kind: "rename" },
    ]);
    const before = {
      customers: fakeDb.rows(customers),
      aliases: fakeDb.rows(customerAliases),
      audit: fakeDb.rows(auditLogs),
    };

    const result = await changeCustomerEmail(
      { from: "a@example.com", to: "b@example.com" },
      actor
    );

    expect(result).toEqual({ result: "already", customerId: "c1" });
    expect(fakeDb.rows(customers)).toEqual(before.customers);
    expect(fakeDb.rows(customerAliases)).toEqual(before.aliases);
    expect(fakeDb.rows(auditLogs)).toEqual(before.audit);
  });

  it("answers already when the change was applied before", async () => {
    seedCustomer("c1", "old@example.com");
    await changeCustomerEmail(
      { from: "old@example.com", to: "new@example.com" },
      actor
    );
    const before = {
      customers: fakeDb.rows(customers),
      aliases: fakeDb.rows(customerAliases),
      audit: fakeDb.rows(auditLogs),
    };

    const again = await changeCustomerEmail(
      { from: "old@example.com", to: "new@example.com" },
      actor
    );

    expect(again).toEqual({ result: "already", customerId: "c1" });
    expect(fakeDb.rows(customers)).toEqual(before.customers);
    expect(fakeDb.rows(customerAliases)).toEqual(before.aliases);
    expect(fakeDb.rows(auditLogs)).toEqual(before.audit);
  });

  it("undoes a rename when called with from and to swapped", async () => {
    seedCustomer("c1", "old@example.com");
    seedTickets("c1", 1);
    await changeCustomerEmail(
      { from: "old@example.com", to: "new@example.com" },
      actor
    );

    const undone = await changeCustomerEmail(
      { from: "new@example.com", to: "old@example.com" },
      actor
    );

    expect(undone).toEqual({ result: "renamed", customerId: "c1" });
    expect(fakeDb.rows(customers)[0].email).toBe("old@example.com");
    expect(fakeDb.rows(customerAliases)).toEqual([]);
    expect(fakeDb.rows(tickets).map((t) => t.customerId)).toEqual(["c1"]);
  });

  it("rolls everything back when a write fails midway", async () => {
    seedCustomer("c1", "old@example.com");
    const original = fakeDb.insert;
    // The audit row is the last write; failing it must undo the rename.
    fakeDb.insert = ((table: unknown) => {
      if (table === auditLogs) {
        throw new Error("audit down");
      }
      return original(table as never);
    }) as typeof fakeDb.insert;

    await expect(
      changeCustomerEmail(
        { from: "old@example.com", to: "new@example.com" },
        actor
      )
    ).rejects.toThrow("audit down");
    fakeDb.insert = original;

    expect(fakeDb.rows(customers)[0].email).toBe("old@example.com");
    expect(fakeDb.rows(customerAliases)).toEqual([]);
  });
});

describe("alias resolution", () => {
  it("findCustomerByEmail resolves an alias to its customer", async () => {
    seedCustomer("c1", "new@example.com");
    fakeDb.seed(customerAliases, [
      { id: "a1", email: "old@example.com", customerId: "c1", kind: "merge" },
    ]);

    const hit = await findCustomerByEmail("Old@Example.com");

    expect(hit).toMatchObject({
      via: "alias",
      aliasKind: "merge",
      customer: { id: "c1", email: "new@example.com" },
    });
  });

  it("findCustomerByEmail prefers the customer email and answers null for strangers", async () => {
    seedCustomer("c1", "new@example.com");

    expect(await findCustomerByEmail("new@example.com")).toMatchObject({
      via: "email",
      aliasKind: null,
      customer: { id: "c1" },
    });
    expect(await findCustomerByEmail("nobody@example.com")).toBeNull();
  });

  it("findOrCreateCustomer returns the aliased customer and creates no duplicate", async () => {
    seedCustomer("c1", "new@example.com");
    fakeDb.seed(customerAliases, [
      { id: "a1", email: "old@example.com", customerId: "c1" },
    ]);

    const customer = await findOrCreateCustomer("Jane", "old@example.com");

    expect(customer.id).toBe("c1");
    expect(fakeDb.rows(customers)).toHaveLength(1);
  });
});
