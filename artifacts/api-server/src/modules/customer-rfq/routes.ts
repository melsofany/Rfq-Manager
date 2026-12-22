import { currentRole, guardFor } from "../../shared/permissions";
import { Router } from "express";
import { requireNumericIdParam } from "../../shared/route-params";
import {
  db,
  customerRfqsTable,
  customerRfqItemsTable,
  customerRfqItemAssignmentsTable,
  customersTable,
  employeesTable,
  rfqTable,
  rfqItemsTable,
  offerItemsTable,
  auditLogTable,
  customerPoItemsTable,
  customerPosTable,
  purchaseOrdersTable,
  purchaseOrderItemsTable,
  customerPoItemDeliveriesTable,
  itemCategoriesTable,
  employeeCategoriesTable,
  customerRfqItemCategoriesTable,
  supplierCategoriesTable,
  itemMasterTable,
  suppliersTable,
  purchasePriceOverridesTable,
} from "@workspace/db";
import {
  eq,
  ilike,
  inArray,
  desc,
  asc,
  and,
  isNull,
  or,
  isNotNull,
  notInArray,
  sql,
  ne,
  lte,
  gte,
  lt,
} from "drizzle-orm";
import { normalizeIsoDate } from "../../shared/date-guard";
import { nextDocumentNumber } from "../../shared/number-sequence";
import { isForeignKeyViolation } from "../../shared/pg-errors";
import { requireAuth } from "../../middlewares/auth";
import { daysUntil, isOpenRequest, remainingLabel, urgencyOf } from "./open-requests";
import {
  ensureCustomerAssignmentsSafe,
  classifyUnclassifiedItems,
  repairClassificationConsistency,
  listClassificationConflicts,
} from "../rfq/customer-assignment";
import { rememberClassification } from "../rfq/classification-memory";
import { ensureItemMasterForRfqSafe } from "../rfq/item-master";
import { propagateDescriptionToIdentity } from "../rfq/identity-propagation";
import { approveCustomerItem } from "../rfq/customer-assignment";
import { classifyItem, normalizeText } from "../rfq/classification";
import { netOfTax, round2 } from "../accounts/tax";
import { loadTaxSettings } from "../accounts/helpers";
import { loadClassifierVocabulary } from "../rfq/keywords";
import { assignReviewGroup, resolveConflictItems, listReviewGroups } from "../rfq/review-groups";
import { generateQuotationPdf } from "./quotation-pdf";
import { computeValidityDate } from "./quotation-validity";
import { sendQuotationEmail } from "../../shared/email";
import { sendQuotationWhatsApp, isWhatsAppConfigured } from "../communications/service";
import { loadCategoryPaths } from "../../shared/category-path";

/**
 * The trade-category ids in the only shape a SQL predicate can take: a real
 * array of finite numbers, or null when there is nothing to exclude.
 *
 * Why this exists: the review queue used to interpolate the raw array into a
 * hand-written `<> ALL(...)`. A JS array interpolated into `sql` is bound as one
 * parameter per element, so Postgres received `ALL(7, 9, 12)` and raised
 * "op ANY/ALL (array) requires array on right side" — an unhandled 500 on a
 * request path, twice in production. A non-array (undefined, a string, a list
 * with nulls) can no longer reach the database: it becomes null here and the
 * predicate is skipped, which is also the correct answer — with no trade
 * categories, every item is actionable.
 */
export function safeTradeCategoryIds(raw: unknown): number[] | null {
  if (!Array.isArray(raw)) return null;
  const ids = raw.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  return ids.length ? ids : null;
}

/**
 * How long a create may wait on the best-effort classification pass. The RFQ is
 * already saved when that pass starts, so the 201 must not sit on the model: a
 * slow (or stalled) provider kept the form on «جارٍ الحفظ...» for a minute while
 * the record already existed, and the operator could not tell whether it saved.
 */
const POST_SAVE_CLASSIFY_WAIT_MS = 8000;

/**
 * How long a save may wait on the item-code attach. The code is a catalogue
 * lookup, not a model call, so it is fast — but it must never hold the 201 open,
 * and it must never be skipped because the classification pass beside it failed.
 */
const ITEM_CODE_ATTACH_WAIT_MS = 6000;

/**
 * Waits for `work`, but never longer than `ms`. Used for the post-save
 * classification: the work itself keeps running in the background — only the
 * wait is bounded, so a saved request always ends with the page confirming it.
 */
function boundedBestEffort(work: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    work.then(finish, finish);
  });
}

const router = Router();
// Every `:id` on this router is a row id: a non-numeric segment is a 404, not
// a NaN that reaches Postgres as a 500.
requireNumericIdParam(router);
router.use("/customer-rfq", guardFor("/customer-rfq"));
router.use("/customer-rfq", guardFor("/customer-rfq"));

// VAT rate — must match the rfq module (used to normalize tax-inclusive
// supplier prices to excl-tax for the margin check).
const VAT_RATE = 0.14;
// Required margin: the customer price (excl tax) must be at least this factor
// times the approved supplier price (excl tax) — prevents pricing at a loss.
const MARGIN_FACTOR = 1.06;

// Roles trusted with the actual supplier cost. The customer price is the price
// quoted TO THE CUSTOMER, so anyone else asking the API must never learn what
// the item costs us — not from an error message, not from a deviation figure
// derived from the cost, and not from the audit log either.
//
// PRICING access is a permission (`customer-rfq:price`), not a role: a manager
// can grant it to a specific employee from the employees page. Only `admin` is
// privileged unconditionally; `manager` is granted by default via
// PRICING_ROLE_DEFAULT (mirroring the portal's ROLE_DEFAULTS).
const PRICE_PERM_KEY = "customer-rfq:price";
const PRICING_ROLE_DEFAULT: Record<string, boolean> = { manager: true };

/**
 * Whether an employee may PRICE a customer RFQ (set a unit price / finalize).
 * Mirrors the portal's `resolvePermissions`: an explicit (non-empty) permission
 * map is authoritative; otherwise the role default applies. Kept in sync with
 * `artifacts/rfq-portal/src/lib/permissions.ts`.
 */
export function mayPriceCustomerRfq(
  role: string | undefined | null,
  permissions: Record<string, boolean> | null | undefined,
): boolean {
  if (role === "admin") return true;
  const explicit =
    permissions && typeof permissions === "object" && Object.keys(permissions).length
      ? permissions
      : null;
  if (explicit) return explicit[PRICE_PERM_KEY] === true;
  return PRICING_ROLE_DEFAULT[role ?? ""] === true;
}

/** Load the employee's explicit permission map (null ⇒ use the role default). */
async function loadPricingPermissions(req: any): Promise<Record<string, boolean> | null> {
  const employeeId = req.session?.employeeId;
  if (!employeeId) return null;
  const [emp] = await db
    .select({ permissions: employeesTable.permissions })
    .from(employeesTable)
    .where(eq(employeesTable.id, employeeId));
  return (emp?.permissions as Record<string, boolean> | null) ?? null;
}

/**
 * Whether the requester may PRICE a customer RFQ. Resolves exactly like the
 * portal's `resolvePermissions`: an explicit permission map is authoritative,
 * otherwise the role default applies (manager ✓, admin always ✓). Reads
 * permissions fresh from the employee row so a grant/revoke takes effect without
 * a re-login.
 */
export async function hasPricingAccess(req: any): Promise<boolean> {
  const role = await currentRole(req);
  if (role === "admin") return true;
  return mayPriceCustomerRfq(role, await loadPricingPermissions(req));
}

/**
 * Pricing gate. Only admins/managers (or an employee the manager explicitly
 * granted «تسعير طلب العميل») may set/change a customer unit price or finalize
 * (lock) an RFQ — the price quoted to the customer is a management decision.
 * Everyone else keeps full data-entry access (customer, dates, items); any price
 * they submit is dropped rather than honoured.
 */
export async function denyNonPricingRole(req: any, res: any): Promise<boolean> {
  if (await hasPricingAccess(req)) return false;
  res.status(403).json({
    error: "غير مصرح — تسعير طلبات العملاء متاح للمدير أو لمن مُنح صلاحية تسعير طلب العميل",
  });
  return true;
}

// For each customer RFQ item, resolve the approved supplier price (excl tax)
// via the rfq_items.customer_rfq_item_id link, falling back to partNo/lineItem
// matching for legacy supplier RFQs that lack the FK link. Returns a map
// customerItemId -> { costExclTax (min approved) | null, hasApproved }.
//
// The legacy fallback is scoped to supplier RFQs actually created for THIS
// customer RFQ (rfq.customer_rfq_no matches). Passing `customerRfqNo`
// ensures a stale approved price from an unrelated OLD supplier RFQ (same
// partNo/lineItem) never leaks into a fresh customer RFQ that was never sent
// to suppliers — the request-status "supplier-priced" and the margin check
// would otherwise fire without any real pricing request existing.
async function resolveApprovedCosts(
  customerItems: Array<{ id: number; partNo: string | null; lineItem: string | null }>,
  customerRfqNo?: string | null,
): Promise<Map<number, number | null>> {
  const result = new Map<number, number | null>();
  if (customerItems.length === 0) return result;

  const ids = customerItems.map((i) => i.id);
  // Approved offer items linked directly via the FK.
  const linked = await db
    .select({
      customerRfqItemId: rfqItemsTable.customerRfqItemId,
      price: offerItemsTable.price,
      taxIncluded: offerItemsTable.taxIncluded,
    })
    .from(offerItemsTable)
    .innerJoin(rfqItemsTable, eq(offerItemsTable.rfqItemId, rfqItemsTable.id))
    .where(
      and(inArray(rfqItemsTable.customerRfqItemId, ids), eq(offerItemsTable.isApproved, true)),
    );

  const byCustomerItem = new Map<number, number[]>();
  for (const row of linked) {
    if (row.customerRfqItemId == null) continue;
    const price = parseFloat(row.price);
    const excl = row.taxIncluded ? price / (1 + VAT_RATE) : price;
    const arr = byCustomerItem.get(row.customerRfqItemId) ?? [];
    arr.push(excl);
    byCustomerItem.set(row.customerRfqItemId, arr);
  }

  for (const ci of customerItems) {
    const approved = byCustomerItem.get(ci.id);
    if (approved && approved.length > 0) {
      result.set(ci.id, Math.min(...approved));
      continue;
    }
    // Fallback: match by partNo (priority) or lineItem for legacy rfq_items
    // that have no customer_rfq_item_id link.
    const key = ci.partNo?.trim() || ci.lineItem?.trim();
    if (!key) {
      result.set(ci.id, null);
      continue;
    }
    const partMatch = ci.partNo?.trim() ? eq(rfqItemsTable.partNo, ci.partNo.trim()) : null;
    const lineMatch = ci.lineItem?.trim() ? eq(rfqItemsTable.lineItem, ci.lineItem.trim()) : null;
    const matchCond = partMatch && lineMatch ? or(partMatch, lineMatch) : (partMatch ?? lineMatch);
    if (!matchCond) {
      result.set(ci.id, null);
      continue;
    }
    // Only supplier RFQs actually created for this customer RFQ qualify for the
    // fallback — a stale approved price on an unrelated old RFQ must not count.

    const scopeCond = customerRfqNo
      ? and(eq(rfqTable.customerRfqNo, customerRfqNo), isNull(rfqItemsTable.customerRfqItemId))
      : isNull(rfqItemsTable.customerRfqItemId);
    const fallback = await db
      .select({ price: offerItemsTable.price, taxIncluded: offerItemsTable.taxIncluded })
      .from(offerItemsTable)
      .innerJoin(rfqItemsTable, eq(offerItemsTable.rfqItemId, rfqItemsTable.id))
      .innerJoin(rfqTable, eq(rfqItemsTable.rfqId, rfqTable.id))
      .where(and(matchCond, scopeCond, eq(offerItemsTable.isApproved, true)));
    if (fallback.length > 0) {
      const excl = fallback.map((f) =>
        f.taxIncluded ? parseFloat(f.price) / (1 + VAT_RATE) : parseFloat(f.price),
      );
      result.set(ci.id, Math.min(...excl));
    } else {
      result.set(ci.id, null);
    }
  }
  return result;
}

// Generate internal customer-RFQ number: CRFQ-YYYY-NNNNNN.
// The number comes from the permanent counter (shared/number-sequence.ts), NOT
// from MAX(existing): MAX freed a number as soon as the newest record was
// deleted (CRFQ-2026-005030 was issued twice on 2026-12-22) and handed the same
// number to two concurrent saves.
function generateInternalNo(): Promise<string> {
  return nextDocumentNumber("customer_rfq");
}

// Enforce uniqueness of the customer RFQ number (رقم طلب تسعير العميل) — which
// same number must not be used by two different customer RFQs. The match is
// case-insensitive; auto-generated numbers are already unique-so. `excludeId`
// lets a PATCH ignore the row this update targets.

async function assertRfqNoIsUnique(rfqNo: string, excludeId?: number): Promise<boolean> {
  const trimmed = rfqNo.trim();
  if (!trimmed) return true;
  const existing = await db
    .select({ id: customerRfqsTable.id })
    .from(customerRfqsTable)
    .where(
      and(
        sql`lower(${customerRfqsTable.customerRfqNo}) = ${trimmed.toLowerCase()}`,
        excludeId !== undefined ? ne(customerRfqsTable.id, excludeId) : undefined,
      ),
    )
    .limit(1);
  return existing.length === 0;
}
function formatQty(qty: string | null): string | null {
  if (qty == null) return null;
  const s = String(qty);
  if (!s.includes(".")) return s;
  const trimmed = s.replace(/0+$/, "").replace(/\.$/, "");
  return trimmed === "" ? "0" : trimmed;
}

// Match a submitted customer-RFQ item (which carries no id) to its stored row,
// by partNo first then lineItem, ignoring case and whitespace. Drives both price
// preservation and the UPDATE-in-place save.
//
// `claimed` excludes rows already matched earlier in the same save. A submission
// may legitimately repeat a line (two rows of the same part), and each one must
// consume a DISTINCT stored row — without this, the second copy re-matched the
// row the first had already taken, so `toInsert` received it and a NEW row was
// inserted on every save: items multiplied (RFQ 5551 had 14 rows for 3 items).
function findItemByKey<
  T extends {
    id: number;
    partNo: string | null;
    lineItem: string | null;
    unitPrice: string | null;
  },
>(
  rows: T[],
  it: { partNo?: string; lineItem?: string; description?: string },
  claimed?: Set<number>,
): T | undefined {
  const key = (v: string | null | undefined) => (v ?? "").replace(/\s+/g, "").trim().toLowerCase();
  const free = (row: T) => !claimed || !claimed.has(row.id);
  const partNo = key(it.partNo);
  const lineItem = key(it.lineItem);
  for (const row of rows) {
    if (!free(row)) continue;
    if (partNo && key(row.partNo) === partNo) return row;
    if (lineItem && key(row.lineItem) === lineItem) return row;
  }
  // A row identified only by its description (the form allows that) still needs
  // to match its stored row, or every save would delete + re-insert it and
  // sever its customer-PO / supplier-offer links.
  const description = key(it.description);
  if (description) {
    for (const row of rows) {
      if (free(row) && key((row as { description?: string | null }).description) === description)
        return row;
    }
  }
  return undefined;
}

// Line total = qty * unitPrice, rounded to 4dp and stripped of trailing zeros.
function computeTotal(qty: string | null, unitPrice: string | null): string | null {
  if (qty == null || unitPrice == null) return null;
  const q = Number(qty);
  const p = Number(unitPrice);
  if (!isFinite(q) || !isFinite(p)) return null;
  const n = Math.round(q * p * 10000) / 10000;
  return formatQty(String(n));
}

// ── Request status (حالة الطلب) ───────────────────────────────────────────────
// A derived, progressive status shown on the customer-RFQ list/detail. It rolls
// up four milestones across several tables:
//   1. received   — the RFQ exists (default).
//   2. supplierPriced — at least one offer_item with is_approved=true links to an
//      item of this RFQ (via rfq_items.customer_rfq_item_id, with partNo/lineItem
//      fallback for legacy rows).
//   3. customerPricedPct — share of this RFQ's items that carry a customer
//      unit_price > 0.
//   4. poIssued / deliveredPct — whether a customer PO was issued for any item,
//      and (via customer_po_items.total_delivered_qty) the share of PO'd items
//      that have been (fully or partially) delivered to the customer.
//
// When the close date (expiryDate) has passed and the request never progressed
// past "received" (no item was priced by supplier or customer, no PO issued),
// the stage becomes "expired" (فشل/منتهي) — a failed request.
//
// The headline label prefers the most advanced milestone reached, while the
// numeric fields let the UI render a richer badge ("مسعَّر 60%").
export interface CustomerRfqRequestStatus {
  // Machine-readable headline stage:
  // received | supplier_priced | customer_priced | po_issued | delivered | failed | expired
  stage: string;
  // Arabic label ready to display, e.g. "طلب وارد", "مسعَّر من المورد", "مسعَّر 50%", "صدر أمر شراء", "نجح 60%", "نجح بالكامل", "فشل", "منتهي (فشل)"
  label: string;
  // True when at least one approved supplier offer exists for an item of this RFQ.
  supplierPriced: boolean;
  // Share (0–100) of this RFQ's items priced for the customer (unit_price > 0).
  customerPricingPct: number | null;
  // True when any customer_po_items row links back to an item (or the RFQ) of this RFQ.
  poIssued: boolean;
  // Set of customer_rfq_item_ids that already appear on a customer PO — used to
  // highlight rows green inside the detail page.
  poItemIds: number[];
  // Share (0–100) of PO'd items successfully delivered to the customer. A
  // customer-rejected or supplier-receipt-rejected item does NOT count as
  // delivered. Null when no PO was issued.
  deliveredPct: number | null;
  // True when at least one PO'd item was rejected (by the customer at delivery
  // OR by the rep at supplier receipt) and NONE were delivered → the request failed.
  failed: boolean;
}

// Resolve the approved-supplier-priced flag per RFQ item id. Reuses the same
// join as resolveApprovedCosts but only needs the set of item ids that have ANY
// approved offer_item (we don't care about the price here).
//
// `withLegacyFallback` runs a per-item partNo/lineItem match for items that have
// no FK link to a supplier rfq_item. It is O(N) in the number of unlinked items
// (one query each), so it is only safe for a SINGLE RFQ's handful of items —
// never the list view (which loads every item of every listed RFQ).
async function resolveSupplierPricedItemIds(
  customerItems: Array<{ id: number; partNo: string | null; lineItem: string | null }>,
  withLegacyFallback = true,
  customerRfqNo?: string | null,
): Promise<Set<number>> {
  const priced = new Set<number>();
  if (customerItems.length === 0) return priced;

  const ids = customerItems.map((i) => i.id);
  const linked = await db
    .select({ customerRfqItemId: rfqItemsTable.customerRfqItemId })
    .from(offerItemsTable)
    .innerJoin(rfqItemsTable, eq(offerItemsTable.rfqItemId, rfqItemsTable.id))
    .where(
      and(inArray(rfqItemsTable.customerRfqItemId, ids), eq(offerItemsTable.isApproved, true)),
    );
  for (const row of linked) {
    if (row.customerRfqItemId != null) priced.add(row.customerRfqItemId);
  }

  if (!withLegacyFallback) return priced;

  // Legacy fallback: items with no FK link, matched by partNo/lineItem — but
  // ONLY from supplier RFQs actually created for THIS customer RFQ (rfq.customer_rfq_no. A
  // stale approved price on an unrelated old RFQ must not count as "supplier-priced"
  // for a fresh RFQ that was never sent to suppliers. When no customerRfqNo is
  // known (e.g. a sheet-only RFQ without a DB number)the fallback keeps the old
  // unscoped behavior.
  const unlinked = customerItems.filter((ci) => !priced.has(ci.id));
  for (const ci of unlinked) {
    const key = ci.partNo?.trim() || ci.lineItem?.trim();
    if (!key) continue;
    const partMatch = ci.partNo?.trim() ? eq(rfqItemsTable.partNo, ci.partNo.trim()) : null;
    const lineMatch = ci.lineItem?.trim() ? eq(rfqItemsTable.lineItem, ci.lineItem.trim()) : null;
    const matchCond = partMatch && lineMatch ? or(partMatch, lineMatch) : (partMatch ?? lineMatch);
    if (!matchCond) continue;
    const scopeCond = customerRfqNo
      ? and(eq(rfqTable.customerRfqNo, customerRfqNo), isNull(rfqItemsTable.customerRfqItemId))
      : isNull(rfqItemsTable.customerRfqItemId);
    const fallback = await db
      .select({ id: offerItemsTable.id })
      .from(offerItemsTable)
      .innerJoin(rfqItemsTable, eq(offerItemsTable.rfqItemId, rfqItemsTable.id))
      .innerJoin(rfqTable, eq(rfqItemsTable.rfqId, rfqTable.id))
      .where(and(matchCond, scopeCond, eq(offerItemsTable.isApproved, true)));
    if (fallback.length > 0) priced.add(ci.id);
  }
  return priced;
}

// True when the customer RFQ's close date (expiryDate, a free-text YYYY-MM-DD
// or similar parseable date) is in the past. Used to mark requests that passed
// their close date with no pricing as "expired" (failed). A non-parseable or
// missing expiryDate is never considered expired.
function hasExpired(expiryDate: string | null): boolean {
  if (!expiryDate) return false;
  const d = new Date(expiryDate);
  if (Number.isNaN(d.getTime())) return false;
  // Compare against the start of today so the whole close day stays valid.
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return d.getTime() < today.getTime();
}

// For a single RFQ: load its items + the cross-table milestones and return the
// derived request status. Used by GET /:id (detail) and as a one-off helper.
async function computeRequestStatusForRfq(
  rfqId: number,
  customerRfqNo?: string | null,
  expiryDate: string | null = null,
): Promise<{
  status: CustomerRfqRequestStatus;
  items: (typeof customerRfqItemsTable.$inferSelect)[];
}> {
  const items = await db
    .select()
    .from(customerRfqItemsTable)
    .where(
      and(
        eq(customerRfqItemsTable.customerRfqId, rfqId),
        eq(customerRfqItemsTable.isCancelled, false),
      ),
    );

  const itemIds = items.map((i) => i.id);
  const totalItems = items.length;

  // 2) supplier-priced: any approved offer for an item of this RFQ.
  const supplierPricedIds = await resolveSupplierPricedItemIds(
    items.map((i) => ({ id: i.id, partNo: i.partNo, lineItem: i.lineItem })),
    true,
    customerRfqNo,
  );
  const supplierPriced = supplierPricedIds.size > 0;

  // 3) customer-priced share: items with unit_price > 0.
  let customerPricingPct: number | null = null;
  if (totalItems > 0) {
    const priced = items.filter((i) => i.unitPrice != null && Number(i.unitPrice) > 0).length;
    customerPricingPct = Math.round((priced / totalItems) * 100);
  }

  // 4) PO issued + delivered share.
  let poIssued = false;
  let poItemIds: number[] = [];
  let deliveredPct: number | null = null;
  let failed = false;
  if (itemIds.length > 0) {
    const poRows = await db
      .select({
        customerRfqItemId: customerPoItemsTable.customerRfqItemId,
        customerPoItemId: customerPoItemsTable.id,
        totalDeliveredQty: customerPoItemsTable.totalDeliveredQty,
        totalRejectedByCustomerQty: customerPoItemsTable.totalRejectedByCustomerQty,
        deliveryStatus: customerPoItemsTable.deliveryStatus,
        qty: customerPoItemsTable.qty,
      })
      .from(customerPoItemsTable)
      .where(
        and(
          inArray(customerPoItemsTable.customerRfqItemId, itemIds),
          isNotNull(customerPoItemsTable.customerRfqItemId),
        ),
      );

    // For the supplier-receipt-rejection check: load the linked purchase_order
    // items' line status for these customer_po_items.
    const cpoItemIds = poRows.map((r) => r.customerPoItemId);
    const supplierLineStatusByCpoItemId = new Map<number, string>();
    if (cpoItemIds.length > 0) {
      const supplierRows = await db
        .select({
          customerPoItemId: purchaseOrderItemsTable.customerPoItemId,
          lineStatus: purchaseOrderItemsTable.lineStatus,
          acceptedQty: purchaseOrderItemsTable.totalAcceptedQty,
        })
        .from(purchaseOrderItemsTable)
        .where(inArray(purchaseOrderItemsTable.customerPoItemId, cpoItemIds));
      for (const s of supplierRows) {
        if (s.customerPoItemId != null) {
          const accepted = s.acceptedQty ? Number(s.acceptedQty) : 0;
          // A supplier line rejected at receipt (and nothing accepted) = failure.
          if (s.lineStatus === "rejected" && accepted <= 0) {
            supplierLineStatusByCpoItemId.set(s.customerPoItemId, "rejected");
          }
        }
      }
    }

    const poItemIdSet = new Set<number>();
    let deliveredItems = 0;
    let rejectedItems = 0;
    const poCount = poRows.length;
    for (const r of poRows) {
      if (r.customerRfqItemId != null) poItemIdSet.add(r.customerRfqItemId);
      const ordered = r.qty != null ? Number(r.qty) : 0;
      const delivered = r.totalDeliveredQty != null ? Number(r.totalDeliveredQty) : 0;
      // Delivered to customer = actual success (customer received the goods).
      if (r.deliveryStatus === "delivered" || (ordered > 0 && delivered >= ordered)) {
        deliveredItems += 1;
      }
      // Failed = customer rejected the delivery OR the supplier receipt was rejected.
      else if (
        r.deliveryStatus === "rejected" ||
        supplierLineStatusByCpoItemId.get(r.customerPoItemId) === "rejected"
      ) {
        rejectedItems += 1;
      }
    }
    poItemIds = [...poItemIdSet];
    poIssued = poCount > 0;
    if (poCount > 0) {
      // نجح % counts only successfully delivered items; rejections are NOT success.
      deliveredPct = Math.round((deliveredItems / poCount) * 100);
      // The request FAILED when items were rejected but none delivered.
      failed = deliveredItems === 0 && rejectedItems > 0;
    }
  }

  return {
    status: buildRequestStatus({
      supplierPriced,
      customerPricingPct,
      poIssued,
      poItemIds,
      deliveredPct,
      failed,
      expiryDate,
    }),
    items,
  };
}

// Build the headline stage + label from the resolved milestone flags.
function buildRequestStatus(input: {
  supplierPriced: boolean;
  customerPricingPct: number | null;
  poIssued: boolean;
  poItemIds: number[];
  deliveredPct: number | null;
  failed: boolean;
  expiryDate?: string | null;
}): CustomerRfqRequestStatus {
  const {
    supplierPriced,
    customerPricingPct,
    poIssued,
    poItemIds,
    deliveredPct,
    failed,
    expiryDate,
  } = input;

  let stage = "received";
  let label = "طلب وارد";

  if (poIssued) {
    if (failed) {
      // Items were rejected (at delivery or supplier receipt) and NONE were
      // delivered → the request did not succeed.
      stage = "failed";
      label = "فشل";
    } else if (deliveredPct != null && deliveredPct > 0) {
      stage = "delivered";
      label = deliveredPct >= 100 ? "نجح بالكامل" : `نجح ${deliveredPct}%`;
    } else {
      stage = "po_issued";
      label = "صدر أمر شراء";
    }
  } else if (customerPricingPct != null && customerPricingPct > 0) {
    stage = "customer_priced";
    label = customerPricingPct >= 100 ? "مُسعَّر بالكامل" : `مُسعَّر ${customerPricingPct}%`;
  } else if (supplierPriced) {
    stage = "supplier_priced";
    label = "مُسعَّر من المورد";
  } else if (hasExpired(expiryDate ?? null)) {
    // The close date passed with no item priced (no supplier offer, no customer
    // price, no PO) — the request failed without ever progressing.
    stage = "expired";
    label = "منتهي (فشل)";
  }

  return {
    stage,
    label,
    supplierPriced,
    customerPricingPct,
    poIssued,
    poItemIds,
    deliveredPct,
    failed,
  };
}

function serialize(r: typeof customerRfqsTable.$inferSelect, itemCount: number) {
  return {
    id: r.id,
    internalNo: r.internalNo,
    customerId: r.customerId,
    customerName: r.customerName,
    customerRfqNo: r.customerRfqNo,
    numberAutoGenerated: r.numberAutoGenerated,
    entryDate: normalizeIsoDate(r.entryDate),
    expiryDate: normalizeIsoDate(r.expiryDate),
    buyerName: r.buyerName,
    employeeId: r.employeeId,
    employeeName: r.employeeName,
    status: r.status,
    notes: r.notes,
    itemCount,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

/**
 * Batched milestone context for a set of customer RFQs.
 *
 * ONE set of queries for any number of requests, so the list route and the
 * «الطلبات المفتوحة» route compute their status from the SAME evidence — two
 * copies of this join is how the tab and the list would start disagreeing about
 * whether a request is still open.
 *
 * The supplier-price lookup deliberately uses the FK-linked batch query only:
 * the per-item partNo/lineItem legacy fallback is O(N) and hung the list page
 * once many items lacked the FK.
 */
async function loadRequestStatusContext(ids: number[]): Promise<{
  itemsByRfq: Map<number, (typeof customerRfqItemsTable.$inferSelect)[]>;
  supplierPricedItemIds: Set<number>;
  poRowsByItem: Map<
    number,
    {
      qty: string | null;
      totalDeliveredQty: string | null;
      totalRejectedByCustomerQty: string | null;
      deliveryStatus: string;
    }
  >;
  supplierRejectedItemIds: Set<number>;
}> {
  const allItems =
    ids.length > 0
      ? await db
          .select()
          .from(customerRfqItemsTable)
          .where(inArray(customerRfqItemsTable.customerRfqId, ids))
      : [];
  const itemsByRfq = new Map<number, (typeof allItems)[number][]>();
  for (const it of allItems) {
    const arr = itemsByRfq.get(it.customerRfqId) ?? [];
    arr.push(it);
    itemsByRfq.set(it.customerRfqId, arr);
  }

  const allItemIds = allItems.map((i) => i.id);
  const supplierPricedItemIds =
    allItemIds.length > 0
      ? await resolveSupplierPricedItemIds(
          allItems.map((i) => ({ id: i.id, partNo: i.partNo, lineItem: i.lineItem })),
          false,
        )
      : new Set<number>();

  const poRowsByItem = new Map<
    number,
    {
      qty: string | null;
      totalDeliveredQty: string | null;
      totalRejectedByCustomerQty: string | null;
      deliveryStatus: string;
    }
  >();
  const supplierRejectedItemIds = new Set<number>();
  if (allItemIds.length > 0) {
    const poRows = await db
      .select({
        customerRfqItemId: customerPoItemsTable.customerRfqItemId,
        customerPoItemId: customerPoItemsTable.id,
        totalDeliveredQty: customerPoItemsTable.totalDeliveredQty,
        totalRejectedByCustomerQty: customerPoItemsTable.totalRejectedByCustomerQty,
        deliveryStatus: customerPoItemsTable.deliveryStatus,
        qty: customerPoItemsTable.qty,
      })
      .from(customerPoItemsTable)
      .where(
        and(
          inArray(customerPoItemsTable.customerRfqItemId, allItemIds),
          isNotNull(customerPoItemsTable.customerRfqItemId),
        ),
      );
    const cpoIdToRfqItem = new Map<number, number>();
    const cpoItemIds: number[] = [];
    for (const r of poRows) {
      if (r.customerRfqItemId == null) continue;
      cpoIdToRfqItem.set(r.customerPoItemId, r.customerRfqItemId);
      if (!poRowsByItem.has(r.customerRfqItemId)) {
        poRowsByItem.set(r.customerRfqItemId, {
          qty: r.qty,
          totalDeliveredQty: r.totalDeliveredQty,
          totalRejectedByCustomerQty: r.totalRejectedByCustomerQty,
          deliveryStatus: r.deliveryStatus,
        });
      }
      cpoItemIds.push(r.customerPoItemId);
    }
    if (cpoItemIds.length > 0) {
      const supplierRows = await db
        .select({
          customerPoItemId: purchaseOrderItemsTable.customerPoItemId,
          lineStatus: purchaseOrderItemsTable.lineStatus,
          acceptedQty: purchaseOrderItemsTable.totalAcceptedQty,
        })
        .from(purchaseOrderItemsTable)
        .where(inArray(purchaseOrderItemsTable.customerPoItemId, cpoItemIds));
      for (const s of supplierRows) {
        if (s.customerPoItemId == null) continue;
        const accepted = s.acceptedQty ? Number(s.acceptedQty) : 0;
        if (s.lineStatus === "rejected" && accepted <= 0) {
          const rfqItemId = cpoIdToRfqItem.get(s.customerPoItemId);
          if (rfqItemId != null) supplierRejectedItemIds.add(rfqItemId);
        }
      }
    }
  }

  return { itemsByRfq, supplierPricedItemIds, poRowsByItem, supplierRejectedItemIds };
}

// GET /customer-rfq — list with optional search
router.get("/customer-rfq", requireAuth, async (req, res): Promise<void> => {
  const { search, status, limit, offset: offsetQ } = req.query as Record<string, string>;

  // Server-side search/filter + a bounded page. Loading every request and
  // filtering in JS was the page's real cost: 4,747 rows serialized to a 2.67 MB
  // payload (~6 s end-to-end measured on production) on EVERY open, including
  // one per keystroke. `search` is now a SQL ILIKE (the trigram indexes make it
  // ~50 ms) and the result is paged, newest first.
  //
  // The page is bounded, but every row stays REACHABLE through `offset`: the
  // portal pages forward until a short page arrives. A bounded list with no way
  // to reach the rest is a silent truncation that reads as the whole set.
  const conditions = [];
  if (status) conditions.push(eq(customerRfqsTable.status, status));
  if (search) {
    const term = `%${search}%`;
    conditions.push(
      or(
        ilike(customerRfqsTable.internalNo, term),
        ilike(customerRfqsTable.customerRfqNo, term),
        ilike(customerRfqsTable.customerName, term),
      ),
    );
  }

  const maxRows = Math.min(Math.max(parseInt(String(limit ?? "200"), 10) || 200, 1), 1000);
  const offset = Math.max(parseInt(String(offsetQ ?? "0"), 10) || 0, 0);
  const rows = await db
    .select({ rfq: customerRfqsTable })
    .from(customerRfqsTable)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(customerRfqsTable.createdAt))
    .limit(maxRows)
    .offset(offset);

  const filtered = rows;

  const ids = filtered.map((r) => r.rfq.id);
  const { itemsByRfq, supplierPricedItemIds, poRowsByItem, supplierRejectedItemIds } =
    await loadRequestStatusContext(ids);
  const countMap = new Map<number, number>();
  for (const [rfqId, arr] of itemsByRfq) countMap.set(rfqId, arr.length);

  res.json(
    filtered.map((r) => {
      const rfqItems = itemsByRfq.get(r.rfq.id) ?? [];
      const status = computeListRequestStatus(
        rfqItems,
        supplierPricedItemIds,
        poRowsByItem,
        supplierRejectedItemIds,
        r.rfq.expiryDate,
      );
      return { ...serialize(r.rfq, countMap.get(r.rfq.id) ?? 0), requestStatus: status };
    }),
  );
});

// GET /customer-rfq/open-requests — الطلبات المفتوحة
//
// The requests that still owe work, with the time left until their close date
// and the employees responsible for their items. Read-only and derived on every
// call (nothing stored), so it can never drift from the requests themselves.
//
// A close date that has PASSED means no quote can be submitted any more, so such
// a request is NOT listed by default: `days` is the look-ahead window only
// (`today` … `today + days`). Bounding it backwards too was a defect — a request
// that closed 29 days ago fell inside `today - 30` and appeared as «open» with a
// negative countdown, which reads as work still available. `includeOverdue=true`
// lists them on request, each labelled «انتهى موعد الإغلاق», and the count left
// out is returned as `hiddenOverdue` so a bounded view never claims to be the
// whole set. Requests with no close date are listed only when `includeUndated`.
router.get("/customer-rfq/open-requests", requireAuth, async (req, res): Promise<void> => {
  const q = req.query as Record<string, string>;
  const days = Math.min(Math.max(parseInt(String(q.days ?? "30"), 10) || 30, 1), 365);
  const includeUndated = q.includeUndated === "true";
  const includeOverdue = q.includeOverdue === "true";
  const onlyUnassigned = q.onlyUnassigned === "true";

  const iso = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const today = new Date();
  const todayStr = iso(today);
  const horizon = new Date(today);
  horizon.setDate(horizon.getDate() + days);
  const horizonStr = iso(horizon);
  // With overdue included the lower bound is a bounded history window; without
  // it the bound is TODAY, so a passed close date can never appear.
  const past = new Date(today);
  past.setDate(past.getDate() - days);
  const fromStr = includeOverdue ? iso(past) : todayStr;

  const inWindow = and(
    gte(customerRfqsTable.expiryDate, fromStr),
    lte(customerRfqsTable.expiryDate, horizonStr),
  );

  const [rows, [olderRow]] = await Promise.all([
    db
      .select({ rfq: customerRfqsTable })
      .from(customerRfqsTable)
      .where(includeUndated ? or(inWindow, isNull(customerRfqsTable.expiryDate)) : inWindow)
      .orderBy(asc(customerRfqsTable.expiryDate)),
    // Disclosed, not hidden: how many requests fall BEFORE the lower bound.
    // With `includeOverdue` off that bound is TODAY, so this is exactly the set
    // of requests whose close date has passed — the same set the toggle reveals
    // and the same set the rules now close on. One query, so the number the page
    // shows and the rows the toggle produces cannot disagree (the first cut used
    // a weaker second filter and under-reported by 3,088 rows on live data).
    db
      .select({ olderCnt: sql<number>`count(*)` })
      .from(customerRfqsTable)
      .where(lt(customerRfqsTable.expiryDate, fromStr)),
  ]);
  const olderNotShown = Number(olderRow?.olderCnt ?? 0) || 0;
  // A passed close date means no quote can be submitted, so those requests are
  // left out by default and counted here. With `includeOverdue` on they are the
  // rows being shown, so nothing is hidden.
  const hiddenOverdue = includeOverdue ? 0 : olderNotShown;

  const ids = rows.map((r) => r.rfq.id);
  const { itemsByRfq, supplierPricedItemIds, poRowsByItem, supplierRejectedItemIds } =
    await loadRequestStatusContext(ids);

  // Responsibility per item, batched: the OPEN period of every item of every
  // listed request, with the employee name. One query, never per request.
  const allItemIds = [...itemsByRfq.values()].flat().map((i) => i.id);
  const assignmentRows =
    allItemIds.length > 0
      ? await db
          .select({
            customerRfqItemId: customerRfqItemAssignmentsTable.customerRfqItemId,
            employeeId: customerRfqItemAssignmentsTable.employeeId,
            employeeName: employeesTable.name,
          })
          .from(customerRfqItemAssignmentsTable)
          .leftJoin(
            employeesTable,
            eq(customerRfqItemAssignmentsTable.employeeId, employeesTable.id),
          )
          .where(
            and(
              inArray(customerRfqItemAssignmentsTable.customerRfqItemId, allItemIds),
              isNull(customerRfqItemAssignmentsTable.validTo),
            ),
          )
      : [];
  const assigneeByItem = new Map<number, { employeeId: number; employeeName: string | null }>();
  for (const a of assignmentRows) {
    if (a.employeeId == null) continue;
    if (!assigneeByItem.has(a.customerRfqItemId)) {
      assigneeByItem.set(a.customerRfqItemId, {
        employeeId: a.employeeId,
        employeeName: a.employeeName ?? null,
      });
    }
  }

  const open = rows
    .map((r) => {
      const rfqItems = (itemsByRfq.get(r.rfq.id) ?? []).filter((i) => !i.isCancelled);
      const status = computeListRequestStatus(
        rfqItems,
        supplierPricedItemIds,
        poRowsByItem,
        supplierRejectedItemIds,
        r.rfq.expiryDate,
      );
      // Live items that never reached a customer PO. `deliveredPct` counts only
      // the PO'd items, so without this a request whose 4 ordered items were
      // delivered reads «نجح بالكامل» while 33 items were never ordered — and
      // would vanish from the queue with the work still owed.
      const unorderedItems = rfqItems.filter((i) => !poRowsByItem.has(i.id)).length;
      // `isOpenRequest` is the ONE definition of open-for-quoting: a passed close
      // date closes a request. `includeOverdue` asks a DIFFERENT question — «show
      // me the ones that closed on the date, to review them» — so it re-evaluates
      // the same facts with the date removed, rather than weakening the rule for
      // every caller. The row keeps `closePassed`, so it is labelled as finished.
      const baseFacts = { stage: status.stage, deliveredPct: status.deliveredPct };
      const remainingDays = daysUntil(r.rfq.expiryDate);
      const closePassed = remainingDays != null && remainingDays < 0;
      const stillOpen = isOpenRequest({
        ...baseFacts,
        unresolvedItems: unorderedItems,
        closePassed,
      });
      const openButForTheDate = isOpenRequest({
        ...baseFacts,
        unresolvedItems: unorderedItems,
        closePassed: false,
      });
      if (!(includeOverdue ? openButForTheDate : stillOpen)) return null;

      // Assigned employees across the request's items, deduped, with the count
      // of items each one owns. The operator asked to see WHO the items are
      // assigned to, so this is the answer and it must not be an approximation.
      const byEmployee = new Map<
        number,
        { employeeId: number; employeeName: string | null; itemCount: number }
      >();
      let unassignedItems = 0;
      for (const it of rfqItems) {
        const a = assigneeByItem.get(it.id);
        if (!a) {
          unassignedItems += 1;
          continue;
        }
        const cur = byEmployee.get(a.employeeId) ?? {
          employeeId: a.employeeId,
          employeeName: a.employeeName,
          itemCount: 0,
        };
        cur.itemCount += 1;
        byEmployee.set(a.employeeId, cur);
      }
      const assignees = [...byEmployee.values()].sort((a, b) => b.itemCount - a.itemCount);
      if (onlyUnassigned && unassignedItems === 0) return null;

      return {
        id: r.rfq.id,
        internalNo: r.rfq.internalNo,
        customerRfqNo: r.rfq.customerRfqNo,
        customerName: r.rfq.customerName,
        entryDate: r.rfq.entryDate,
        expiryDate: r.rfq.expiryDate,
        buyerName: r.rfq.buyerName,
        employeeName: r.rfq.employeeName,
        status: r.rfq.status,
        itemCount: rfqItems.length,
        // Items with no customer PO yet — the part `deliveredPct` cannot see.
        unorderedItems,
        remainingDays,
        closePassed,
        closePassedLabel: closePassed ? "انتهى موعد الإغلاق" : null,
        urgency: urgencyOf(remainingDays),
        remainingLabel: remainingLabel(remainingDays),
        requestStatus: status,
        assignees,
        assignedItemCount: rfqItems.length - unassignedItems,
        unassignedItemCount: unassignedItems,
      };
    })
    .filter((r): r is NonNullable<typeof r> => r != null);

  res.json({
    rows: open,
    totals: {
      count: open.length,
      overdue: open.filter((r) => r.urgency === "overdue").length,
      today: open.filter((r) => r.urgency === "today").length,
      soon: open.filter((r) => r.urgency === "soon").length,
      unassignedItems: open.reduce((n, r) => n + r.unassignedItemCount, 0),
      items: open.reduce((n, r) => n + r.itemCount, 0),
    },
    window: {
      days,
      includeUndated,
      includeOverdue,
      from: fromStr,
      to: horizonStr,
      today: todayStr,
      // Requests that close BEFORE the window. Returned so the page can say
      // «هناك N طلب أقدم غير معروض» instead of presenting a bounded slice as
      // the whole set.
      olderNotShown,
      // Requests whose close date has PASSED and which are left out because
      // `includeOverdue` is off. A passed close date means no quote can be
      // submitted any more, so these are history, not outstanding work.
      hiddenOverdue,
    },
  });
});

// Lighter per-RFQ request-status builder for the list view: takes the already-
// batched items + the supplier-priced id set + the PO/delivery map. Mirrors the
// milestone logic of computeRequestStatusForRfq but without re-querying.
function computeListRequestStatus(
  rfqItems: Array<{ id: number; unitPrice: string | null }>,
  supplierPricedItemIds: Set<number>,
  poRowsByItem: Map<
    number,
    {
      qty: string | null;
      totalDeliveredQty: string | null;
      totalRejectedByCustomerQty: string | null;
      deliveryStatus: string;
    }
  >,
  supplierRejectedItemIds: Set<number>,
  expiryDate: string | null,
): CustomerRfqRequestStatus {
  const totalItems = rfqItems.length;
  const supplierPriced = rfqItems.some((i) => supplierPricedItemIds.has(i.id));

  let customerPricingPct: number | null = null;
  if (totalItems > 0) {
    const priced = rfqItems.filter((i) => i.unitPrice != null && Number(i.unitPrice) > 0).length;
    customerPricingPct = Math.round((priced / totalItems) * 100);
  }

  let poIssued = false;
  let poItemIds: number[] = [];
  let deliveredPct: number | null = null;
  let failed = false;
  const poItems = rfqItems.filter((i) => poRowsByItem.has(i.id));
  if (poItems.length > 0) {
    poIssued = true;
    poItemIds = poItems.map((i) => i.id);
    let deliveredItems = 0;
    let rejectedItems = 0;
    for (const i of poItems) {
      const r = poRowsByItem.get(i.id)!;
      const ordered = r.qty != null ? Number(r.qty) : 0;
      const delivered = r.totalDeliveredQty != null ? Number(r.totalDeliveredQty) : 0;
      // Delivered to customer = success.
      if (r.deliveryStatus === "delivered" || (ordered > 0 && delivered >= ordered)) {
        deliveredItems += 1;
      }
      // Failed = customer rejected the delivery OR the supplier receipt was rejected.
      else if (r.deliveryStatus === "rejected" || supplierRejectedItemIds.has(i.id)) {
        rejectedItems += 1;
      }
    }
    // نجح % counts only successfully delivered items; rejections are NOT success.
    deliveredPct = Math.round((deliveredItems / poItems.length) * 100);
    failed = deliveredItems === 0 && rejectedItems > 0;
  }

  return buildRequestStatus({
    supplierPriced,
    customerPricingPct,
    poIssued,
    poItemIds,
    deliveredPct,
    failed,
    expiryDate,
  });
}

// GET /customer-rfq/numbers — all customer RFQ numbers (for the supplier-RFQ
// import combobox). Lets users pick a DB customer RFQ number instead of only
// Google-Sheet numbers; the lookup endpoint then fetches its items (DB first,
// sheet fallback).
// GET /customer-rfq/check-number?value=…&excludeId=… — live uniqueness probe
// used by the "new"/"edit" forms to warn about a duplicate customer RFQ number
// before the user submits. Returns 200 { available: boolean }.value must be
// present (trimmed, case-insensitive match readerplain). An empty value is always.
router.get("/customer-rfq/check-number", requireAuth, async (req, res): Promise<void> => {
  const value = typeof req.query.value === "string" ? req.query.value.trim() : "";
  if (!value) {
    res.json({ available: true });
    return;
  }
  const excludeId =
    req.query.excludeId !== undefined ? parseInt(String(req.query.excludeId), 10) : undefined;
  res.json({
    available: await assertRfqNoIsUnique(value, Number.isFinite(excludeId) ? excludeId : undefined),
  });
});

router.get("/customer-rfq/numbers", requireAuth, async (_req, res): Promise<void> => {
  const rows = await db
    .select({ customerRfqNo: customerRfqsTable.customerRfqNo })
    .from(customerRfqsTable)
    .orderBy(desc(customerRfqsTable.createdAt));
  res.json({ rfqNumbers: rows.map((r) => r.customerRfqNo) });
});

// GET /customer-rfq/sheet-view — a flat, denormalized view that reproduces the
// old single-sheet (Google Sheets "DATA" tab) layout: one row per customer
// RFQ line item, with the matching customer PO columns joined in the SAME row
// (poNo/poDate/poQty/poPrice) when a PO was issued for that item. The buyer
// name lives on the customer RFQ (employee at the customer's company). This is
// a read-only mirror of the legacy sheet, kept current as new data is entered.
//
// Query params: ?search=&limit=&offset=&<col>Exclude=v1,v2 (Excel-style)

// Columns that can be filtered/excluded via the autofilter. Order matches the
// sheet layout. Each entry maps a query-param name to the row field it reads.
const SHEET_FILTER_COLUMNS: { param: string; field: keyof EnrichedSheetRow }[] = [
  { param: "lineItem", field: "lineItem" },
  { param: "partNo", field: "partNo" },
  { param: "description", field: "description" },
  { param: "uom", field: "uom" },
  { param: "customerRfqNo", field: "customerRfqNo" },
  { param: "customerName", field: "customerName" },
  { param: "entryDate", field: "entryDate" },
  { param: "expiryDate", field: "expiryDate" },
  { param: "buyerName", field: "buyerName" },
  // سعر الشراء is a computed column (supplier PO price / hand entry), not a raw
  // DB field — registered so it facets and filters like every other column.
  { param: "purchasePrice", field: "purchasePrice" },
  { param: "poNo", field: "poNo" },
  { param: "poDate", field: "poDate" },
  { param: "rfqQty", field: "rfqQty" },
  { param: "rfqUnitPrice", field: "rfqUnitPrice" },
  { param: "poQty", field: "poQty" },
  { param: "poUnitPrice", field: "poUnitPrice" },
  { param: "categoryName", field: "categoryName" },
  { param: "categoryPath", field: "categoryPath" },
  // flagReason is a computed column (rejection reason + cost overrun), not a
  // raw DB field — see computeFlagReason. Registered so the facets endpoint
  // lists its distinct values and the per-column filter applies to it.
  { param: "flagReason", field: "flagReason" },
];

// One row of the flat sheet view. The view is anchored on customer-RFQ items,
// so a customer-PO line with NO customer-RFQ-item link (a PO entered with
// free/manual lines, or a line orphaned before the link-preserving save) would
// otherwise be invisible. Such lines are appended as their own rows with the
// RFQ columns null, so an issued PO is never missing from the sheet.
interface SheetRow {
  rfqItemId: number | null;
  /** Item Code (كود الصنف) of the linked item master row, when there is one. */
  itemCode: string | null;
  lineItem: string | null;
  partNo: string | null;
  description: string | null;
  /**
   * The stored Arabic translation of the description — a SECOND line under it,
   * never instead of it. Resolved only through the line's item-master link: a
   * legacy row with no link keeps its data and simply has no translation, and
   * nothing is ever matched by description text.
   */
  descriptionTranslation: string | null;
  uom: string | null;
  rfqQty: string | null;
  rfqUnitPrice: string | null;
  customerRfqId: number | null;
  customerRfqNo: string | null;
  customerName: string | null;
  entryDate: string | null;
  expiryDate: string | null;
  buyerName: string | null;
  poItemId: number | null;
  poNo: string | null;
  poDate: string | null;
  poQty: string | null;
  poUnitPrice: string | null;
  deliveryStatus: string | null;
  highlightColor: string | null;
  highlightNote: string | null;
  poFinalActualCost: string | null;
  poReferencePrice: string | null;
  /**
   * سعر الشراء — the price shown between «المشتري» and «رقم أمر الشراء».
   * It is the unit price of the purchase order issued to the SUPPLIER for this
   * line; otherwise it falls back to a retained manual entry. The customer's
   * own PO price is never used here. Null means neither source provides a
   * value, so authorized users may edit it.
   */
  purchasePrice?: string | null;
  /** Where the shown price came from: the supplier PO, or a hand entry. */
  purchasePriceSource?: "po" | "manual" | null;
  /** Supplier PO number whose price is shown (null for a hand entry). */
  purchasePricePoNo?: string | null;
  /** That supplier PO's date (YYYY-MM-DD). */
  purchasePricePoDate?: string | null;
  /** The supplier on that purchase order. */
  purchasePriceSupplierName?: string | null;
  /** How many supplier PO lines priced this line (2+ ⇒ the latest was used). */
  purchasePricePoCount?: number;
  /** True when the supplier PO line was VAT-inclusive and the shown price is net. */
  purchasePriceVatIncluded?: boolean;
  /** The supplier-PO price even when a hand entry currently shows instead. */
  poPurchasePrice?: string | null;
  /** The hand-entered price itself (null = none), so the cell can clear it. */
  manualPurchasePrice?: string | null;
  /** Who typed the hand-entered price. */
  manualPurchasePriceBy?: string | null;
  /** When the hand-entered price was typed (ISO). */
  manualPurchasePriceAt?: string | null;
  categoryName: string | null;
  /** «القطاع / العيلة / الفرع» — the full path of the primary category. */
  categoryPath: string | null;
  // Every category attached to the item (primary + extras from the junction),
  // each with the responsible employee. Drives the manager's category editor and
  // the multi-category coverage. Empty when unclassified.
  categories: SheetCategory[];
}

interface SheetCategory {
  categoryId: number;
  categoryName: string | null;
  /** «القطاع / العيلة / الفرع» for this category. */
  categoryPath?: string | null;
  employeeId: number | null;
  employeeName: string | null;
  isPrimary: boolean;
  /** functional | subcategory | brand — only functional owns responsibility. */
  kind?: string | null;
}

// The classifier's multi-dimensional analysis for one item, as stored. Shown to
// the manager beside the decision so a suggestion can be reviewed before it is
// trusted. `categoryId` (the primary functional domain) is NOT part of this —
// it is the decision, not the suggestion.
interface ItemAnalysis {
  brandId: number | null;
  brandName: string | null;
  subcategoryIds: number[];
  subcategoryNames: string[];
  attributes: Record<string, string> | null;
  confidence: number | null;
  reason: string | null;
}

/** Parse a stored JSON column defensively — a bad value must never 500 a read. */
function parseJsonColumn<T>(value: string | null | undefined, fallback: T): T {
  if (value == null || value === "") return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

/** Category metadata (name + kind) for a set of ids — one batched query. */
async function loadCategoryMeta(
  ids: number[],
): Promise<Map<number, { name: string; kind: string; parentId: number | null }>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({
      id: itemCategoriesTable.id,
      name: itemCategoriesTable.name,
      kind: itemCategoriesTable.kind,
      parentId: itemCategoriesTable.parentId,
    })
    .from(itemCategoriesTable)
    .where(inArray(itemCategoriesTable.id, ids));
  return new Map(
    rows.map((r) => [r.id, { name: r.name, kind: r.kind ?? "functional", parentId: r.parentId }]),
  );
}

/**
 * Build the classifier's analysis for one item (subcategories, brand, technical
 * attributes, confidence, reason) with display names resolved. Returns null when
 * nothing was recorded — the caller then shows no suggestion rather than an
 * empty one.
 */
async function buildItemAnalysis(item: {
  brandId?: number | null;
  subcategoryIds?: string | null;
  technicalAttributes?: string | null;
  classifyConfidence?: string | null;
  classifyReason?: string | null;
}): Promise<ItemAnalysis | null> {
  const subcategoryIds = parseJsonColumn<number[]>(item.subcategoryIds, []).filter(
    (n) => typeof n === "number",
  );
  const attributes = parseJsonColumn<Record<string, string> | null>(item.technicalAttributes, null);
  const brandId = item.brandId ?? null;
  if (brandId == null && subcategoryIds.length === 0 && !attributes && !item.classifyReason) {
    return null;
  }
  const meta = await loadCategoryMeta([...(brandId != null ? [brandId] : []), ...subcategoryIds]);
  return {
    brandId,
    brandName: brandId != null ? (meta.get(brandId)?.name ?? null) : null,
    subcategoryIds,
    subcategoryNames: subcategoryIds.map((id) => meta.get(id)?.name ?? "").filter(Boolean),
    attributes,
    confidence: item.classifyConfidence != null ? Number(item.classifyConfidence) : null,
    reason: item.classifyReason ?? null,
  };
}

// A SheetRow enriched with the computed flagReason — the shape loadSheetRows
// returns and the sheet-view/facets handlers consume.
type EnrichedSheetRow = SheetRow & { flagReason: string | null };

// Compute the red-flag reason for a row: "رفض التسليم: <reason>" when the
// customer delivery was rejected, and/or "تجاوزت التكلفة: ..." when the actual
// supplier cost exceeded the PO (supply-order) price. Returns null when the
// row is clean. `rejectionReasonByPoItemId` maps poItemId → latest reason.
function computeFlagReason(
  row: SheetRow,
  rejectionReasonByPoItemId: Map<number, string>,
): string | null {
  const reasons: string[] = [];
  if (row.deliveryStatus === "cancelled" && row.poItemId != null) {
    // Item was removed from (or cancelled with) its customer PO — the red
    // styling + previously recorded reasons (rejection/highlight) carry over.
    reasons.push("إلغي");
  } else if (row.deliveryStatus === "rejected" && row.poItemId != null) {
    reasons.push(`رفض التسليم: ${rejectionReasonByPoItemId.get(row.poItemId) ?? "رفض العميل"}`);
  }
  if (row.poFinalActualCost != null && row.poReferencePrice != null) {
    const actual = Number(row.poFinalActualCost);
    const poPrice = Number(row.poReferencePrice);
    if (isFinite(actual) && isFinite(poPrice) && poPrice > 0 && actual > poPrice + 1e-9) {
      reasons.push(
        `تجاوزت التكلفة: الفعلي ${formatQty(row.poFinalActualCost)} > أمر التوريد ${formatQty(row.poReferencePrice)}`,
      );
    }
  }
  return reasons.length > 0 ? reasons.join(" — ") : null;
}

/**
 * Identity of one sheet row: its customer RFQ line plus its customer-PO line
 * (either may be null). The manual purchase price is stored against exactly
 * this pair, so typing a price on one row can never leak onto another.
 */
function sheetRowKey(rfqItemId: number | null, poItemId: number | null): string {
  return `${rfqItemId ?? "r"}|${poItemId ?? "p"}`;
}

// The flat sheet view: one row per (customer RFQ item × matching customer PO
// line). The view is anchored on customer RFQ items, so a PO line that cannot
// be matched to any RFQ item — a PO entered with free/manual lines, or a line
// whose item FK was severed before the link-preserving save — is emitted as its
// own row with null RFQ columns. An issued PO is therefore never missing.
async function loadSheetRowsRaw(): Promise<SheetRow[]> {
  // Customer RFQ items with their request header. `createdAt` is kept as the
  // stable tie-breaker the old SQL ordering used.
  const rfqItems = await db
    .select({
      rfqItemId: customerRfqItemsTable.id,
      itemCode: itemMasterTable.code,
      // The Arabic second line comes from the linked item master row — the
      // sheet never guesses a translation from the description text.
      itemTranslation: itemMasterTable.descriptionTranslation,
      lineItem: customerRfqItemsTable.lineItem,
      partNo: customerRfqItemsTable.partNo,
      description: customerRfqItemsTable.description,
      uom: customerRfqItemsTable.uom,
      rfqQty: customerRfqItemsTable.qty,
      rfqUnitPrice: customerRfqItemsTable.unitPrice,
      categoryId: customerRfqItemsTable.categoryId,
      customerRfqId: customerRfqsTable.id,
      customerRfqNo: customerRfqsTable.customerRfqNo,
      customerName: customerRfqsTable.customerName,
      entryDate: customerRfqsTable.entryDate,
      expiryDate: customerRfqsTable.expiryDate,
      buyerName: customerRfqsTable.buyerName,
      rfqCreatedAt: customerRfqsTable.createdAt,
    })
    .from(customerRfqItemsTable)
    .innerJoin(customerRfqsTable, eq(customerRfqItemsTable.customerRfqId, customerRfqsTable.id))
    .leftJoin(itemMasterTable, eq(customerRfqItemsTable.itemMasterId, itemMasterTable.id));

  // Every customer PO line, with its PO header columns. The PO header must be
  // a LEFT join: removing an item from a PO (PATCH /customer-po/:id) detaches
  // the row (`customer_po_id → NULL`) instead of deleting it, so that its
  // recorded rejection reason and highlight note stay in the sheet. An INNER
  // join silently dropped exactly those detached rows from the sheet — the
  // «items disappeared after removing one from its PO» bug. The row survives
  // with null PO/No/date and deliveryStatus="cancelled" (flagReason «إلغي»).
  const poItems = await db
    .select({
      poItemId: customerPoItemsTable.id,
      customerRfqId: customerPoItemsTable.customerRfqId,
      customerRfqItemId: customerPoItemsTable.customerRfqItemId,
      lineItem: customerPoItemsTable.lineItem,
      partNo: customerPoItemsTable.partNo,
      description: customerPoItemsTable.description,
      uom: customerPoItemsTable.uom,
      poQty: customerPoItemsTable.qty,
      poUnitPrice: customerPoItemsTable.unitPrice,
      deliveryStatus: customerPoItemsTable.deliveryStatus,
      // Manual highlight set on the customer PO line (admin/accountant):
      // row tint + note appended to the «السبب» column in the response.
      highlightColor: customerPoItemsTable.highlightColor,
      highlightNote: customerPoItemsTable.highlightNote,
      poNo: customerPosTable.customerPoNo,
      poDate: customerPosTable.poDate,
    })
    .from(customerPoItemsTable)
    .leftJoin(customerPosTable, eq(customerPoItemsTable.customerPoId, customerPosTable.id));

  // Supplier costs per customer-PO line, for the cost-overrun flag and the
  // «التكلفة الفعلية» fields. The purchase-price cell mirrors the customer PO's
  // own unitPrice below; keeping these cost joins separate avoids multiplying
  // sheet rows when a line is ordered again on a supplier PO.
  const poItemIds = poItems.map((p) => p.poItemId);
  const supplierCosts = poItemIds.length
    ? await db
        .select({
          poItemId: purchaseOrderItemsTable.customerPoItemId,
          lineId: purchaseOrderItemsTable.id,
          finalActualCost: purchaseOrderItemsTable.finalActualCost,
          referencePrice: purchaseOrderItemsTable.referencePrice,
          // Whether the supplier line's price already carries VAT — سعر الشراء
          // is shown NET of it (see supplierPriceByPoItemId below).
          taxIncluded: purchaseOrderItemsTable.taxIncluded,
          poNo: purchaseOrdersTable.sheetPoNo,
          internalPoNo: purchaseOrdersTable.internalPoNo,
          poCreatedAt: purchaseOrdersTable.createdAt,
          supplierName: suppliersTable.name,
          poStatus: purchaseOrdersTable.status,
          lineStatus: purchaseOrderItemsTable.lineStatus,
        })
        .from(purchaseOrderItemsTable)
        .innerJoin(purchaseOrdersTable, eq(purchaseOrderItemsTable.poId, purchaseOrdersTable.id))
        .leftJoin(suppliersTable, eq(purchaseOrderItemsTable.supplierId, suppliersTable.id))
        .where(inArray(purchaseOrderItemsTable.customerPoItemId, poItemIds))
    : [];
  const costByPoItemId = new Map(
    supplierCosts.filter((c) => c.poItemId != null).map((c) => [c.poItemId as number, c]),
  );

  // سعر الشراء is the unit price of the purchase order Cortoba issues TO THE
  // SUPPLIER (`purchase_order_items.reference_price`), never the customer's own
  // PO price. One customer-PO line can be ordered from suppliers more than
  // once: the newest live supplier PO line wins and `poCount` records how many
  // priced it, so the cell can say «آخر أمر شراء من N». A cancelled PO line (or
  // a line of a whole cancelled PO) prices nothing — a cancelled order is not a
  // purchase we made.
  const supplierPriceByPoItemId = new Map<
    number,
    {
      price: string;
      /** The supplier line was marked VAT-inclusive and the shown price is net. */
      vatStripped: boolean;
      poNo: string | null;
      poDate: string | null;
      supplierName: string | null;
      poCount: number;
    }
  >();
  // A supplier PO line can be stored VAT-INCLUSIVE (`tax_included`), while the
  // customer's own price is always VAT-exclusive. سعر الشراء is therefore shown
  // NET of VAT, converted with the rate the system already uses (`tax_settings`,
  // statutory 14%) — the same `netOfTax` the margin math applies, so the two
  // columns are compared on one basis.
  const { vatRate } = await loadTaxSettings();
  const supplierPricesByPoItemId = new Map<number, (typeof supplierCosts)[number][]>();
  for (const c of supplierCosts) {
    if (c.poItemId == null || c.referencePrice == null) continue;
    if (c.poStatus === "cancelled" || c.lineStatus === "cancelled") continue;
    const list = supplierPricesByPoItemId.get(c.poItemId) ?? [];
    list.push(c);
    supplierPricesByPoItemId.set(c.poItemId, list);
  }
  for (const [poItemId, list] of supplierPricesByPoItemId) {
    const latest = [...list].sort((a, b) => {
      const aAt = a.poCreatedAt ? a.poCreatedAt.getTime() : 0;
      const bAt = b.poCreatedAt ? b.poCreatedAt.getTime() : 0;
      if (aAt !== bAt) return bAt - aAt;
      return b.lineId - a.lineId;
    })[0];
    const rawPrice = Number(latest.referencePrice);
    const taxIncluded = latest.taxIncluded === true;
    const shownPrice = Number.isFinite(rawPrice)
      ? String(taxIncluded ? round2(netOfTax(rawPrice, true, vatRate)) : rawPrice)
      : (latest.referencePrice as string);
    supplierPriceByPoItemId.set(poItemId, {
      price: shownPrice,
      vatStripped: taxIncluded && Number.isFinite(rawPrice),
      poNo: latest.poNo ?? latest.internalPoNo ?? null,
      poDate: latest.poCreatedAt ? latest.poCreatedAt.toISOString().slice(0, 10) : null,
      supplierName: latest.supplierName ?? null,
      poCount: list.length,
    });
  }

  // Hand-entered purchase prices (سعر الشراء اليدوي). A small exception table —
  // read whole and keyed by the exact sheet row. The customer-PO price is never
  // copied here, so a manual row is always a human's own number.
  const manualPriceRows = await db
    .select({
      rfqItemId: purchasePriceOverridesTable.customerRfqItemId,
      poItemId: purchasePriceOverridesTable.customerPoItemId,
      price: purchasePriceOverridesTable.price,
      enteredByName: purchasePriceOverridesTable.enteredByName,
      enteredAt: purchasePriceOverridesTable.enteredAt,
    })
    .from(purchasePriceOverridesTable);
  const manualPriceByRow = new Map(
    manualPriceRows.map((m) => [sheetRowKey(m.rfqItemId, m.poItemId), m]),
  );

  // Category names for the «التصنيف» column. One query for every distinct
  // category referenced by the sheet (never one per row).
  const categoryIds = [
    ...new Set(rfqItems.map((i) => i.categoryId).filter((c): c is number => c != null)),
  ];
  const categoryRows = categoryIds.length
    ? await db
        .select({ id: itemCategoriesTable.id, name: itemCategoriesTable.name })
        .from(itemCategoriesTable)
        .where(inArray(itemCategoriesTable.id, categoryIds))
    : [];
  const categoryNameById = new Map(categoryRows.map((c) => [c.id, c.name]));
  // «القطاع / العيلة / الفرع» for the same ids — the export and the column show
  // the whole path, never a bare leaf name.
  const categoryPaths = await loadCategoryPaths();

  // Extra categories per item (the multi-category junction) + their owners. Two
  // batched queries keyed by item id — never one per row.
  const allItemIds = rfqItems.map((i) => i.rfqItemId);
  const extraCats = allItemIds.length
    ? await db
        .select({
          customerRfqItemId: customerRfqItemCategoriesTable.customerRfqItemId,
          categoryId: customerRfqItemCategoriesTable.categoryId,
          employeeId: customerRfqItemCategoriesTable.employeeId,
        })
        .from(customerRfqItemCategoriesTable)
        .where(inArray(customerRfqItemCategoriesTable.customerRfqItemId, allItemIds))
    : [];
  const extraCatIds = [...new Set(extraCats.map((c) => c.categoryId))];
  const extraCatNameRows = extraCatIds.length
    ? await db
        .select({ id: itemCategoriesTable.id, name: itemCategoriesTable.name })
        .from(itemCategoriesTable)
        .where(inArray(itemCategoriesTable.id, extraCatIds))
    : [];
  for (const c of extraCatNameRows) categoryNameById.set(c.id, c.name);

  const ownerEmployeeIds = [
    ...new Set(extraCats.map((c) => c.employeeId).filter((e): e is number => e != null)),
  ];
  const ownerNameRows = ownerEmployeeIds.length
    ? await db
        .select({ id: employeesTable.id, name: employeesTable.name })
        .from(employeesTable)
        .where(inArray(employeesTable.id, ownerEmployeeIds))
    : [];
  const employeeNameById = new Map(ownerNameRows.map((e) => [e.id, e.name]));

  const extraCatsByItem = new Map<number, typeof extraCats>();
  for (const c of extraCats) {
    const list = extraCatsByItem.get(c.customerRfqItemId) ?? [];
    list.push(c);
    extraCatsByItem.set(c.customerRfqItemId, list);
  }

  // Match each PO line to its RFQ item: by the item FK, falling back (for lines
  // whose FK was severed, or that were typed by hand against a picked RFQ) to
  // the RFQ header plus the typed partNo, then lineItem. The SQL LEFT JOIN
  // could not express that fallback, which is why such PO lines disappeared.
  const norm = (v: string | null) => (v ?? "").replace(/\s+/g, "").trim().toLowerCase();
  const rfqItemById = new Map(rfqItems.map((i) => [i.rfqItemId, i]));
  const byRfqAndPartNo = new Map<string, (typeof rfqItems)[number]>();
  const byRfqAndLineItem = new Map<string, (typeof rfqItems)[number]>();
  for (const i of rfqItems) {
    const partNo = norm(i.partNo);
    const lineItem = norm(i.lineItem);
    if (partNo) byRfqAndPartNo.set(`${i.customerRfqId}|${partNo}`, i);
    if (lineItem) byRfqAndLineItem.set(`${i.customerRfqId}|${lineItem}`, i);
  }
  const matchRfqItem = (p: (typeof poItems)[number]) => {
    if (p.customerRfqItemId != null) {
      const byId = rfqItemById.get(p.customerRfqItemId);
      if (byId) return byId;
    }
    if (p.customerRfqId == null) return undefined;
    // A line with neither a part number nor a line item cannot be matched to a
    // specific RFQ item, so it stays an RFQ-less row rather than guessing.
    const partNo = norm(p.partNo);
    const lineItem = norm(p.lineItem);
    if (partNo) {
      const byPart = byRfqAndPartNo.get(`${p.customerRfqId}|${partNo}`);
      if (byPart) return byPart;
    }
    if (lineItem) return byRfqAndLineItem.get(`${p.customerRfqId}|${lineItem}`);
    return undefined;
  };

  const poItemsByRfqItemId = new Map<number, typeof poItems>();
  const orphans: typeof poItems = [];
  for (const p of poItems) {
    const item = matchRfqItem(p);
    if (!item) {
      orphans.push(p);
      continue;
    }
    const list = poItemsByRfqItemId.get(item.rfqItemId) ?? [];
    list.push(p);
    poItemsByRfqItemId.set(item.rfqItemId, list);
  }

  // Customer RFQ headers. The view is anchored on RFQ ITEMS, so a request
  // saved with no usable item rows (the entry form only requires a customer
  // name; blank rows are filtered out of the payload) would otherwise appear
  // nowhere. Every header is loaded so such a request still gets one row.
  const rfqHeaders = await db
    .select({
      customerRfqId: customerRfqsTable.id,
      customerRfqNo: customerRfqsTable.customerRfqNo,
      customerName: customerRfqsTable.customerName,
      entryDate: customerRfqsTable.entryDate,
      expiryDate: customerRfqsTable.expiryDate,
      buyerName: customerRfqsTable.buyerName,
    })
    .from(customerRfqsTable);

  const rows: SheetRow[] = [];
  // A dated request sorts before an undated one, then by request date and RFQ
  // id — `ORDER BY entry_date ASC NULLS LAST, created_at, item id` in JS.
  const rfqOrder = [...rfqItems].sort((a, b) => {
    const aDated = a.entryDate ? "0" : "1";
    const bDated = b.entryDate ? "0" : "1";
    if (aDated !== bDated) return aDated < bDated ? -1 : 1;
    if ((a.entryDate ?? "") !== (b.entryDate ?? "")) {
      return (a.entryDate ?? "") < (b.entryDate ?? "") ? -1 : 1;
    }
    if (a.rfqCreatedAt.getTime() !== b.rfqCreatedAt.getTime()) {
      return a.rfqCreatedAt.getTime() - b.rfqCreatedAt.getTime();
    }
    return a.rfqItemId - b.rfqItemId;
  });

  const toRfqRow = (
    i: (typeof rfqItems)[number],
    po: (typeof poItems)[number] | undefined,
  ): SheetRow => {
    const cost = po ? costByPoItemId.get(po.poItemId) : undefined;
    // سعر الشراء: the price on the PO issued to the supplier for this line (see
    // supplierPriceByPoItemId). It wins over a retained hand entry; a line with
    // a customer PO but no supplier PO yet stays empty and editable.
    const poPrice = po ? supplierPriceByPoItemId.get(po.poItemId) : undefined;
    const manual = manualPriceByRow.get(sheetRowKey(i.rfqItemId, po?.poItemId ?? null));
    return {
      rfqItemId: i.rfqItemId,
      itemCode: i.itemCode ?? null,
      lineItem: i.lineItem,
      partNo: i.partNo,
      description: i.description,
      descriptionTranslation: (i.itemTranslation ?? "").trim() || null,
      uom: i.uom,
      rfqQty: i.rfqQty,
      rfqUnitPrice: i.rfqUnitPrice,
      customerRfqId: i.customerRfqId,
      customerRfqNo: i.customerRfqNo,
      customerName: i.customerName,
      entryDate: i.entryDate,
      expiryDate: i.expiryDate,
      buyerName: i.buyerName,
      poItemId: po?.poItemId ?? null,
      poNo: po?.poNo ?? null,
      poDate: po?.poDate ?? null,
      poQty: po?.poQty ?? null,
      poUnitPrice: po?.poUnitPrice ?? null,
      deliveryStatus: po?.deliveryStatus ?? null,
      highlightColor: po?.highlightColor ?? null,
      highlightNote: po?.highlightNote ?? null,
      poFinalActualCost: cost?.finalActualCost ?? null,
      poReferencePrice: cost?.referencePrice ?? null,
      purchasePrice: poPrice?.price ?? manual?.price ?? null,
      purchasePriceSource: poPrice ? "po" : manual ? "manual" : null,
      purchasePricePoNo: poPrice?.poNo ?? null,
      purchasePricePoDate: poPrice?.poDate ?? null,
      purchasePriceSupplierName: poPrice?.supplierName ?? null,
      purchasePricePoCount: poPrice?.poCount ?? 0,
      purchasePriceVatIncluded: poPrice?.vatStripped ?? false,
      poPurchasePrice: poPrice?.price ?? null,
      manualPurchasePrice: manual?.price ?? null,
      manualPurchasePriceBy: manual?.enteredByName ?? null,
      manualPurchasePriceAt: manual?.enteredAt ? manual.enteredAt.toISOString() : null,
      categoryName: i.categoryId != null ? (categoryNameById.get(i.categoryId) ?? null) : null,
      categoryPath: i.categoryId != null ? (categoryPaths.get(i.categoryId) ?? null) : null,
      categories: buildCategories(i),
    };
  };

  // Primary category + every extra category attached through the junction,
  // each annotated with the responsible employee (from the category's owner).
  function buildCategories(i: { rfqItemId: number; categoryId: number | null }): SheetCategory[] {
    const out: SheetCategory[] = [];
    if (i.categoryId != null) {
      out.push({
        categoryId: i.categoryId,
        categoryName: categoryNameById.get(i.categoryId) ?? null,
        categoryPath: categoryPaths.get(i.categoryId) ?? null,
        employeeId: null,
        employeeName: null,
        isPrimary: true,
      });
    }
    for (const c of extraCatsByItem.get(i.rfqItemId) ?? []) {
      out.push({
        categoryId: c.categoryId,
        categoryName: categoryNameById.get(c.categoryId) ?? null,
        categoryPath: categoryPaths.get(c.categoryId) ?? null,
        employeeId: c.employeeId,
        employeeName: c.employeeId != null ? (employeeNameById.get(c.employeeId) ?? null) : null,
        isPrimary: false,
      });
    }
    return out;
  }

  for (const i of rfqOrder) {
    const linked = poItemsByRfqItemId.get(i.rfqItemId);
    // An RFQ item with no PO yet still gets one row with null PO columns.
    const pos = linked && linked.length > 0 ? linked : [undefined];
    for (const po of pos) rows.push(toRfqRow(i, po));
  }

  // Requests that have no item rows at all: one header-only row (null item +
  // null PO columns) so an empty request is never invisible. Sorted with the
  // same dated-first, then entryDate, then id ordering as the item rows.
  const rfqIdsWithItems = new Set(rfqItems.map((i) => i.customerRfqId));
  const emptyHeaders = rfqHeaders
    .filter((h) => !rfqIdsWithItems.has(h.customerRfqId))
    .sort((a, b) => {
      const aDated = a.entryDate ? "0" : "1";
      const bDated = b.entryDate ? "0" : "1";
      if (aDated !== bDated) return aDated < bDated ? -1 : 1;
      if ((a.entryDate ?? "") !== (b.entryDate ?? "")) {
        return (a.entryDate ?? "") < (b.entryDate ?? "") ? -1 : 1;
      }
      return a.customerRfqId - b.customerRfqId;
    });
  for (const h of emptyHeaders) {
    rows.push({
      rfqItemId: null,
      itemCode: null,
      lineItem: null,
      partNo: null,
      description: null,
      descriptionTranslation: null,
      uom: null,
      rfqQty: null,
      rfqUnitPrice: null,
      customerRfqId: h.customerRfqId,
      customerRfqNo: h.customerRfqNo,
      customerName: h.customerName,
      entryDate: h.entryDate,
      expiryDate: h.expiryDate,
      buyerName: h.buyerName,
      poItemId: null,
      poNo: null,
      poDate: null,
      poQty: null,
      poUnitPrice: null,
      deliveryStatus: null,
      highlightColor: null,
      highlightNote: null,
      poFinalActualCost: null,
      poReferencePrice: null,
      purchasePrice: null,
      purchasePriceSource: null,
      purchasePricePoNo: null,
      purchasePricePoDate: null,
      purchasePriceSupplierName: null,
      purchasePricePoCount: 0,
      purchasePriceVatIncluded: false,
      poPurchasePrice: null,
      manualPurchasePrice: null,
      manualPurchasePriceBy: null,
      manualPurchasePriceAt: null,
      categoryName: null,
      categoryPath: null,
      categories: [],
    });
  }

  // PO lines that reach no RFQ item: emitted last, since they carry no request
  // date to sort by.
  for (const p of orphans) {
    const cost = costByPoItemId.get(p.poItemId);
    // Same supplier-PO source as the RFQ-item rows above.
    const poPrice = supplierPriceByPoItemId.get(p.poItemId);
    const manual = manualPriceByRow.get(sheetRowKey(null, p.poItemId));
    rows.push({
      rfqItemId: null,
      itemCode: null,
      lineItem: p.lineItem,
      partNo: p.partNo,
      description: p.description,
      descriptionTranslation: null,
      uom: p.uom,
      rfqQty: null,
      rfqUnitPrice: null,
      customerRfqId: p.customerRfqId,
      customerRfqNo: null,
      customerName: null,
      entryDate: null,
      expiryDate: null,
      buyerName: null,
      poItemId: p.poItemId,
      poNo: p.poNo,
      poDate: p.poDate,
      poQty: p.poQty,
      poUnitPrice: p.poUnitPrice,
      deliveryStatus: p.deliveryStatus,
      highlightColor: p.highlightColor,
      highlightNote: p.highlightNote,
      poFinalActualCost: cost?.finalActualCost ?? null,
      poReferencePrice: cost?.referencePrice ?? null,
      purchasePrice: poPrice?.price ?? manual?.price ?? null,
      purchasePriceSource: poPrice ? "po" : manual ? "manual" : null,
      purchasePricePoNo: poPrice?.poNo ?? null,
      purchasePricePoDate: poPrice?.poDate ?? null,
      purchasePriceSupplierName: poPrice?.supplierName ?? null,
      purchasePricePoCount: poPrice?.poCount ?? 0,
      purchasePriceVatIncluded: poPrice?.vatStripped ?? false,
      poPurchasePrice: poPrice?.price ?? null,
      manualPurchasePrice: manual?.price ?? null,
      manualPurchasePriceBy: manual?.enteredByName ?? null,
      manualPurchasePriceAt: manual?.enteredAt ? manual.enteredAt.toISOString() : null,
      categoryName: null,
      categoryPath: null,
      categories: [],
    });
  }

  return rows;
}

// Parse a column filter value list from the query string. The frontend sends
// the selected values as a JSON array (robust to commas or any character inside
// a value — e.g. a description "Widget, Blue" or a flagReason containing a
// comma). For backward compat, a plain comma-separated string is still accepted.
function parseValueList(raw: string): string[] {
  const s = raw.trim();
  if (s.startsWith("[")) {
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed)) {
        return parsed.map((v) => String(v)).filter((v) => v.length > 0);
      }
    } catch {
      // fall through to comma-split
    }
  }
  return s
    .split(",")
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
}

// Load all sheet rows and apply the Excel-style filters: a global OR `search`
// across the main text columns, plus per-column INCLUDE or EXCLUDE lists.
// `<col>Include=v1,v2` → show ONLY those values (empty → show none). Takes
// precedence over Exclude. `<col>Exclude=v1,v2` → hide those values. When
// `exceptColumn` is set, that column's filter is skipped — used by the
// facets endpoint so the filtered dropdown still lists every value the column
// could show once the OTHER columns are applied (Excel behavior).
// Returns rows enriched with the computed `flagReason` so the «السبب» column
// can be filtered/faceted like any other (it is not a raw DB field).
async function loadSheetRows(
  query: Record<string, string>,
  exceptColumn?: string,
): Promise<EnrichedSheetRow[]> {
  const rows = await loadSheetRowsRaw();

  // Batch-load the latest rejected-delivery reason per poItemId across ALL raw
  // rows (needed to compute flagReason). One query, regardless of pagination.
  const allPoItemIds = rows.map((r) => r.poItemId).filter((id): id is number => id != null);
  const rejectionReasonByPoItemId = new Map<number, string>();
  if (allPoItemIds.length > 0) {
    const rejectedRows = await db
      .select({
        customerPoItemId: customerPoItemDeliveriesTable.customerPoItemId,
        reason: customerPoItemDeliveriesTable.rejectionReason,
        createdAt: customerPoItemDeliveriesTable.createdAt,
      })
      .from(customerPoItemDeliveriesTable)
      .where(
        and(
          inArray(customerPoItemDeliveriesTable.customerPoItemId, allPoItemIds),
          eq(customerPoItemDeliveriesTable.deliveryStatus, "rejected"),
        ),
      )
      .orderBy(desc(customerPoItemDeliveriesTable.createdAt));
    for (const r of rejectedRows) {
      if (!rejectionReasonByPoItemId.has(r.customerPoItemId)) {
        rejectionReasonByPoItemId.set(r.customerPoItemId, r.reason ?? "رفض العميل");
      }
    }
  }

  // Enrich once with the computed flagReason so filtering + facets share it.
  let filtered: EnrichedSheetRow[] = rows.map((r) => ({
    ...r,
    flagReason: computeFlagReason(r, rejectionReasonByPoItemId),
  }));

  const search = query.search;
  if (search) {
    const s = search.toLowerCase();
    filtered = filtered.filter(
      (r) =>
        (r.lineItem ?? "").toLowerCase().includes(s) ||
        (r.partNo ?? "").toLowerCase().includes(s) ||
        (r.description ?? "").toLowerCase().includes(s) ||
        (r.customerRfqNo ?? "").toLowerCase().includes(s) ||
        (r.customerName ?? "").toLowerCase().includes(s) ||
        (r.poNo ?? "").toLowerCase().includes(s),
    );
  }

  for (const { param, field } of SHEET_FILTER_COLUMNS) {
    if (param === exceptColumn) continue;
    // The category column matches ANY of the row's categories (an item may have
    // several), not just the primary one — otherwise a multi-category item would
    // be filtered out of its own secondary category.
    const cellValues = (r: EnrichedSheetRow): string[] => {
      if (param === "categoryName") {
        const names = r.categories.map((c) => c.categoryName).filter((n): n is string => n != null);
        return names.length > 0 ? names : r.categoryName != null ? [r.categoryName] : [""];
      }
      // سعر الشراء goes out through formatQty, so the filter compares the same
      // string the cell displays.
      if (param === "purchasePrice") return [formatQty(r.purchasePrice ?? null) ?? ""];
      const v = r[field];
      return [v == null ? "" : String(v)];
    };
    const includeRaw = query[`${param}Include`];
    if (includeRaw !== undefined) {
      // Include mode: show only these values. An empty list shows nothing.
      const includeSet = new Set(parseValueList(includeRaw));
      filtered = filtered.filter((r) => cellValues(r).some((cell) => includeSet.has(cell)));
      continue;
    }
    const excludeRaw = query[`${param}Exclude`];
    if (!excludeRaw) continue;
    const excludeSet = new Set(parseValueList(excludeRaw));
    if (excludeSet.size === 0) continue;
    filtered = filtered.filter((r) => cellValues(r).every((cell) => !excludeSet.has(cell)));
  }

  return filtered;
}

router.get("/customer-rfq/sheet-view", requireAuth, async (req, res): Promise<void> => {
  const { limit: limitQ, offset: offsetQ } = req.query as Record<string, string>;
  const limit = Math.min(Math.max(parseInt(limitQ || "100", 10) || 100, 1), 500);
  const offset = Math.max(parseInt(offsetQ || "0", 10) || 0, 0);

  const filtered = await loadSheetRows(req.query as Record<string, string>);
  const total = filtered.length;
  const page = filtered.slice(offset, offset + limit);

  res.json({
    total,
    limit,
    offset,
    rows: page.map((r) => {
      // The «السبب» column = computed flags (rejection/cost-overrun) plus the
      // manually-set highlight note (appended with —).
      const flagReason =
        [r.flagReason, r.highlightNote].filter((s) => s != null).join(" — ") || null;
      return {
        rfqItemId: r.rfqItemId,
        // The Item Code (كود الصنف) — a label beside the description, never a
        // replacement for it.
        itemCode: r.itemCode,
        lineItem: r.lineItem,
        partNo: r.partNo,
        description: r.description,
        // The Arabic second line, under the description in the same cell.
        descriptionTranslation: r.descriptionTranslation ?? null,
        uom: r.uom,
        rfqQty: formatQty(r.rfqQty),
        rfqUnitPrice: formatQty(r.rfqUnitPrice),
        customerRfqId: r.customerRfqId,
        customerRfqNo: r.customerRfqNo,
        customerName: r.customerName,
        entryDate: r.entryDate,
        expiryDate: r.expiryDate,
        buyerName: r.buyerName,
        poItemId: r.poItemId,
        poNo: r.poNo,
        poDate: r.poDate,
        poQty: formatQty(r.poQty),
        poUnitPrice: formatQty(r.poUnitPrice),
        // سعر الشراء mirrors the visible customer-PO unit price, or a retained
        // hand-entered value when this row's PO has no price.
        purchasePrice: formatQty(r.purchasePrice ?? null),
        purchasePriceSource: r.purchasePriceSource ?? null,
        purchasePricePoNo: r.purchasePricePoNo ?? null,
        purchasePricePoDate: r.purchasePricePoDate ?? null,
        purchasePriceSupplierName: r.purchasePriceSupplierName ?? null,
        purchasePricePoCount: r.purchasePricePoCount ?? 0,
        purchasePriceVatIncluded: r.purchasePriceVatIncluded === true,
        poPurchasePrice: formatQty(r.poPurchasePrice ?? null),
        manualPurchasePrice: formatQty(r.manualPurchasePrice ?? null),
        manualPurchasePriceBy: r.manualPurchasePriceBy ?? null,
        manualPurchasePriceAt: r.manualPurchasePriceAt ?? null,
        flagged: flagReason != null,
        flagReason,
        highlightColor: r.highlightColor ?? null,
        // التصنيف: الاسم والمسار الكامل وكل التصنيفات المرتبطة بالبند. بدون
        // الحقول دي كانت كل صفوف التقرير تظهر «غير مصنّف» رغم إن البند مصنّف.
        categoryName: r.categoryName ?? null,
        categoryPath: r.categoryPath ?? null,
        categories: r.categories ?? [],
      };
    }),
  });
});

// PUT /customer-rfq/purchase-price — record a HAND-ENTERED purchase price
// (سعر الشراء) for one row of the items sheet. The price on the purchase order
// issued to the SUPPLIER is authoritative; only rows no supplier PO prices yet
// can be edited. The customer's own PO price never locks the cell. Manual values
// remain in `purchase_price_overrides` and are preserved when a supplier PO
// later supplies a price.
router.put("/customer-rfq/purchase-price", async (req, res): Promise<void> => {
  const body = (req.body ?? {}) as {
    rfqItemId?: number | string | null;
    poItemId?: number | string | null;
    price?: number | string | null;
  };

  const toId = (v: number | string | null | undefined): number | null => {
    if (v == null || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? Math.trunc(n) : NaN;
  };
  const rfqItemId = toId(body.rfqItemId);
  const poItemId = toId(body.poItemId);
  if (rfqItemId == null && poItemId == null) {
    res.status(400).json({ error: "حدّد البند أولًا" });
    return;
  }
  if (Number.isNaN(rfqItemId) || Number.isNaN(poItemId)) {
    res.status(400).json({ error: "معرّف بند غير صالح" });
    return;
  }

  const rawPrice = body.price;
  const clearing = rawPrice == null || rawPrice === "";
  const price = clearing ? null : Number(rawPrice);
  if (!clearing && (price == null || !Number.isFinite(price) || price < 0)) {
    res.status(400).json({ error: "سعر غير صالح" });
    return;
  }

  // Resolve the exact sheet row through the same loader used by the visible
  // columns. This prevents a stale or incomplete client payload from bypassing
  // the lock by omitting the customer-PO item id.
  const rows = await loadSheetRowsRaw();
  const row = rows.find(
    (candidate) => candidate.rfqItemId === rfqItemId && candidate.poItemId === poItemId,
  );
  if (!row) {
    const pricedPoRow =
      rfqItemId == null
        ? undefined
        : rows.find(
            (candidate) =>
              candidate.rfqItemId === rfqItemId && candidate.purchasePriceSource === "po",
          );
    if (pricedPoRow) {
      res.status(409).json({
        error: "السعر مقفول لأنه وارد في أمر الشراء الصادر للمورد",
        poPrice: pricedPoRow.purchasePrice,
        poNo: pricedPoRow.purchasePricePoNo,
      });
      return;
    }
    res.status(404).json({ error: "البند غير موجود" });
    return;
  }

  // A supplier PO price locks the cell; a customer PO price does not.
  if (row.purchasePriceSource === "po" && row.purchasePrice != null) {
    res.status(409).json({
      error: "السعر مقفول لأنه وارد في أمر الشراء الصادر للمورد",
      poPrice: row.purchasePrice,
      poNo: row.purchasePricePoNo ?? null,
    });
    return;
  }

  // The employee typing it, for the cell's tooltip.
  const employeeId = req.session.employeeId ?? null;
  const employee = employeeId
    ? (
        await db
          .select({ name: employeesTable.name })
          .from(employeesTable)
          .where(eq(employeesTable.id, employeeId))
          .limit(1)
      )[0]
    : undefined;

  const [existing] = await db
    .select({ id: purchasePriceOverridesTable.id })
    .from(purchasePriceOverridesTable)
    .where(
      and(
        rfqItemId == null
          ? isNull(purchasePriceOverridesTable.customerRfqItemId)
          : eq(purchasePriceOverridesTable.customerRfqItemId, rfqItemId),
        poItemId == null
          ? isNull(purchasePriceOverridesTable.customerPoItemId)
          : eq(purchasePriceOverridesTable.customerPoItemId, poItemId),
      ),
    )
    .limit(1);

  if (clearing) {
    if (existing) {
      await db
        .delete(purchasePriceOverridesTable)
        .where(eq(purchasePriceOverridesTable.id, existing.id));
    }
  } else if (existing) {
    await db
      .update(purchasePriceOverridesTable)
      .set({
        price: String(price),
        enteredBy: employeeId,
        enteredByName: employee?.name ?? null,
        enteredAt: new Date(),
      })
      .where(eq(purchasePriceOverridesTable.id, existing.id));
  } else {
    await db.insert(purchasePriceOverridesTable).values({
      customerRfqItemId: rfqItemId,
      customerPoItemId: poItemId,
      price: String(price),
      enteredBy: employeeId,
      enteredByName: employee?.name ?? null,
    });
  }

  await db.insert(auditLogTable).values({
    action: clearing
      ? "customer_rfq_item.purchase_price_cleared"
      : "customer_rfq_item.purchase_price_set",
    entityType: "customer_rfq_item",
    entityId: rfqItemId ?? poItemId,
    employeeId,
    description: clearing
      ? `Cleared the hand-entered purchase price on sheet row (rfq item ${rfqItemId ?? "-"}, PO item ${poItemId ?? "-"})`
      : `Entered purchase price ${price} by hand on sheet row (rfq item ${rfqItemId ?? "-"}, PO item ${poItemId ?? "-"})`,
    ipAddress: req.ip,
    userAgent: req.get("user-agent"),
  });

  res.json({
    ok: true,
    rfqItemId,
    poItemId,
    purchasePrice: clearing ? null : String(price),
    purchasePriceSource: clearing ? null : "manual",
  });
});

// GET /customer-rfq/sheet-view/facets — Excel-style autofilter dropdown values.
// Returns the distinct values (with counts) for one column, computed AFTER
// applying every OTHER column's filters — so the dropdown lists exactly the
// values that could still appear. Used by the per-column filter popover.
router.get("/customer-rfq/sheet-view/facets", requireAuth, async (req, res): Promise<void> => {
  const { column } = req.query as Record<string, string>;
  if (!column || !SHEET_FILTER_COLUMNS.some((c) => c.param === column)) {
    res.status(400).json({ error: "Invalid or missing column" });
    return;
  }
  const field = SHEET_FILTER_COLUMNS.find((c) => c.param === column)!.field;
  const filtered = await loadSheetRows(req.query as Record<string, string>, column);

  const counts = new Map<string, number>();
  for (const r of filtered) {
    // For «السبب», facet values must match the rendered cell: computed flag +
    // highlight note merged, exactly like the sheet-view response.
    let keys: string[];
    if (field === "flagReason") {
      keys = [[r.flagReason, r.highlightNote].filter((s) => s != null).join(" — ") || ""];
    } else if (column === "categoryName") {
      // Every category the item belongs to is a distinct facet value.
      const names = r.categories.map((c) => c.categoryName).filter((n): n is string => n != null);
      keys = names.length > 0 ? names : r.categoryName != null ? [r.categoryName] : [""];
    } else if (column === "purchasePrice") {
      // Same formatted string the sheet row carries, so a picked value matches.
      keys = [formatQty(r.purchasePrice ?? null) ?? ""];
    } else {
      const v = r[field];
      keys = [v == null ? "" : String(v)];
    }
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const values = [...counts.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value, "ar"));

  res.json({ column, values });
});

// GET /customer-rfq/items/:itemId/categories — every category attached to one
// item (primary + extras), with the responsible employee. Read-only; any
// authenticated employee may view so the sheet review works for everyone.
router.get(
  "/customer-rfq/items/:itemId/categories",
  requireAuth,
  async (req, res): Promise<void> => {
    const itemId = parseInt(String(req.params.itemId), 10);
    if (!Number.isFinite(itemId)) {
      res.status(400).json({ error: "معرّف بند غير صالح" });
      return;
    }
    const [item] = await db
      .select({
        id: customerRfqItemsTable.id,
        categoryId: customerRfqItemsTable.categoryId,
        brandId: customerRfqItemsTable.brandId,
        subcategoryIds: customerRfqItemsTable.subcategoryIds,
        technicalAttributes: customerRfqItemsTable.technicalAttributes,
        classifyConfidence: customerRfqItemsTable.classifyConfidence,
        classifyReason: customerRfqItemsTable.classifyReason,
      })
      .from(customerRfqItemsTable)
      .where(eq(customerRfqItemsTable.id, itemId))
      .limit(1);
    if (!item) {
      res.status(404).json({ error: "البند غير موجود" });
      return;
    }
    const extras = await db
      .select({
        categoryId: customerRfqItemCategoriesTable.categoryId,
        employeeId: customerRfqItemCategoriesTable.employeeId,
      })
      .from(customerRfqItemCategoriesTable)
      .where(eq(customerRfqItemCategoriesTable.customerRfqItemId, itemId));

    const catIds = [
      ...new Set(
        [item.categoryId, ...extras.map((e) => e.categoryId)].filter((c): c is number => c != null),
      ),
    ];
    const cats = catIds.length
      ? await db
          .select({
            id: itemCategoriesTable.id,
            name: itemCategoriesTable.name,
            kind: itemCategoriesTable.kind,
          })
          .from(itemCategoriesTable)
          .where(inArray(itemCategoriesTable.id, catIds))
      : [];
    const catName = new Map(cats.map((c) => [c.id, c.name]));
    const categoryPath = await loadCategoryPaths();
    const catKind = new Map(cats.map((c) => [c.id, c.kind ?? "functional"]));

    // The PRIMARY category carries no junction row, so its owner is read from
    // employee_categories — otherwise the editor would show the item's own
    // category with no responsible employee.
    const catOwnerRows = catIds.length
      ? await db
          .select({
            categoryId: employeeCategoriesTable.categoryId,
            employeeId: employeeCategoriesTable.employeeId,
            isPrimary: employeeCategoriesTable.isPrimary,
          })
          .from(employeeCategoriesTable)
          .where(inArray(employeeCategoriesTable.categoryId, catIds))
      : [];
    const ownerByCat = new Map<number, number>();
    for (const o of catOwnerRows) {
      const current = ownerByCat.get(o.categoryId);
      if (current == null || o.isPrimary) ownerByCat.set(o.categoryId, o.employeeId);
    }
    const ownerIds = [
      ...new Set(catOwnerRows.map((o) => o.employeeId).filter((e): e is number => e != null)),
    ];
    const ownerRows = ownerIds.length
      ? await db
          .select({ id: employeesTable.id, name: employeesTable.name })
          .from(employeesTable)
          .where(inArray(employeesTable.id, ownerIds))
      : [];
    const ownerName = new Map(ownerRows.map((o) => [o.id, o.name]));

    const categories: SheetCategory[] = [];
    if (item.categoryId != null) {
      const ownerId = ownerByCat.get(item.categoryId) ?? null;
      categories.push({
        categoryId: item.categoryId,
        categoryName: catName.get(item.categoryId) ?? null,
        categoryPath: categoryPath.get(item.categoryId) ?? null,
        employeeId: ownerId,
        employeeName: ownerId != null ? (ownerName.get(ownerId) ?? null) : null,
        isPrimary: true,
        kind: catKind.get(item.categoryId) ?? "functional",
      });
    }
    for (const e of extras) {
      const ownerId = e.employeeId ?? ownerByCat.get(e.categoryId) ?? null;
      categories.push({
        categoryId: e.categoryId,
        categoryName: catName.get(e.categoryId) ?? null,
        categoryPath: categoryPath.get(e.categoryId) ?? null,
        employeeId: ownerId,
        employeeName: ownerId != null ? (ownerName.get(ownerId) ?? null) : null,
        isPrimary: false,
        kind: catKind.get(e.categoryId) ?? "functional",
      });
    }

    // The classifier's SUGGESTION (subcategories / brand / attributes / reason)
    // is returned beside the decision so the manager can review it. The brand
    // and subcategory NAMES are resolved for display.
    const analysis = await buildItemAnalysis(item);
    res.json({
      customerRfqItemId: itemId,
      primaryCategoryId: item.categoryId,
      categories,
      analysis,
    });
  },
);

// PUT /customer-rfq/items/:itemId/categories — the manager's category editor.
// Body { categoryIds: number[] } REPLACES the extra categories. The primary
// category (customer_rfq_items.category_id) is never touched here — it is what
// the classifier picked and what drives ownership; this endpoint adds coverage.
// Manager-only by product decision (a review/edit tool, not a data-entry one).
router.put(
  "/customer-rfq/items/:itemId/categories",
  requireAuth,
  async (req, res): Promise<void> => {
    const itemId = parseInt(String(req.params.itemId), 10);
    if (!Number.isFinite(itemId)) {
      res.status(400).json({ error: "معرّف بند غير صالح" });
      return;
    }
    const body = req.body as { categoryIds?: unknown; primaryCategoryId?: unknown };
    const rawIds = Array.isArray(body.categoryIds) ? body.categoryIds : [];
    const categoryIds = [
      ...new Set(
        rawIds.map((v) => Number(v)).filter((v): v is number => Number.isInteger(v) && v > 0),
      ),
    ];
    if (categoryIds.length === 0) {
      res.status(400).json({ error: "اختر تصنيفًا واحدًا على الأقل" });
      return;
    }
    const [item] = await db
      .select({
        id: customerRfqItemsTable.id,
        categoryId: customerRfqItemsTable.categoryId,
        description: customerRfqItemsTable.description,
        partNo: customerRfqItemsTable.partNo,
        lineItem: customerRfqItemsTable.lineItem,
      })
      .from(customerRfqItemsTable)
      .where(eq(customerRfqItemsTable.id, itemId))
      .limit(1);
    if (!item) {
      res.status(404).json({ error: "البند غير موجود" });
      return;
    }

    // Validate the categories exist, and learn each one's KIND — only a
    // functional domain may become the PRIMARY (the responsible) category.
    const validCats = await db
      .select({ id: itemCategoriesTable.id, kind: itemCategoriesTable.kind })
      .from(itemCategoriesTable)
      .where(inArray(itemCategoriesTable.id, categoryIds));
    const validIds = new Set(validCats.map((c) => c.id));
    const kindById = new Map(validCats.map((c) => [c.id, c.kind ?? "functional"]));
    const chosen = categoryIds.filter((id) => validIds.has(id));
    if (chosen.length === 0) {
      res.status(400).json({ error: "التصنيفات المحددة غير موجودة" });
      return;
    }
    // A subcategory or a brand must never be the PRIMARY category: the primary
    // is what owns the item, and only a functional domain owns work. An explicit
    // attempt to do so is a 400; otherwise the primary falls back to a
    // functional category among the chosen ones.
    const requestedPrimary = body.primaryCategoryId != null ? Number(body.primaryCategoryId) : null;
    if (
      requestedPrimary != null &&
      chosen.includes(requestedPrimary) &&
      kindById.get(requestedPrimary) !== "functional"
    ) {
      res.status(400).json({ error: "التصنيف الرئيسي يجب أن يكون مجالًا وظيفيًا" });
      return;
    }
    const functionalChosen = chosen.filter((id) => kindById.get(id) === "functional");
    if (functionalChosen.length === 0) {
      res.status(400).json({ error: "اختر مجالًا وظيفيًا واحدًا على الأقل" });
      return;
    }
    const primaryId =
      requestedPrimary != null && functionalChosen.includes(requestedPrimary)
        ? requestedPrimary
        : item.categoryId != null && functionalChosen.includes(item.categoryId)
          ? item.categoryId
          : functionalChosen[0];

    // Resolve each category's owner (primary owner first, else the first owner).
    // The owner query covers BOTH the chosen categories and the functional
    // domains they resolve to, so a subcategory can inherit its domain's owner.
    const meta = await loadCategoryMeta(chosen);
    const domainOf = (id: number): number | null => {
      const c = meta.get(id);
      if (!c) return id;
      if (c.kind === "brand") return null;
      if (c.kind === "subcategory" && c.parentId != null) return c.parentId;
      return id;
    };
    const ownerQueryIds = [
      ...new Set([...chosen, ...chosen.map(domainOf).filter((v): v is number => v != null)]),
    ];
    const owners = await db
      .select({
        categoryId: employeeCategoriesTable.categoryId,
        employeeId: employeeCategoriesTable.employeeId,
        isPrimary: employeeCategoriesTable.isPrimary,
      })
      .from(employeeCategoriesTable)
      .where(inArray(employeeCategoriesTable.categoryId, ownerQueryIds));
    const ownerByCat = new Map<number, number>();
    for (const o of owners) {
      const current = ownerByCat.get(o.categoryId);
      if (current == null || o.isPrimary) ownerByCat.set(o.categoryId, o.employeeId);
    }
    // «الماركة لا تكون مسؤولًا»: a brand never carries an owner; a subcategory
    // carries its DOMAIN's owner (never its own).
    const ownerForCategory = (categoryId: number): number | null => {
      const c = meta.get(categoryId);
      if (c?.kind === "brand") return null;
      if (c?.kind === "subcategory" && c.parentId != null)
        return ownerByCat.get(c.parentId) ?? null;
      return ownerByCat.get(categoryId) ?? null;
    };

    const actor = req.session.employeeId ?? null;
    // The primary category is stored separately — never duplicate it in the
    // junction, so the sheet shows it exactly once.
    const extras = chosen.filter((id) => id !== primaryId);

    await db.transaction(async (tx) => {
      // Re-classification: the manager may move the PRIMARY category.
      if (primaryId !== item.categoryId) {
        await tx
          .update(customerRfqItemsTable)
          .set({ categoryId: primaryId })
          .where(eq(customerRfqItemsTable.id, itemId));
      }
      await tx
        .delete(customerRfqItemCategoriesTable)
        .where(eq(customerRfqItemCategoriesTable.customerRfqItemId, itemId));
      if (extras.length > 0) {
        await tx.insert(customerRfqItemCategoriesTable).values(
          extras.map((categoryId) => ({
            customerRfqItemId: itemId,
            categoryId,
            employeeId: ownerForCategory(categoryId),
            addedBy: actor,
          })),
        );
      }
    });

    await db.insert(auditLogTable).values({
      action: "customer_rfq.item_categories_updated",
      entityType: "customer_rfq_item",
      entityId: itemId,
      employeeId: actor,
      description: `Set categories on item ${itemId}: [${chosen.join(", ")}] (primary ${primaryId})`,
      ipAddress: req.ip,
      userAgent: req.get("user-agent"),
    });

    // Record the MANAGER's decision against the item IDENTITY so the SAME item
    // in any later RFQ keeps this category — the operator's rule that a manual
    // correction is authoritative. Without this, the manager's edit fixed ONE
    // row while the next request re-classified the same item from scratch.
    // Best-effort: a memory failure must never fail the correction itself.
    await rememberClassification({
      partNo: item.partNo,
      description: item.description,
      lineItem: item.lineItem,
      categoryId: primaryId,
      source: "manual",
      confidence: 100,
      decidedBy: actor,
    }).catch(() => {});

    res.json({ customerRfqItemId: itemId, categoryIds: chosen, primaryCategoryId: primaryId });
  },
);

// POST /customer-rfq/items/classify — backfill: run the DeepSeek classifier over
// every still-unclassified customer item (batched), then assign owners. Manager+
// only, because it writes categories across the whole catalogue.
router.post("/customer-rfq/items/classify", requireAuth, async (req, res): Promise<void> => {
  const body = req.body as { limit?: unknown };
  const limit = body.limit != null ? Number(body.limit) : undefined;
  const result = await classifyUnclassifiedItems({
    limit: Number.isFinite(limit) ? (limit as number) : undefined,
  });
  await db.insert(auditLogTable).values({
    action: "customer_rfq.items_bulk_classified",
    entityType: "customer_rfq_item",
    employeeId: req.session.employeeId ?? null,
    description: `Bulk AI classification: scanned ${result.scanned}, classified ${result.classified}`,
    ipAddress: req.ip,
    userAgent: req.get("user-agent"),
  });
  res.json(result);
});

// GET /customer-rfq/review-groups — unclassified items grouped by identical text,
// so the manager decides once per text instead of once per item. Manager+ only.
router.get("/customer-rfq/review-groups", requireAuth, async (_req, res): Promise<void> => {
  const groups = await listReviewGroups();
  res.json({ groups });
});

// POST /customer-rfq/review-groups/assign — one category for every item of a group.
// Body: { key: string, categoryId: number }. Manager+ only.
router.post("/customer-rfq/review-groups/assign", requireAuth, async (req, res): Promise<void> => {
  const body = req.body as { key?: unknown; categoryId?: unknown };
  const key = typeof body.key === "string" ? body.key : "";
  const categoryId = Number(body.categoryId);
  if (!key || !Number.isInteger(categoryId) || categoryId <= 0) {
    res.status(400).json({ error: "المجموعة والتصنيف مطلوبان" });
    return;
  }
  const result = await assignReviewGroup({
    key,
    categoryId,
    decidedBy: req.session.employeeId ?? null,
  });
  if ("error" in result) {
    res.status(result.status).json({ error: result.error });
    return;
  }
  await db.insert(auditLogTable).values({
    action: "customer_rfq.review_group_assigned",
    entityType: "customer_rfq_item",
    employeeId: req.session.employeeId ?? null,
    description: `Group assign: ${result.assigned} items to category ${categoryId}`,
    ipAddress: req.ip,
    userAgent: req.get("user-agent"),
  });
  res.json(result);
});

// POST /customer-rfq/classification-conflicts/resolve — one decision for a whole
// conflict group. Body: { itemIds: number[], categoryId: number }. Manager+ only.
router.post(
  "/customer-rfq/classification-conflicts/resolve",
  requireAuth,
  async (req, res): Promise<void> => {
    const body = req.body as { itemIds?: unknown; categoryId?: unknown };
    const itemIds = Array.isArray(body.itemIds)
      ? body.itemIds.map((v) => Number(v)).filter((v) => Number.isInteger(v) && v > 0)
      : [];
    const categoryId = Number(body.categoryId);
    if (itemIds.length === 0 || !Number.isInteger(categoryId) || categoryId <= 0) {
      res.status(400).json({ error: "البنود والتصنيف مطلوبان" });
      return;
    }
    const result = await resolveConflictItems({
      itemIds,
      categoryId,
      decidedBy: req.session.employeeId ?? null,
    });
    if ("error" in result) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    await db.insert(auditLogTable).values({
      action: "customer_rfq.conflict_resolved",
      entityType: "customer_rfq_item",
      employeeId: req.session.employeeId ?? null,
      description: `Conflict resolved: ${result.assigned} items to category ${categoryId}`,
      ipAddress: req.ip,
      userAgent: req.get("user-agent"),
    });
    res.json(result);
  },
);

// GET /customer-rfq/item-categories — the «تصنيفات البنود» tab: EVERY item with
// its identity (line item / part number / description) and its category, so the
// whole team can review which item belongs to which category. Read-only for any
// authenticated employee; the category itself is edited (per item) only by a
// manager through PUT /customer-rfq/items/:id/categories.
//
// Searchable + paginated + filterable by category («unclassified» = no primary
// category and no junction rows). One batched query for the junction and one for
// the categories — never per row.
router.get("/customer-rfq/item-categories", requireAuth, async (req, res): Promise<void> => {
  const {
    search,
    categoryId: categoryIdQ,
    limit: limitQ,
    offset: offsetQ,
  } = req.query as Record<string, string>;
  const limit = Math.min(Math.max(parseInt(limitQ || "100", 10) || 100, 1), 500);
  const offset = Math.max(parseInt(offsetQ || "0", 10) || 0, 0);
  const searchTerm = (search || "").trim();
  const filterCategoryId =
    categoryIdQ && categoryIdQ !== "all" && categoryIdQ !== "unclassified"
      ? parseInt(categoryIdQ, 10) || null
      : null;
  const onlyUnclassified = categoryIdQ === "unclassified";

  // Items + their owning RFQ header. LEFT join so an item whose RFQ was removed
  // still shows (defensive; the FK cascades in practice).
  const base = db
    .select({
      id: customerRfqItemsTable.id,
      partNo: customerRfqItemsTable.partNo,
      lineItem: customerRfqItemsTable.lineItem,
      description: customerRfqItemsTable.description,
      uom: customerRfqItemsTable.uom,
      qty: customerRfqItemsTable.qty,
      categoryId: customerRfqItemsTable.categoryId,
      isCancelled: customerRfqItemsTable.isCancelled,
      customerRfqId: customerRfqsTable.id,
      customerRfqNo: customerRfqsTable.customerRfqNo,
      customerName: customerRfqsTable.customerName,
    })
    .from(customerRfqItemsTable)
    .leftJoin(customerRfqsTable, eq(customerRfqItemsTable.customerRfqId, customerRfqsTable.id));

  const rows = searchTerm
    ? await base.where(
        or(
          ilike(customerRfqItemsTable.partNo, `%${searchTerm}%`),
          ilike(customerRfqItemsTable.lineItem, `%${searchTerm}%`),
          ilike(customerRfqItemsTable.description, `%${searchTerm}%`),
          ilike(customerRfqsTable.customerRfqNo, `%${searchTerm}%`),
          ilike(customerRfqsTable.customerName, `%${searchTerm}%`),
        ),
      )
    : await base;

  // Every category attached (primary + junction) for the returned items.
  const itemIds = rows.map((r) => r.id);
  const extras = itemIds.length
    ? await db
        .select({
          customerRfqItemId: customerRfqItemCategoriesTable.customerRfqItemId,
          categoryId: customerRfqItemCategoriesTable.categoryId,
          employeeId: customerRfqItemCategoriesTable.employeeId,
        })
        .from(customerRfqItemCategoriesTable)
        .where(inArray(customerRfqItemCategoriesTable.customerRfqItemId, itemIds))
    : [];

  const extraByItem = new Map<number, typeof extras>();
  for (const e of extras) {
    const list = extraByItem.get(e.customerRfqItemId) ?? [];
    list.push(e);
    extraByItem.set(e.customerRfqItemId, list);
  }

  const categoryIds = [
    ...new Set(
      [...rows.map((r) => r.categoryId), ...extras.map((e) => e.categoryId)].filter(
        (c): c is number => c != null,
      ),
    ),
  ];
  const cats = categoryIds.length
    ? await db
        .select({ id: itemCategoriesTable.id, name: itemCategoriesTable.name })
        .from(itemCategoriesTable)
        .where(inArray(itemCategoriesTable.id, categoryIds))
    : [];
  const catName = new Map(cats.map((c) => [c.id, c.name]));
  const categoryPath = await loadCategoryPaths();

  // Resolve each category's responsible employee so the list can show who owns
  // the category even for the PRIMARY category (which carries no junction row).
  const catOwners = categoryIds.length
    ? await db
        .select({
          categoryId: employeeCategoriesTable.categoryId,
          employeeId: employeeCategoriesTable.employeeId,
          isPrimary: employeeCategoriesTable.isPrimary,
        })
        .from(employeeCategoriesTable)
        .where(inArray(employeeCategoriesTable.categoryId, categoryIds))
    : [];
  const ownerByCat = new Map<number, number>();
  for (const o of catOwners) {
    const current = ownerByCat.get(o.categoryId);
    if (current == null || o.isPrimary) ownerByCat.set(o.categoryId, o.employeeId);
  }

  const ownerIds = [
    ...new Set(
      [...extras.map((e) => e.employeeId), ...catOwners.map((o) => o.employeeId)].filter(
        (e): e is number => e != null,
      ),
    ),
  ];
  const owners = ownerIds.length
    ? await db
        .select({ id: employeesTable.id, name: employeesTable.name })
        .from(employeesTable)
        .where(inArray(employeesTable.id, ownerIds))
    : [];
  const ownerName = new Map(owners.map((o) => [o.id, o.name]));

  // Review status of each item's open assignment: approved | pending. An item
  // without an open assignment has no status (null) — it is unassigned.
  const openAssignments = itemIds.length
    ? await db
        .select({
          customerRfqItemId: customerRfqItemAssignmentsTable.customerRfqItemId,
          reviewStatus: customerRfqItemAssignmentsTable.reviewStatus,
        })
        .from(customerRfqItemAssignmentsTable)
        .where(
          and(
            inArray(customerRfqItemAssignmentsTable.customerRfqItemId, itemIds),
            isNull(customerRfqItemAssignmentsTable.validTo),
          ),
        )
    : [];
  const reviewByItem = new Map(openAssignments.map((a) => [a.customerRfqItemId, a.reviewStatus]));

  let enriched = rows.map((r) => {
    const rowExtras = extraByItem.get(r.id) ?? [];
    const categories: SheetCategory[] = [];
    if (r.categoryId != null) {
      const ownerId = ownerByCat.get(r.categoryId) ?? null;
      categories.push({
        categoryId: r.categoryId,
        categoryName: catName.get(r.categoryId) ?? null,
        categoryPath: categoryPath.get(r.categoryId) ?? null,
        employeeId: ownerId,
        employeeName: ownerId != null ? (ownerName.get(ownerId) ?? null) : null,
        isPrimary: true,
      });
    }
    for (const e of rowExtras) {
      const ownerId = e.employeeId ?? ownerByCat.get(e.categoryId) ?? null;
      categories.push({
        categoryId: e.categoryId,
        categoryName: catName.get(e.categoryId) ?? null,
        categoryPath: categoryPath.get(e.categoryId) ?? null,
        employeeId: ownerId,
        employeeName: ownerId != null ? (ownerName.get(ownerId) ?? null) : null,
        isPrimary: false,
      });
    }
    return {
      customerRfqItemId: r.id,
      partNo: r.partNo,
      lineItem: r.lineItem,
      description: r.description,
      uom: r.uom,
      qty: formatQty(r.qty),
      isCancelled: r.isCancelled,
      customerRfqId: r.customerRfqId,
      customerRfqNo: r.customerRfqNo,
      customerName: r.customerName,
      reviewStatus: reviewByItem.get(r.id) ?? null,
      categoryId: r.categoryId,
      categoryName: r.categoryId != null ? (catName.get(r.categoryId) ?? null) : null,
      // The employee responsible for the item = the owner of its PRIMARY
      // category (the junction `employeeId` is only a snapshot for extra
      // categories). Surfaced at the top level so the «تصنيفات البنود» tab can
      // show «الموظف المسند إليه» without walking the categories array.
      employeeId: r.categoryId != null ? (ownerByCat.get(r.categoryId) ?? null) : null,
      employeeName:
        r.categoryId != null && ownerByCat.get(r.categoryId) != null
          ? (ownerName.get(ownerByCat.get(r.categoryId)!) ?? null)
          : null,
      categories,
    };
  });

  // Category filter (primary OR any junction category).
  if (filterCategoryId != null) {
    enriched = enriched.filter((r) => r.categories.some((c) => c.categoryId === filterCategoryId));
  } else if (onlyUnclassified) {
    enriched = enriched.filter((r) => r.categories.length === 0);
  }

  const total = enriched.length;
  const page = enriched.slice(offset, offset + limit);
  res.json({ total, limit, offset, rows: page });
});

// GET /customer-rfq/item-category-options — the distinct categories an item may
// be attached to, for the manager's editor. Sourced from item_categories (the
// list mirrored from the supplier categories).
router.get("/customer-rfq/item-category-options", requireAuth, async (_req, res): Promise<void> => {
  const rows = await db
    .select({ id: itemCategoriesTable.id, name: itemCategoriesTable.name })
    .from(itemCategoriesTable)
    .orderBy(itemCategoriesTable.name);
  res.json(rows);
});

// GET /customer-rfq/unowned-categories — FUNCTIONAL domains that have NO
// responsible employee yet. Such a category classifies an item but can never be
// assigned (`pickOwner` returns null → «مصنّف — بلا مسؤول»), which is the root
// cause of items showing without an owner. The «تصنيفات البنود» tab lists these
// so the gap is visible and fixable in one place, instead of surfacing as a
// mystery «بلا مسؤول» on the customer-RFQ page.
//
// Only FUNCTIONAL domains are listed: a subcategory (قواطع/إضاءة/Encoders…) and a
// brand inherit their domain's owner and must never be asked for one of their
// own — responsibility always resolves to the domain. The item count includes the
// domain's own items AND every subcategory beneath it, because those items are
// owned by this domain.
router.get("/customer-rfq/unowned-categories", requireAuth, async (_req, res): Promise<void> => {
  const rows = await db
    .select({
      id: itemCategoriesTable.id,
      name: itemCategoriesTable.name,
      itemCount: sql<number>`count(${customerRfqItemsTable.id})::int`,
    })
    .from(itemCategoriesTable)
    .leftJoin(
      customerRfqItemsTable,
      sql`${customerRfqItemsTable.categoryId} = ${itemCategoriesTable.id}
          OR ${customerRfqItemsTable.categoryId} IN (
            WITH RECURSIVE descendants AS (
              SELECT id FROM item_categories WHERE parent_id = ${itemCategoriesTable.id}
              UNION ALL
              SELECT c.id FROM item_categories c
              JOIN descendants d ON c.parent_id = d.id
            )
            SELECT id FROM descendants
          )`,
    )
    .where(
      and(
        eq(itemCategoriesTable.isActive, true),
        sql`coalesce(${itemCategoriesTable.kind}, 'functional') = 'functional'`,
        sql`not exists (select 1 from ${employeeCategoriesTable} ec where ec.category_id = ${itemCategoriesTable.id})`,
      ),
    )
    .groupBy(itemCategoriesTable.id, itemCategoriesTable.name)
    .orderBy(desc(sql`count(${customerRfqItemsTable.id})`));
  res.json(rows.map((r) => ({ id: r.id, name: r.name, itemCount: Number(r.itemCount) })));
});

// GET /customer-rfq/classification-conflicts — the «تضارب التصنيف» to-do list:
// identities whose items DISAGREE on their functional domain (the operator's
// «نفس البند: كهرباء في طلب، إضاءة في طلب، غير مصنّف في الباقي»). Read-only; the
// manager runs the repair below to unify them. Shows the categories with counts
// so the majority decision is visible BEFORE anything is rewritten.
router.get(
  "/customer-rfq/classification-conflicts",
  requireAuth,
  async (_req, res): Promise<void> => {
    const conflicts = await listClassificationConflicts();
    res.json({ count: conflicts.length, conflicts });
  },
);

// POST /customer-rfq/classification-repair — unify every conflicting identity
// onto ONE canonical domain: a manager's manual decision wins, else the majority
// existing domain, else the deterministic classifier. Manager+ only (it writes
// categories across the whole catalogue). Idempotent: a consistent item and a
// merely-unclassified item are never touched.
router.post("/customer-rfq/classification-repair", requireAuth, async (req, res): Promise<void> => {
  const body = req.body as { limit?: unknown };
  const limit = body.limit != null ? Number(body.limit) : undefined;
  const result = await repairClassificationConsistency({
    limit: Number.isFinite(limit) ? (limit as number) : undefined,
  });
  await db.insert(auditLogTable).values({
    action: "customer_rfq.classification_repaired",
    entityType: "customer_rfq_item",
    employeeId: req.session.employeeId ?? null,
    description: `Classification consistency repair: ${result.identities} identities unified, ${result.itemsFixed} items fixed`,
    ipAddress: req.ip,
    userAgent: req.get("user-agent"),
  });
  res.json(result);
});

// GET /customer-rfq/classification-review-queue — «بنود تحتاج مراجعة»: the items
// the automatic classifier could NOT place, so a manager decides by hand.
//
// The operator's rule for what belongs here is exactly three cases, and each is
// reported with its OWN reason so the reviewer knows what to do:
//
//   • `unclassified` — neither the AI nor the keyword classifier produced a
//     category (the model answered «غير معروف», or nothing scored above the
//     confidence floor). There is nothing to confirm; the manager picks.
//   • `ambiguous` — the keyword classifier found TWO domains scoring EQUALLY
//     («مشتبه بين تصنيفين»). Both are named so the choice is a real one.
//   • `category_not_in_suppliers` — the item IS classified, but its category is
//     not a trade category in `/suppliers` (not a main and not a sub). That is a
//     catalogue gap, not an item problem: the fix is to add the category to the
//     supplier catalogue, and the queue says so.
//
// Read-only. The manager resolves a row through the EXISTING endpoints (the
// per-item category editor / the category owners panel), so no new write path
// and no new permission is introduced. `ambiguous` is re-derived LIVE (a free,
// deterministic keyword pass — never a model call) so the list reflects the
// current vocabulary; the stored reason alone would go stale after a vocabulary
// edit and could show a stale state on a category the manager already fixed.
router.get(
  "/customer-rfq/classification-review-queue",
  requireAuth,
  async (req, res): Promise<void> => {
    const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? "200"), 10) || 200, 1), 500);

    // Every live trade category name, in the SAME form the catalogue uses.
    // `/suppliers` lists `supplier_categories` rows verbatim, so membership is a
    // plain name comparison after normalisation (the catalogue's own rule).
    const supplierNames = await db
      .select({ name: supplierCategoriesTable.name })
      .from(supplierCategoriesTable);
    const tradeNames = new Set(supplierNames.map((r) => normalizeText(r.name)));

    // The item categories that ARE trade categories. `limit` must bound the
    // RESULT, not the scan: filtering in JS after a LIMIT would report an empty
    // queue whenever the newest rows happen to be fine, hiding every real case
    // behind them. So the actionable set is selected in SQL. The select carries
    // `isActive` (not just id/name) so it is unambiguous among the catalogue
    // queries this route makes.
    const allCats = await db
      .select({
        id: itemCategoriesTable.id,
        name: itemCategoriesTable.name,
        isActive: itemCategoriesTable.isActive,
      })
      .from(itemCategoriesTable)
      .where(eq(itemCategoriesTable.isActive, true));
    const tradeCategoryIds = allCats
      .filter((c) => tradeNames.has(normalizeText(c.name)))
      .map((c) => c.id);
    const catName = new Map(allCats.map((c) => [c.id, c.name]));
    const tradeIdsForSql = safeTradeCategoryIds(tradeCategoryIds);

    // Actionable = unclassified OR classified under a category that is not a
    // trade category. A cancelled item is never actionable, so it is excluded.
    const rows = await db
      .select({
        id: customerRfqItemsTable.id,
        partNo: customerRfqItemsTable.partNo,
        lineItem: customerRfqItemsTable.lineItem,
        description: customerRfqItemsTable.description,
        categoryId: customerRfqItemsTable.categoryId,
        classifyConfidence: customerRfqItemsTable.classifyConfidence,
        classifyReason: customerRfqItemsTable.classifyReason,
        suggestedCategoryId: customerRfqItemsTable.suggestedCategoryId,
        customerRfqId: customerRfqsTable.id,
        customerRfqNo: customerRfqsTable.customerRfqNo,
        customerName: customerRfqsTable.customerName,
      })
      .from(customerRfqItemsTable)
      .leftJoin(customerRfqsTable, eq(customerRfqItemsTable.customerRfqId, customerRfqsTable.id))
      .where(
        and(
          eq(customerRfqItemsTable.isCancelled, false),
          // With no trade categories at all every item is actionable, so no
          // extra predicate is applied.
          tradeIdsForSql
            ? or(
                isNull(customerRfqItemsTable.categoryId),
                // `notInArray` binds the array AS an array; a hand-written
                // `<> ALL(${ids})` binds one parameter per element and Postgres
                // rejects it. `safeTradeCategoryIds` also drops a non-array.
                notInArray(customerRfqItemsTable.categoryId, tradeIdsForSql),
              )
            : undefined,
        ),
      )
      .orderBy(desc(customerRfqItemsTable.id))
      .limit(limit);

    // Only UNCLASSIFIED rows need the classifier re-run; a classified row is
    // checked against the catalogue by name alone (no model, no scoring).
    const unclassified = rows.filter((r) => r.categoryId == null);
    const vocabulary = unclassified.length
      ? await loadClassifierVocabulary().catch(() => null)
      : null;
    const categories = vocabulary
      ? await db
          .select({
            id: itemCategoriesTable.id,
            name: itemCategoriesTable.name,
            code: itemCategoriesTable.code,
            kind: itemCategoriesTable.kind,
            parentId: itemCategoriesTable.parentId,
          })
          .from(itemCategoriesTable)
          .where(eq(itemCategoriesTable.isActive, true))
      : [];

    const queue: Array<{
      itemId: number;
      partNo: string | null;
      lineItem: string | null;
      description: string | null;
      customerRfqId: number | null;
      customerRfqNo: string | null;
      customerName: string | null;
      reason: "unclassified" | "ambiguous" | "category_not_in_suppliers" | "conflict";
      categoryId: number | null;
      categoryName: string | null;
      candidates: Array<{ id: number; name: string }>;
      confidence: number | null;
      /** Conflict rows only: every item of the conflict group, for one-step resolution. */
      groupItemIds?: number[];
    }> = [];

    for (const r of rows) {
      if (r.categoryId == null) {
        // Re-run the deterministic classifier purely to tell «nothing matched»
        // apart from «two matched equally» — free, and it cannot invent one.
        const verdict =
          vocabulary && categories.length
            ? classifyItem(r, categories, vocabulary)
            : {
                ambiguous: false,
                candidates: undefined as Array<{ id: number; name: string }> | undefined,
              };
        // A suggestion stored by the cleanup comes first: it is the reviewer's starting point.
        const suggested =
          r.suggestedCategoryId != null && catName.get(r.suggestedCategoryId)
            ? [{ id: r.suggestedCategoryId, name: catName.get(r.suggestedCategoryId) as string }]
            : [];
        const candidates = [
          ...suggested,
          ...(verdict.candidates ?? []).filter((c) => !suggested.some((s) => s.id === c.id)),
        ];
        queue.push({
          itemId: r.id,
          partNo: r.partNo,
          lineItem: r.lineItem,
          description: r.description,
          customerRfqId: r.customerRfqId ?? null,
          customerRfqNo: r.customerRfqNo ?? null,
          customerName: r.customerName ?? null,
          reason: verdict.ambiguous ? "ambiguous" : "unclassified",
          categoryId: null,
          categoryName: null,
          candidates,
          confidence: null,
        });
        continue;
      }

      // Classified — only a category missing from the supplier catalogue is a
      // review case. An item correctly classified under a live trade category is
      // not actionable and must NOT appear (a queue that never empties is one
      // nobody reads).
      const name = catName.get(r.categoryId) ?? null;
      if (name != null && !tradeNames.has(normalizeText(name))) {
        queue.push({
          itemId: r.id,
          partNo: r.partNo,
          lineItem: r.lineItem,
          description: r.description,
          customerRfqId: r.customerRfqId ?? null,
          customerRfqNo: r.customerRfqNo ?? null,
          customerName: r.customerName ?? null,
          reason: "category_not_in_suppliers",
          categoryId: r.categoryId,
          categoryName: name,
          candidates: [],
          confidence: r.classifyConfidence != null ? Number(r.classifyConfidence) : null,
        });
      }
    }

    // Conflicts: the same identity is filed under two or more domains. Those items
    // are classified under live trade categories, so the scan above never sees them;
    // they are added here so the manager resolves them in this tab, not a separate panel.
    // Every item of a conflict group gets the group's categories as its choices.
    const conflictGroups = await listClassificationConflicts();
    const queuedIds = new Set(queue.map((q) => q.itemId));
    const conflictItemIds = conflictGroups
      .flatMap((g) => g.itemIds)
      .filter((id) => !queuedIds.has(id));
    const conflictRows = conflictItemIds.length
      ? await db
          .select({
            id: customerRfqItemsTable.id,
            partNo: customerRfqItemsTable.partNo,
            lineItem: customerRfqItemsTable.lineItem,
            description: customerRfqItemsTable.description,
            categoryId: customerRfqItemsTable.categoryId,
            customerRfqId: customerRfqsTable.id,
            customerRfqNo: customerRfqsTable.customerRfqNo,
            customerName: customerRfqsTable.customerName,
          })
          .from(customerRfqItemsTable)
          .leftJoin(
            customerRfqsTable,
            eq(customerRfqItemsTable.customerRfqId, customerRfqsTable.id),
          )
          .where(inArray(customerRfqItemsTable.id, conflictItemIds))
      : [];
    const conflictById = new Map(conflictRows.map((r) => [r.id, r]));
    for (const g of conflictGroups) {
      const choices = g.categories.map((c) => ({ id: c.id, name: c.name }));
      for (const itemId of g.itemIds) {
        if (queuedIds.has(itemId)) continue;
        const r = conflictById.get(itemId);
        if (!r) continue;
        queuedIds.add(itemId);
        const current = r.categoryId != null ? (catName.get(r.categoryId) ?? null) : null;
        queue.push({
          itemId: r.id,
          partNo: r.partNo,
          lineItem: r.lineItem,
          description: r.description,
          customerRfqId: r.customerRfqId ?? null,
          customerRfqNo: r.customerRfqNo ?? null,
          customerName: r.customerName ?? null,
          reason: "conflict",
          categoryId: r.categoryId ?? null,
          categoryName: current,
          candidates: choices,
          confidence: null,
          groupItemIds: g.itemIds,
        });
      }
    }

    res.json({
      count: queue.length,
      scanned: rows.length + conflictRows.length,
      // The trade-membership decision, resolved by the SAME rule that built the
      // queue. The portal filters its category picker with this instead of
      // re-implementing the name comparison — a second implementation would
      // drift from this one and offer a category the queue would then re-report.
      tradeCategoryIds,
      byReason: {
        unclassified: queue.filter((q) => q.reason === "unclassified").length,
        ambiguous: queue.filter((q) => q.reason === "ambiguous").length,
        category_not_in_suppliers: queue.filter((q) => q.reason === "category_not_in_suppliers")
          .length,
        conflict: queue.filter((q) => q.reason === "conflict").length,
      },
      items: queue,
    });
  },
);

// POST /customer-rfq — create a customer RFQ
router.post("/customer-rfq", requireAuth, async (req, res): Promise<void> => {
  const {
    customerId,
    customerName,
    customerRfqNo,
    entryDate,
    expiryDate,
    buyerName,
    notes,
    items,
  } = req.body as {
    customerId?: number | null;
    customerName?: string;
    customerRfqNo?: string;
    entryDate?: string;
    expiryDate?: string;
    buyerName?: string;
    notes?: string;
    items?: Array<{
      partNo?: string;
      lineItem?: string;
      description?: string;
      uom?: string;
      qty?: string | number | null;
      unitPrice?: string | number | null;
    }>;
  };

  if (!customerName?.trim()) {
    res.status(400).json({ error: "اسم العميل مطلوب" });
    return;
  }

  // Resolve customerId when the user picked a known customer but didn't pass the id.
  let resolvedCustomerId = customerId ?? null;
  if (!resolvedCustomerId) {
    const [match] = await db
      .select({ id: customersTable.id })
      .from(customersTable)
      .where(ilike(customersTable.name, customerName.trim()))
      .limit(1);
    if (match) resolvedCustomerId = match.id;
  }

  // Auto-generate the customer RFQ number when left empty.
  let finalRfqNo = customerRfqNo?.trim() ?? "";
  const autoGenerated = finalRfqNo === "";
  // A typed customer RFQ number must be unique (case-insensitive) across all
  // customer RFQs.
  if (!autoGenerated && !(await assertRfqNoIsUnique(finalRfqNo))) {
    res.status(400).json({ error: "رقم طلب تسعير العميل مستخدم بالفعل — اختر رقماً آخر" });
    return;
  }
  // ONE allocation per RFQ. When the number is auto-generated it IS the
  // internal number (both used to read the same MAX and came out equal), so a
  // second call would burn a number and make every customer-facing number skip
  // by two.
  const allocatedNo = await generateInternalNo();
  if (autoGenerated) {
    finalRfqNo = allocatedNo;
  }

  const internalNo = allocatedNo;

  // Resolve the creating employee's name (auto from the logged-in session).
  let employeeName: string | null = null;
  if (req.session.employeeId) {
    const [emp] = await db
      .select({ name: employeesTable.name })
      .from(employeesTable)
      .where(eq(employeesTable.id, req.session.employeeId));
    employeeName = emp?.name ?? null;
  }

  const [rfq] = await db
    .insert(customerRfqsTable)
    .values({
      internalNo,
      customerId: resolvedCustomerId,
      customerName: customerName.trim(),
      customerRfqNo: finalRfqNo,
      numberAutoGenerated: autoGenerated,
      entryDate: entryDate || null,
      expiryDate: expiryDate || null,
      buyerName: buyerName?.trim() || null,
      employeeId: req.session.employeeId ?? null,
      employeeName,
      status: "draft",
      notes: notes?.trim() || null,
    })
    .returning();

  let itemCount = 0;
  if (items && items.length > 0) {
    // A row is kept when it identifies the item by ANY of its text fields.
    // The form offers a «توصيف البند» (description) column, so requiring a
    // partNo/lineItem silently discarded description-only rows on save — the
    // item vanished from the request (and from the items sheet view). Mirrors
    // the customer-PO filter.
    const validItems = items.filter(
      (it) => (it.partNo?.trim() || it.lineItem?.trim() || it.description?.trim()) && it.qty,
    );
    if (validItems.length > 0) {
      // Only employees with pricing access may seed a customer price.
      const mayPrice = await hasPricingAccess(req);
      await db.insert(customerRfqItemsTable).values(
        validItems.map((it) => ({
          customerRfqId: rfq.id,
          partNo: it.partNo?.trim() || null,
          // lineItem must contain no spaces — strip them automatically.
          lineItem: it.lineItem ? it.lineItem.replace(/\s+/g, "") : null,
          description: it.description?.trim() || null,
          uom: it.uom?.trim() || null,
          qty: it.qty != null && it.qty !== "" ? String(it.qty) : null,
          unitPrice:
            mayPrice && it.unitPrice != null && it.unitPrice !== "" ? String(it.unitPrice) : null,
        })),
      );
      itemCount = validItems.length;
    }
  }

  // The item code is decided at ENTRY, as its own step: a line whose item is
  // already in the catalogue takes its code here, and a failure in the
  // classification pass below can no longer take this step down with it. This is
  // the order the operator asked for — «البند ياخد كوده بمجرد تسجيله».
  if (itemCount > 0) {
    await boundedBestEffort(ensureItemMasterForRfqSafe(rfq.id), ITEM_CODE_ATTACH_WAIT_MS);
  }

  // Classify + assign each customer item to the responsible employee. This is
  // where responsibility BEGINS (the workflow starts at the customer request),
  // so a supplier RFQ created later simply inherits it. Best-effort: a
  // classification failure must never fail the customer RFQ creation.
  // Bounded: the classification keeps running after the response, but a slow
  // model can no longer hold the create open (and the form on «جارٍ الحفظ...»).
  await boundedBestEffort(ensureCustomerAssignmentsSafe(rfq.id), POST_SAVE_CLASSIFY_WAIT_MS);

  await db.insert(auditLogTable).values({
    action: "customer_rfq.created",
    entityType: "customer_rfq",
    entityId: rfq.id,
    employeeId: req.session.employeeId,
    description: `Created customer RFQ ${internalNo} for ${customerName.trim()}${
      autoGenerated ? ` (number auto-generated: ${finalRfqNo})` : ""
    } with ${itemCount} item(s)`,
    ipAddress: req.ip,
    userAgent: req.get("user-agent"),
  });

  res.status(201).json({ ...serialize(rfq, itemCount) });
});

// GET /customer-rfq/:id — single with items
/**
 * POST /customer-rfq/:id/approve-all — approve every PENDING, categorised item of
 * one customer request. Manager/admin only. Each item goes through the same
 * approval path (propagates to same-customer, same-line-item siblings).
 */
/**
 * GET /customer-rfq/pending-review — customer requests that still have items
 * waiting for a manager's approval (pending suggestions) or no category yet.
 */
// Approval tab (تصنيفات البنود → بانتظار الاعتماد). Each request is in exactly one
// of two lists:
//  - active (default): still has an item that is pending approval, unclassified
//    or without an owner, and its close date has not passed;
//  - archive (view=archive): every active item is classified, assigned and
//    approved (archiveReason "approved"), or its close date has passed
//    (archiveReason "expired").
router.get("/customer-rfq/pending-review", requireAuth, async (req, res): Promise<void> => {
  const view = (req.query as Record<string, string>).view === "archive" ? "archive" : "active";

  const headers = await db
    .select({
      id: customerRfqsTable.id,
      customerRfqNo: customerRfqsTable.customerRfqNo,
      customerName: customerRfqsTable.customerName,
      expiryDate: customerRfqsTable.expiryDate,
    })
    .from(customerRfqsTable);

  const items = await db
    .select({
      id: customerRfqItemsTable.id,
      customerRfqId: customerRfqItemsTable.customerRfqId,
      categoryId: customerRfqItemsTable.categoryId,
    })
    .from(customerRfqItemsTable)
    .where(eq(customerRfqItemsTable.isCancelled, false));

  const asg = items.length
    ? await db
        .select({
          customerRfqItemId: customerRfqItemAssignmentsTable.customerRfqItemId,
          categoryId: customerRfqItemAssignmentsTable.categoryId,
          employeeId: customerRfqItemAssignmentsTable.employeeId,
          reviewStatus: customerRfqItemAssignmentsTable.reviewStatus,
        })
        .from(customerRfqItemAssignmentsTable)
        .where(isNull(customerRfqItemAssignmentsTable.validTo))
    : [];
  const asgByItem = new Map(asg.map((a) => [a.customerRfqItemId, a]));

  const stats = new Map<
    number,
    { total: number; pending: number; unclassified: number; unassigned: number; approved: number }
  >();
  for (const it of items) {
    const st = stats.get(it.customerRfqId) ?? {
      total: 0,
      pending: 0,
      unclassified: 0,
      unassigned: 0,
      approved: 0,
    };
    const a = asgByItem.get(it.id);
    st.total += 1;
    if (it.categoryId == null) st.unclassified += 1;
    if (a?.reviewStatus === "pending" && a.categoryId != null) st.pending += 1;
    if (a?.categoryId != null && a.employeeId == null) st.unassigned += 1;
    if (a != null && a.categoryId != null && a.employeeId != null && a.reviewStatus === "approved")
      st.approved += 1;
    stats.set(it.customerRfqId, st);
  }

  const rows = headers
    .map((h) => {
      const st = stats.get(h.id) ?? {
        total: 0,
        pending: 0,
        unclassified: 0,
        unassigned: 0,
        approved: 0,
      };
      const expired = hasExpired(h.expiryDate);
      const fullyApproved = st.total > 0 && st.approved === st.total;
      const archiveReason = expired ? "expired" : fullyApproved ? "approved" : null;
      const needsWork = st.pending > 0 || st.unclassified > 0 || st.unassigned > 0;
      return {
        rfqId: h.id,
        customerRfqNo: h.customerRfqNo,
        customerName: h.customerName,
        pendingCount: st.pending,
        unclassifiedCount: st.unclassified,
        unassignedCount: st.unassigned,
        archiveReason,
        inActive: archiveReason == null && needsWork,
      };
    })
    .filter((r) => (view === "archive" ? r.archiveReason != null : r.inActive))
    .map(({ inActive: _inActive, ...r }) => r)
    .sort((a, b) => b.pendingCount - a.pendingCount);
  res.json({ rows });
});

router.post("/customer-rfq/:id/approve-all", requireAuth, async (req, res): Promise<void> => {
  const rfqId = parseInt(req.params.id as string, 10);
  if (!Number.isFinite(rfqId)) {
    res.status(400).json({ error: "معرّف الطلب غير صالح" });
    return;
  }
  const pending = await db
    .select({ id: customerRfqItemAssignmentsTable.customerRfqItemId })
    .from(customerRfqItemAssignmentsTable)
    .innerJoin(
      customerRfqItemsTable,
      eq(customerRfqItemAssignmentsTable.customerRfqItemId, customerRfqItemsTable.id),
    )
    .where(
      and(
        eq(customerRfqItemsTable.customerRfqId, rfqId),
        isNull(customerRfqItemAssignmentsTable.validTo),
        eq(customerRfqItemAssignmentsTable.reviewStatus, "pending"),
        isNotNull(customerRfqItemAssignmentsTable.categoryId),
      ),
    );
  let approved = 0;
  const failed: number[] = [];
  for (const row of pending) {
    try {
      await approveCustomerItem({
        customerRfqItemId: row.id,
        approvedBy: req.session.employeeId ?? null,
      });
      approved += 1;
    } catch {
      failed.push(row.id);
    }
  }
  await db.insert(auditLogTable).values({
    action: "customer_rfq.approved_all",
    entityType: "customer_rfq",
    entityId: rfqId,
    employeeId: req.session.employeeId,
    description: `Approved ${approved} pending item(s) of request ${rfqId}`,
    ipAddress: req.ip,
    userAgent: req.get("user-agent"),
  });
  res.json({ ok: true, approved, failed });
});

router.get("/customer-rfq/:id", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  const [row] = await db
    .select({ rfq: customerRfqsTable })
    .from(customerRfqsTable)
    .where(eq(customerRfqsTable.id, id));
  if (!row) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  // Compute the derived request status (also loads the items for this RFQ).
  const { status: requestStatus, items } = await computeRequestStatusForRfq(
    id,
    row.rfq.customerRfqNo,
    row.rfq.expiryDate,
  );
  const poItemIdSet = new Set(requestStatus.poItemIds);
  // The Item Code for each line, in one extra read keyed by item_master id.
  const masterIds = [
    ...new Set(items.map((i) => i.itemMasterId).filter((v): v is number => v != null)),
  ];
  const codeById = await loadItemCodeStates(masterIds);
  const translationById = await loadItemTranslations(masterIds);
  // The category name of each line, so the detail page can show what the line
  // itself is classified as even when no assignment row exists for it.
  const categoryIds = [
    ...new Set(items.map((i) => i.categoryId).filter((v): v is number => v != null)),
  ];
  const categoryNameById = new Map<number, string>();
  if (categoryIds.length) {
    const rows = await db
      .select({ id: itemCategoriesTable.id, name: itemCategoriesTable.name })
      .from(itemCategoriesTable)
      .where(inArray(itemCategoriesTable.id, categoryIds));
    for (const r of rows) categoryNameById.set(r.id, r.name);
  }
  res.json({
    ...serialize(row.rfq, items.length),
    requestStatus,
    items: items.map((i) => ({
      id: i.id,
      customerRfqId: i.customerRfqId,
      // The Item Code (كود الصنف) — shown beside the description, never instead of it.
      itemCode: i.itemMasterId != null ? (codeById.get(i.itemMasterId)?.code ?? null) : null,
      // Why a line has no code: no catalogue row at all (يحتاج كود), a row still
      // waiting for approval, or a real code. A blank cell alone cannot tell an
      // untried line from a pending one.
      itemCodeState: itemCodeStateOf(i.itemMasterId, codeById),
      // The stored translation — a second line under the description, never instead of it.
      descriptionTranslation:
        i.itemMasterId != null ? (translationById.get(i.itemMasterId) ?? null) : null,
      partNo: i.partNo,
      lineItem: i.lineItem,
      description: i.description,
      uom: i.uom,
      // The note the buyer wrote against this line (ملاحظة البند).
      notes: i.notes,
      // The line's own classification, independent of any assignment.
      categoryName: i.categoryId != null ? (categoryNameById.get(i.categoryId) ?? null) : null,
      qty: formatQty(i.qty),
      unitPrice: formatQty(i.unitPrice),
      total: computeTotal(i.qty, i.unitPrice),
      // True when this line item already appears on an issued customer PO —
      // the detail page highlights such rows green.
      hasPo: poItemIdSet.has(i.id),
      createdAt: i.createdAt.toISOString(),
    })),
  });
});

/**
 * PATCH /customer-rfq/items/:id/notes — the note the buyer writes against ONE
 * line of the customer RFQ. Empty clears it. Same shape as the supplier-RFQ
 * line note, so the two pages behave identically.
 */
router.patch("/customer-rfq/items/:id/notes", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "Invalid customer RFQ item id — expected a number" });
    return;
  }
  const body = req.body as { notes?: unknown };
  const notes = typeof body.notes === "string" ? body.notes.trim() : "";
  const [updated] = await db
    .update(customerRfqItemsTable)
    .set({ notes: notes.length ? notes : null })
    .where(eq(customerRfqItemsTable.id, id))
    .returning({ id: customerRfqItemsTable.id, notes: customerRfqItemsTable.notes });
  if (!updated) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.json({ id: updated.id, notes: updated.notes });
});

// PATCH /customer-rfq/:id — update a draft
router.patch("/customer-rfq/:id", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  const [existing] = await db.select().from(customerRfqsTable).where(eq(customerRfqsTable.id, id));
  if (!existing) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  // Pricing is a management action: only employees with pricing access may send
  // a unit price or drive a status transition (finalize/lock). Data-entry edits
  // (customer, dates, items) stay available to everyone else — but a sent
  // (finalized) RFQ is immutable to them.
  const rawBody = req.body as {
    status?: string;
    items?: Array<{ unitPrice?: string | number | null }>;
  };
  const privileged = await hasPricingAccess(req);
  const pricingIntent =
    rawBody.status !== undefined ||
    (Array.isArray(rawBody.items) &&
      rawBody.items.some(
        (it) => it.unitPrice != null && it.unitPrice !== "" && Number(it.unitPrice) > 0,
      ));
  if (pricingIntent && (await denyNonPricingRole(req, res))) return;
  if (existing.status !== "draft" && !privileged) {
    res.status(400).json({ error: "لا يمكن تعديل طلب تسعير العميل بعد إرساله" });
    return;
  }
  // Admins/managers may edit and re-price a sent (finalized) RFQ at any time:
  // the close date, a missing approved supplier price and a price below the
  // 1.06x floor no longer block them. Header + items are rewritten below, with
  // item prices gathered/preserved by loadCurrentDbItemsForPricing.

  const { customerName, customerRfqNo, entryDate, expiryDate, buyerName, notes, status, items } =
    req.body as {
      customerName?: string;
      customerRfqNo?: string;
      entryDate?: string;
      expiryDate?: string;
      buyerName?: string;
      notes?: string;
      status?: string;
      items?: Array<{
        id?: number;
        partNo?: string;
        lineItem?: string;
        description?: string;
        uom?: string;
        qty?: string | number | null;
        unitPrice?: string | number | null;
      }>;
    };

  const updates: Record<string, unknown> = {};
  if (customerName !== undefined) updates.customerName = customerName.trim();
  if (customerRfqNo !== undefined) {
    const trimmed = customerRfqNo.trim();
    if (trimmed === "") {
      // Number cleared on edit — regenerate an auto number and (re)flag it.
      updates.customerRfqNo = await generateInternalNo();
      updates.numberAutoGenerated = true;
    } else {
      // A typed customer RFQ number must stay unique — another RFQ may not use
      // the same number (case-insensitive; this row itself is excluded).
      if (!(await assertRfqNoIsUnique(trimmed, id))) {
        res.status(400).json({ error: "رقم طلب تسعير العميل مستخدم بالفعل — اختر رقماً آخر" });
        return;
      }
      updates.customerRfqNo = trimmed;
      updates.numberAutoGenerated = false;
    }
  }
  if (entryDate !== undefined) updates.entryDate = entryDate || null;
  if (expiryDate !== undefined) updates.expiryDate = expiryDate || null;
  if (buyerName !== undefined) updates.buyerName = buyerName?.trim() || null;
  if (notes !== undefined) updates.notes = notes?.trim() || null;

  // Finalizing (status → sent) requires every item to have a price, and every
  // priced item to clear the margin check against the approved supplier price.
  const validItems = items
    ? items.filter(
        (it) => (it.partNo?.trim() || it.lineItem?.trim() || it.description?.trim()) && it.qty,
      )
    : undefined;

  // Prices preserved across the delete+recreate below, keyed by partNo/lineItem
  // because the request items carry no id (the frontend only fills unitPrice
  // for inputs it rendered and edited). Without this, any untouched item
  // comes back with unit_price = NULL (the "prices wiped on save" bug on the
  // live 2263 RFQ).
  let currentDbItemsForPricing: Array<{
    id: number;
    partNo: string | null;
    lineItem: string | null;
    description: string | null;
    unitPrice: string | null;
    itemMasterId: number | null;
  }> | null = null;
  const loadCurrentDbItemsForPricing = async () => {
    if (currentDbItemsForPricing) return currentDbItemsForPricing;
    currentDbItemsForPricing = await db
      .select({
        id: customerRfqItemsTable.id,
        partNo: customerRfqItemsTable.partNo,
        lineItem: customerRfqItemsTable.lineItem,
        description: customerRfqItemsTable.description,
        unitPrice: customerRfqItemsTable.unitPrice,
        itemMasterId: customerRfqItemsTable.itemMasterId,
      })
      .from(customerRfqItemsTable)
      .where(
        and(
          eq(customerRfqItemsTable.customerRfqId, id),
          eq(customerRfqItemsTable.isCancelled, false),
        ),
      );
    return currentDbItemsForPricing;
  };

  // Locate the stored row a submitted item corresponds to, by partNo then
  // lineItem (the submitted items carry no id). Used both to preserve prices and
  // to UPDATE in place rather than delete+recreate — the row ids are referenced
  // by customer-PO and supplier-offer links.
  //
  // `claimed` holds the row ids already matched in THIS save. A row may be
  // claimed once: a repeated line in the submission must consume a DISTINCT
  // stored row (or be inserted), never re-match the same row — re-matching it
  // would drop the duplicate from `toInsert` while the loop's else-branch
  // inserted it anyway, which is how items multiplied on every save.
  const findDbItem = (
    rows: typeof currentDbItemsForPricing,
    it: { partNo?: string; lineItem?: string; description?: string },
    claimed?: Set<number>,
  ) => findItemByKey(rows ?? [], it, claimed);

  if (status === "sent" && validItems !== undefined) {
    const unpriced = validItems.filter(
      (it) => it.unitPrice == null || it.unitPrice === "" || Number(it.unitPrice) <= 0,
    );
    // Partial pricing is allowed: the customer prices only the items they are
    // ready to quote, and the rest stay unpriced (they can be priced later and
    // the request status shows the «مُسعَّر X%» share). Only a fully unpriced
    // submission is rejected — there would be nothing to finalize.
    if (unpriced.length === validItems.length) {
      res.status(400).json({ error: "أدخل سعر بند واحد على الأقل قبل تثبيت الطلب" });
      return;
    }
    if (unpriced.length > 0) {
      // The audit log is readable by every employee, so it records which items
      // were left unpriced — never any price or supplier cost.
      await db.insert(auditLogTable).values({
        action: "customer_rfq.partial_finalize",
        entityType: "customer_rfq",
        entityId: id,
        employeeId: req.session.employeeId,
        description: `Finalized customer RFQ with unpriced items: ${unpriced
          .map((it) => it.partNo || it.lineItem || it.description)
          .join(" | ")}`,
        ipAddress: req.ip,
        userAgent: req.get("user-agent"),
      });
    }

    // Margin check: each customer price (excl tax) should be ≥ 1.06 × the
    // approved supplier price (excl tax) for the matching item. The approved
    // cost is resolved via the customer_rfq_item_id link on rfq_items, with a
    // partNo/lineItem fallback for legacy supplier RFQs. Finalizing is a
    // manager action only (denyNonPricingRole above) and the manager is trusted
    // with the cost: an item with no approved supplier price, or priced below
    // the margin floor, still finalizes — the deviation is audit-logged.
    const currentDbItems = await loadCurrentDbItemsForPricing();
    const costs = await resolveApprovedCosts(currentDbItems, existing.customerRfqNo);

    // Map a req.body item to its current DB item id (partNo first, then lineItem).
    const findDbId = (it: { partNo?: string; lineItem?: string }): number | null =>
      findDbItem(currentDbItems, it)?.id ?? null;

    const violations: string[] = [];
    for (const it of validItems) {
      // Unpriced items are intentionally left out of the quote — nothing to
      // check against the margin floor (and the supplier cost must not be
      // probed for them either).
      if (it.unitPrice == null || it.unitPrice === "" || Number(it.unitPrice) <= 0) continue;
      const dbId = findDbId(it);
      const cost = dbId != null ? (costs.get(dbId) ?? null) : null;
      // Both notes deliberately omit the numbers: the audit log is readable by
      // every employee, and the supplier cost must never surface there.
      if (cost == null) {
        violations.push(`بند بلا سعر مورد معتمد (${it.partNo || it.lineItem})`);
      } else if (Number(it.unitPrice) < cost * MARGIN_FACTOR) {
        violations.push(`سعر أقل من الحد الأدنى للهامش (${it.partNo || it.lineItem})`);
      }
    }

    if (violations.length > 0) {
      await db.insert(auditLogTable).values({
        action: "customer_rfq.margin_deviation",
        entityType: "customer_rfq",
        entityId: id,
        employeeId: req.session.employeeId,
        description: `Finalized customer RFQ with margin deviations: ${violations.join(" | ")}`,
        ipAddress: req.ip,
        userAgent: req.get("user-agent"),
      });
    }

    updates.status = "sent";
  } else if (status !== undefined) {
    updates.status = status;
  }

  if (Object.keys(updates).length > 0) {
    await db.update(customerRfqsTable).set(updates).where(eq(customerRfqsTable.id, id));
  }

  // An admin/manager on a sent RFQ follows the full-edit branch even for a
  // reprice (they skip the pricesOnly gate above). When the request items are
  // id-only (each carries id + at most unitPrice — no partNo/lineItem/qty),
  // the intent is reprice, not replace: update prices by id and skip the
  // delete+recreate below. Otherwise a full item replacement with an empty
  // list would delete every row (the 2263 items-vanished bug), so reject it.
  const itemsAreIdOnly =
    items !== undefined &&
    items.length > 0 &&
    items.every(
      (it) =>
        it.id != null &&
        it.partNo === undefined &&
        it.lineItem === undefined &&
        it.qty === undefined,
    );
  if (itemsAreIdOnly) {
    for (const it of items!) {
      if (it.unitPrice == null || it.unitPrice === "") continue; // untouched — keep the stored price
      await db
        .update(customerRfqItemsTable)
        .set({ unitPrice: String(it.unitPrice) })
        .where(eq(customerRfqItemsTable.id, it.id as number));
    }
  }
  if (items !== undefined && !itemsAreIdOnly && (!validItems || validItems.length === 0)) {
    res.status(400).json({ error: "لا يمكن حفظ الطلب بدون بنود" });
    return;
  }
  if (items !== undefined && !itemsAreIdOnly) {
    // Items are UPDATED in place where possible instead of deleted and
    // re-inserted: `customer_po_items.customer_rfq_item_id` and
    // `rfq_items.customer_rfq_item_id` reference these ids, so recreating them
    // would sever every existing customer-PO / supplier-offer link (the PO then
    // vanished from the items sheet view).
    const existingRows = await loadCurrentDbItemsForPricing();
    const keptIds = new Set<number>();
    const toInsert: Array<{
      customerRfqId: number;
      partNo: string | null;
      lineItem: string | null;
      description: string | null;
      uom: string | null;
      qty: string | null;
      unitPrice: string | null;
    }> = [];
    for (const it of validItems!) {
      const explicitPrice =
        privileged && it.unitPrice != null && it.unitPrice !== "" ? String(it.unitPrice) : null;
      const existing = findDbItem(existingRows, it, keptIds);
      const price = explicitPrice ?? existing?.unitPrice ?? null;
      const fields = {
        partNo: it.partNo?.trim() || null,
        lineItem: it.lineItem ? it.lineItem.replace(/\s+/g, "") : null,
        description: it.description?.trim() || null,
        uom: it.uom?.trim() || null,
        qty: it.qty != null && it.qty !== "" ? String(it.qty) : null,
        unitPrice: price,
      };
      if (existing && !keptIds.has(existing.id)) {
        keptIds.add(existing.id);
        await db
          .update(customerRfqItemsTable)
          .set(fields)
          .where(eq(customerRfqItemsTable.id, existing.id));
        // A description edit follows the same rule as a classification: the same
        // item is described the same way in every request, old ones included.
        // Best-effort — a propagation failure must never fail the save.
        if ((existing.description ?? null) !== (fields.description ?? null)) {
          await propagateDescriptionToIdentity(
            {
              id: existing.id,
              customerRfqId: id,
              lineItem: fields.lineItem ?? existing.lineItem,
              description: existing.description,
              itemMasterId: existing.itemMasterId,
            },
            fields.description,
            req.session.employeeId ?? null,
          ).catch(() => null);
        }
      } else {
        toInsert.push({ customerRfqId: id, ...fields });
      }
    }
    // Items the operator removed are SOFT-CANCELLED LAST (never deleted): the
    // assignment history, the PO link and the attribution must survive. The
    // RESTRICT FK would block a hard delete anyway.
    const removedIds = existingRows.map((d) => d.id).filter((rid) => !keptIds.has(rid));
    if (removedIds.length > 0) {
      await db
        .update(customerRfqItemsTable)
        .set({ isCancelled: true })
        .where(inArray(customerRfqItemsTable.id, removedIds));
    }
    // Assign ONLY the newly-added items. Existing rows keep their responsibility
    // and category, so editing a description or part number can never silently
    // move an item to a different employee (القرار 3 و4).
    let newItemIds: number[] = [];
    if (toInsert.length > 0) {
      const inserted = await db
        .insert(customerRfqItemsTable)
        .values(toInsert)
        .returning({ id: customerRfqItemsTable.id });
      newItemIds = inserted.map((r) => r.id);
    }
    if (newItemIds.length > 0) {
      // New lines get their code first, on their own, so the classification pass
      // cannot take that step down with it.
      await boundedBestEffort(
        ensureItemMasterForRfqSafe(id, { newItemIds }),
        ITEM_CODE_ATTACH_WAIT_MS,
      );
      await ensureCustomerAssignmentsSafe(id, { newItemIds });
    }
  }

  // Audit a privileged full edit of an already-sent (finalized) RFQ.
  if (existing.status !== "draft") {
    await db.insert(auditLogTable).values({
      action: "customer_rfq.sent_edit",
      entityType: "customer_rfq",
      entityId: id,
      employeeId: req.session.employeeId,
      description: `Edited sent customer RFQ (role: ${req.session.role ?? "unknown"}).`,
      ipAddress: req.ip,
      userAgent: req.get("user-agent"),
    });
  }

  const [updated] = await db.select().from(customerRfqsTable).where(eq(customerRfqsTable.id, id));
  // Recompute the derived status + per-item PO flag after the update so the UI
  // reflects the new pricing/PO state immediately.
  const { status: requestStatus, items: itemRows } = await computeRequestStatusForRfq(
    id,
    updated.customerRfqNo,
    updated.expiryDate,
  );
  const poItemIdSet = new Set(requestStatus.poItemIds);
  const codeById = await loadItemCodeStates(itemRows.map((i) => i.itemMasterId));
  res.json({
    ...serialize(updated, itemRows.length),
    requestStatus,
    items: itemRows.map((i) => ({
      id: i.id,
      customerRfqId: i.customerRfqId,
      itemCode: i.itemMasterId != null ? (codeById.get(i.itemMasterId)?.code ?? null) : null,
      itemCodeState: itemCodeStateOf(i.itemMasterId, codeById),
      partNo: i.partNo,
      lineItem: i.lineItem,
      description: i.description,
      uom: i.uom,
      qty: formatQty(i.qty),
      unitPrice: formatQty(i.unitPrice),
      total: computeTotal(i.qty, i.unitPrice),
      hasPo: poItemIdSet.has(i.id),
      createdAt: i.createdAt.toISOString(),
    })),
  });
});

/**
 * Downstream work that points at a customer RFQ — its FOOTPRINT. An RFQ may only
 * be hard-deleted when this is empty; otherwise the operator cancels its items.
 *
 * Verified against the live schema. Two distinct reasons a link belongs here:
 *
 * 1. The database itself refuses the delete (`RESTRICT` / `NO ACTION`) —
 *    `customer_po_items.customer_rfq_item_id` (RESTRICT),
 *    `customer_po_items.customer_rfq_id` (NO ACTION) and
 *    `customer_rfq_item_assignments.customer_rfq_item_id` (RESTRICT). Checking
 *    them here turns a raw `23503` into a message naming what is in the way.
 * 2. The database would SILENTLY SEVER the link (`SET NULL`) —
 *    `rfq.customer_rfq_id`, `sales_invoices.customer_rfq_id` and
 *    `rfq_items.customer_rfq_item_id`. Without the check the delete SUCCEEDS and
 *    quietly orphans a supplier RFQ or an invoice, which is the silent history
 *    loss this guard exists to prevent.
 *
 * `customer_rfq_item_assignments` is deliberately NOT treated as history: the row
 * is created automatically for every item (classification + responsibility), so
 * counting it blocked 745 requests — 524 of which had no customer order, no
 * supplier RFQ and no frozen achievement at all. That is the reported defect: the
 * operator cleared the assignment and still could not delete. Its own rows are
 * removed with the request instead (see the route).
 *
 * A CANCELLED item is not a frozen achievement either. The refusal tells the
 * operator to «cancel its items», but cancelling only sets `is_cancelled` — it
 * leaves `attribution_first_po_at` in place, so counting it kept the request
 * blocked AFTER the operator did exactly what the message asked. A cancelled item
 * is a working state, and the incentive KPI already excludes it for the same
 * reason. Only a LIVE frozen attribution protects the request.
 *
 * Live counts: 4,748 requests total; this footprint protects 1,067 (829 of them
 * refused by the database anyway, 238 linked only through the `SET NULL` FKs that
 * would otherwise have been severed in silence).
 *
 * `data_entry_sessions.customer_rfq_id` is `SET NULL` telemetry (how long the
 * entry took, by whom); the session row survives the delete, so it is not a
 * blocker.
 */
export async function loadRfqFootprint(id: number): Promise<string[]> {
  return (await loadRfqFootprintDetailed(id)).map((r) => r.reason);
}

/**
 * A footprint reason WITH the action that actually clears it.
 *
 * The refusal used to append ONE instruction — «ألغِ بنوده بدلًا من الحذف» — to
 * every reason. That is only true for the frozen achievement: cancelling an item
 * does not touch a customer PO, a supplier RFQ or an invoice, and the RESTRICT
 * constraint refuses the delete however many items are cancelled. The operator
 * read «cancel its items», cancelled them, and was refused again — the recorded
 * live report (`/customer-rfq/5647`).
 *
 * Each reason therefore carries its own remedy and the screen it lives on, so the
 * message names a step the operator can actually take.
 */
export interface RfqFootprintReason {
  /** The stored key, so a client can branch on it instead of parsing Arabic. */
  code: string;
  /** What is in the way. */
  reason: string;
  /** What to do about it, in the operator's words. */
  action: string;
  /** Where to do it, when it has a screen. */
  where?: string;
}

export async function loadRfqFootprintDetailed(id: number): Promise<RfqFootprintReason[]> {
  const result = await db.execute(sql`
    SELECT
      EXISTS (
        SELECT 1 FROM customer_po_items cpi
         WHERE cpi.customer_rfq_id = ${id}
            OR cpi.customer_rfq_item_id IN (
                 SELECT i.id FROM customer_rfq_items i WHERE i.customer_rfq_id = ${id}
               )
      ) AS customer_po,
      EXISTS (SELECT 1 FROM rfq r WHERE r.customer_rfq_id = ${id}) AS supplier_rfq,
      EXISTS (
        SELECT 1 FROM rfq_items ri
          JOIN customer_rfq_items i ON i.id = ri.customer_rfq_item_id
         WHERE i.customer_rfq_id = ${id}
      ) AS supplier_rfq_items,
      EXISTS (SELECT 1 FROM sales_invoices si WHERE si.customer_rfq_id = ${id}) AS sales_invoice,
      EXISTS (
        SELECT 1 FROM customer_rfq_items i
         WHERE i.customer_rfq_id = ${id}
           AND i.attribution_first_po_at IS NOT NULL
           AND i.is_cancelled = false
      ) AS attribution
  `);
  const row = (result as { rows?: Array<Record<string, unknown>> }).rows?.[0] ?? {};
  const reasons: Array<[string, RfqFootprintReason]> = [
    [
      "customer_po",
      {
        code: "customer_po",
        reason: "أمر شراء عميل مرتبط",
        action: "احذف أمر شراء العميل المرتبط أولًا",
        where: "أوامر شراء العملاء",
      },
    ],
    [
      "supplier_rfq",
      {
        code: "supplier_rfq",
        reason: "طلب تسعير مُرسل لموردين",
        action: "احذف طلب التسعير المُرسل للموردين أولًا",
        where: "طلبات التسعير",
      },
    ],
    [
      "supplier_rfq_items",
      {
        code: "supplier_rfq_items",
        reason: "بنود مرتبطة بطلب تسعير مورد",
        action: "أزِل ارتباط بنود الموردين بهذا الطلب أولًا",
      },
    ],
    [
      "sales_invoice",
      {
        code: "sales_invoice",
        reason: "فاتورة بيع مرتبطة",
        action: "ألغِ فاتورة البيع المرتبطة أولًا",
        where: "الحسابات ← فواتير البيع",
      },
    ],
    [
      "attribution",
      {
        code: "attribution",
        reason: "تاريخ إنجاز مُثبَّت لبند",
        // The ONLY reason an item action clears. Say so precisely: clearing the
        // assignment does NOT clear it — the frozen achievement is stamped at the
        // first customer PO and survives unassignment.
        action:
          "ألغِ البنود المنجزة (إلغاء الإسناد وحده لا يكفي — الإنجاز مُثبَّت عند أول أمر شراء)",
      },
    ],
  ];
  return reasons.filter(([key]) => row[key] === true).map(([, value]) => value);
}

// DELETE /customer-rfq/:id
router.delete("/customer-rfq/:id", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  // A request with real downstream work is protected; cancel its items instead.
  // The refusal names each blocker WITH its own remedy — a single «ألغِ بنوده»
  // does not clear a customer PO, a supplier RFQ or an invoice.
  const footprint = await loadRfqFootprintDetailed(id);
  if (footprint.length > 0) {
    res.status(409).json({
      error: `لا يمكن حذف الطلب لوجود ${footprint.map((f) => f.reason).join("، ")}`,
      footprint: footprint.map((f) => f.reason),
      blockers: footprint,
      actions: footprint.map((f) => (f.where ? `${f.action} (${f.where})` : f.action)),
    });
    return;
  }
  try {
    // The item ids are read FIRST so the bookkeeping delete is scoped to this
    // request. An RFQ with no footprint carries no achievement to protect, so
    // its own responsibility periods go with it — in ONE transaction, or a
    // partial delete would leave the request without its bookkeeping.
    const itemIds = (
      await db
        .select({ id: customerRfqItemsTable.id })
        .from(customerRfqItemsTable)
        .where(eq(customerRfqItemsTable.customerRfqId, id))
    ).map((r) => r.id);
    let deleted: unknown;
    await db.transaction(async (tx) => {
      if (itemIds.length > 0) {
        await tx
          .delete(customerRfqItemAssignmentsTable)
          .where(inArray(customerRfqItemAssignmentsTable.customerRfqItemId, itemIds));
      }
      [deleted] = await tx
        .delete(customerRfqsTable)
        .where(eq(customerRfqsTable.id, id))
        .returning();
    });
    if (!deleted) {
      res.status(404).json({ error: "Not found" });
      return;
    }
  } catch (err) {
    // Only a foreign-key refusal is a conflict (a constraint this route did not
    // foresee); anything else is a server fault and must not be reported as
    // "assignment history", which is how the original bug hid.
    if (isForeignKeyViolation(err)) {
      res.status(409).json({
        // A constraint this route did not foresee, so the specific remedy is
        // UNKNOWN. Do not claim «ألغِ بنوده» — cancelling items clears only the
        // frozen achievement, and asserting a step that may not work is exactly
        // how the operator was misdirected on /customer-rfq/5647.
        error:
          "لا يمكن حذف الطلب لوجود سجلات مرتبطة به لم يتمكّن النظام من تحديدها — راجع الطلبات المرتبطة (أوامر الشراء، طلبات الموردين، الفواتير) أولًا",
      });
      return;
    }
    req.log?.error({ err, customerRfqId: id }, "customer RFQ delete failed");
    res.status(500).json({ error: "تعذّر حذف الطلب — حاول مرة أخرى" });
    return;
  }
  res.status(204).end();
});

/** Document chain of one customer RFQ: supplier RFQs, customer POs, supplier POs. */
router.get("/customer-rfq/:id/chain", async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const [customerRfq] = await db
    .select({
      id: customerRfqsTable.id,
      customerRfqNo: customerRfqsTable.customerRfqNo,
      status: customerRfqsTable.status,
    })
    .from(customerRfqsTable)
    .where(eq(customerRfqsTable.id, id));
  if (!customerRfq) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const supplierRfqs = await db
    .select({ id: rfqTable.id, internalRfqNo: rfqTable.internalRfqNo, status: rfqTable.status })
    .from(rfqTable)
    .where(eq(rfqTable.customerRfqId, id));
  const customerPoIds = [
    ...new Set(
      (
        await db
          .select({ customerPoId: customerPoItemsTable.customerPoId })
          .from(customerPoItemsTable)
          .where(eq(customerPoItemsTable.customerRfqId, id))
      ).map((r) => r.customerPoId),
    ),
  ];
  const customerPos = customerPoIds.length
    ? await db
        .select({
          id: customerPosTable.id,
          customerPoNo: customerPosTable.customerPoNo,
          status: customerPosTable.status,
        })
        .from(customerPosTable)
        .where(
          inArray(
            customerPosTable.id,
            customerPoIds.filter((x): x is number => x != null),
          ),
        )
    : [];
  const supplierRfqIds = supplierRfqs.map((r) => r.id);
  const poIdsFromRfq = supplierRfqIds.length
    ? (
        await db
          .select({ id: purchaseOrdersTable.id })
          .from(purchaseOrdersTable)
          .where(inArray(purchaseOrdersTable.rfqId, supplierRfqIds))
      ).map((r) => r.id)
    : [];
  const poIdsFromCustomerPo = (
    await db
      .select({ poId: purchaseOrderItemsTable.poId })
      .from(purchaseOrderItemsTable)
      .innerJoin(
        customerPoItemsTable,
        eq(purchaseOrderItemsTable.customerPoItemId, customerPoItemsTable.id),
      )
      .where(eq(customerPoItemsTable.customerRfqId, id))
  ).map((r) => r.poId);
  const poIds = [...new Set([...poIdsFromRfq, ...poIdsFromCustomerPo])];
  const purchaseOrders = poIds.length
    ? await db
        .select({
          id: purchaseOrdersTable.id,
          internalPoNo: purchaseOrdersTable.internalPoNo,
          status: purchaseOrdersTable.status,
        })
        .from(purchaseOrdersTable)
        .where(inArray(purchaseOrdersTable.id, poIds))
    : [];
  res.json({ customerRfq, supplierRfqs, customerPos, purchaseOrders });
});

// ─── Customer quotation (عرض سعر) ─────────────────────────────────────────────
// Builds the quotation PDF for one customer RFQ, and sends it by WhatsApp,
// email, or both. The quotation number is the internal RFQ number.

/**
 * Item Codes for a set of item_master ids, in one read. Used wherever a line
 * list is rendered so the code always sits beside the untouched description.
 */
/**
 * The code AND the state behind it, per item master row. The state is what lets
 * a line say «يحتاج كود» instead of showing a dash that looks the same whether
 * nothing was tried or an approval is still pending.
 */
async function loadItemCodeStates(
  ids: Array<number | null | undefined>,
): Promise<Map<number, { code: string | null; status: string }>> {
  const wanted = [...new Set(ids.filter((v): v is number => v != null))];
  const out = new Map<number, { code: string | null; status: string }>();
  if (!wanted.length) return out;
  const rows = await db
    .select({ id: itemMasterTable.id, code: itemMasterTable.code, status: itemMasterTable.status })
    .from(itemMasterTable)
    .where(inArray(itemMasterTable.id, wanted));
  for (const r of rows) out.set(r.id, { code: r.code ?? null, status: r.status });
  return out;
}

/** 'coded' | 'pending' | 'missing' — the state the portal badge reads. */
function itemCodeStateOf(
  itemMasterId: number | null | undefined,
  states: Map<number, { code: string | null; status: string }>,
): "coded" | "pending" | "missing" {
  if (itemMasterId == null) return "missing";
  const s = states.get(itemMasterId);
  if (s?.code) return "coded";
  return "pending";
}

/** The stored translation of each item's description, keyed by item master id. */
async function loadItemTranslations(
  ids: Array<number | null | undefined>,
): Promise<Map<number, string>> {
  const wanted = [...new Set(ids.filter((v): v is number => v != null))];
  const out = new Map<number, string>();
  if (!wanted.length) return out;
  const rows = await db
    .select({ id: itemMasterTable.id, t: itemMasterTable.descriptionTranslation })
    .from(itemMasterTable)
    .where(inArray(itemMasterTable.id, wanted));
  for (const r of rows) if (r.t) out.set(r.id, r.t);
  return out;
}

async function loadQuotationData(id: number) {
  const [rfq] = await db.select().from(customerRfqsTable).where(eq(customerRfqsTable.id, id));
  if (!rfq) return null;
  const [customer] = rfq.customerId
    ? await db.select().from(customersTable).where(eq(customersTable.id, rfq.customerId))
    : [undefined];
  const rows = await db
    .select()
    .from(customerRfqItemsTable)
    .where(
      and(
        eq(customerRfqItemsTable.customerRfqId, id),
        eq(customerRfqItemsTable.isCancelled, false),
      ),
    )
    .orderBy(customerRfqItemsTable.id);
  // The Item Code sits beside the description and never replaces it. One extra
  // read keyed by item_master id keeps this cheap and leaves the row shape the
  // rest of the route already relies on untouched.
  const codeById = await loadItemCodeStates(rows.map((r) => r.itemMasterId));
  const translationById = await loadItemTranslations(rows.map((r) => r.itemMasterId));
  const items = rows.map((r) => ({
    ...r,
    itemCode: r.itemMasterId != null ? (codeById.get(r.itemMasterId)?.code ?? null) : null,
    itemCodeState: itemCodeStateOf(r.itemMasterId, codeById),
    descriptionTranslation:
      r.itemMasterId != null ? (translationById.get(r.itemMasterId) ?? null) : null,
  }));
  return { rfq, customer, items };
}

const DEFAULT_QUOTATION_TERMS = [
  "الأسعار المذكورة بالجنيه المصري.",
  "الأسعار سارية حتى تاريخ انتهاء الطلب المذكور أعلاه.",
  "يرجى ذكر رقم المرجع عند الرد على هذا العرض.",
];

/**
 * Terms the operator edited on the print page, passed to the PDF download so the
 * on-screen preview and the downloaded file agree. Each term is one URL-encoded
 * `terms` query value (repeated for multiple lines).
 */
function parseTermsParam(value: unknown): string[] | null {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  const terms = raw
    .filter((t): t is string => typeof t === "string")
    .map((t) => t.trim())
    .filter(Boolean);
  return terms.length ? terms : null;
}

/** Formats a YYYY-MM-DD date as DD/MM/YYYY (same as the PDF). */
function formatQuotationDate(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split("-");
  return y && m && d ? `${d}/${m}/${y}` : iso;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// GET /customer-rfq/:id/quotation.pdf?prices=0|1 — download the quotation PDF
router.get("/customer-rfq/:id/quotation.pdf", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  const data = Number.isInteger(id) ? await loadQuotationData(id) : null;
  if (!data) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const showPrices = req.query.prices !== "0";
  const terms = parseTermsParam(req.query.terms) ?? DEFAULT_QUOTATION_TERMS;
  // The offer is valid for the period written in the terms, counted from today
  // (the day it is issued) — one week when the terms state none.
  const validityDate = computeValidityDate(new Date(), terms);
  const pdf = await generateQuotationPdf({
    quotationNo: data.rfq.internalNo,
    customerRfqNo: data.rfq.customerRfqNo,
    entryDate: data.rfq.entryDate,
    expiryDate: validityDate,
    customerName: data.rfq.customerName,
    customerAddress: data.customer?.address,
    customerPhone: data.customer?.phone,
    contactPerson: data.customer?.contactPerson ?? data.rfq.buyerName,
    showPrices,
    items: data.items,
    terms,
  });
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="Quotation-${data.rfq.internalNo}.pdf"`);
  res.send(pdf);
});

// POST /customer-rfq/:id/quotation/send
// body: { channels: ["whatsapp"|"email"], phone?, email?, contactPerson?, showPrices?, terms? }
router.post("/customer-rfq/:id/quotation/send", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  const data = Number.isInteger(id) ? await loadQuotationData(id) : null;
  if (!data) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  const body = (req.body ?? {}) as {
    channels?: unknown;
    phone?: unknown;
    email?: unknown;
    contactPerson?: unknown;
    showPrices?: unknown;
    terms?: unknown;
  };
  const channels = Array.isArray(body.channels)
    ? body.channels.filter((c): c is "whatsapp" | "email" => c === "whatsapp" || c === "email")
    : [];
  if (channels.length === 0) {
    res.status(400).json({ error: "اختر واتساب أو إيميل أو الاثنين" });
    return;
  }
  const phone = typeof body.phone === "string" ? body.phone.trim() : "";
  const email = typeof body.email === "string" ? body.email.trim() : "";
  const contactPerson =
    typeof body.contactPerson === "string" && body.contactPerson.trim()
      ? body.contactPerson.trim()
      : (data.customer?.contactPerson ?? data.rfq.buyerName ?? null);
  if (channels.includes("whatsapp") && phone.replace(/\D/g, "").length < 8) {
    res.status(400).json({ error: "رقم الواتساب غير صحيح" });
    return;
  }
  if (channels.includes("email") && !EMAIL_RE.test(email)) {
    res.status(400).json({ error: "البريد الإلكتروني غير صحيح" });
    return;
  }
  const showPrices = body.showPrices !== false;
  const terms = Array.isArray(body.terms)
    ? body.terms.filter((t): t is string => typeof t === "string")
    : DEFAULT_QUOTATION_TERMS;

  // Validity: the period written in the terms, counted from the day the offer is
  // sent; one week when the terms state none.
  const validityDate = computeValidityDate(new Date(), terms);
  const validityDisplay = formatQuotationDate(validityDate);

  const toName = contactPerson || data.rfq.customerName;
  const pdf = await generateQuotationPdf({
    quotationNo: data.rfq.internalNo,
    customerRfqNo: data.rfq.customerRfqNo,
    entryDate: data.rfq.entryDate,
    expiryDate: validityDate,
    customerName: data.rfq.customerName,
    customerAddress: data.customer?.address,
    customerPhone: data.customer?.phone,
    contactPerson,
    showPrices,
    items: data.items,
    terms,
  });

  const results: Record<string, { sent: boolean; error: string | null }> = {};
  if (channels.includes("whatsapp")) {
    try {
      if (!isWhatsAppConfigured) throw new Error("WhatsApp not configured");
      await sendQuotationWhatsApp({
        phone,
        toName,
        quotationNo: data.rfq.internalNo,
        validityDate: validityDisplay,
        pdfBuffer: pdf,
      });
      results.whatsapp = { sent: true, error: null };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      req.log.error({ err, customerRfqId: id }, "Quotation WhatsApp failed");
      results.whatsapp = { sent: false, error: msg };
    }
  }
  if (channels.includes("email")) {
    try {
      await sendQuotationEmail({
        to: email,
        toName,
        quotationNo: data.rfq.internalNo,
        contactName: contactPerson,
        contactPhone: null,
        pdfBuffer: pdf,
      });
      results.email = { sent: true, error: null };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      req.log.error({ err, customerRfqId: id }, "Quotation email failed");
      results.email = { sent: false, error: msg };
    }
  }

  req.log.info({ customerRfqId: id, results }, "Quotation dispatch finished");
  res.json({ results });
});

export default router;
