/**
 * Flexible per-employee permission system.
 *
 * The permission catalog is a tree: each top-level node is a sidebar page
 * (matching Layout navItems hrefs); a page may expose child nodes for its
 * tabs/sub-views so an admin can grant/revoke at the tab level too.
 *
 * Storage: a JSON map { "<key>": true } on the employee row (column
 * `employees.permissions`). When `permissions` is null, the role default
 * (ROLE_DEFAULTS) is used. `admin` always has full access.
 */

export type Role = "admin" | "manager" | "purchasing" | "data_entry";

/** A single permission node (page, or a tab within a page). */
export interface PermissionNode {
  /** Stable key, unique across the whole tree. */
  key: string;
  /** Sidebar href for page-level nodes (undefined for tab nodes). */
  href?: string;
  /** i18n key resolving to the localized label. */
  labelKey: string;
  /** Child nodes (tabs within the page). */
  children?: PermissionNode[];
}

/**
 * The full permission catalog — the single source of truth.
 * Page keys mirror the sidebar hrefs (without the leading slash).
 * Tab keys are `${pageKey}:${tabId}`.
 *
 * Keep this in sync with the tabs rendered in each page module.
 */
export const PERMISSION_CATALOG: PermissionNode[] = [
  { key: "dashboard", href: "/dashboard", labelKey: "nav.dashboard" },
  // أمر الشغل — the employee's own assigned lines. Deliberately a page every
  // role gets: it shows only the signed-in employee's own work, so it grants no
  // visibility anyone did not already have.
  { key: "work-order", href: "/work-order", labelKey: "nav.workOrder" },
  {
    key: "customers",
    href: "/customers",
    labelKey: "nav.customers",
    children: [{ key: "customers:edit", labelKey: "perm.pageEdit" }],
  },
  {
    key: "customer-rfq",
    href: "/customer-rfq",
    labelKey: "nav.customerRfq",
    children: [
      { key: "customer-rfq:edit", labelKey: "perm.customerRfq.edit" },
      { key: "customer-rfq:price", labelKey: "perm.customerRfq.price" },
    ],
  },
  {
    key: "customer-po",
    href: "/customer-po",
    labelKey: "nav.customerPo",
    children: [
      { key: "customer-po:orders", labelKey: "perm.customerPo.orders" },
      { key: "customer-po:deliveries", labelKey: "perm.customerPo.deliveries" },
      { key: "customer-po:edit", labelKey: "perm.customerPo.edit" },
    ],
  },
  {
    key: "rfq",
    href: "/rfq",
    labelKey: "nav.rfq",
    children: [
      { key: "rfq:edit", labelKey: "perm.pageEdit" },
      { key: "rfq:assign", labelKey: "perm.rfq.assign" },
    ],
  },
  {
    key: "suppliers",
    href: "/suppliers",
    labelKey: "nav.suppliers",
    children: [
      { key: "suppliers:edit", labelKey: "perm.pageEdit" },
      { key: "suppliers:list", labelKey: "perm.suppliers.list" },
      { key: "suppliers:import", labelKey: "perm.suppliers.import" },
    ],
  },
  {
    key: "items",
    href: "/items",
    labelKey: "nav.items",
    children: [
      { key: "items:edit", labelKey: "perm.pageEdit" },
      { key: "items:search", labelKey: "perm.items.search" },
      { key: "items:analysis", labelKey: "perm.items.analysis" },
      { key: "items:sheet", labelKey: "perm.items.sheet" },
      { key: "items:categories", labelKey: "perm.items.categories" },
    ],
  },
  {
    key: "purchase-orders",
    href: "/purchase-orders",
    labelKey: "nav.purchaseOrders",
    children: [
      { key: "purchase-orders:edit", labelKey: "perm.pageEdit" },
      { key: "purchase-orders:orders", labelKey: "perm.po.orders" },
      { key: "purchase-orders:receipts", labelKey: "perm.po.receipts" },
    ],
  },
  {
    key: "accounts",
    href: "/accounts",
    labelKey: "nav.accounts",
    children: [
      { key: "accounts:edit", labelKey: "perm.pageEdit" },
      { key: "accounts:records", labelKey: "perm.accounts.records" },
      { key: "accounts:expenses", labelKey: "perm.accounts.expenses" },
      { key: "accounts:posting", labelKey: "perm.accounts.posting" },
    ],
  },
  {
    key: "finance",
    href: "/finance",
    labelKey: "nav.finance",
    children: [
      { key: "finance:select", labelKey: "perm.finance.select" },
      { key: "finance:confirm", labelKey: "perm.finance.confirm" },
    ],
  },
  { key: "analytics", href: "/analytics", labelKey: "nav.analytics" },
  { key: "analytics", href: "/website-analytics", labelKey: "nav.websiteAnalytics" },
  {
    key: "whatsapp",
    href: "/whatsapp",
    labelKey: "nav.whatsapp",
    children: [
      { key: "whatsapp:edit", labelKey: "perm.pageEdit" },
      { key: "whatsapp:chats", labelKey: "perm.whatsapp.chats" },
      { key: "whatsapp:templates", labelKey: "perm.whatsapp.templates" },
      { key: "whatsapp:broadcast", labelKey: "perm.whatsapp.broadcast" },
      { key: "whatsapp:settings", labelKey: "perm.whatsapp.settings" },
    ],
  },
  {
    key: "employees",
    href: "/employees",
    labelKey: "nav.employees",
    children: [
      { key: "employees:edit", labelKey: "perm.pageEdit" },
      { key: "employees:employees", labelKey: "perm.employees.employees" },
      { key: "employees:representatives", labelKey: "perm.employees.representatives" },
    ],
  },
  {
    key: "hr",
    href: "/hr",
    labelKey: "nav.hr",
    children: [{ key: "hr:edit", labelKey: "perm.pageEdit" }],
  },
  {
    key: "field-ops",
    href: "/field-ops",
    labelKey: "nav.fieldOps",
    children: [{ key: "field-ops:edit", labelKey: "perm.pageEdit" }],
  },
  { key: "audit", href: "/audit", labelKey: "nav.auditLog" },
  {
    key: "integrations",
    href: "/integrations",
    labelKey: "nav.integrations",
    children: [{ key: "integrations:edit", labelKey: "perm.pageEdit" }],
  },
  // Email: the mailbox viewer is open to every employee (each still only sees
  // their own address and grants). Email settings is admin by default.
  { key: "mailbox", href: "/mailbox", labelKey: "nav.mailbox" },
  { key: "email-settings", href: "/email-settings", labelKey: "nav.emailSettings" },
  {
    key: "ai-assistant",
    href: "/ai-assistant",
    labelKey: "nav.aiAssistant",
    children: [
      { key: "ai-assistant:edit", labelKey: "perm.pageEdit" },
      { key: "ai-assistant:users", labelKey: "perm.aiAssistant.users" },
      { key: "ai-assistant:settings", labelKey: "perm.aiAssistant.settings" },
    ],
  },
  {
    key: "backup",
    href: "/backup",
    labelKey: "nav.backup",
    children: [
      { key: "backup:edit", labelKey: "perm.pageEdit" },
      { key: "backup:alerts", labelKey: "perm.backup.alerts" },
    ],
  },
];

/** All permission keys flattened (pages + tabs). */
export const ALL_PERMISSION_KEYS: string[] = (() => {
  const out: string[] = [];
  for (const node of PERMISSION_CATALOG) {
    out.push(node.key);
    for (const child of node.children ?? []) out.push(child.key);
  }
  return out;
})();

/** Page-level keys only (sidebar items). */
export const PAGE_KEYS: string[] = PERMISSION_CATALOG.map((n) => n.key);

/**
 * Action-permission key that grants assigning/re-assigning an RFQ item to an
 * employee (and confirming its category). Grantable to every non-admin role by
 * default — it is a procurement decision, not a management one.
 *
 * Declared before ROLE_DEFAULTS because that map references it at module load.
 */
export const ASSIGN_PERM = {
  itemAssign: "rfq:assign",
} as const;

/**
 * Tab keys of the Items page, declared before ROLE_DEFAULTS because that map
 * references it at module load. The roles that own the page get all three tabs
 * so switching between search / sheet / categories is never a dead end — a
 * granted `items:categories` with un-granted siblings would render no tab bar.
 */
const ITEMS_TABS = ["items:search", "items:analysis", "items:sheet", "items:categories"] as const;

/**
 * Pages that are NOT granted to non-admin roles by default. An admin can still
 * grant them to a specific employee in the permissions editor.
 */
export const ADMIN_ONLY_PAGES: string[] = ["email-settings"];

/**
 * Role defaults used when an employee has no explicit `permissions` map.
 * `admin` is always granted everything (handled separately, not listed).
 *
 * The `*:edit` action keys (customer-rfq:edit, customer-po:edit) are granted
 * to every non-admin role by default so introducing them does not regress the
 * pre-existing ability to edit drafts — an admin can still revoke them per
 * employee via the permissions editor.
 */
/** Pages whose write actions are controlled by a `${page}:edit` key. */
export const EDIT_PAGES: string[] = [
  "customers",
  "rfq",
  "suppliers",
  "items",
  "purchase-orders",
  "accounts",
  "whatsapp",
  "employees",
  "hr",
  "field-ops",
  "integrations",
  "ai-assistant",
  "backup",
];
const editKeysOf = (pages: string[]): string[] =>
  pages.filter((k) => EDIT_PAGES.includes(k)).map((k) => `${k}:edit`);

const PURCHASING_PAGES = PAGE_KEYS.filter(
  (k) =>
    k !== "employees" &&
    k !== "hr" &&
    k !== "field-ops" &&
    k !== "audit" &&
    k !== "integrations" &&
    k !== "ai-assistant" &&
    k !== "backup" &&
    !ADMIN_ONLY_PAGES.includes(k),
);

/**
 * Action-permission keys for the Finance page (الماليات).
 *   select  — queue a PO for payment / remove a queued one;
 *   confirm — record money leaving the company (pay / undo a payment).
 * Declared before ROLE_DEFAULTS because that map references it at module load.
 */
export const FINANCE_PERM = {
  select: "finance:select",
  confirm: "finance:confirm",
} as const;

export const ROLE_DEFAULTS: Record<Exclude<Role, "admin">, string[]> = {
  manager: [
    ...PAGE_KEYS.filter((k) => !ADMIN_ONLY_PAGES.includes(k)),
    ...editKeysOf(PAGE_KEYS.filter((k) => !ADMIN_ONLY_PAGES.includes(k))),
    "customer-rfq:edit",
    "customer-rfq:price",
    "customer-po:edit",
    ...ITEMS_TABS,
    ASSIGN_PERM.itemAssign,
    FINANCE_PERM.select,
    FINANCE_PERM.confirm,
  ],
  purchasing: [
    ...PURCHASING_PAGES,
    // Accounts writes stay with accountants and managers.
    ...editKeysOf(PURCHASING_PAGES.filter((k) => k !== "accounts")),
    "customer-rfq:edit",
    "customer-po:edit",
    ...ITEMS_TABS,
    ASSIGN_PERM.itemAssign,
    // May choose what is to be paid; confirming the transfer is granted
    // explicitly (tick `finance:confirm`), never by default.
    FINANCE_PERM.select,
  ],
  data_entry: [
    "dashboard",
    "work-order",
    "customers",
    "customer-rfq",
    "customer-po",
    "mailbox",
    "customer-rfq:edit",
    "customer-po:edit",
  ],
};

/** Action-permission keys that grant editing of a customer document. */
export const EDIT_PERM = {
  customerRfq: "customer-rfq:edit",
  customerPo: "customer-po:edit",
} as const;

/**
 * Action-permission key that grants PRICING a customer RFQ (setting a customer
 * unit price / finalizing). Distinct from `customer-rfq:edit` because pricing
 * is a management decision that exposes the supplier cost (the margin floor is
 * derived from it), so it is NOT grantable to lower roles by default.
 */
export const PRICE_PERM = {
  customerRfq: "customer-rfq:price",
} as const;

/**
 * Action keys that a PAGE-level checkbox must NOT grant implicitly — they are
 * granted only by ticking them individually. Pricing exposes the supplier cost
 * (the margin floor derives from it), so ticking the «customer-rfq» page must
 * never hand it out by accident. Same for confirming a supplier payment.
 */
export const EXPLICIT_ONLY_PERMS: string[] = [
  PRICE_PERM.customerRfq,
  ASSIGN_PERM.itemAssign,
  FINANCE_PERM.confirm,
];

export type PermissionMap = Record<string, boolean> | null | undefined;

/**
 * Resolve the effective granted-permission set for an employee.
 * - admin → every key granted.
 * - otherwise → explicit `permissions` map if present, else ROLE_DEFAULTS[role].
 */
export function resolvePermissions(
  role: string | undefined,
  permissions: PermissionMap,
): Set<string> {
  if (role === "admin") return new Set(ALL_PERMISSION_KEYS);
  const explicit = permissions && typeof permissions === "object" ? permissions : null;
  const keys =
    explicit && Object.keys(explicit).length
      ? Object.keys(explicit).filter((k) => explicit[k] === true)
      : ((ROLE_DEFAULTS as Record<string, string[]>)[role ?? ""] ?? []);
  return new Set(keys);
}

/** Is a single permission key granted? */
export function hasPermission(
  role: string | undefined,
  permissions: PermissionMap,
  key: string,
): boolean {
  return resolvePermissions(role, permissions).has(key);
}

/**
 * Whether the employee may PRICE a customer RFQ (set a customer unit price /
 * finalize). Admin is always privileged; anyone else needs the explicit
 * `customer-rfq:price` grant. Mirrors the backend gate (`customer-rfq/routes.ts`)
 * so the UI never offers a control the API would reject.
 */
export function canPriceCustomerRfq(role: string | undefined, permissions: PermissionMap): boolean {
  if (role === "admin") return true;
  return resolvePermissions(role, permissions).has(PRICE_PERM.customerRfq);
}

/**
 * Whether the employee may EDIT a customer document (RFQ / PO).
 *
 * `customer-rfq:edit` / `customer-po:edit` are action permissions granted to
 * every non-admin role by default (see ROLE_DEFAULTS), so role-default
 * employees keep the pre-existing ability to edit drafts. An admin can revoke
 * them per employee via the permissions editor (untick the box under the
 * page's group) — a revoked employee sees the detail page read-only.
 */
export function canEditCustomerDoc(
  role: string | undefined,
  permissions: PermissionMap,
  editKey: string,
): boolean {
  if (role === "admin") return true;
  return resolvePermissions(role, permissions).has(editKey);
}

/**
 * Action-permission key that grants writes on the purchase-orders page.
 * Mirrors the server's `ROUTE_GUARDS["/po"].write`.
 */
export const PO_EDIT_PERM = {
  purchaseOrders: "purchase-orders:edit",
} as const;

/**
 * Whether the employee may CREATE or CHANGE purchase orders.
 *
 * Every write under `/api/po` needs `purchase-orders:edit` on the server
 * (`ROUTE_GUARDS["/po"].write`). The portal used to offer the create form to
 * anyone who could open the page and only report a bare 403 after the whole
 * form was filled, which the screen showed as «Something went wrong». Mirroring
 * the server gate here means the form is never offered to someone the API would
 * reject, and the reason is stated up front.
 */
export function canEditPurchaseOrders(
  role: string | undefined,
  permissions: PermissionMap,
): boolean {
  if (role === "admin") return true;
  return resolvePermissions(role, permissions).has(PO_EDIT_PERM.purchaseOrders);
}

/**
 * Whether the employee may assign / re-assign an RFQ item to an employee (and
 * confirm its category). Admin is always privileged; anyone else needs the
 * explicit `rfq:assign` grant. Mirrors the backend gate so the UI never offers
 * a control the API would reject.
 */
export function canAssignItems(role: string | undefined, permissions: PermissionMap): boolean {
  if (role === "admin") return true;
  return resolvePermissions(role, permissions).has(ASSIGN_PERM.itemAssign);
}

/** Whether the employee may CONFIRM a supplier payment (money leaving). */
export function canConfirmPayment(role: string | undefined, permissions: PermissionMap): boolean {
  if (role === "admin") return true;
  return resolvePermissions(role, permissions).has(FINANCE_PERM.confirm);
}

/**
 * Whether the employee may MANAGE item categorization/ownership — change which
 * category an item belongs to and who is responsible for it.
 *
 * Admin/manager only, by ROLE. The `rfq:assign` grant deliberately does not
 * open this: assigning an item moves KPI responsibility between employees, and
 * the operator's rule is that only a manager or an admin does that. The editing
 * surface is `/items` → «تصنيفات البنود». Mirrors `hasAssignmentManageAccess`
 * on the backend so the UI never offers a control the API would reject.
 */
export function canManageItemAssignment(
  role: string | undefined,
  _permissions: PermissionMap,
): boolean {
  return role === "admin" || role === "manager";
}

/** Is a page (sidebar item) visible/accessible? Accepts a path like "/customer-rfq". */
export function canAccessPath(
  role: string | undefined,
  permissions: PermissionMap,
  path: string,
): boolean {
  if (role === "admin") return true;
  // Match the catalog page whose href is a prefix of the path.
  const node = PERMISSION_CATALOG.find(
    (n) => n.href && (path === n.href || path.startsWith(n.href + "/")),
  );
  if (!node) return true; // unknown/shared paths (e.g. /login, /q/:token) are public
  return resolvePermissions(role, permissions).has(node.key);
}

/** List of sidebar page keys the employee may see. */
export function visiblePageKeys(role: string | undefined, permissions: PermissionMap): string[] {
  const granted = resolvePermissions(role, permissions);
  return PAGE_KEYS.filter((k) => granted.has(k));
}

/**
 * The href of the first page (in catalog order) the employee may access,
 * or `null` if they have no granted page at all (e.g. a user whose
 * dashboard permission was revoked with nothing else granted). Used as the
 * post-login landing target so a permission-restricted user never lands on a
 * page they cannot view (which would otherwise bounce/blank-screen them).
 */
export function firstAccessiblePath(
  role: string | undefined,
  permissions: PermissionMap,
): string | null {
  if (role === "admin") return "/dashboard";
  const granted = resolvePermissions(role, permissions);
  for (const node of PERMISSION_CATALOG) {
    if (node.href && granted.has(node.key)) return node.href;
  }
  return null;
}

/**
 * Given a page key and its full tab list (as rendered in the page),
 * return only the tabs the employee may see. Tabs without a catalog entry
 * (no `${pageKey}:${tabId}` permission defined) are always shown — only
 * explicitly-modelled tabs can be restricted.
 */
export function filterTabs<T extends string>(
  role: string | undefined,
  permissions: PermissionMap,
  pageKey: string,
  tabs: readonly T[],
): T[] {
  if (role === "admin") return tabs.slice();
  const granted = resolvePermissions(role, permissions);
  return tabs.filter((tabId) => {
    const key = `${pageKey}:${tabId}`;
    // If the catalog defines this tab as a permission node, honour it;
    // otherwise leave the tab visible (not every tab is permission-gated).
    const isModelled = ALL_PERMISSION_KEYS.includes(key);
    return !isModelled || granted.has(key);
  });
}

/** Build an explicit permissions map from a set of granted keys (for the editor). */
export function permissionsFromKeys(keys: Iterable<string>): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const k of keys) out[k] = true;
  return out;
}

/** Whether an employee uses role defaults (no explicit map) vs a custom map. */
export function hasCustomPermissions(permissions: PermissionMap): boolean {
  return Boolean(permissions && typeof permissions === "object" && Object.keys(permissions).length);
}
