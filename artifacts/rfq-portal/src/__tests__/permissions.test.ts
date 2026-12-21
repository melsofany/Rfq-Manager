import { describe, it, expect } from "vitest";
import {
  PERMISSION_CATALOG,
  ALL_PERMISSION_KEYS,
  PAGE_KEYS,
  ROLE_DEFAULTS,
  EDIT_PERM,
  PRICE_PERM,
  CATEGORY_OWNERS_PERM,
  resolvePermissions,
  hasPermission,
  canEditCustomerDoc,
  canEditPurchaseOrders,
  canPriceCustomerRfq,
  canAssignItems,
  canManageItemAssignment,
  canOwnCategories,
  canEditPurchasePrice,
  PURCHASE_PRICE_PERM,
  ASSIGN_PERM,
  EXPLICIT_ONLY_PERMS,
  hasCustomPermissions,
} from "@/lib/permissions";

describe("customer edit permissions catalog", () => {
  it("registers customer-rfq:edit under the customer-rfq group", () => {
    const node = PERMISSION_CATALOG.find((n) => n.key === "customer-rfq");
    expect(node?.children?.map((c) => c.key)).toContain(EDIT_PERM.customerRfq);
    expect(ALL_PERMISSION_KEYS).toContain(EDIT_PERM.customerRfq);
  });

  it("registers customer-rfq:price under the customer-rfq group", () => {
    const node = PERMISSION_CATALOG.find((n) => n.key === "customer-rfq");
    expect(node?.children?.map((c) => c.key)).toContain(PRICE_PERM.customerRfq);
    expect(ALL_PERMISSION_KEYS).toContain(PRICE_PERM.customerRfq);
  });

  it("registers customer-po:edit under the customer-po group", () => {
    const node = PERMISSION_CATALOG.find((n) => n.key === "customer-po");
    expect(node?.children?.map((c) => c.key)).toContain(EDIT_PERM.customerPo);
    expect(ALL_PERMISSION_KEYS).toContain(EDIT_PERM.customerPo);
  });

  it("grants the edit keys to every non-admin role by default (no regression)", () => {
    for (const role of ["manager", "purchasing", "data_entry"] as const) {
      expect(ROLE_DEFAULTS[role]).toContain(EDIT_PERM.customerRfq);
      expect(ROLE_DEFAULTS[role]).toContain(EDIT_PERM.customerPo);
    }
  });

  it("grants pricing ONLY to manager by default (not lower roles)", () => {
    expect(ROLE_DEFAULTS.manager).toContain(PRICE_PERM.customerRfq);
    expect(ROLE_DEFAULTS.purchasing).not.toContain(PRICE_PERM.customerRfq);
    expect(ROLE_DEFAULTS.data_entry).not.toContain(PRICE_PERM.customerRfq);
  });
});

describe("tabs follow their page (no tab-level permissions)", () => {
  // The tab keys that used to hide a tab from a role whose defaults had drifted.
  // Every one of them is gone: a page grant is all a tab needs, so a tab can
  // never disappear from a page the employee may open.
  const RETIRED_TAB_KEYS = [
    "items:search",
    "items:analysis",
    "items:sheet",
    "items:categories",
    "suppliers:list",
    "suppliers:import",
    "purchase-orders:orders",
    "purchase-orders:receipts",
    "customer-po:orders",
    "customer-po:deliveries",
    "accounts:records",
    "whatsapp:chats",
    "whatsapp:templates",
    "whatsapp:broadcast",
    "whatsapp:settings",
    "employees:employees",
    "employees:representatives",
    "ai-assistant:users",
    "ai-assistant:settings",
  ];

  it("no retired tab key is in the catalog or any role default", () => {
    for (const key of RETIRED_TAB_KEYS) {
      expect(ALL_PERMISSION_KEYS).not.toContain(key);
      for (const role of ["manager", "purchasing", "data_entry"] as const) {
        expect(ROLE_DEFAULTS[role]).not.toContain(key);
      }
    }
  });

  it("no longer exposes item-categories as a standalone page", () => {
    expect(PAGE_KEYS).not.toContain("item-categories");
    expect(PERMISSION_CATALOG.some((n) => n.href === "/item-categories")).toBe(false);
  });
});

describe("category ownership (items:owners)", () => {
  it("is an action key under the items page", () => {
    const node = PERMISSION_CATALOG.find((n) => n.key === "items");
    expect(node?.children?.map((c) => c.key)).toContain(CATEGORY_OWNERS_PERM);
    expect(ALL_PERMISSION_KEYS).toContain(CATEGORY_OWNERS_PERM);
  });

  it("is granted to manager by default, not to purchasing or data_entry", () => {
    expect(ROLE_DEFAULTS.manager).toContain(CATEGORY_OWNERS_PERM);
    expect(ROLE_DEFAULTS.purchasing).not.toContain(CATEGORY_OWNERS_PERM);
    expect(ROLE_DEFAULTS.data_entry).not.toContain(CATEGORY_OWNERS_PERM);
  });

  it("canOwnCategories: admin always, role default, explicit grant/revoke", () => {
    expect(canOwnCategories("admin", null)).toBe(true);
    expect(canOwnCategories("manager", null)).toBe(true);
    expect(canOwnCategories("purchasing", null)).toBe(false);
    expect(canOwnCategories("data_entry", null)).toBe(false);
    expect(canOwnCategories("purchasing", { items: true, "items:owners": true })).toBe(true);
    expect(canOwnCategories("manager", { items: true })).toBe(false);
  });

  it("is independent of the staff-directory key", () => {
    // Owning a family used to ride on employees:edit, which also opens the
    // whole staff directory. The two keys are now separate.
    expect(canOwnCategories("purchasing", { employees: true, "employees:edit": true })).toBe(false);
  });
});

describe("item-assignment permission (rfq:assign)", () => {
  it("registers rfq:assign under the rfq group and is explicit-only", () => {
    const node = PERMISSION_CATALOG.find((n) => n.key === "rfq");
    expect(node?.children?.map((c) => c.key)).toContain(ASSIGN_PERM.itemAssign);
    expect(ALL_PERMISSION_KEYS).toContain(ASSIGN_PERM.itemAssign);
    // Ticking the «rfq» page must not hand out the assign action by accident.
    expect(EXPLICIT_ONLY_PERMS).toContain(ASSIGN_PERM.itemAssign);
  });

  it("grants assignment to manager + purchasing by default, not data_entry", () => {
    expect(ROLE_DEFAULTS.manager).toContain(ASSIGN_PERM.itemAssign);
    expect(ROLE_DEFAULTS.purchasing).toContain(ASSIGN_PERM.itemAssign);
    expect(ROLE_DEFAULTS.data_entry).not.toContain(ASSIGN_PERM.itemAssign);
  });

  it("canAssignItems: admin always, role default, explicit grant/revoke", () => {
    expect(canAssignItems("admin", null)).toBe(true);
    expect(canAssignItems("purchasing", null)).toBe(true);
    expect(canAssignItems("manager", null)).toBe(true);
    expect(canAssignItems("data_entry", null)).toBe(false);
    // Explicit grant.
    expect(canAssignItems("data_entry", { rfq: true, "rfq:assign": true })).toBe(true);
    // Explicit map omitting the key revokes even for a role that defaults on.
    expect(canAssignItems("purchasing", { rfq: true })).toBe(false);
  });
});

describe("canPriceCustomerRfq", () => {
  it("admin is always privileged", () => {
    expect(canPriceCustomerRfq("admin", null)).toBe(true);
    expect(canPriceCustomerRfq("admin", {})).toBe(true);
  });

  it("role-default manager can price; data_entry / purchasing cannot", () => {
    expect(canPriceCustomerRfq("manager", null)).toBe(true);
    expect(canPriceCustomerRfq("data_entry", null)).toBe(false);
    expect(canPriceCustomerRfq("purchasing", null)).toBe(false);
  });

  it("a data_entry granted the price key can price", () => {
    const map = { "customer-rfq": true, "customer-rfq:price": true };
    expect(canPriceCustomerRfq("data_entry", map)).toBe(true);
  });

  it("a role-default manager whose explicit map omits the key cannot price (revoked)", () => {
    const map = { "customer-rfq": true, "customer-rfq:edit": true };
    expect(canPriceCustomerRfq("manager", map)).toBe(false);
  });
});

describe("canEditCustomerDoc", () => {
  it("admin can always edit", () => {
    expect(canEditCustomerDoc("admin", null, EDIT_PERM.customerPo)).toBe(true);
    expect(canEditCustomerDoc("admin", {}, EDIT_PERM.customerRfq)).toBe(true);
  });

  it("role-default employees can edit (default-on)", () => {
    expect(canEditCustomerDoc("data_entry", null, EDIT_PERM.customerPo)).toBe(true);
    expect(canEditCustomerDoc("manager", null, EDIT_PERM.customerRfq)).toBe(true);
    expect(canEditCustomerDoc("purchasing", null, EDIT_PERM.customerPo)).toBe(true);
  });

  it("a custom map that revokes the edit key forbids editing", () => {
    // Only page access granted, edit key absent from an explicit map → NOT granted
    // (the include model: an explicit map must list the keys it grants).
    const map = { "customer-po": true }; // page access only, no :edit
    expect(hasCustomPermissions(map)).toBe(true);
    expect(canEditCustomerDoc("data_entry", map, EDIT_PERM.customerPo)).toBe(false);
  });

  it("a custom map that grants the edit key allows editing", () => {
    const map = { "customer-po": true, "customer-po:edit": true };
    expect(canEditCustomerDoc("data_entry", map, EDIT_PERM.customerPo)).toBe(true);
  });

  it("resolvePermissions + hasPermission agree with canEdit for an explicit map", () => {
    const map = { "customer-rfq": true, "customer-rfq:edit": true };
    expect(hasPermission("manager", map, EDIT_PERM.customerRfq)).toBe(true);
    expect(resolvePermissions("manager", map).has(EDIT_PERM.customerRfq)).toBe(true);
  });
});

describe("item assignment management (change category + owner)", () => {
  it("allows admin and manager only", () => {
    expect(canManageItemAssignment("admin", null)).toBe(true);
    expect(canManageItemAssignment("manager", null)).toBe(true);
    expect(canManageItemAssignment("purchasing", null)).toBe(false);
    expect(canManageItemAssignment("data_entry", null)).toBe(false);
  });

  it("the rfq:assign grant does NOT open management", () => {
    // Assigning an item moves KPI responsibility between employees; the operator
    // restricted it to a manager/admin. A purchasing employee granted rfq:assign
    // can still be offered the assign action elsewhere, but not this one.
    const map = { rfq: true, "rfq:assign": true };
    expect(canAssignItems("purchasing", map)).toBe(true);
    expect(canManageItemAssignment("purchasing", map)).toBe(false);
  });
});

describe("purchase-order writes (create / edit)", () => {
  it("is offered to a role-default purchasing, manager and admin", () => {
    expect(canEditPurchaseOrders("purchasing", null)).toBe(true);
    expect(canEditPurchaseOrders("manager", null)).toBe(true);
    expect(canEditPurchaseOrders("admin", null)).toBe(true);
  });

  it("is refused when an explicit map carries the page and the old tab key only", () => {
    // This is the shape that reached the API and came back 403: the page plus
    // «الأوامر», but not the write key the /api/po guard requires. The form used
    // to be offered anyway, so the refusal arrived after the whole PO was typed.
    const map = { "purchase-orders": true, "purchase-orders:orders": true };
    expect(canEditPurchaseOrders("purchasing", map)).toBe(false);
  });

  it("is offered once the write key is granted", () => {
    const map = { "purchase-orders": true, "purchase-orders:edit": true };
    expect(canEditPurchaseOrders("purchasing", map)).toBe(true);
  });

  it("data_entry, whose defaults carry no purchase-order keys, is refused", () => {
    expect(canEditPurchaseOrders("data_entry", null)).toBe(false);
  });
});

describe("purchase price by hand (items:purchase-price)", () => {
  it("is an action key under the items page and explicit-only", () => {
    const node = PERMISSION_CATALOG.find((n) => n.key === "items");
    expect(node?.children?.map((c) => c.key)).toContain(PURCHASE_PRICE_PERM);
    expect(ALL_PERMISSION_KEYS).toContain(PURCHASE_PRICE_PERM);
    // Ticking the «items» page must not hand out the supplier's cost.
    expect(EXPLICIT_ONLY_PERMS).toContain(PURCHASE_PRICE_PERM);
  });

  it("is granted to no role by default (an admin grants it per employee)", () => {
    for (const role of ["manager", "purchasing", "data_entry"] as const) {
      expect(ROLE_DEFAULTS[role]).not.toContain(PURCHASE_PRICE_PERM);
    }
  });

  it("canEditPurchasePrice: admin always, explicit grant, explicit revoke", () => {
    expect(canEditPurchasePrice("admin", null)).toBe(true);
    expect(canEditPurchasePrice("manager", null)).toBe(false);
    expect(canEditPurchasePrice("purchasing", { items: true, "items:edit": true })).toBe(false);
    expect(canEditPurchasePrice("purchasing", { items: true, "items:purchase-price": true })).toBe(
      true,
    );
    // An explicit map that omits the key revokes it.
    expect(canEditPurchasePrice("manager", { items: true })).toBe(false);
  });
});
