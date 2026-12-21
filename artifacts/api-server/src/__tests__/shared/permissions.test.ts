import { describe, it, expect } from "vitest";
import {
  accessFor,
  allowsAny,
  ROUTE_GUARDS,
  ROLE_DEFAULTS,
  CATEGORY_OWNERS_PERM,
} from "../../shared/permissions";

describe("API page permissions", () => {
  it("admin passes everything", () => {
    expect(allowsAny(accessFor("admin", null), ["backup"])).toBe(true);
  });

  it("purchasing has suppliers but not backup by default", () => {
    const a = accessFor("purchasing", null);
    expect(allowsAny(a, ["suppliers"])).toBe(true);
    expect(allowsAny(a, ["backup"])).toBe(false);
  });

  it("data entry has customers and mailbox only", () => {
    const a = accessFor("data_entry", null);
    expect(allowsAny(a, ["customers"])).toBe(true);
    expect(allowsAny(a, ["suppliers"])).toBe(false);
  });

  it("explicit map wins over role default", () => {
    const a = accessFor("manager", { suppliers: true });
    expect(allowsAny(a, ["suppliers"])).toBe(true);
    expect(allowsAny(a, ["accounts"])).toBe(false);
  });

  it("any-of matches a sub-key", () => {
    const a = accessFor("data_entry", { "accounts:expenses": true });
    expect(allowsAny(a, ["accounts", "accounts:expenses"])).toBe(true);
  });

  it("a supplier-only viewer may READ the item-category catalogue", () => {
    // The /suppliers screen renders the «يورّد بنود» filter from
    // GET /item-categories. Without `suppliers` in that route's read list the
    // catalogue 403s for a supplier viewer and the filter silently vanishes —
    // a capability the screen shows but the API refuses.
    const guard = ROUTE_GUARDS["/item-categories"];
    const a = accessFor("viewer", { suppliers: true });
    expect(allowsAny(a, guard.read)).toBe(true);
    // …while the WRITE side stays restricted to items:edit.
    expect(allowsAny(a, guard.write)).toBe(false);
  });
});

describe("the dashboard key is not a wildcard into other areas", () => {
  // Every role gets `dashboard`. These prefixes used to include it in their read
  // lists, which handed the ledger, supplier prices and company margins to any
  // employee with a dashboard grant — a data-entry account included.
  const CLOSED = ["/accounts", "/finance", "/po", "/rfq", "/offers", "/items", "/analytics"];

  it("no guarded read list mentions dashboard", () => {
    for (const [prefix, guard] of Object.entries(ROUTE_GUARDS)) {
      expect({ prefix, read: guard.read }).not.toEqual({
        prefix,
        read: expect.arrayContaining(["dashboard"]),
      });
    }
  });

  it("a dashboard-only employee cannot read accounts, offers or analytics", () => {
    const a = accessFor("data_entry", { dashboard: true });
    for (const prefix of CLOSED) {
      expect({ prefix, allowed: allowsAny(a, ROUTE_GUARDS[prefix].read) }).toEqual({
        prefix,
        allowed: false,
      });
    }
  });

  it("the pages that own that data still read it", () => {
    const accounts = accessFor("manager", null);
    expect(allowsAny(accounts, ROUTE_GUARDS["/accounts"].read)).toBe(true);
    expect(allowsAny(accounts, ROUTE_GUARDS["/offers"].read)).toBe(true);
    expect(allowsAny(accounts, ROUTE_GUARDS["/analytics"].read)).toBe(true);

    const buyer = accessFor("purchasing", null);
    expect(allowsAny(buyer, ROUTE_GUARDS["/offers"].read)).toBe(true);
    expect(allowsAny(buyer, ROUTE_GUARDS["/rfq"].read)).toBe(true);
  });

  it("data_entry keeps the reads its own pages need", () => {
    const a = accessFor("data_entry", null);
    for (const prefix of ["/customers", "/customer-rfq", "/customer-po", "/work-order"]) {
      expect({ prefix, allowed: allowsAny(a, ROUTE_GUARDS[prefix].read) }).toEqual({
        prefix,
        allowed: true,
      });
    }
  });
});

describe("roles", () => {
  it("the legacy accountant role is gone", () => {
    expect(Object.keys(ROLE_DEFAULTS)).toEqual(["manager", "purchasing", "data_entry"]);
    expect(accessFor("accountant", null).keys.size).toBe(0);
  });

  it("manager owns category ownership by default; purchasing does not", () => {
    expect(ROLE_DEFAULTS.manager).toContain(CATEGORY_OWNERS_PERM);
    expect(ROLE_DEFAULTS.purchasing).not.toContain(CATEGORY_OWNERS_PERM);
  });

  it("rfq:assign is held by manager and purchasing", () => {
    expect(ROLE_DEFAULTS.manager).toContain("rfq:assign");
    expect(ROLE_DEFAULTS.purchasing).toContain("rfq:assign");
    expect(ROLE_DEFAULTS.data_entry).not.toContain("rfq:assign");
  });

  it("no tab-level keys remain in the defaults", () => {
    for (const role of Object.keys(ROLE_DEFAULTS)) {
      for (const key of ROLE_DEFAULTS[role]) {
        expect({ role, key }).not.toEqual({
          role,
          key: expect.stringMatching(/^items:(search|analysis|sheet|categories)$/),
        });
      }
    }
  });
});
