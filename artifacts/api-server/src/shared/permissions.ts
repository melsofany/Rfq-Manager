/**
 * Page permissions for the API.
 *
 * Mirrors the portal's `artifacts/rfq-portal/src/lib/permissions.ts`:
 *  - admin has everything;
 *  - an employee with a non-empty explicit `permissions` map gets exactly the
 *    keys set to true in it;
 *  - otherwise the role default below applies.
 * Keep ROLE_DEFAULTS in sync with the portal file.
 *
 * Two rules the recent features depend on:
 *  - The role is read from the employee row, never from the session copy. A
 *    demotion (or promotion) takes effect on the next request instead of at the
 *    next login; `requestAccess` also refreshes the session's copy so any older
 *    code that still reads `session.role` sees the current role.
 *  - A disabled employee loses access immediately: every access load returns
 *    null for an inactive row.
 */
import type { NextFunction, Request, Response } from "express";
import { eq } from "drizzle-orm";
import { db, employeesTable } from "@workspace/db";

type Session = { employeeId?: number; role?: string };

const ALL_PAGES = [
  "dashboard",
  "customers",
  "customer-rfq",
  "customer-po",
  "rfq",
  "suppliers",
  "items",
  "purchase-orders",
  "accounts",
  "finance",
  "analytics",
  "whatsapp",
  "employees",
  "hr",
  "field-ops",
  "audit",
  "integrations",
  "mailbox",
  "ai-assistant",
  "backup",
  "work-order",
];
const ADMIN_ONLY_FOR_NON_ADMIN = [
  "employees",
  "hr",
  "field-ops",
  "audit",
  "integrations",
  "ai-assistant",
  "backup",
];

/**
 * Action key that grants changing WHO OWNS an item category (the employee ↔
 * family assignment that decides who receives a family's lines). It used to
 * ride on `employees:edit`, which also opens the whole staff directory; a
 * dedicated key lets a manager own the categorisation without the directory.
 */
export const CATEGORY_OWNERS_PERM = "items:owners";

/**
 * Action key that grants typing a purchase price (سعر الشراء) BY HAND on the
 * items sheet (/items → «سجل البنود والطلبات»). The price normally comes from
 * the supplier's purchase order; this key covers only the manual entry for a
 * line that has none. It exposes the supplier's cost, so it is granted
 * explicitly and never by a role default (the portal keeps it in
 * EXPLICIT_ONLY_PERMS).
 */
export const PURCHASE_PRICE_PERM = "items:purchase-price";

/** Pages whose write actions are controlled by a `${page}:edit` key (mirror of the portal). */
const EDIT_PAGES = [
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
const PURCHASING_PAGES = ALL_PAGES.filter((k) => !ADMIN_ONLY_FOR_NON_ADMIN.includes(k));

/**
 * Role defaults used when an employee has no explicit `permissions` map.
 *
 * There are exactly four roles: admin, manager, purchasing, data_entry. The
 * legacy `accountant` role is gone — the portal resolved no page for it, so an
 * employee set to it landed on /no-access while the API still handed out the
 * accounts area.
 *
 * Tabs are NOT permission nodes: a tab belongs to its page, so a page grant is
 * all a tab needs (see the portal's catalog). Only actions carry keys.
 */
export const ROLE_DEFAULTS: Record<string, string[]> = {
  manager: [
    ...ALL_PAGES,
    ...editKeysOf(ALL_PAGES),
    "customer-rfq:edit",
    "customer-rfq:price",
    "customer-po:edit",
    "rfq:assign",
    CATEGORY_OWNERS_PERM,
  ],
  purchasing: [
    ...PURCHASING_PAGES,
    ...editKeysOf(PURCHASING_PAGES.filter((k) => k !== "accounts")),
    "customer-rfq:edit",
    "customer-po:edit",
    "rfq:assign",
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

export interface Access {
  all: boolean;
  keys: Set<string>;
}

/** Pure: what an employee may access, given role and explicit map. */
export function accessFor(role: string | undefined, permissions: unknown): Access {
  if (role === "admin") return { all: true, keys: new Set() };
  const explicit =
    permissions && typeof permissions === "object"
      ? (permissions as Record<string, unknown>)
      : null;
  if (explicit && Object.keys(explicit).length) {
    return { all: false, keys: new Set(Object.keys(explicit).filter((k) => explicit[k] === true)) };
  }
  return { all: false, keys: new Set(ROLE_DEFAULTS[role ?? ""] ?? []) };
}

/** Loads the employee's access from the database. Null when missing or inactive. */
export async function loadAccess(employeeId: number): Promise<Access | null> {
  const emp = await loadEmployeeRow(employeeId);
  if (!emp || !emp.isActive) return null;
  return accessFor(emp.role, emp.permissions);
}

/** The employee row fields the access model needs. */
async function loadEmployeeRow(employeeId: number) {
  const [emp] = await db
    .select({
      id: employeesTable.id,
      role: employeesTable.role,
      permissions: employeesTable.permissions,
      isActive: employeesTable.isActive,
    })
    .from(employeesTable)
    .where(eq(employeesTable.id, employeeId))
    .limit(1);
  return emp ?? null;
}

export interface EmployeeAccess {
  employeeId: number;
  /** The role as it is in the database right now. */
  role: string;
  isActive: boolean;
  access: Access;
}

type RequestWithAccess = Request & { __employeeAccess?: Promise<EmployeeAccess | null> };

async function loadRequestAccess(req: Request): Promise<EmployeeAccess | null> {
  const session = (req as Request & { session?: Session }).session;
  const employeeId = session?.employeeId;
  if (!employeeId) return null;
  const emp = await loadEmployeeRow(employeeId);
  if (!emp || !emp.isActive) return null;
  // Keep the session's cached copy in step with the row. The row is the source
  // of truth; the session copy only exists so older code paths that read
  // `session.role` cannot act on a role the employee no longer has.
  if (session && session.role !== emp.role) session.role = emp.role;
  return {
    employeeId: emp.id,
    role: emp.role,
    isActive: true,
    access: accessFor(emp.role, emp.permissions),
  };
}

/**
 * The signed-in employee's role, permissions and active flag, read from the
 * database. Cached per request so a route that checks several gates (and the
 * middleware that refreshes the session) costs one query.
 */
export async function requestAccess(req: Request): Promise<EmployeeAccess | null> {
  const holder = req as RequestWithAccess;
  if (!holder.__employeeAccess) holder.__employeeAccess = loadRequestAccess(req);
  return holder.__employeeAccess;
}

/** The employee's role as it is in the database (never the session copy). */
export async function currentRole(req: Request): Promise<string> {
  const access = await requestAccess(req);
  return access?.role ?? "";
}

/** Does the employee currently hold one of these roles? */
export async function hasRole(req: Request, ...roles: string[]): Promise<boolean> {
  const role = await currentRole(req);
  return role !== "" && roles.includes(role);
}

/** Pure: does this access grant any of the keys? */
export function allowsAny(access: Access, keys: string[]): boolean {
  return access.all || keys.some((k) => access.keys.has(k));
}

/** Does this employee have the page permission (admin always passes)? */
export async function hasPagePermission(employeeId: number, key: string): Promise<boolean> {
  const access = await loadAccess(employeeId);
  return access !== null && allowsAny(access, [key]);
}

function check(keys: string[]) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const access = await requestAccess(req);
      if (!access) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
      if (!allowsAny(access.access, keys)) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

/** Route-level gate: the employee needs any one of these keys. */
export function requirePermission(...keys: string[]) {
  return check(keys);
}

/**
 * Router-level gate by HTTP method: reads need any of `read`, writes need any of
 * `write`. Used on a path prefix so every route under it is covered.
 *
 * `writeByPath` lets one route inside the prefix answer to its own key instead of
 * the prefix's write key — the staff directory's write key is `employees:edit`,
 * but changing who owns a category is `items:owners`. Without this the ownership
 * key would still need the whole directory grant to pass the prefix guard, which
 * is exactly the coupling it replaces.
 */
export function guardByMethod(
  read: string[],
  write: string[],
  writeByPath?: Array<{ pattern: RegExp; keys: string[] }>,
) {
  const onRead = check(read);
  const onWrite = check(write);
  const onWriteByPath = (writeByPath ?? []).map((rule) => ({
    pattern: rule.pattern,
    middleware: check(rule.keys),
  }));
  return (req: Request, res: Response, next: NextFunction): void => {
    const method = req.method.toUpperCase();
    if (method === "GET" || method === "HEAD") {
      onRead(req, res, next);
      return;
    }
    const rule = onWriteByPath.find((r) => r.pattern.test(req.path));
    (rule ? rule.middleware : onWrite)(req, res, next);
  };
}

/**
 * Read keys of the RFQ document chain (طلب عرض سعر · عروض الموردين · أوامر
 * الشراء). `dashboard` used to sit in these lists, which handed every role —
 * `data_entry` included — the supplier offers and their prices. The page keys
 * below are the pages that actually read this chain.
 */
const RFQ_READ = ["rfq", "purchase-orders", "customer-rfq", "customer-po"];

/** Page guards per API prefix: reads need any of `read`, writes any of `write`. */
export const ROUTE_GUARDS: Record<
  string,
  { read: string[]; write: string[]; writeByPath?: Array<{ pattern: RegExp; keys: string[] }> }
> = {
  "/suppliers": { read: ["suppliers", "rfq", "purchase-orders"], write: ["suppliers:edit"] },
  // Supplier portal applications. Reading the queue needs the same page access
  // as the supplier list; approving creates a supplier, so it needs the write
  // key — an employee who may only VIEW suppliers must not be able to approve
  // one.
  "/supplier-review": {
    read: ["suppliers", "rfq", "purchase-orders"],
    write: ["suppliers:edit"],
  },
  "/categories": { read: ["suppliers", "rfq", "purchase-orders"], write: ["suppliers:edit"] },
  "/customers": {
    read: ["customers", "customer-rfq", "customer-po"],
    write: ["customers:edit"],
  },
  "/representatives": {
    read: ["employees", "customers", "customer-rfq", "customer-po"],
    write: ["employees:edit"],
  },
  "/employees": {
    read: ["employees", "rfq", "customer-rfq", "customer-po", "purchase-orders"],
    write: ["employees:edit"],
    // Category ownership has its own key: `PUT /employees/:id/categories` is a
    // categorisation decision, not a staff-directory edit.
    writeByPath: [{ pattern: /^\/\d+\/categories\/?$/, keys: [CATEGORY_OWNERS_PERM] }],
  },
  "/items": {
    read: ["items", "rfq", "customer-rfq", "customer-po", "purchase-orders", "analytics"],
    write: ["items:edit"],
  },
  "/item-categories": {
    read: ["items", "rfq", "customer-rfq", "suppliers"],
    write: ["items:edit"],
  },
  // Supplier offers carry the supplier's price. Only the pages that work with
  // supplier pricing read them — not the dashboard wildcard.
  "/offers": { read: ["rfq", "purchase-orders"], write: ["rfq:edit"] },
  "/offer": { read: ["rfq", "purchase-orders"], write: ["rfq:edit"] },
  "/rfq": { read: RFQ_READ, write: ["rfq:edit"] },
  "/customer-rfq": {
    read: ["customer-rfq", "rfq", "customer-po"],
    write: ["customer-rfq:edit"],
    // Typing a purchase price by hand is its own key: the sheet's cell edit must
    // not ride on the whole-document edit grant, and `items:edit` is not it
    // either — it exposes the supplier's cost.
    writeByPath: [{ pattern: /^\/purchase-price\/?$/, keys: [PURCHASE_PRICE_PERM] }],
  },
  // The employee's own work order (أمر الشغل). Every role gets the page, and the
  // handler reads the employee from the session — there is no employee picker,
  // so this key never widens what a person can see beyond their own lines.
  "/work-order": { read: ["work-order"], write: ["work-order"] },
  "/customer-po": {
    read: ["customer-po", "customer-rfq"],
    write: ["customer-po:edit"],
  },
  "/po": {
    read: ["purchase-orders", "rfq", "accounts"],
    write: ["purchase-orders:edit"],
  },
  "/accounts": { read: ["accounts"], write: ["accounts:edit"] },
  "/expenses": {
    read: ["accounts", "accounts:expenses"],
    write: ["accounts:edit", "accounts:expenses"],
  },
  "/collections": { read: ["accounts"], write: ["accounts:edit"] },
  "/finance": {
    read: ["finance", "accounts", "purchase-orders"],
    write: ["finance", "accounts"],
  },
  "/analytics": { read: ["analytics"], write: ["analytics"] },
  "/website-analytics": { read: ["analytics"], write: ["analytics"] },
  "/sync": { read: ["analytics"], write: ["analytics"] },
  "/audit": { read: ["audit"], write: ["audit"] },
  "/whatsapp": { read: ["whatsapp"], write: ["whatsapp:edit"] },
  "/ai-assistant": { read: ["ai-assistant"], write: ["ai-assistant:edit"] },
  "/integrations": { read: ["integrations"], write: ["integrations:edit"] },
  "/backup": { read: ["backup"], write: ["backup:edit"] },
};

/** Router-level guard for one API prefix, from ROUTE_GUARDS. */
export function guardFor(prefix: string) {
  const g = ROUTE_GUARDS[prefix];
  if (!g) throw new Error(`No page guard for ${prefix}`);
  return guardByMethod(g.read, g.write, g.writeByPath);
}
