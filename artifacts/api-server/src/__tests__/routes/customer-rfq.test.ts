import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

// ── Mock auth ───────────────────────────────────────────────────────────────
vi.mock("../../middlewares/auth", () => ({
  requireAuth: (_req: any, _res: any, next: any) => next(),
  // Mirrors the real guard: allow only the listed roles. Tests flip
  // `sessionState.role` to exercise the manager-only category editor.
  requireRole:
    (...roles: string[]) =>
    (req: any, res: any, next: any) => {
      const role = req.session?.role;
      if (role && roles.includes(role)) return next();
      res.status(403).json({ error: "Forbidden" });
    },
}));

// ── Chainable + thenable DB mock ─────────────────────────────────────────────
function thenable<T>(value: T, extra: Record<string, any> = {}): any {
  const obj: any = { then: (resolve: any) => Promise.resolve(value).then(resolve) };
  for (const [k, v] of Object.entries(extra)) obj[k] = v;
  return obj;
}

// Tables referenced by .from() / eq() / .references() — truthy markers are enough.
const customerRfqsTbl = {
  _: "customerRfqs",
  customerRfqNo: "customerRfqNo",
  customerRfqNumber: "customerRfqNo",
  createdAt: "createdAt",
  id: "id",
  expiryDate: "expiryDate",
};
const rfqTable = { _: "supplierRfqs", customerRfqNo: "customerRfqNo", id: "id" };
const itemsTable = {
  _: "customerRfqItems",
  customerRfqId: "customerRfqId",
  isCancelled: "isCancelled",
};
const customersTable = { _: "customers", id: "id", name: "name" };
const employeesTbl = { _: "employees", id: "id", name: "name" };
const auditTable = { _: "audit" };
const rfqItemsTbl = {
  _: "rfqItems",
  customerRfqItemId: "customerRfqItemId",
  partNo: "partNo",
  lineItem: "lineItem",
};
const offerItemsTbl = { _: "offerItems", isApproved: "isApproved" };
const customerPoItemsTbl = {
  _: "customerPoItems",
  customerRfqItemId: "customerRfqItemId",
  customerPoId: "customerPoId",
};
const customerPosTbl = { _: "customerPos", customerPoNo: "customerPoNo", id: "id" };
const tables = {
  customerRfqsTable: customerRfqsTbl,
  rfqTable, // supplier rfqs (used by the legacy fallback scope join)
  customerRfqItemsTable: itemsTable,
  // The sheet view joins this for the Item Code column.
  itemMasterTable: { _: "itemMaster", id: "id", code: "code" },
  customersTable,
  employeesTable: employeesTbl,
  auditLogTable: auditTable,
  rfqItemsTable: rfqItemsTbl,
  offerItemsTable: offerItemsTbl,
  customerPoItemsTable: customerPoItemsTbl,
  customerPosTable: customerPosTbl,
  customerPoItemDeliveriesTable: {
    _: "cpoDeliveries",
    customerPoItemId: "customerPoItemId",
    deliveryStatus: "deliveryStatus",
    rejectionReason: "rejectionReason",
    createdAt: "createdAt",
  },
  purchaseOrderItemsTable: {
    _: "poItems",
    id: "id",
    poId: "poId",
    supplierId: "supplierId",
    customerPoItemId: "customerPoItemId",
    finalActualCost: "finalActualCost",
    referencePrice: "referencePrice",
    taxIncluded: "taxIncluded",
  },
  // The sheet's «سعر الشراء» column names the supplier on the purchase order.
  suppliersTable: { _: "suppliers", id: "id", name: "name" },
  // The supplier purchase-order header the price is read from (PO number + date).
  purchaseOrdersTable: {
    _: "purchaseOrders",
    id: "id",
    sheetPoNo: "sheetPoNo",
    internalPoNo: "internalPoNo",
    createdAt: "createdAt",
  },
  // VAT settings: the sheet normalizes a tax-inclusive supplier price with the
  // rate the system already uses (`tax_settings`, statutory 14%).
  taxSettingsTable: { _: "taxSettings", id: "id", vatRate: "vatRate" },
  // Hand-entered purchase prices (the sheet reads the whole, small table).
  purchasePriceOverridesTable: {
    _: "purchasePriceOverrides",
    id: "id",
    customerRfqItemId: "customerRfqItemId",
    customerPoItemId: "customerPoItemId",
    price: "price",
    enteredBy: "enteredBy",
    enteredByName: "enteredByName",
    enteredAt: "enteredAt",
  },
  customerRfqItemAssignmentsTable: {
    _: "crfqItemAssignments",
    customerRfqItemId: "customerRfqItemId",
    categoryId: "categoryId",
    employeeId: "employeeId",
    reviewStatus: "reviewStatus",
    validTo: "validTo",
  },
  customerRfqItemCategoriesTable: {
    _: "crfqItemCats",
    customerRfqItemId: "customerRfqItemId",
    categoryId: "categoryId",
    employeeId: "employeeId",
    addedBy: "addedBy",
  },
  employeeCategoriesTable: {
    _: "empCats",
    categoryId: "categoryId",
    employeeId: "employeeId",
    isPrimary: "isPrimary",
  },
  itemCategoriesTable: {
    _: "itemCats",
    id: "id",
    name: "name",
    isActive: "isActive",
    kind: "kind",
    parentId: "parentId",
    code: "code",
  },
  supplierCategoriesTable: {
    _: "supplierCats",
    id: "id",
    name: "name",
  },
  itemClassificationIdentityTable: {
    _: "itemClassificationIdentity",
    identityKey: "identityKey",
    categoryId: "categoryId",
    source: "source",
    subcategoryIds: "subcategoryIds",
    brandId: "brandId",
    confidence: "confidence",
    timesSeen: "timesSeen",
  },
};

// Per-test state.
let listRows: any[];
let countRows: any[];
let countRow: { cnt: number };
// Row returned by generateInternalNo's MAX lookup: { maxNo: string | null }.
let maxNoRow: { maxNo: string | null };
// What the permanent counter (document_number_sequences) answers next.
let counterValue: number;
// Rows returned by the customer-RFQ-number uniqueness probe (assertRfqNoIsUnique):
// each is { id: number } and a non-empty result marks the number as taken.
let existingIdRows: any[];
let insertedRfq: any;
let detailRow: any | null;
let detailItems: any[];
// Opt-in: make the items mock behave as a STORE (inserts join detailItems) so a
// test can observe growth across repeated saves. Off by default so every other
// test keeps its fixture-only behaviour.
let statefulItems = false;
// Approved supplier offer_items returned by resolveApprovedCosts (margin check).
// Each row: { customerRfqItemId, price, taxIncluded }.
let approvedRows: any[];
// Customer PO items returned by the request-status PO/delivery lookup. Each row
// matches the shape selected in routes.ts: { customerRfqItemId, qty,
// totalDeliveredQty, deliveryStatus }.
let poItemRows: any[];
// Supplier PO lines selected by the purchase-price write guard.
let supplierPurchasePriceRows: any[];
// Supplier PO lines backing the sheet's «سعر الشراء» column: the price comes
// from the PO issued to the supplier, so these are what a row reads — not the
// customer PO's own unit price. Each row: { poItemId, lineId, referencePrice,
// finalActualCost, poNo, internalPoNo, poCreatedAt, supplierName, poStatus,
// lineStatus }. Empty ⇒ derived from `sheetRows` (see the mock).
let supplierPoRows: any[];
let manualPurchasePriceRows: any[];
// DELETE pre-check: customer_po_items joined to the RFQ's items. Empty ⇒ the
// RFQ may be deleted; non-empty ⇒ 409 (its items are linked to a customer PO).
let linkedPoItemRows: any[];
// DELETE footprint probe (`db.execute` on the single EXISTS query). One row of
// boolean flags — the downstream work that protects an RFQ from deletion.
let footprintRow: Record<string, boolean>;
// DELETE bookkeeping cleanup: customer_rfq_items ids whose responsibility
// periods were removed alongside the request.
const deletedAssignmentItemIds: number[] = [];
// Failure injected into the delete transaction, so the route's error handling
// (FK ⇒ 409, anything else ⇒ 500) can be asserted. Reset per test — a
// `mockImplementationOnce` would leak into whichever test calls the mock next.
let transactionError: unknown = null;
// Sheet-view flat rows returned by GET /customer-rfq/sheet-view.
let sheetRows: any[];
// RFQ headers for the sheet view's "requests with no items" rows. Left null by
// default so the mock derives them from the current `sheetRows` (tests assign
// sheetRows after beforeEach); set it to an array to assert explicitly.
let sheetRfqHeaders: any[] | null = null;
// Sheet-view rejected-delivery rows (for the flag column) returned by the
// batched lookup on customer_po_item_deliveries.
let sheetRejectedDeliveries: any[];
// Employee row returned for the POST "who entered it" lookup: { name }.
let employeeRow: any;
// Explicit permission map returned by the employees lookup used by the pricing
// gate. null ⇒ the gate falls back to the role default.
let employeePermissions: Record<string, boolean> | null;
// Mutable session so individual tests can flip role=admin for override tests.
const sessionState: { employeeId: number; role?: string } = { employeeId: 1 };

// Tracks the exact values written to customer_rfq_items so we can assert the
// lineItem space-stripping behaviour.
const insertedItems: any[] = [];
// Ids updated in place on customer_rfq_items (the save preserves ids so the
// customer-PO / supplier-offer links survive) and ids deleted outright.
const updatedItemIds: number[] = [];
const deletedItemIds: number[] = [];
const cancelledItemIds: number[] = [];
// Audit-log rows written during a test (e.g. the margin-deviation entry).
const auditInserts: any[] = [];
// Category-management endpoints (GET/PUT /customer-rfq/items/:id/categories).
// The item's own row (id + primary categoryId) returned by the by-id lookup.
let catItemRow: {
  id: number;
  categoryId: number | null;
  description?: string | null;
  partNo?: string | null;
  lineItem?: string | null;
} | null = null;
// Extra categories attached to the item (junction rows).
let extraCatRows: Array<{ categoryId: number; employeeId: number | null }> = [];
// item_categories rows returned for name resolution.
let itemCategoryRows: Array<{ id: number; name: string; kind?: string; parentId?: number | null }> =
  [];
// employee_categories rows (category → owner) for coverage resolution.
let ownerRows: Array<{ categoryId: number; employeeId: number; isPrimary: boolean }> = [];
// Junction rows written by the PUT (replaced set).
const junctionInserts: any[] = [];
// Classification-memory rows written by the PUT (the manager's decision).
const memoryInserts: any[] = [];
// tax_settings rows: empty ⇒ the statutory 14% VAT default.
let taxSettingsRows: any[] = [];
// Rows returned by GET /customer-rfq/item-categories (the «تصنيفات البنود» tab).
let itemCategoryListRows: any[] = [];
// Rows returned by GET /customer-rfq/unowned-categories (categories with no owner).
let unownedCategoryRows: any[] = [];

// Review queue state. `reviewCatalogueRows` is the FULL item catalogue
// ({id,name} — the review queue loads it to resolve trade-category membership);
// `supplierCategoryRows` is the live trade list `/suppliers` shows.
let reviewCatalogueRows: Array<{ id: number; name: string }> = [];
let supplierCategoryRows: Array<{ name: string }> = [];
// The WHERE the review queue built for its item scan, so a guard can prove the
// actionable filter is applied in SQL (not only in JS after a LIMIT).
let reviewWhereCond: any = null;

// «الطلبات المفتوحة»: the header rows the bounded query returns (the route
// chains .where(...).orderBy(...) — see the mock's customerRfqs branch) and the
// open assignment periods for their items.
let openRequestRows: any[] = [];
let openAssignmentRows: any[] = [];
let openSupplierRows: any[] = [];
// Requests closing BEFORE the shown window — disclosed, never hidden.
let openOlderNotShown = 0;
// The WHERE the open-requests query built, so a guard can prove the close-date
// window is applied in SQL rather than by loading every request.
let openRequestWhereCond: any = null;
// WHERE built by the LIST route (search/status filter) — recorded so a guard can
// prove the filter is applied in SQL rather than in JS.
let listWhereCond: any = null;
// The offset the list route applied to the built query, so a test can prove
// paging is real (a mock serving rows directly cannot see it).
let listOffset: number | null = null;

// Build an object that is BOTH thenable (awaitable directly) and exposes chain
// methods. Each chain method returns a thenable of `value`.
function chainable(value: any, methods: Record<string, any> = {}): any {
  const obj: any = { then: (resolve: any) => Promise.resolve(value).then(resolve) };
  for (const [k, fn] of Object.entries(methods)) obj[k] = fn;
  // The list routes chain .limit(...).offset(...); every chainable supports it so
  // a branch that only models .limit() still resolves the paged query.
  if (!obj.offset) obj.offset = vi.fn(() => chainable(value, methods));
  return obj;
}

const dbMock: any = {
  // select() builds a chain whose .from(table) decides which data to return.
  select: vi.fn((arg?: any) => ({
    from: vi.fn((table: any) => {
      // generateInternalNo: select({maxNo: sql`max(...)`}).from(rfqTable).where() — awaited directly.
      if (table === customerRfqsTbl && arg && typeof arg === "object" && "maxNo" in arg) {
        return chainable([maxNoRow], {
          where: vi.fn(() => chainable([maxNoRow])),
        });
      }
      // uniqueness probe: select({id}).from(rfqTable)..where(and(...)).limit(1) — awaited directly.
      if (
        table === customerRfqsTbl &&
        arg &&
        typeof arg === "object" &&
        "id" in arg &&
        !("rfq" in arg)
      ) {
        return chainable(existingIdRows, {
          where: vi.fn(() =>
            chainable(existingIdRows, { limit: vi.fn(() => chainable(existingIdRows)) }),
          ),
          limit: vi.fn(() => chainable(existingIdRows)),
        });
      }
      // generateInternalNo: select({cnt: count()}).from(rfqTable).) — awaited directly.

      if (table === customerRfqsTbl && arg && typeof arg === "object" && "cnt" in arg) {
        return chainable([countRow]);
      }
      // sheet-view: select({customerRfqId,...}).from(customerRfqs) with no join —
      // every RFQ header, used to surface requests that have no item rows.
      // Derived from the current sheetRows unless a test set it explicitly.
      if (
        table === customerRfqsTbl &&
        arg &&
        typeof arg === "object" &&
        "customerRfqId" in arg &&
        !("rfq" in arg)
      ) {
        const headers =
          sheetRfqHeaders ??
          Array.from(
            new Map(
              sheetRows
                .filter((r: any) => r.customerRfqId != null && r.rfqItemId != null)
                .map((r: any) => [
                  r.customerRfqId,
                  {
                    customerRfqId: r.customerRfqId,
                    customerRfqNo: r.customerRfqNo ?? null,
                    customerName: r.customerName ?? null,
                    entryDate: r.entryDate ?? null,
                    expiryDate: r.expiryDate ?? null,
                    buyerName: r.buyerName ?? null,
                  },
                ]),
            ).values(),
          );
        return chainable(headers);
      }
      // rfq list/detail (select {rfq: ...} or bare select)
      if (table === customerRfqsTbl) {
        // «الطلبات المفتوحة» window disclosure: select({olderCnt: count(*)})
        // .from(customerRfqs).where(lt(expiryDate, from)) — the requests that
        // close BEFORE the shown window. No orderBy, so without this branch it
        // would fall through to the bare detail row and report 0.
        if (arg && typeof arg === "object" && "olderCnt" in arg) {
          return chainable([{ olderCnt: openOlderNotShown }], {
            where: vi.fn(() => chainable([{ olderCnt: openOlderNotShown }])),
          });
        }
        // Bare select() (no arg) returns bare rows — used by PATCH to read the
        // existing + updated row directly. select({rfq:...}) wraps in {rfq:...}.
        const bare = arg === undefined;
        const wrapped = bare
          ? detailRow
            ? [detailRow]
            : []
          : detailRow
            ? [{ rfq: detailRow }]
            : [];
        return chainable(wrapped, {
          // The LIST route chains .where(...).orderBy(...).limit(...) so it can
          // filter and cap in SQL; the open-requests route chains
          // .where(...).orderBy() and resolves there. Record the WHERE per
          // caller so a guard can prove the filter is applied server-side.
          orderBy: vi.fn(() => chainable(listRows)),
          where: vi.fn((cond: any) => {
            const afterWhere = {
              // Three callers chain .where() on this table:
              //   .where().limit()            → DETAIL (one row)
              //   .where().orderBy().limit()  → LIST   (filter + cap in SQL)
              //   .where().orderBy() awaited  → OPEN-REQUESTS
              orderBy: vi.fn(() =>
                chainable(openRequestRows, {
                  limit: vi.fn(() => {
                    listWhereCond = cond;
                    return chainable(listRows, {
                      offset: vi.fn((n: number) => {
                        listOffset = n;
                        return chainable(listRows);
                      }),
                    });
                  }),
                  then: (resolve: any) => {
                    openRequestWhereCond = cond;
                    return Promise.resolve(openRequestRows).then(resolve);
                  },
                }),
              ),
              limit: vi.fn(() => chainable(wrapped)),
              then: (resolve: any) => Promise.resolve(wrapped).then(resolve),
            };
            return afterWhere as any;
          }),
          limit: vi.fn(() => chainable(wrapped)),
        });
      }
      // item-count aggregate for list: select({customerRfqId, cnt}).from(items).where().groupBy()
      if (table === itemsTable && arg && typeof arg === "object" && "cnt" in arg) {
        return chainable(countRows, {
          where: vi.fn(() => chainable(countRows, { groupBy: vi.fn(() => chainable(countRows)) })),
          groupBy: vi.fn(() => chainable(countRows)),
        });
      }
      // items list for detail (bare select).from(items).where()
      if (table === itemsTable) {
        // The review queue's own item select — keyed on the field set that is
        // unique to it (`classifyReason` + `customerName` + `partNo`, and NOT
        // `isCancelled`). The mock can only see the select OBJECT, not the
        // WHERE, so the marker must be a key combination, not a filter.
        if (
          arg &&
          typeof arg === "object" &&
          "classifyReason" in arg &&
          "customerName" in arg &&
          "partNo" in arg &&
          !("isCancelled" in arg)
        ) {
          const list = itemCategoryListRows;
          return chainable(list, {
            leftJoin: vi.fn(() =>
              chainable(list, {
                where: vi.fn((cond: any) => {
                  // Recorded so a guard can assert the actionable filter is
                  // applied in SQL. A JS-only filter would let a LIMIT-bounded
                  // page of already-fine rows hide every real review case.
                  reviewWhereCond = cond;
                  return chainable(list, {
                    orderBy: vi.fn(() => chainable(list, { limit: vi.fn(() => chainable(list)) })),
                    limit: vi.fn(() => chainable(list)),
                  });
                }),
              }),
            ),
            where: vi.fn(() => chainable(list)),
          });
        }
        // «تصنيفات البنود» tab list: select({...isCancelled}).from(items)
        // .leftJoin(rfqs). Checked FIRST because the select also carries
        // categoryId, which would otherwise match the by-id branch below.
        if (arg && typeof arg === "object" && "isCancelled" in arg) {
          const list = itemCategoryListRows;
          return chainable(list, {
            leftJoin: vi.fn(() => chainable(list, { where: vi.fn(() => chainable(list)) })),
            where: vi.fn(() => chainable(list)),
          });
        }
        // Category-management by-id lookup: select({id, categoryId}).from(items)
        // .where(eq(id)).limit(1) — returns the per-test catItemRow. The
        // sheet-view select ALSO carries categoryId, so exclude it by its
        // rfqItemId marker.
        if (arg && typeof arg === "object" && "categoryId" in arg && !("rfqItemId" in arg)) {
          const rows = catItemRow ? [catItemRow] : [];
          return chainable(rows, {
            where: vi.fn(() => chainable(rows, { limit: vi.fn(() => chainable(rows)) })),
            limit: vi.fn(() => chainable(rows)),
          });
        }
        // sheet-view: select({...}).from(items).innerJoin(rfqs) — returns the
        // RFQ side of the per-test sheetRows (the PO side is served by the
        // customerPoItems branch below, so the route pairs them itself).
        if (arg && typeof arg === "object" && "rfqItemId" in arg) {
          const rfqViews = sheetRows
            .filter((r: any) => r.rfqItemId != null)
            .map((r: any) => ({
              rfqItemId: r.rfqItemId,
              lineItem: r.lineItem ?? null,
              partNo: r.partNo ?? null,
              description: r.description ?? null,
              uom: r.uom ?? null,
              rfqQty: r.rfqQty ?? null,
              rfqUnitPrice: r.rfqUnitPrice ?? null,
              customerRfqId: r.customerRfqId ?? null,
              customerRfqNo: r.customerRfqNo ?? null,
              customerName: r.customerName ?? null,
              entryDate: r.entryDate ?? null,
              expiryDate: r.expiryDate ?? null,
              buyerName: r.buyerName ?? null,
              rfqCreatedAt: new Date(0),
            }));
          return chainable(rfqViews, {
            // The sheet view LEFT JOINs the item master for the Item Code, so
            // the joined chain must still answer leftJoin.
            innerJoin: vi.fn(() =>
              chainable(rfqViews, { leftJoin: vi.fn(() => chainable(rfqViews)) }),
            ),
            leftJoin: vi.fn(() => chainable(rfqViews)),
          });
        }
        return chainable(detailItems, {
          where: vi.fn((cond: any) => {
            // Honour the `is_cancelled = false` predicate the route now applies,
            // otherwise the mock would serve cancelled rows and the guard could
            // not be asserted at all (a mock that ignores the WHERE cannot tell
            // a filtered query from an unfiltered one).
            const arr = Array.isArray(cond) ? cond : [cond];
            const activeOnly = arr.some(
              (c: any) => c && c.col === "isCancelled" && c.val === false,
            );
            const rows = activeOnly
              ? detailItems.filter((it) => it.isCancelled !== true)
              : detailItems;
            return chainable(rows, { orderBy: vi.fn(() => chainable(rows)) });
          }),
          orderBy: vi.fn(() => chainable(detailItems)),
        });
      }
      // Sheet-view PO side: select({...}).from(customerPoItems).innerJoin(
      // customerPos) — the per-test sheetRows' PO columns, keyed to their RFQ
      // item by customerRfqItemId (null ⇒ an RFQ-less line).
      if (table === customerPoItemsTbl && arg && typeof arg === "object" && "poNo" in arg) {
        const toPoView = (r: any) => ({
          poItemId: r.poItemId,
          customerRfqId: r.customerRfqId ?? null,
          // A row may explicitly declare a severed item link (null) while
          // still carrying the RFQ item + partNo it belongs to.
          customerRfqItemId: "poLinkRfqItemId" in r ? r.poLinkRfqItemId : (r.rfqItemId ?? null),
          lineItem: r.lineItem ?? null,
          partNo: r.partNo ?? null,
          description: r.description ?? null,
          uom: r.uom ?? null,
          poQty: r.poQty ?? null,
          poUnitPrice: r.poUnitPrice ?? null,
          deliveryStatus: r.deliveryStatus ?? null,
          highlightColor: r.highlightColor ?? null,
          highlightNote: r.highlightNote ?? null,
          poNo: r.poNo ?? null,
          poDate: r.poDate ?? null,
        });
        const allPoViews = sheetRows.filter((r: any) => r.poItemId != null).map(toPoView);
        // Model the SQL join faithfully. A row detached from its PO
        // (`poDetached: true` ⇒ customer_po_id IS NULL) is DROPPED by an
        // innerJoin but survives a leftJoin — which is precisely the
        // regression that hid removed items from the sheet.
        const joinedPoViews = sheetRows
          .filter((r: any) => r.poItemId != null && !r.poDetached)
          .map(toPoView);
        return chainable(allPoViews, {
          innerJoin: vi.fn(() => chainable(joinedPoViews)),
          leftJoin: vi.fn(() => chainable(allPoViews)),
        });
      }
      // «الطلبات المفتوحة»: the supplier line status for the request's PO items,
      // used to mark a request failed when a receipt was rejected. Keyed on
      // `acceptedQty`, which only this lookup selects.
      if (
        table === (tables as any).purchaseOrderItemsTable &&
        arg &&
        typeof arg === "object" &&
        "acceptedQty" in arg
      ) {
        return chainable(openSupplierRows, { where: vi.fn(() => chainable(openSupplierRows)) });
      }
      // Purchase-price write guard: select({referencePrice,...}).from(poItems)
      // .innerJoin(purchaseOrders).where(...) — return the live supplier PO price.
      if (
        table === (tables as any).purchaseOrderItemsTable &&
        arg &&
        typeof arg === "object" &&
        "referencePrice" in arg &&
        !("finalActualCost" in arg)
      ) {
        return chainable(supplierPurchasePriceRows, {
          innerJoin: vi.fn(() =>
            chainable(supplierPurchasePriceRows, {
              where: vi.fn(() => chainable(supplierPurchasePriceRows)),
            }),
          ),
        });
      }
      if (table === (tables as any).purchasePriceOverridesTable) {
        const rows = manualPurchasePriceRows;
        return chainable(rows, {
          where: vi.fn(() => chainable(rows, { limit: vi.fn(() => chainable(rows)) })),
          limit: vi.fn(() => chainable(rows)),
        });
      }
      // Sheet-view supplier PO lines: select({...}).from(purchaseOrderItems)
      // .innerJoin(purchaseOrders).leftJoin(suppliers).where(). One query feeds
      // both the «التكلفة الفعلية» columns and the «سعر الشراء» column — the
      // latter reads `referencePrice`, the price of the PO issued to the
      // supplier. `supplierPoRows` sets them explicitly; otherwise one derived
      // row per sheet row carries that row's declared supplier cost.
      if (
        table === (tables as any).purchaseOrderItemsTable &&
        arg &&
        typeof arg === "object" &&
        "finalActualCost" in arg
      ) {
        const costRows = supplierPoRows.length
          ? supplierPoRows
          : sheetRows
              .filter((r: any) => r.poItemId != null)
              .map((r: any) => ({
                poItemId: r.poItemId,
                lineId: r.poItemId,
                finalActualCost: r.poFinalActualCost ?? null,
                referencePrice: r.poReferencePrice ?? null,
                poNo: r.supplierPoNo ?? null,
                internalPoNo: r.supplierPoNo ?? null,
                poCreatedAt: new Date("2025-01-20T00:00:00Z"),
                supplierName: null,
                poStatus: "sent",
                lineStatus: "pending",
              }));
        // The purchase-price column joins the supplier PO header and the
        // supplier row; both joins return the same cost rows.
        return chainable(costRows, {
          innerJoin: vi.fn(() =>
            chainable(costRows, {
              leftJoin: vi.fn(() =>
                chainable(costRows, { where: vi.fn(() => chainable(costRows)) }),
              ),
            }),
          ),
          where: vi.fn(() => chainable(costRows)),
        });
      }
      // resolveApprovedCosts: select({...}).from(offerItems).innerJoin(rfqItems).where(...)
      // returns the per-test approvedRows.
      if (table === offerItemsTbl) {
        // The legacy fallback now ALSO innerJoins the supplier rfqs table (for the
        // scoping condition) — chain a second .innerJoin before .where里.

        // Single-join (FK path) and double-join (fallback path) must both
        // resolve — so the first .innerJoin result exposes BOTH .innerJoin
        // AND .where.
        return chainable(approvedRows, {
          innerJoin: vi.fn(() =>
            chainable(approvedRows, {
              innerJoin: vi.fn(() =>
                chainable(approvedRows, {
                  where: vi.fn(() => chainable(approvedRows)),
                }),
              ),
              where: vi.fn(() => chainable(approvedRows)),
            }),
          ),
        });
      }
      // Request-status PO/delivery lookup: select({...}).from(customerPoItems)
      // .where(inArray + isNotNull) — returns the per-test poItemRows.
      if (table === customerPoItemsTbl) {
        // DELETE pre-check: select({id}).from(customerPoItems)
        // .innerJoin(customerRfqItems).where(eq(rfqId)).limit(1)
        const linked = () =>
          chainable(linkedPoItemRows, { limit: vi.fn(() => chainable(linkedPoItemRows)) });
        return chainable(poItemRows, {
          where: vi.fn(() => chainable(poItemRows, { limit: vi.fn(() => chainable(poItemRows)) })),
          innerJoin: vi.fn(() => chainable(linkedPoItemRows, { where: vi.fn(linked) })),
        });
      }
      // Sheet-view rejected-delivery batched lookup:
      // select({...}).from(customerPoItemDeliveries).where(and(inArray, eq)).orderBy()
      if (table === (tables as any).customerPoItemDeliveriesTable) {
        return chainable(sheetRejectedDeliveries, {
          where: vi.fn(() =>
            chainable(sheetRejectedDeliveries, {
              orderBy: vi.fn(() => chainable(sheetRejectedDeliveries)),
            }),
          ),
        });
      }
      // Employee name lookup: select({name}).from(employees).where().limit() —
      // returns the per-test employeeRow (so POST records who entered the RFQ).
      // The pricing gate instead selects {permissions} — serve the per-test map.
      if (table === employeesTbl) {
        // The access load selects {id, role, permissions, isActive}: the role now
        // comes from this row, never from the session, so it carries the role the
        // test set (admin when the test never set one, which is how these RFQ
        // editing cases authenticate).
        const accessRow = {
          id: sessionState.employeeId,
          role: sessionState.role ?? "admin",
          permissions: employeePermissions,
          isActive: true,
        };
        if (arg && typeof arg === "object" && "permissions" in arg) {
          const permRows = [accessRow];
          return chainable(permRows, {
            where: vi.fn(() => chainable(permRows, { limit: vi.fn(() => chainable(permRows)) })),
            limit: vi.fn(() => chainable(permRows)),
          });
        }
        const rows = employeeRow ? [{ ...accessRow, ...employeeRow }] : [accessRow];
        return chainable(rows, {
          where: vi.fn(() => chainable(rows, { limit: vi.fn(() => chainable(rows)) })),
          limit: vi.fn(() => chainable(rows)),
        });
      }
      // Category-management: junction rows (extra categories) for an item.
      if (table === (tables as any).customerRfqItemCategoriesTable) {
        return chainable(extraCatRows, {
          where: vi.fn(() => chainable(extraCatRows)),
        });
      }
      // Category-management: item_categories name resolution.
      if (table === (tables as any).itemCategoriesTable) {
        // The review queue first loads the ACTIVE catalogue as {id,name,isActive}
        // (no other query in this router selects `isActive`) to decide which
        // categories are trade categories.
        if (arg && typeof arg === "object" && "isActive" in arg) {
          return chainable(reviewCatalogueRows, {
            where: vi.fn(() => chainable(reviewCatalogueRows)),
          });
        }
        // The review queue then loads the classifier's category seed
        // ({id,name,code,kind,parentId}) — keyed on `code` + `parentId`.
        if (arg && typeof arg === "object" && "code" in arg && "parentId" in arg && "name" in arg) {
          return chainable(reviewCatalogueRows, {
            where: vi.fn(() => chainable(reviewCatalogueRows)),
          });
        }
        // The unowned-categories report selects {id,name,itemCount} and joins
        // employee_categories via a NOT EXISTS subquery + groupBy.
        if (arg && typeof arg === "object" && "itemCount" in arg) {
          return chainable(unownedCategoryRows, {
            leftJoin: vi.fn(() =>
              chainable(unownedCategoryRows, {
                where: vi.fn(() =>
                  chainable(unownedCategoryRows, {
                    groupBy: vi.fn(() =>
                      chainable(unownedCategoryRows, {
                        orderBy: vi.fn(() => chainable(unownedCategoryRows)),
                      }),
                    ),
                  }),
                ),
              }),
            ),
          });
        }
        return chainable(itemCategoryRows, {
          where: vi.fn(() => chainable(itemCategoryRows)),
          orderBy: vi.fn(() => chainable(itemCategoryRows)),
        });
      }
      // «الطلبات المفتوحة»: the open assignment period per item, joined to the
      // employee and the category. The route chains two leftJoins before the
      // where, so the mock must expose both — a missing method throws inside the
      // route and surfaces as a 500 that says nothing about the cause.
      if (table === (tables as any).customerRfqItemAssignmentsTable) {
        const withWhere = () =>
          chainable(openAssignmentRows, { where: vi.fn(() => chainable(openAssignmentRows)) });
        return chainable(openAssignmentRows, {
          where: vi.fn(() => chainable(openAssignmentRows)),
          leftJoin: vi.fn(() =>
            chainable(openAssignmentRows, {
              leftJoin: vi.fn(withWhere),
              where: vi.fn(() => chainable(openAssignmentRows)),
            }),
          ),
        });
      }
      // Category-management: employee_categories owner resolution.
      if (table === (tables as any).employeeCategoriesTable) {
        return chainable(ownerRows, {
          where: vi.fn(() => chainable(ownerRows)),
        });
      }
      // Review queue: the live supplier-category catalogue (the trade list).
      if (table === (tables as any).supplierCategoriesTable) {
        return chainable(supplierCategoryRows, {
          where: vi.fn(() => chainable(supplierCategoryRows)),
        });
      }
      // tax_settings: loadTaxSettings() reads the single row (`.limit(1)`).
      if (table === (tables as any).taxSettingsTable) {
        return chainable(taxSettingsRows, {
          limit: vi.fn(() => chainable(taxSettingsRows)),
          where: vi.fn(() => chainable(taxSettingsRows)),
        });
      }
      // customer name resolution (select {id}).from(customers).where().limit()
      // Also the generic fallback for tables this suite does not model (e.g. the
      // assignment tables touched by the fire-and-forget auto-assign): return an
      // empty, fully-chainable builder so no method is ever missing.
      return chainable([], {
        where: vi.fn(() =>
          chainable([], {
            limit: vi.fn(() => chainable([])),
            orderBy: vi.fn(() => chainable([])),
            groupBy: vi.fn(() => chainable([])),
          }),
        ),
        orderBy: vi.fn(() => chainable([])),
        groupBy: vi.fn(() => chainable([])),
        limit: vi.fn(() => chainable([])),
      });
    }),
  })),
  insert: vi.fn((table: any) => ({
    values: vi.fn((vals: any) => {
      if (table === itemsTable) {
        if (Array.isArray(vals)) insertedItems.push(...vals);
        else insertedItems.push(vals);
        // New rows are inserted with `.returning({id})` so the create/edit flow
        // can assign just the added items; older paths await the builder directly.
        const created = Array.isArray(vals)
          ? vals.map((v: any, i: number) => ({ id: 9000 + i, ...v }))
          : [{ id: 9000, ...vals }];
        // The mock is a STORE, not a fixture: inserted rows join detailItems so a
        // later select sees them. Without this a repeated save could not be told
        // apart from a single one — the duplication defect lives entirely in what
        // the SECOND save sees.
        if (statefulItems) {
          detailItems = [
            ...detailItems,
            ...created.map((c: any) => ({
              isCancelled: false,
              createdAt: new Date("2025-01-04"),
              ...c,
            })),
          ];
        }
        return chainable(undefined, { returning: vi.fn(() => chainable(created)) });
      }
      if (table === auditTable) {
        if (Array.isArray(vals)) auditInserts.push(...vals);
        else auditInserts.push(vals);
      }
      if (table === (tables as any).customerRfqItemCategoriesTable) {
        if (Array.isArray(vals)) junctionInserts.push(...vals);
        else junctionInserts.push(vals);
      }
      if (table === (tables as any).itemClassificationIdentityTable) {
        if (Array.isArray(vals)) memoryInserts.push(...vals);
        else memoryInserts.push(vals);
        return {
          onConflictDoUpdate: vi.fn(() => chainable(undefined)),
          onConflictDoNothing: vi.fn(() => chainable(undefined)),
        };
      }
      // rfq insert: reflect the values the route passed (e.g. numberAutoGenerated)
      // merged over the default row so tests can assert server-computed fields.
      return {
        returning: vi.fn(() => chainable([{ ...insertedRfq, ...vals }])),
      };
    }),
  })),
  update: vi.fn((table: any) => ({
    // Reflect updates onto detailRow so the post-update re-select sees the new
    // values (e.g. status → "sent", numberAutoGenerated → false). Item price
    // writes land on the matching detailItems row (matched by id) so the
    // response carries the new price.
    set: vi.fn((vals: any) => ({
      where: vi.fn((cond: any) => {
        if (vals && typeof vals === "object") {
          if (table === itemsTable) {
            const id = cond?.val;
            // inArray() builds { col, val: [ids] } — a bulk delete of removed items.
            const ids: number[] = Array.isArray(id) ? id : [id];
            updatedItemIds.push(...ids.filter((v: any) => typeof v === "number"));
            if (vals && (vals as any).isCancelled === true) {
              cancelledItemIds.push(...ids.filter((v: any) => typeof v === "number"));
            }
            detailItems = detailItems.map((it) => (ids.includes(it.id) ? { ...it, ...vals } : it));
          } else if (detailRow) {
            detailRow = { ...detailRow, ...vals };
          }
        }
        return chainable(undefined);
      }),
    })),
  })),
  delete: vi.fn((table: any) => ({
    where: vi.fn((cond: any) => {
      if (table === customerRfqsTbl)
        return { returning: vi.fn(() => chainable(detailRow ? [detailRow] : [])) };
      if (table === itemsTable) {
        const val = cond?.val;
        deletedItemIds.push(
          ...(Array.isArray(val) ? val : [val]).filter((v: any) => typeof v === "number"),
        );
      }
      if (table === (tables as any).customerRfqItemAssignmentsTable) {
        const val = cond?.val;
        deletedAssignmentItemIds.push(
          ...(Array.isArray(val) ? val : [val]).filter((v: any) => typeof v === "number"),
        );
      }
      return chainable(undefined);
    }),
  })),
  // The footprint probe is one raw EXISTS query, so it is keyed on `execute`
  // rather than a table. Defaults to "no footprint" (deletable).
  // Two raw queries share `execute`: the delete footprint probe (reads the
  // boolean columns) and the number counter (reads last_value). One row carries
  // both so neither caller sees an empty result.
  execute: vi.fn(async () => ({ rows: [{ ...footprintRow, last_value: counterValue++ }] })),
  // The category editor runs its replace inside a transaction; hand the same
  // mock handle to the callback so its tx.delete/tx.insert are exercised. The
  // delete route uses it too, and `transactionError` lets a test inject a
  // failure without the leak a `mockImplementationOnce` would cause.
  transaction: vi.fn(async (fn: any) => {
    if (transactionError) throw transactionError;
    return fn(dbMock);
  }),
};

vi.mock("@workspace/db", () => ({
  ...tables,
  db: dbMock,
}));
// The review queue appends classification conflicts. These suites model the
// catalogue rows, not the conflict aggregation, so it is stubbed to "no conflicts"
// here. The conflict path of the queue has no route test yet.
vi.mock("../../modules/rfq/customer-assignment", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../modules/rfq/customer-assignment")>()),
  listClassificationConflicts: vi.fn(async () => []),
}));
vi.mock("drizzle-orm", () => ({
  eq: vi.fn((col: any, val: any) => ({ col, val })),
  ilike: vi.fn((col: any, val: any) => ({ col, val })),
  count: vi.fn(() => "count"),
  inArray: vi.fn((col: any, val: any) => ({ col, val })),
  notInArray: vi.fn((col: any, val: any) => ({ col, val, op: "notInArray" })),
  desc: vi.fn((c: any) => c),
  asc: vi.fn((c: any) => c),
  and: vi.fn((...a: any[]) => a),
  isNull: vi.fn((c: any) => c),
  or: vi.fn((...a: any[]) => a),
  isNotNull: vi.fn((c: any) => c),
  ne: vi.fn((...a: any[]) => a),
  lte: vi.fn((col: any, val: any) => ({ __op: "lte", col, val })),
  gte: vi.fn((col: any, val: any) => ({ __op: "gte", col, val })),
  lt: vi.fn((col: any, val: any) => ({ __op: "lt", col, val })),
  sql: Object.assign(
    vi.fn((strings: any, ...values: any[]) => ({ __op: "sql", strings, values })),
    { raw: vi.fn() },
  ),
}));

let testApp: express.Express;

beforeAll(async () => {
  const { default: customerRfqRouter } = await import("../../modules/customer-rfq/index");
  testApp = express();
  testApp.use(express.json());
  testApp.use((req: any, _res: any, next: any) => {
    req.log = { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} };
    req.session = sessionState;
    next();
  });
  testApp.use("/api", customerRfqRouter);
  // Surface a route error in the response body. Express's default handler
  // prints the stack to stderr, which vitest swallows — a 500 then says nothing
  // about WHY, and debugging means guessing. This keeps the message in the
  // assertion output.
  testApp.use((err: any, _req: any, res: any, _next: any) => {
    res.status(500).json({ error: err?.message ?? String(err) });
  });
});

beforeEach(() => {
  vi.clearAllMocks();
  listRows = [];
  countRows = [];
  countRow = { cnt: 5 };
  maxNoRow = { maxNo: null };
  counterValue = 43;
  existingIdRows = [];
  insertedRfq = {
    id: 42,
    internalNo: "CRFQ-2025-000042",
    customerId: null,
    customerName: "Acme",
    customerRfqNo: "CUST-001",
    numberAutoGenerated: false,
    entryDate: null,
    expiryDate: null,
    buyerName: null,
    employeeId: null,
    employeeName: null,
    status: "draft",
    notes: null,
    createdAt: new Date("2025-01-01"),
    updatedAt: new Date("2025-01-02"),
  };
  detailRow = null;
  detailItems = [];
  statefulItems = false;
  approvedRows = [];
  poItemRows = [];
  supplierPurchasePriceRows = [];
  supplierPoRows = [];
  taxSettingsRows = [];
  manualPurchasePriceRows = [];
  sheetRows = [];
  sheetRfqHeaders = null;
  sheetRejectedDeliveries = [];
  employeeRow = { name: "Tester" };
  employeePermissions = null;
  sessionState.role = "admin";
  insertedItems.length = 0;
  updatedItemIds.length = 0;
  deletedItemIds.length = 0;
  cancelledItemIds.length = 0;
  linkedPoItemRows = [];
  footprintRow = {
    customer_po: false,
    supplier_rfq: false,
    supplier_rfq_items: false,
    sales_invoice: false,
    attribution: false,
  };
  deletedAssignmentItemIds.length = 0;
  transactionError = null;
  auditInserts.length = 0;
  catItemRow = null;
  extraCatRows = [];
  itemCategoryRows = [];
  ownerRows = [];
  junctionInserts.length = 0;
  memoryInserts.length = 0;
  itemCategoryListRows = [];
  unownedCategoryRows = [];
  reviewCatalogueRows = [];
  supplierCategoryRows = [];
  reviewWhereCond = null;
  openRequestRows = [];
  openAssignmentRows = [];
  openSupplierRows = [];
  openOlderNotShown = 0;
  openRequestWhereCond = null;
  listWhereCond = null;
  listOffset = null;
});

describe("POST /api/customer-rfq (create)", () => {
  it("auto-generates the customer RFQ number when blank and flags it", async () => {
    const res = await request(testApp)
      .post("/api/customer-rfq")
      .send({
        customerName: "Acme",
        customerRfqNo: "",
        items: [{ partNo: "P1", lineItem: "AB CD", uom: "pc", qty: 5 }],
      });
    expect(res.status).toBe(201);
    expect(res.body.numberAutoGenerated).toBe(true);
    expect(res.body.customerRfqNo).toMatch(/^CRFQ-\d{4}-/);
  });

  it("keeps the user-provided number and does not flag auto-generation", async () => {
    const res = await request(testApp)
      .post("/api/customer-rfq")
      .send({
        customerName: "Acme",
        customerRfqNo: "RFQ-99",
        items: [{ partNo: "P1", lineItem: "AB CD", uom: "pc", qty: 5 }],
      });
    expect(res.status).toBe(201);
    expect(res.body.numberAutoGenerated).toBe(false);
    expect(res.body.customerRfqNo).toBe("RFQ-99");
  });

  it("strips all spaces from lineItem before saving", async () => {
    await request(testApp)
      .post("/api/customer-rfq")
      .send({
        customerName: "Acme",
        customerRfqNo: "RFQ-1",
        items: [{ partNo: "P1", lineItem: "A B  C D", uom: "pc", qty: 2 }],
      });
    expect(insertedItems).toHaveLength(1);
    expect(insertedItems[0].lineItem).toBe("ABCD");
  });

  it("keeps an item identified only by its description", async () => {
    // The form has a «توصيف البند» column, so an operator can identify an item
    // by description alone. Requiring a partNo/lineItem silently discarded such
    // rows, making the item disappear from the request on save.
    await request(testApp)
      .post("/api/customer-rfq")
      .send({
        customerName: "Acme",
        customerRfqNo: "RFQ-DESC",
        items: [{ description: "مسمار صلب 8مم", uom: "قطعة", qty: 100 }],
      });
    expect(insertedItems).toHaveLength(1);
    expect(insertedItems[0].description).toBe("مسمار صلب 8مم");
    expect(insertedItems[0].qty).toBe("100");
  });

  it("still drops a row with no identifying text at all", async () => {
    await request(testApp)
      .post("/api/customer-rfq")
      .send({
        customerName: "Acme",
        customerRfqNo: "RFQ-EMPTYROW",
        items: [{ uom: "قطعة", qty: 3 }],
      });
    expect(insertedItems).toHaveLength(0);
  });

  it("persists the line-item description", async () => {
    await request(testApp)
      .post("/api/customer-rfq")
      .send({
        customerName: "Acme",
        customerRfqNo: "RFQ-2",
        items: [{ partNo: "P1", lineItem: "AB", description: "  وصف البند  ", uom: "pc", qty: 1 }],
      });
    expect(insertedItems).toHaveLength(1);
    expect(insertedItems[0].description).toBe("وصف البند");
  });

  it("returns 400 when customerName is missing", async () => {
    const res = await request(testApp).post("/api/customer-rfq").send({ customerRfqNo: "X" });
    expect(res.status).toBe(400);
  });

  it("records the logged-in employee who entered the RFQ", async () => {
    employeeRow = { name: "Ahmed" };
    const res = await request(testApp)
      .post("/api/customer-rfq")
      .send({
        customerName: "Acme",
        customerRfqNo: "RFQ-E1",
        items: [{ partNo: "P1", uom: "pc", qty: 1 }],
      });
    expect(res.status).toBe(201);
    expect(res.body.employeeId).toBe(sessionState.employeeId);
    expect(res.body.employeeName).toBe("Ahmed");
  });

  it("rejects a customer RFQ number already used by another RFQ (case-insensitive)", async () => {
    existingIdRows = [{ id: 7 }];
    const res = await request(testApp)
      .post("/api/customer-rfq")
      .send({
        customerName: "Acme",
        customerRfqNo: "RFQ-99",
        items: [{ partNo: "P1", qty: 1 }],
      });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/مستخدم بالفعل/);
    // No row was inserted.
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it("takes the number from the permanent counter, not from MAX(existing)", async () => {
    const YEAR = new Date().getFullYear();
    // No row carries 42 any more (the newest record was deleted) — the counter
    // still answers 43, so the deleted number is never handed out again.
    maxNoRow = { maxNo: null };
    const res = await request(testApp)
      .post("/api/customer-rfq")
      .send({ customerName: "Acme", customerRfqNo: "" });
    expect(res.body.internalNo).toBe(`CRFQ-${YEAR}-000043`);
    expect(res.body.customerRfqNo).toBe(`CRFQ-${YEAR}-000043`);
  });
});
describe("GET /api/customer-rfq (list)", () => {
  it("returns the list with item counts + derived request status", async () => {
    listRows = [{ rfq: { ...insertedRfq, id: 1, internalNo: "CRFQ-1", itemCount: undefined } }];
    // The list now loads the RFQ's actual items (batched) to compute both the
    // item count and the derived request status. Two items, one priced.
    detailItems = [
      {
        id: 10,
        customerRfqId: 1,
        partNo: "P1",
        lineItem: "A1",
        uom: "pc",
        qty: "3",
        unitPrice: "10",
      },
      {
        id: 11,
        customerRfqId: 1,
        partNo: "P2",
        lineItem: "A2",
        uom: "pc",
        qty: "2",
        unitPrice: null,
      },
    ];
    const res = await request(testApp).get("/api/customer-rfq");
    expect(res.status).toBe(200);
    expect(res.body[0].internalNo).toBe("CRFQ-1");
    expect(res.body[0].itemCount).toBe(2);
    // No approved supplier offer + 1 of 2 items priced → "مُسعَّر 50%".
    expect(res.body[0].requestStatus).toBeDefined();
    expect(res.body[0].requestStatus.customerPricingPct).toBe(50);
    expect(res.body[0].requestStatus.poIssued).toBe(false);
    expect(res.body[0].requestStatus.stage).toBe("customer_priced");
  });

  it("request status reflects supplier-priced when an approved offer exists", async () => {
    listRows = [{ rfq: { ...insertedRfq, id: 2, internalNo: "CRFQ-2", itemCount: undefined } }];
    detailItems = [
      {
        id: 20,
        customerRfqId: 2,
        partNo: "P1",
        lineItem: "A1",
        uom: "pc",
        qty: "1",
        unitPrice: null,
      },
    ];
    // resolveSupplierPricedItemIds queries offerItems (mock returns approvedRows
    // for items with an id in the set). Mark item 20 as approved.
    approvedRows = [{ customerRfqItemId: 20, price: "5", taxIncluded: false }];
    const res = await request(testApp).get("/api/customer-rfq");
    expect(res.status).toBe(200);
    expect(res.body[0].requestStatus.supplierPriced).toBe(true);
    // No customer price yet → still "مُسعَّر من المورد".
    expect(res.body[0].requestStatus.stage).toBe("supplier_priced");
  });

  it("filters search + status in SQL, not in JS, and caps the page", async () => {
    // The list used to load every request and filter in JS — 4,747 rows
    // serialized to a 2.67 MB payload on every open (measured ~6 s live). The
    // WHERE must now carry the term, and a LIMIT must bound the page; a mock
    // that serves rows directly cannot see either, so assert the BUILT query.
    listRows = [{ rfq: { ...insertedRfq, id: 9, internalNo: "CRFQ-9" } }];
    const res = await request(testApp).get("/api/customer-rfq?search=ACME&status=sent&limit=50");
    expect(res.status).toBe(200);
    const cond = JSON.stringify(listWhereCond ?? {});
    expect(cond).toContain("ACME");
    expect(cond).toContain("sent");
    // No search/status → no WHERE at all (the unbounded-in-query case is gone).
    await request(testApp).get("/api/customer-rfq");
    expect(listWhereCond ?? null).toBeNull();
  });

  it("applies offset to the query so every page is reachable", async () => {
    // The list is paged so a page open never serializes the whole table. The
    // page bound must not HIDE rows: the portal pages forward with `offset`
    // until a short page arrives. A mock that serves rows directly cannot see
    // the offset, so assert the BUILT query carries it.
    listRows = [{ rfq: { ...insertedRfq, id: 9, internalNo: "CRFQ-9" } }];
    const res = await request(testApp).get("/api/customer-rfq?limit=50&offset=100");
    expect(res.status).toBe(200);
    expect(listOffset).toBe(100);
    // Defaults to 0 when the caller omits it.
    await request(testApp).get("/api/customer-rfq?limit=50");
    expect(listOffset).toBe(0);
  });

  it("marks an unpriced RFQ whose close date passed as expired", async () => {
    listRows = [
      {
        rfq: {
          ...insertedRfq,
          id: 3,
          internalNo: "CRFQ-3",
          itemCount: undefined,
          expiryDate: "2020-01-01",
        },
      },
    ];
    // One item with no price, no approved offer, no PO → would be "received"
    // except the close date is long past → "expired".
    detailItems = [
      {
        id: 30,
        customerRfqId: 3,
        partNo: "P1",
        lineItem: "A1",
        uom: "pc",
        qty: "1",
        unitPrice: null,
      },
    ];
    const res = await request(testApp).get("/api/customer-rfq");
    expect(res.status).toBe(200);
    expect(res.body[0].requestStatus.stage).toBe("expired");
    expect(res.body[0].requestStatus.label).toContain("منتهي");
  });
});

describe("GET /api/customer-rfq/numbers", () => {
  it("returns all customer RFQ numbers for the import combobox", async () => {
    // Reuse the list path mock: select().from(rfqTable).orderBy() returns listRows.
    listRows = [{ customerRfqNo: "RFQ-AAA" }, { customerRfqNo: "RFQ-BBB" }];
    const res = await request(testApp).get("/api/customer-rfq/numbers");
    expect(res.status).toBe(200);
    expect(res.body.rfqNumbers).toEqual(["RFQ-AAA", "RFQ-BBB"]);
  });
});

describe("GET /api/customer-rfq/:id", () => {
  it("returns 404 when not found", async () => {
    detailRow = null;
    const res = await request(testApp).get("/api/customer-rfq/999");
    expect(res.status).toBe(404);
  });

  it("returns the rfq with items when found", async () => {
    detailRow = insertedRfq;
    detailItems = [
      {
        id: 1,
        customerRfqId: 42,
        partNo: "P1",
        lineItem: "ABCD",
        description: "وصف البند",
        uom: "pc",
        qty: "3.0000",
        createdAt: new Date("2025-01-01"),
      },
    ];
    const res = await request(testApp).get("/api/customer-rfq/42");
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(42);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].lineItem).toBe("ABCD");
    expect(res.body.items[0].description).toBe("وصف البند");
    // NUMERIC qty "3.0000" is formatted without trailing zeros.
    expect(res.body.items[0].qty).toBe("3");
  });

  it("flags items with an issued PO and reports poIssued/deliveredPct", async () => {
    detailRow = insertedRfq;
    // Two items: id 1 (on a PO, fully delivered) and id 2 (no PO).
    detailItems = [
      {
        id: 1,
        customerRfqId: 42,
        partNo: "P1",
        lineItem: "A1",
        uom: "pc",
        qty: "3",
        unitPrice: "10",
        createdAt: new Date("2025-01-01"),
      },
      {
        id: 2,
        customerRfqId: 42,
        partNo: "P2",
        lineItem: "A2",
        uom: "pc",
        qty: "5",
        unitPrice: null,
        createdAt: new Date("2025-01-01"),
      },
    ];
    // Item 1 appears on a customer PO and is fully delivered.
    poItemRows = [
      { customerRfqItemId: 1, qty: "3", totalDeliveredQty: "3", deliveryStatus: "delivered" },
    ];
    const res = await request(testApp).get("/api/customer-rfq/42");
    expect(res.status).toBe(200);
    // Item 1 → hasPo true (highlighted green); item 2 → hasPo false.
    expect(res.body.items[0].hasPo).toBe(true);
    expect(res.body.items[1].hasPo).toBe(false);
    // Request status: a PO was issued and that item is delivered → stage "delivered".
    expect(res.body.requestStatus.poIssued).toBe(true);
    expect(res.body.requestStatus.poItemIds).toContain(1);
    expect(res.body.requestStatus.deliveredPct).toBe(100);
    expect(res.body.requestStatus.stage).toBe("delivered");
  });

  it("marks an unpriced RFQ as expired when its close date passed", async () => {
    detailRow = { ...insertedRfq, expiryDate: "2020-01-01" };
    // No price, no approved offer, no PO — but the close date is past.
    detailItems = [
      {
        id: 5,
        customerRfqId: 42,
        partNo: "P1",
        lineItem: "A1",
        uom: "pc",
        qty: "1",
        unitPrice: null,
        createdAt: new Date("2025-01-01"),
      },
    ];
    approvedRows = [];
    poItemRows = [];
    const res = await request(testApp).get("/api/customer-rfq/42");
    expect(res.status).toBe(200);
    expect(res.body.requestStatus.stage).toBe("expired");
    expect(res.body.requestStatus.label).toContain("منتهي");
  });

  it("does not mark a priced RFQ as expired even past its close date", async () => {
    detailRow = { ...insertedRfq, expiryDate: "2020-01-01" };
    // Has a customer price → takes precedence over the expired stage.
    detailItems = [
      {
        id: 6,
        customerRfqId: 42,
        partNo: "P1",
        lineItem: "A1",
        uom: "pc",
        qty: "1",
        unitPrice: "10",
        createdAt: new Date("2025-01-01"),
      },
    ];
    approvedRows = [];
    poItemRows = [];
    const res = await request(testApp).get("/api/customer-rfq/42");
    expect(res.status).toBe(200);
    expect(res.body.requestStatus.stage).toBe("customer_priced");
  });
});

describe("PATCH /api/customer-rfq/:id", () => {
  it("clears numberAutoGenerated when a real number is provided", async () => {
    detailRow = { ...insertedRfq, numberAutoGenerated: true };
    // The PATCH re-selects the row after update; reflect the cleared flag.
    const updatedRow = { ...insertedRfq, numberAutoGenerated: false, customerRfqNo: "RFQ-X" };
    detailRow = updatedRow;
    detailItems = [];
    const res = await request(testApp)
      .patch("/api/customer-rfq/42")
      .send({ customerRfqNo: "RFQ-X" });
    expect(res.status).toBe(200);
    expect(res.body.numberAutoGenerated).toBe(false);
    expect(res.body.customerRfqNo).toBe("RFQ-X");
  });

  it("blocks changing the customer RFQ number to one already used elsewhere", async () => {
    detailRow = { ...insertedRfq }; // draft
    existingIdRows = [{ id: 99 }];
    const res = await request(testApp)
      .patch("/api/customer-rfq/42")
      .send({ customerRfqNo: "CUST-001" });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/مستخدم بالفعل/);
  });

  it("saves item prices and locks the RFQ (status → sent) when margin clears", async () => {
    detailRow = { ...insertedRfq }; // draft
    detailItems = [
      {
        id: 1,
        customerRfqId: 42,
        partNo: "P1",
        lineItem: "ABCD",
        description: null,
        uom: "pc",
        qty: "3.0000",
        unitPrice: "10.0000",
        createdAt: new Date("2025-01-03"),
      },
    ];
    // Approved supplier price (excl tax) = 8 → 1.06 × 8 = 8.48 ≤ 10 ✓
    approvedRows = [{ customerRfqItemId: 1, price: "8", taxIncluded: false }];
    const res = await request(testApp)
      .patch("/api/customer-rfq/42")
      .send({
        status: "sent",
        items: [{ partNo: "P1", lineItem: "ABCD", uom: "pc", qty: 3, unitPrice: 10 }],
      });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("sent");
    expect(res.body.items[0].unitPrice).toBe("10");
    expect(res.body.items[0].total).toBe("30");
  });

  it("finalizes below the 1.06x floor and audit-logs the deviation (never the cost)", async () => {
    detailRow = { ...insertedRfq };
    detailItems = [
      {
        id: 1,
        customerRfqId: 42,
        partNo: "P1",
        lineItem: "ABCD",
        description: null,
        uom: "pc",
        qty: "3.0000",
        unitPrice: "10.0000",
        createdAt: new Date("2025-01-03"),
      },
    ];
    // Approved cost = 10 → 1.06 × 10 = 10.6 > 10 → the manager may still finalize.
    approvedRows = [{ customerRfqItemId: 1, price: "10", taxIncluded: false }];
    const res = await request(testApp)
      .patch("/api/customer-rfq/42")
      .send({
        status: "sent",
        items: [{ partNo: "P1", lineItem: "ABCD", uom: "pc", qty: 3, unitPrice: 10 }],
      });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("sent");
    const violation = auditInserts.find((a) => a.action === "customer_rfq.margin_deviation");
    expect(violation).toBeDefined();
    // The approved supplier cost must never be echoed back to the caller.
    expect(JSON.stringify(res.body)).not.toContain("سعر المورد المعتمد");
    expect(violation.description).not.toContain("سعر المورد المعتمد");
  });

  it("finalizes an item that has no approved supplier price (audit-logged)", async () => {
    detailRow = { ...insertedRfq };
    detailItems = [
      {
        id: 1,
        customerRfqId: 42,
        partNo: "P1",
        lineItem: "ABCD",
        description: null,
        uom: "pc",
        qty: "3.0000",
        unitPrice: "10.0000",
        createdAt: new Date("2025-01-03"),
      },
    ];
    // No approved supplier price at all — still finalizable by the manager.
    approvedRows = [];
    const res = await request(testApp)
      .patch("/api/customer-rfq/42")
      .send({
        status: "sent",
        items: [{ partNo: "P1", lineItem: "ABCD", uom: "pc", qty: 3, unitPrice: 10 }],
      });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("sent");
    expect(auditInserts.some((a) => a.action === "customer_rfq.margin_deviation")).toBe(true);
  });

  it("rejects an unprivileged employee who tries to set a price", async () => {
    sessionState.role = "data_entry";
    detailRow = { ...insertedRfq };
    const res = await request(testApp)
      .patch("/api/customer-rfq/42")
      .send({ items: [{ id: 1, unitPrice: 12 }] });
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/تسعير/);
  });

  it("rejects an unprivileged employee who tries to finalize", async () => {
    sessionState.role = "purchasing";
    detailRow = { ...insertedRfq };
    const res = await request(testApp).patch("/api/customer-rfq/42").send({ status: "sent" });
    expect(res.status).toBe(403);
  });

  it("lets an employee granted customer-rfq:price set a price", async () => {
    sessionState.role = "data_entry";
    employeePermissions = { "customer-rfq": true, "customer-rfq:price": true };
    detailRow = { ...insertedRfq };
    detailItems = [
      {
        id: 1,
        customerRfqId: 42,
        partNo: "P1",
        lineItem: "ABCD",
        description: null,
        uom: "pc",
        qty: "3.0000",
        unitPrice: null,
        createdAt: new Date("2025-01-03"),
      },
    ];
    const res = await request(testApp)
      .patch("/api/customer-rfq/42")
      .send({ items: [{ id: 1, unitPrice: 12 }] });
    expect(res.status).toBe(200);
    expect(res.body.items[0].unitPrice).toBe("12");
  });

  it("lets an employee granted customer-rfq:price finalize", async () => {
    sessionState.role = "data_entry";
    employeePermissions = { "customer-rfq:price": true };
    detailRow = { ...insertedRfq };
    detailItems = [];
    const res = await request(testApp)
      .patch("/api/customer-rfq/42")
      .send({
        status: "sent",
        items: [{ partNo: "P1", lineItem: "ABCD", uom: "pc", qty: 3, unitPrice: 10 }],
      });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("sent");
  });

  it("does not let an explicit map that omits the price key price (revoked)", async () => {
    sessionState.role = "manager";
    // An explicit map is authoritative: pricing was revoked, granting only the
    // page + edit keys.
    employeePermissions = { "customer-rfq": true, "customer-rfq:edit": true };
    detailRow = { ...insertedRfq };
    detailItems = [];
    const res = await request(testApp)
      .patch("/api/customer-rfq/42")
      .send({ items: [{ id: 1, unitPrice: 12 }] });
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/تسعير/);
  });

  it("lets an unprivileged employee edit data-entry fields on a draft", async () => {
    sessionState.role = "data_entry";
    detailRow = { ...insertedRfq };
    detailItems = [];
    const res = await request(testApp)
      .patch("/api/customer-rfq/42")
      .send({ buyerName: "New Buyer" });
    expect(res.status).toBe(200);
    expect(res.body.buyerName).toBe("New Buyer");
  });

  it("rejects finalizing when no item has a price", async () => {
    detailRow = { ...insertedRfq };
    detailItems = [];
    const res = await request(testApp)
      .patch("/api/customer-rfq/42")
      .send({
        status: "sent",
        items: [{ partNo: "P1", lineItem: "ABCD", uom: "pc", qty: 3 }],
      });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("سعر");
  });

  it("finalizes with only some items priced (partial quote)", async () => {
    detailRow = { ...insertedRfq };
    detailItems = [
      {
        id: 1,
        customerRfqId: 42,
        partNo: "P1",
        lineItem: "ABCD",
        description: null,
        uom: "pc",
        qty: "3.0000",
        unitPrice: null,
        createdAt: new Date("2025-01-03"),
      },
      {
        id: 2,
        customerRfqId: 42,
        partNo: "P2",
        lineItem: "EFGH",
        description: null,
        uom: "pc",
        qty: "2.0000",
        unitPrice: null,
        createdAt: new Date("2025-01-03"),
      },
    ];
    // P1 has an approved cost and must clear the floor; P2 is left unpriced.
    approvedRows = [{ customerRfqItemId: 1, price: "8", taxIncluded: false }];
    const res = await request(testApp)
      .patch("/api/customer-rfq/42")
      .send({
        status: "sent",
        items: [
          { partNo: "P1", lineItem: "ABCD", uom: "pc", qty: 3, unitPrice: 10 },
          { partNo: "P2", lineItem: "EFGH", uom: "pc", qty: 2 },
        ],
      });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("sent");
    expect(res.body.items[0].unitPrice).toBe("10");
    expect(res.body.items[1].unitPrice).toBeNull();
    // The unpriced items are recorded for the audit trail.
    const partial = auditInserts.find((e) => e.action === "customer_rfq.partial_finalize");
    expect(partial).toBeTruthy();
    expect(partial!.description).toContain("P2");
  });

  it("accepts zero as an unpriced line when finalizing a partial quote", async () => {
    detailRow = { ...insertedRfq };
    detailItems = [
      {
        id: 1,
        customerRfqId: 42,
        partNo: "P1",
        lineItem: "ABCD",
        description: null,
        uom: "pc",
        qty: "3.0000",
        unitPrice: null,
        createdAt: new Date("2025-01-03"),
      },
    ];
    approvedRows = [{ customerRfqItemId: 1, price: "8", taxIncluded: false }];
    const res = await request(testApp)
      .patch("/api/customer-rfq/42")
      .send({
        status: "sent",
        items: [
          { id: 1, partNo: "P1", lineItem: "ABCD", uom: "pc", qty: 3, unitPrice: 10 },
          { id: 99, partNo: "P2", lineItem: "EFGH", uom: "pc", qty: 2, unitPrice: 0 },
        ],
      });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("sent");
  });

  it("blocks a non-privileged editor once the RFQ is sent (data entry)", async () => {
    sessionState.role = "data_entry";
    detailRow = { ...insertedRfq, status: "sent" };
    const res = await request(testApp)
      .patch("/api/customer-rfq/42")
      .send({ notes: "edited after send" });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("بعد إرساله");
  });

  it("allows an admin to fully edit a sent RFQ", async () => {
    sessionState.role = "admin";
    detailRow = { ...insertedRfq, status: "sent" };
    detailItems = [];
    const res = await request(testApp)
      .patch("/api/customer-rfq/42")
      .send({ notes: "edited after send", buyerName: "New Buyer" });
    expect(res.status).toBe(200);
    expect(res.body.notes).toBe("edited after send");
    expect(res.body.buyerName).toBe("New Buyer");
  });

  it("allows a manager to fully edit a sent RFQ", async () => {
    sessionState.role = "manager";
    detailRow = { ...insertedRfq, status: "sent" };
    detailItems = [];
    const res = await request(testApp)
      .patch("/api/customer-rfq/42")
      .send({ notes: "manager edit" });
    expect(res.status).toBe(200);
    expect(res.body.notes).toBe("manager edit");
  });

  it("blocks a data_entry role from editing a sent RFQ", async () => {
    sessionState.role = "data_entry";
    detailRow = { ...insertedRfq, status: "sent" };
    const res = await request(testApp)
      .patch("/api/customer-rfq/42")
      .send({ notes: "edited after send" });
    expect(res.status).toBe(400);
  });

  it("lets an admin re-price a sent RFQ at any time (prices-only)", async () => {
    detailRow = { ...insertedRfq, status: "sent", expiryDate: "2099-12-31" };
    detailItems = [
      {
        id: 1,
        customerRfqId: 42,
        partNo: "P1",
        lineItem: "ABCD",
        description: null,
        uom: "pc",
        qty: "3.0000",
        unitPrice: "12.0000",
        createdAt: new Date("2025-01-03"),
      },
    ];
    approvedRows = [];
    const res = await request(testApp)
      .patch("/api/customer-rfq/42")
      .send({ items: [{ id: 1, unitPrice: 12 }] });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("sent");
    expect(res.body.items[0].unitPrice).toBe("12");
  });

  it("lets a manager re-price a sent RFQ after its expiry date", async () => {
    sessionState.role = "manager";
    detailRow = { ...insertedRfq, status: "sent", expiryDate: "2020-01-01" };
    detailItems = [
      {
        id: 1,
        customerRfqId: 42,
        partNo: "P1",
        lineItem: "ABCD",
        description: null,
        uom: "pc",
        qty: "3.0000",
        unitPrice: "12.0000",
        createdAt: new Date("2025-01-03"),
      },
    ];
    const res = await request(testApp)
      .patch("/api/customer-rfq/42")
      .send({ items: [{ id: 1, unitPrice: 12 }] });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("sent");
    expect(res.body.items[0].unitPrice).toBe("12");
    expect(res.body.items[0].total).toBe("36");
  });

  it("lets a manager re-price a sent RFQ with no expiry date at all", async () => {
    sessionState.role = "manager";
    detailRow = { ...insertedRfq, status: "sent", expiryDate: null };
    detailItems = [
      {
        id: 1,
        customerRfqId: 42,
        partNo: "P1",
        lineItem: "ABCD",
        description: null,
        uom: "pc",
        qty: "3.0000",
        unitPrice: "15.0000",
        createdAt: new Date("2025-01-03"),
      },
    ];
    approvedRows = [];
    const res = await request(testApp)
      .patch("/api/customer-rfq/42")
      .send({ items: [{ id: 1, unitPrice: 15 }] });
    expect(res.status).toBe(200);
    expect(res.body.items[0].unitPrice).toBe("15");
  });

  it("lets a manager re-price a sent RFQ and edit header fields together", async () => {
    sessionState.role = "manager";
    detailRow = { ...insertedRfq, status: "sent", expiryDate: "2020-01-01" };
    detailItems = [
      {
        id: 1,
        customerRfqId: 42,
        partNo: "P1",
        lineItem: "ABCD",
        description: null,
        uom: "pc",
        qty: "3.0000",
        unitPrice: "12.0000",
        createdAt: new Date("2025-01-03"),
      },
    ];
    const res = await request(testApp)
      .patch("/api/customer-rfq/42")
      .send({ notes: "x", items: [{ id: 1, unitPrice: 12 }] });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("sent");
    expect(res.body.notes).toBe("x");
  });

  it("keeps a sent RFQ read-only for an unprivileged employee", async () => {
    sessionState.role = "data_entry";
    detailRow = { ...insertedRfq, status: "sent", expiryDate: "2020-01-01" };
    const res = await request(testApp).patch("/api/customer-rfq/42").send({ notes: "x" });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("بعد إرساله");
  });
});

describe("DELETE /api/customer-rfq/:id", () => {
  it("returns 204 when deleted", async () => {
    detailRow = insertedRfq;
    const res = await request(testApp).delete("/api/customer-rfq/42");
    expect(res.status).toBe(204);
  });

  it("returns 404 when not found", async () => {
    detailRow = null;
    const res = await request(testApp).delete("/api/customer-rfq/999");
    expect(res.status).toBe(404);
  });

  // The recorded live defect: the automatic responsibility row (created for
  // every item) was treated as history, so the operator could not delete a
  // request even after clearing the assignment.
  it("deletes a request whose only downstream record is the auto responsibility row", async () => {
    detailRow = insertedRfq;
    detailItems = [
      { id: 501, customerRfqId: 42 },
      { id: 502, customerRfqId: 42 },
    ];
    const res = await request(testApp).delete("/api/customer-rfq/42");
    expect(res.status).toBe(204);
    // The request's own bookkeeping goes with it — never a partial delete.
    expect(deletedAssignmentItemIds.sort()).toEqual([501, 502]);
  });

  it("keeps a request linked to a customer PO (by header) undeletable", async () => {
    detailRow = insertedRfq;
    footprintRow = { ...footprintRow, customer_po: true };
    const res = await request(testApp).delete("/api/customer-rfq/42");
    expect(res.status).toBe(409);
    expect(res.body.footprint).toEqual(["أمر شراء عميل مرتبط"]);
  });

  // `rfq.customer_rfq_id` / `customer_po_items.customer_rfq_id` are SET NULL, so
  // without the check the delete SUCCEEDS and silently severs the link.
  it("keeps a request sent to suppliers undeletable", async () => {
    detailRow = insertedRfq;
    footprintRow = { ...footprintRow, supplier_rfq: true };
    const res = await request(testApp).delete("/api/customer-rfq/42");
    expect(res.status).toBe(409);
    expect(res.body.footprint).toContain("طلب تسعير مُرسل لموردين");
  });

  it("keeps a request with frozen achievement undeletable", async () => {
    detailRow = insertedRfq;
    footprintRow = { ...footprintRow, attribution: true };
    const res = await request(testApp).delete("/api/customer-rfq/42");
    expect(res.status).toBe(409);
    expect(res.body.footprint).toContain("تاريخ إنجاز مُثبَّت لبند");
  });

  // The refusal tells the operator to «cancel its items». Cancelling only sets
  // `is_cancelled` and LEAVES `attribution_first_po_at` in place, so counting a
  // cancelled item kept the request blocked AFTER the operator did exactly what
  // the message asked — the recorded live report.
  it("does NOT count a CANCELLED item as a frozen achievement", async () => {
    detailRow = insertedRfq;
    footprintRow = { ...footprintRow, attribution: true };
    const res = await request(testApp).delete("/api/customer-rfq/42");
    expect(res.status).toBe(409);
    // The mock returns the row it is given, so assert the QUERY: the attribution
    // EXISTS must exclude cancelled items, or the fix is not really applied.
    const sqlCall = (dbMock.execute as any).mock.calls
      .map((c: any[]) => c[0])
      .find((q: any) => q?.strings?.join("")?.includes("attribution_first_po_at"));
    const text = sqlCall.strings.join("");
    expect(text).toContain("is_cancelled = false");
  });

  it("reports every footprint reason, not just the first", async () => {
    detailRow = insertedRfq;
    footprintRow = {
      customer_po: true,
      supplier_rfq: true,
      supplier_rfq_items: true,
      sales_invoice: true,
      attribution: true,
    };
    const res = await request(testApp).delete("/api/customer-rfq/42");
    expect(res.status).toBe(409);
    expect(res.body.footprint).toHaveLength(5);
  });

  // The refusal used to append ONE instruction — «ألغِ بنوده» — to every reason.
  // Cancelling an item does not clear a customer PO, a supplier RFQ or an
  // invoice, and the RESTRICT constraint refuses the delete however many items
  // are cancelled. The operator did exactly what the message asked and was
  // refused again (the live report on /customer-rfq/5647).
  it("gives each blocker its OWN remedy instead of one «cancel its items» for all", async () => {
    detailRow = insertedRfq;
    footprintRow = { ...footprintRow, customer_po: true, supplier_rfq: true };
    const res = await request(testApp).delete("/api/customer-rfq/42");
    expect(res.status).toBe(409);

    const blockers = res.body.blockers as Array<{
      code: string;
      reason: string;
      action: string;
      where?: string;
    }>;
    expect(blockers.map((b) => b.code)).toEqual(["customer_po", "supplier_rfq"]);

    // A customer PO is cleared by deleting the ORDER, not by cancelling items.
    const po = blockers.find((b) => b.code === "customer_po")!;
    expect(po.action).toContain("أمر شراء العميل");
    expect(po.action).not.toContain("ألغِ بنوده");

    // A supplier RFQ likewise.
    expect(blockers.find((b) => b.code === "supplier_rfq")!.action).toContain(
      "طلب التسعير المُرسل",
    );

    // The old blanket instruction must be gone from the refusal entirely.
    expect(res.body.error).not.toContain("ألغِ بنوده");
  });

  // Clearing the ASSIGNMENT does not clear the frozen achievement — it is stamped
  // at the first customer PO. Saying «cancel the assignment» sent the operator to
  // a step that cannot work; the message must say so.
  it("tells the operator that unassigning alone does NOT clear the frozen achievement", async () => {
    detailRow = insertedRfq;
    footprintRow = { ...footprintRow, attribution: true };
    const res = await request(testApp).delete("/api/customer-rfq/42");
    expect(res.status).toBe(409);
    const attribution = (res.body.blockers as Array<{ code: string; action: string }>).find(
      (b) => b.code === "attribution",
    )!;
    expect(attribution.action).toContain("إلغاء الإسناد وحده لا يكفي");
    expect(attribution.action).toContain("ألغِ البنود المنجزة");
  });

  // The remedy has to be reachable: the operator needs the screen it lives on.
  it("names the screen where each remedy is performed", async () => {
    detailRow = insertedRfq;
    footprintRow = { ...footprintRow, customer_po: true, sales_invoice: true };
    const res = await request(testApp).delete("/api/customer-rfq/42");
    expect(res.status).toBe(409);
    const blockers = res.body.blockers as Array<{ code: string; where?: string }>;
    expect(blockers.find((b) => b.code === "customer_po")?.where).toContain("أوامر شراء العملاء");
    expect(blockers.find((b) => b.code === "sales_invoice")?.where).toContain("فواتير البيع");
    // The flat `actions` list is what a client without the structured field shows.
    expect(res.body.actions[0]).toContain("احذف أمر شراء العميل");
  });

  // A foreign-key refusal the route did not foresee is still a conflict; any
  // OTHER failure must not be reported as "linked records" — that masking is
  // what hid this bug.
  it("returns 500 (not 409) for an unexpected failure", async () => {
    detailRow = insertedRfq;
    transactionError = new Error("connection terminated");
    const res = await request(testApp).delete("/api/customer-rfq/42");
    expect(res.status).toBe(500);
  });

  it("returns 409 when the database refuses on a foreign key", async () => {
    detailRow = insertedRfq;
    transactionError = Object.assign(new Error("Failed query"), {
      cause: { code: "23503", message: "violates foreign key constraint" },
    });
    const res = await request(testApp).delete("/api/customer-rfq/42");
    expect(res.status).toBe(409);
    // The specific blocker is UNKNOWN here, so the message must not claim the
    // remedy that only clears the frozen achievement.
    expect(res.body.error).not.toContain("ألغِ بنوده");
    expect(res.body.error).toContain("راجع الطلبات المرتبطة");
  });
});

describe("GET /api/customer-rfq/sheet-view", () => {
  it("returns flat rows with joined PO columns and pagination metadata", async () => {
    sheetRows = [
      {
        rfqItemId: 10,
        lineItem: "A1",
        partNo: "P-100",
        description: "Widget",
        uom: "pc",
        rfqQty: "5",
        rfqUnitPrice: "120",
        customerRfqId: 7,
        customerRfqNo: "CUST-001",
        customerName: "Acme",
        entryDate: "2025-01-10",
        expiryDate: "2025-02-10",
        buyerName: "Sam",
        poItemId: 90,
        poNo: "PO-55",
        poDate: "2025-01-20",
        poQty: "3",
        poUnitPrice: "130",
      },
      {
        rfqItemId: 11,
        lineItem: "A2",
        partNo: null,
        description: "Gadget",
        uom: null,
        rfqQty: "2",
        rfqUnitPrice: null,
        customerRfqId: 7,
        customerRfqNo: "CUST-001",
        customerName: "Acme",
        entryDate: "2025-01-10",
        expiryDate: null,
        buyerName: null,
        poItemId: null,
        poNo: null,
        poDate: null,
        poQty: null,
        poUnitPrice: null,
      },
    ];
    const res = await request(testApp).get("/api/customer-rfq/sheet-view");
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(2);
    expect(res.body.limit).toBe(100);
    expect(res.body.offset).toBe(0);
    expect(res.body.rows).toHaveLength(2);
    expect(res.body.rows[0]).toMatchObject({
      lineItem: "A1",
      partNo: "P-100",
      customerRfqNo: "CUST-001",
      poNo: "PO-55",
      poQty: "3",
    });
    // An RFQ item with no PO yet keeps null PO columns.
    expect(res.body.rows[1].poNo).toBeNull();
    expect(res.body.rows[1].poQty).toBeNull();
  });

  it("filters rows by the search term", async () => {
    sheetRows = [
      {
        rfqItemId: 1,
        lineItem: "X1",
        partNo: "P-A",
        description: "Alpha",
        uom: null,
        rfqQty: null,
        rfqUnitPrice: null,
        customerRfqId: 1,
        customerRfqNo: "CUST-A",
        customerName: "Acme",
        entryDate: null,
        expiryDate: null,
        buyerName: null,
        poItemId: null,
        poNo: null,
        poDate: null,
        poQty: null,
        poUnitPrice: null,
      },
      {
        rfqItemId: 2,
        lineItem: "X2",
        partNo: "P-B",
        description: "Beta",
        uom: null,
        rfqQty: null,
        rfqUnitPrice: null,
        customerRfqId: 2,
        customerRfqNo: "CUST-B",
        customerName: "Globex",
        entryDate: null,
        expiryDate: null,
        buyerName: null,
        poItemId: null,
        poNo: null,
        poDate: null,
        poQty: null,
        poUnitPrice: null,
      },
    ];
    const res = await request(testApp).get("/api/customer-rfq/sheet-view?search=globex");
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    expect(res.body.rows[0].customerName).toBe("Globex");
  });

  it("paginates with limit and offset", async () => {
    sheetRows = Array.from({ length: 3 }, (_, i) => ({
      rfqItemId: i + 1,
      lineItem: `L${i}`,
      partNo: null,
      description: `Item ${i}`,
      uom: null,
      rfqQty: null,
      rfqUnitPrice: null,
      customerRfqId: 1,
      customerRfqNo: "CUST-1",
      customerName: "Acme",
      entryDate: null,
      expiryDate: null,
      buyerName: null,
      poItemId: null,
      poNo: null,
      poDate: null,
      poQty: null,
      poUnitPrice: null,
    }));
    const res = await request(testApp).get("/api/customer-rfq/sheet-view?limit=2&offset=1");
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(3);
    expect(res.body.rows).toHaveLength(2);
    expect(res.body.rows[0].rfqItemId).toBe(2);
  });

  it("merges the manual highlight note into «السبب» and returns the highlight color", async () => {
    sheetRows = [
      {
        rfqItemId: 1,
        lineItem: "H1",
        partNo: "P-H",
        description: "Hilighted",
        uom: null,
        rfqQty: null,
        rfqUnitPrice: null,
        customerRfqId: 1,
        customerRfqNo: "CUST-H",
        customerName: "Acme",
        entryDate: null,
        expiryDate: null,
        buyerName: null,
        poItemId: 44,
        poNo: "PO-H",
        poDate: null,
        poQty: "1",
        poUnitPrice: null,
        highlightColor: "yellow",
        highlightNote: "متابعة خاصة",
      },
    ];
    const res = await request(testApp).get("/api/customer-rfq/sheet-view");
    expect(res.status).toBe(200);
    expect(res.body.rows[0].highlightColor).toBe("yellow");
    expect(res.body.rows[0].flagReason).toBe("متابعة خاصة");
    expect(res.body.rows[0].flagged).toBe(true);
  });

  it("merges highlight note with computed flags (rejection/cost overrun) using —", async () => {
    sheetRows = [
      {
        rfqItemId: 1,
        lineItem: "H2",
        partNo: null,
        description: null,
        uom: null,
        rfqQty: null,
        rfqUnitPrice: null,
        customerRfqId: 1,
        customerRfqNo: "CUST-H",
        customerName: "Acme",
        entryDate: null,
        expiryDate: null,
        buyerName: null,
        poItemId: 45,
        poNo: "PO-H",
        poDate: null,
        poQty: "1",
        poUnitPrice: null,
        highlightColor: "red",
        highlightNote: "ملاحظة إدارية",
        deliveryStatus: "rejected",
      },
    ];
    sheetRejectedDeliveries = [{ customerPoItemId: 45, reason: "تالف", createdAt: new Date() }];
    const res = await request(testApp).get("/api/customer-rfq/sheet-view");
    expect(res.status).toBe(200);
    const row = res.body.rows[0];
    expect(row.flagReason).toBe("رفض التسليم: تالف — ملاحظة إدارية");
    expect(row.highlightColor).toBe("red");
  });

  it("flags a removed-from-PO item as cancelled, keeping the previous rejection reason + highlight note", async () => {
    // PATCH customer-po removed this item: its row survives detached
    // (customerPoId → null) with deliveryStatus="cancelled" and the recorded
    // customer-rejection + admin highlight note intact.
    sheetRows = [
      {
        rfqItemId: 1,
        lineItem: "C1",
        partNo: "P-C",
        description: "Removed item",
        uom: "pc",
        rfqQty: "5",
        rfqUnitPrice: "120",
        customerRfqId: 1,
        customerRfqNo: "CUST-001",
        customerName: "Acme",
        entryDate: "2025-01-10",
        expiryDate: null,
        buyerName: "Sam",
        poItemId: 46,
        poNo: "PO-C", // PO header still joins (customerPoId on the ITEM was nulled; the join is via customerPoItems)
        poDate: "2025-01-15",
        poQty: null, // wiped
        poUnitPrice: null, // wiped
        highlightColor: null,
        highlightNote: "ملاحظة سابقة",
        deliveryStatus: "cancelled",
      },
    ];
    sheetRejectedDeliveries = [{ customerPoItemId: 46, reason: "تالف", createdAt: new Date() }];
    const res = await request(testApp).get("/api/customer-rfq/sheet-view");
    expect(res.status).toBe(200);
    const row = res.body.rows[0];
    expect(row.flagged).toBe(true);
    // «إلغي» headline; the previous rejection reason + note remain recorded
    // (the rejection text is superseded by the cancel but the highlight note
    // still merges into the «السبب» column).
    expect(row.flagReason).toBe("إلغي — ملاحظة سابقة");
  });

  it("keeps a detached (customerPoId NULL) cancelled row visible — left join, not inner", async () => {
    // Removing an item from a PO detaches its row (customer_po_id → NULL) and
    // marks it cancelled. The row must STILL render, with null PO columns and
    // the «إلغي» flag. An INNER join on the PO header dropped it entirely,
    // which is how removed items vanished from the sheet.
    sheetRows = [
      {
        rfqItemId: 7,
        lineItem: "D1",
        partNo: "P-D",
        description: "Detached item",
        uom: "pc",
        rfqQty: "3",
        rfqUnitPrice: "90",
        customerRfqId: 1,
        customerRfqNo: "CUST-001",
        customerName: "Acme",
        entryDate: "2025-02-01",
        expiryDate: null,
        buyerName: "Sam",
        poItemId: 77,
        poDetached: true, // customer_po_id IS NULL
        poNo: null,
        poDate: null,
        poQty: null,
        poUnitPrice: null,
        deliveryStatus: "cancelled",
        highlightColor: null,
        highlightNote: null,
      },
    ];
    const res = await request(testApp).get("/api/customer-rfq/sheet-view");
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    const row = res.body.rows[0];
    expect(row.poItemId).toBe(77);
    // The endpoint surfaces the raw status only indirectly: a cancelled row is
    // reported through the «السبب» column, which is what the UI renders.
    expect(row.flagged).toBe(true);
    expect(row.flagReason).toBe("إلغي");
  });

  it("shows a request saved with no item rows (item-anchored view must not hide it)", async () => {
    // The entry form only requires a customer name, so a request can be saved
    // with every item row blank. The sheet is anchored on RFQ items, so such a
    // request used to appear NOWHERE. It must render as a header-only row.
    sheetRows = [];
    sheetRfqHeaders = [
      {
        customerRfqId: 99,
        customerRfqNo: "CUST-EMPTY",
        customerName: "Empty Co",
        entryDate: "2025-03-01",
        expiryDate: null,
        buyerName: "Sam",
      },
    ];
    const res = await request(testApp).get("/api/customer-rfq/sheet-view");
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    const row = res.body.rows[0];
    expect(row.customerRfqId).toBe(99);
    expect(row.customerRfqNo).toBe("CUST-EMPTY");
    expect(row.rfqItemId).toBeNull();
    expect(row.poItemId).toBeNull();
    expect(row.flagged).toBe(false);
  });

  it("hides rows whose value is in the column's Exclude list (Excel autofilter)", async () => {
    sheetRows = [
      {
        rfqItemId: 1,
        lineItem: "A1",
        partNo: "P-100",
        description: "Widget",
        uom: "pc",
        rfqQty: "5",
        rfqUnitPrice: "120",
        customerRfqId: 1,
        customerRfqNo: "CUST-001",
        customerName: "Acme",
        entryDate: "2025-01-10",
        expiryDate: null,
        buyerName: "Sam",
        poItemId: null,
        poNo: "PO-55",
        poDate: null,
        poQty: null,
        poUnitPrice: null,
      },
      {
        rfqItemId: 2,
        lineItem: "A2",
        partNo: "P-200",
        description: "Widget Pro",
        uom: "set",
        rfqQty: "10",
        rfqUnitPrice: "200",
        customerRfqId: 2,
        customerRfqNo: "CUST-002",
        customerName: "Globex",
        entryDate: "2025-03-10",
        expiryDate: null,
        buyerName: "Alex",
        poItemId: null,
        poNo: null,
        poDate: null,
        poQty: null,
        poUnitPrice: null,
      },
    ];
    // Exclude customerName=Globex → only Acme remains.
    const res = await request(testApp).get(
      "/api/customer-rfq/sheet-view?customerNameExclude=Globex",
    );
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    expect(res.body.rows[0].rfqItemId).toBe(1);
  });

  it("shows only rows whose value is in the column's Include list", async () => {
    sheetRows = [
      {
        rfqItemId: 1,
        lineItem: "A1",
        partNo: "P-100",
        description: "Widget",
        uom: "pc",
        rfqQty: "5",
        rfqUnitPrice: "120",
        customerRfqId: 1,
        customerRfqNo: "CUST-001",
        customerName: "Acme",
        entryDate: "2025-01-10",
        expiryDate: null,
        buyerName: "Sam",
        poItemId: null,
        poNo: "PO-55",
        poDate: null,
        poQty: null,
        poUnitPrice: null,
      },
      {
        rfqItemId: 2,
        lineItem: "A2",
        partNo: "P-200",
        description: "Widget Pro",
        uom: "set",
        rfqQty: "10",
        rfqUnitPrice: "200",
        customerRfqId: 2,
        customerRfqNo: "CUST-002",
        customerName: "Globex",
        entryDate: "2025-03-10",
        expiryDate: null,
        buyerName: "Alex",
        poItemId: null,
        poNo: null,
        poDate: null,
        poQty: null,
        poUnitPrice: null,
      },
    ];
    // Include customerName=Acme → only Acme remains.
    const res = await request(testApp).get("/api/customer-rfq/sheet-view?customerNameInclude=Acme");
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    expect(res.body.rows[0].rfqItemId).toBe(1);
  });

  it("an empty Include list shows nothing for that column", async () => {
    sheetRows = [
      {
        rfqItemId: 1,
        lineItem: "A1",
        partNo: "P-100",
        description: "Widget",
        uom: "pc",
        rfqQty: "5",
        rfqUnitPrice: "120",
        customerRfqId: 1,
        customerRfqNo: "CUST-001",
        customerName: "Acme",
        entryDate: "2025-01-10",
        expiryDate: null,
        buyerName: "Sam",
        poItemId: null,
        poNo: "PO-55",
        poDate: null,
        poQty: null,
        poUnitPrice: null,
      },
    ];
    // Empty include set (deselect all) → show none.
    const res = await request(testApp).get("/api/customer-rfq/sheet-view?customerNameInclude=");
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(0);
    expect(res.body.rows).toHaveLength(0);
  });

  it("Include takes precedence over Exclude for the same column", async () => {
    sheetRows = [
      {
        rfqItemId: 1,
        lineItem: "A1",
        partNo: "P-100",
        description: "Widget",
        uom: "pc",
        rfqQty: "5",
        rfqUnitPrice: "120",
        customerRfqId: 1,
        customerRfqNo: "CUST-001",
        customerName: "Acme",
        entryDate: "2025-01-10",
        expiryDate: null,
        buyerName: "Sam",
        poItemId: null,
        poNo: "PO-55",
        poDate: null,
        poQty: null,
        poUnitPrice: null,
      },
    ];
    // Include present (even though Exclude also present) → only Acme kept by include.
    const res = await request(testApp).get(
      "/api/customer-rfq/sheet-view?customerNameInclude=Acme&customerNameExclude=Acme",
    );
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    expect(res.body.rows[0].rfqItemId).toBe(1);
  });

  it("Include with a value containing a comma (JSON array) matches the full value", async () => {
    // The frontend sends the selected values as a JSON array so a value that
    // itself contains a comma (e.g. "Widget, Blue") is not split into fragments.
    sheetRows = [
      {
        rfqItemId: 1,
        lineItem: "A1",
        partNo: "P-100",
        description: "Widget, Blue",
        uom: "pc",
        rfqQty: "5",
        rfqUnitPrice: "120",
        customerRfqId: 1,
        customerRfqNo: "CUST-001",
        customerName: "Acme",
        entryDate: "2025-01-10",
        expiryDate: null,
        buyerName: "Sam",
        poItemId: null,
        poNo: "PO-55",
        poDate: null,
        poQty: null,
        poUnitPrice: null,
      },
      {
        rfqItemId: 2,
        lineItem: "A2",
        partNo: "P-200",
        description: "Widget",
        uom: "set",
        rfqQty: "10",
        rfqUnitPrice: "200",
        customerRfqId: 2,
        customerRfqNo: "CUST-002",
        customerName: "Globex",
        entryDate: "2025-03-10",
        expiryDate: null,
        buyerName: "Alex",
        poItemId: null,
        poNo: null,
        poDate: null,
        poQty: null,
        poUnitPrice: null,
      },
    ];
    // Include description="Widget, Blue" as a JSON array (one element with a comma).
    const inc = encodeURIComponent(JSON.stringify(["Widget, Blue"]));
    const res = await request(testApp).get(
      `/api/customer-rfq/sheet-view?descriptionInclude=${inc}`,
    );
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    expect(res.body.rows[0].rfqItemId).toBe(1);
    expect(res.body.rows[0].description).toBe("Widget, Blue");
  });

  it("facets: returns distinct values with counts, ignoring the column's own exclude", async () => {
    sheetRows = [
      {
        rfqItemId: 1,
        lineItem: "A1",
        partNo: "P-100",
        description: "Widget",
        uom: "pc",
        rfqQty: "5",
        rfqUnitPrice: "120",
        customerRfqId: 1,
        customerRfqNo: "CUST-001",
        customerName: "Acme",
        entryDate: "2025-01-10",
        expiryDate: null,
        buyerName: "Sam",
        poItemId: null,
        poNo: "PO-55",
        poDate: null,
        poQty: null,
        poUnitPrice: null,
      },
      {
        rfqItemId: 2,
        lineItem: "A2",
        partNo: "P-200",
        description: "Widget Pro",
        uom: "set",
        rfqQty: "10",
        rfqUnitPrice: "200",
        customerRfqId: 2,
        customerRfqNo: "CUST-002",
        customerName: "Acme",
        entryDate: "2025-03-10",
        expiryDate: null,
        buyerName: "Alex",
        poItemId: null,
        poNo: null,
        poDate: null,
        poQty: null,
        poUnitPrice: null,
      },
      {
        rfqItemId: 3,
        lineItem: "A3",
        partNo: "P-300",
        description: "Widget",
        uom: "pc",
        rfqQty: "5",
        rfqUnitPrice: "120",
        customerRfqId: 3,
        customerRfqNo: "CUST-003",
        customerName: "Globex",
        entryDate: "2025-01-10",
        expiryDate: null,
        buyerName: "Sam",
        poItemId: null,
        poNo: null,
        poDate: null,
        poQty: null,
        poUnitPrice: null,
      },
    ];
    // Facet on customerName while excluding customerName=Globex: the dropdown
    // still lists Globex (its own exclude is ignored) with count 1, and Acme
    // (count 2) — but the count reflects the set AFTER other filters (none here).
    const res = await request(testApp).get(
      "/api/customer-rfq/sheet-view/facets?column=customerName&customerNameExclude=Globex",
    );
    expect(res.status).toBe(200);
    expect(res.body.column).toBe("customerName");
    const acme = res.body.values.find((v: any) => v.value === "Acme");
    const globex = res.body.values.find((v: any) => v.value === "Globex");
    expect(acme?.count).toBe(2);
    expect(globex?.count).toBe(1);
  });

  it("facets: 400 for an unknown column", async () => {
    const res = await request(testApp).get("/api/customer-rfq/sheet-view/facets?column=nope");
    expect(res.status).toBe(400);
  });

  it("flag column: surfaces a rejected-delivery reason and a cost overrun, and facets list them", async () => {
    sheetRows = [
      {
        rfqItemId: 1,
        lineItem: "A1",
        partNo: "P-100",
        description: "Widget",
        uom: "pc",
        rfqQty: "5",
        rfqUnitPrice: "120",
        customerRfqId: 1,
        customerRfqNo: "26R008464",
        customerName: "Acme",
        entryDate: "2025-01-10",
        expiryDate: null,
        buyerName: "Sam",
        poItemId: 90,
        poNo: "PO-55",
        poDate: "2025-01-20",
        poQty: "3",
        poUnitPrice: "130",
        deliveryStatus: "rejected",
        poFinalActualCost: "150",
        poReferencePrice: "130",
      },
      {
        rfqItemId: 2,
        lineItem: "A2",
        partNo: "P-200",
        description: "Clean row",
        uom: "pc",
        rfqQty: "1",
        rfqUnitPrice: "10",
        customerRfqId: 1,
        customerRfqNo: "26R008464",
        customerName: "Acme",
        entryDate: "2025-01-10",
        expiryDate: null,
        buyerName: "Sam",
        poItemId: null,
        poNo: null,
        poDate: null,
        poQty: null,
        poUnitPrice: null,
        deliveryStatus: null,
        poFinalActualCost: null,
        poReferencePrice: null,
      },
    ];
    sheetRejectedDeliveries = [
      { customerPoItemId: 90, reason: "تالف", createdAt: new Date("2025-02-01") },
    ];
    const res = await request(testApp).get("/api/customer-rfq/sheet-view");
    expect(res.status).toBe(200);
    // Row 0: rejected delivery (reason تالف) AND cost overrun (150 > 130).
    expect(res.body.rows[0].flagged).toBe(true);
    expect(res.body.rows[0].flagReason).toContain("رفض التسليم: تالف");
    expect(res.body.rows[0].flagReason).toContain("تجاوزت التكلفة");
    // Row 1: clean.
    expect(res.body.rows[1].flagged).toBe(false);
    expect(res.body.rows[1].flagReason).toBeNull();

    // The «السبب» filter dropdown now lists the computed flag reason(s) — not
    // "لا توجد قيم" — plus the (فارغ) entry for clean rows.
    const facets = await request(testApp).get(
      "/api/customer-rfq/sheet-view/facets?column=flagReason",
    );
    expect(facets.status).toBe(200);
    expect(facets.body.column).toBe("flagReason");
    const values = facets.body.values.map((v: any) => v.value);
    expect(values).toContain(res.body.rows[0].flagReason);
    expect(values).toContain(""); // clean rows → empty
  });

  it("flag column: the flagReason filter narrows the table to flagged rows only", async () => {
    const reason = "رفض التسليم: تالف";
    sheetRows = [
      {
        rfqItemId: 1,
        lineItem: "A1",
        partNo: "P-1",
        description: "Bad",
        uom: "pc",
        rfqQty: "5",
        rfqUnitPrice: "120",
        customerRfqId: 1,
        customerRfqNo: "26R008464",
        customerName: "Acme",
        entryDate: "2025-01-10",
        expiryDate: null,
        buyerName: "Sam",
        poItemId: 90,
        poNo: "PO-55",
        poDate: null,
        poQty: "3",
        poUnitPrice: "130",
        deliveryStatus: "rejected",
        poFinalActualCost: null,
        poReferencePrice: null,
      },
      {
        rfqItemId: 2,
        lineItem: "A2",
        partNo: "P-2",
        description: "Good",
        uom: "pc",
        rfqQty: "1",
        rfqUnitPrice: "10",
        customerRfqId: 1,
        customerRfqNo: "26R008464",
        customerName: "Acme",
        entryDate: "2025-01-10",
        expiryDate: null,
        buyerName: "Sam",
        poItemId: null,
        poNo: null,
        poDate: null,
        poQty: null,
        poUnitPrice: null,
        deliveryStatus: null,
        poFinalActualCost: null,
        poReferencePrice: null,
      },
    ];
    sheetRejectedDeliveries = [
      { customerPoItemId: 90, reason: "تالف", createdAt: new Date("2025-02-01") },
    ];
    const res = await request(testApp).get(
      `/api/customer-rfq/sheet-view?flagReasonInclude=${encodeURIComponent(reason)}`,
    );
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    expect(res.body.rows[0].rfqItemId).toBe(1);
    expect(res.body.rows[0].flagReason).toBe(reason);
  });
});

describe("GET /api/customer-rfq/sheet-view — سعر الشراء comes from the supplier PO", () => {
  const customerPoRow = {
    rfqItemId: 10,
    lineItem: "A1",
    partNo: "P-100",
    description: "Widget",
    uom: "pc",
    rfqQty: "5",
    rfqUnitPrice: null,
    customerRfqId: 7,
    customerRfqNo: "CUST-001",
    customerName: "Acme",
    entryDate: null,
    expiryDate: null,
    buyerName: null,
    poItemId: 90,
    poNo: "CUST-PO-55",
    poDate: "2025-01-20",
    poQty: "3",
    // The customer's own PO price — never the purchase price.
    poUnitPrice: "125.50",
  };
  const supplierPoLine = (over: Record<string, unknown> = {}) => ({
    poItemId: 90,
    lineId: 501,
    finalActualCost: null,
    referencePrice: "300.00",
    poNo: "SUP-PO-77",
    internalPoNo: "PO-2025-0012",
    poCreatedAt: new Date("2025-01-20T00:00:00Z"),
    supplierName: "Delta Welding",
    poStatus: "sent",
    lineStatus: "pending",
    ...over,
  });

  it("shows the supplier-PO price, not the customer PO price, over an older manual entry", async () => {
    sheetRows = [{ ...customerPoRow }];
    supplierPoRows = [supplierPoLine()];
    manualPurchasePriceRows = [
      {
        rfqItemId: 10,
        poItemId: 90,
        price: "99.00",
        enteredByName: "Tester",
        enteredAt: new Date("2025-01-15T00:00:00Z"),
      },
    ];

    const res = await request(testApp).get("/api/customer-rfq/sheet-view");

    expect(res.status).toBe(200);
    expect(Number(res.body.rows[0].purchasePrice)).toBe(300);
    expect(res.body.rows[0].purchasePriceSource).toBe("po");
    expect(res.body.rows[0].purchasePricePoNo).toBe("SUP-PO-77");
    expect(res.body.rows[0].purchasePriceSupplierName).toBe("Delta Welding");
    expect(res.body.rows[0].purchasePricePoDate).toBe("2025-01-20");
    expect(res.body.rows[0].purchasePricePoCount).toBe(1);
    expect(Number(res.body.rows[0].poPurchasePrice)).toBe(300);
    // The customer PO price stays where it belongs, in the PO columns.
    expect(Number(res.body.rows[0].poUnitPrice)).toBe(125.5);
    // A hand entry is hidden but preserved.
    expect(Number(res.body.rows[0].manualPurchasePrice)).toBe(99);
  });

  it("keeps the cell empty and editable when the line has a customer PO but no supplier PO", async () => {
    sheetRows = [{ ...customerPoRow }];
    supplierPoRows = [];
    manualPurchasePriceRows = [];

    const res = await request(testApp).get("/api/customer-rfq/sheet-view");

    expect(res.status).toBe(200);
    expect(res.body.rows[0].purchasePrice).toBeNull();
    expect(res.body.rows[0].purchasePriceSource).toBeNull();
    expect(res.body.rows[0].purchasePricePoNo).toBeNull();
    expect(res.body.rows[0].purchasePricePoCount).toBe(0);
    // No fallback to the customer PO price or the approved supplier offer.
    expect(Number(res.body.rows[0].poUnitPrice)).toBe(125.5);
  });

  it("uses the newest supplier PO when a line was ordered more than once, and reports the count", async () => {
    sheetRows = [{ ...customerPoRow }];
    supplierPoRows = [
      supplierPoLine({
        lineId: 501,
        referencePrice: "300.00",
        poNo: "SUP-PO-70",
        poCreatedAt: new Date("2024-11-02T00:00:00Z"),
      }),
      supplierPoLine({
        lineId: 640,
        referencePrice: "288.40",
        poNo: "SUP-PO-77",
        poCreatedAt: new Date("2025-01-20T00:00:00Z"),
      }),
    ];

    const res = await request(testApp).get("/api/customer-rfq/sheet-view");

    expect(res.status).toBe(200);
    expect(Number(res.body.rows[0].purchasePrice)).toBe(288.4);
    expect(res.body.rows[0].purchasePricePoNo).toBe("SUP-PO-77");
    expect(res.body.rows[0].purchasePricePoCount).toBe(2);
  });

  it("ignores a cancelled supplier PO line, falling back to the live one", async () => {
    sheetRows = [{ ...customerPoRow }];
    supplierPoRows = [
      supplierPoLine({
        lineId: 501,
        referencePrice: "300.00",
        poNo: "SUP-PO-70",
        poCreatedAt: new Date("2024-11-02T00:00:00Z"),
      }),
      supplierPoLine({
        lineId: 640,
        referencePrice: "288.40",
        poNo: "SUP-PO-77",
        poCreatedAt: new Date("2025-01-20T00:00:00Z"),
        lineStatus: "cancelled",
      }),
      supplierPoLine({
        lineId: 700,
        referencePrice: "999.00",
        poNo: "SUP-PO-80",
        poCreatedAt: new Date("2025-02-10T00:00:00Z"),
        poStatus: "cancelled",
      }),
    ];

    const res = await request(testApp).get("/api/customer-rfq/sheet-view");

    expect(res.status).toBe(200);
    expect(Number(res.body.rows[0].purchasePrice)).toBe(300);
    expect(res.body.rows[0].purchasePricePoNo).toBe("SUP-PO-70");
    expect(res.body.rows[0].purchasePricePoCount).toBe(1);
  });

  it("shows a VAT-inclusive supplier PO price net of VAT (the system rate)", async () => {
    sheetRows = [{ ...customerPoRow }];
    // 1,140 شامل ضريبة 14% ⇒ 1,000 صافي.
    supplierPoRows = [supplierPoLine({ referencePrice: "1140.0000", taxIncluded: true })];
    manualPurchasePriceRows = [];

    const res = await request(testApp).get("/api/customer-rfq/sheet-view");

    expect(res.status).toBe(200);
    expect(Number(res.body.rows[0].purchasePrice)).toBe(1000);
    expect(res.body.rows[0].purchasePriceVatIncluded).toBe(true);
    // The customer PO price is already net and is never touched by this.
    expect(Number(res.body.rows[0].poUnitPrice)).toBe(125.5);
  });

  it("leaves a VAT-exclusive supplier PO price untouched", async () => {
    sheetRows = [{ ...customerPoRow }];
    supplierPoRows = [supplierPoLine({ referencePrice: "1140.0000", taxIncluded: false })];
    manualPurchasePriceRows = [];

    const res = await request(testApp).get("/api/customer-rfq/sheet-view");

    expect(res.status).toBe(200);
    expect(Number(res.body.rows[0].purchasePrice)).toBe(1140);
    expect(res.body.rows[0].purchasePriceVatIncluded).toBe(false);
  });

  it("uses the rate stored in tax_settings, not a hard-coded one", async () => {
    sheetRows = [{ ...customerPoRow }];
    taxSettingsRows = [{ vatRate: "10" }];
    supplierPoRows = [supplierPoLine({ referencePrice: "1100.0000", taxIncluded: true })];
    manualPurchasePriceRows = [];

    const res = await request(testApp).get("/api/customer-rfq/sheet-view");

    expect(res.status).toBe(200);
    // 1,100 شامل 10% ⇒ 1,000 صافي.
    expect(Number(res.body.rows[0].purchasePrice)).toBe(1000);
    expect(res.body.rows[0].purchasePriceVatIncluded).toBe(true);
  });

  it("facets and filters on the shown سعر الشراء like every other column", async () => {
    sheetRows = [
      { ...customerPoRow },
      { ...customerPoRow, rfqItemId: 11, lineItem: "A2", poItemId: 91, poNo: "CUST-PO-56" },
    ];
    supplierPoRows = [
      supplierPoLine({ poItemId: 90, referencePrice: "300.0000" }),
      supplierPoLine({ poItemId: 91, lineId: 502, referencePrice: "1998.5000" }),
    ];
    manualPurchasePriceRows = [];

    const facets = await request(testApp).get(
      "/api/customer-rfq/sheet-view/facets?column=purchasePrice",
    );
    expect(facets.status).toBe(200);
    expect(facets.body.column).toBe("purchasePrice");
    const values = facets.body.values.map((v: any) => v.value).sort();
    expect(values).toEqual(["1998.5", "300"]);

    const include = encodeURIComponent(JSON.stringify(["1998.5"]));
    const filtered = await request(testApp).get(
      `/api/customer-rfq/sheet-view?purchasePriceInclude=${include}`,
    );
    expect(filtered.status).toBe(200);
    expect(filtered.body.total).toBe(1);
    expect(filtered.body.rows[0].lineItem).toBe("A2");
  });
});

describe("PUT /api/customer-rfq/purchase-price — a supplier PO price locks the cell", () => {
  it.each([
    ["a new manual price", { price: 99, force: true }],
    ["a request to clear an old manual price", { price: null }],
  ])("refuses %s without changing stored manual entries", async (_label, payload) => {
    sheetRows = [
      {
        rfqItemId: 10,
        lineItem: "A1",
        partNo: "P-100",
        description: "Widget",
        uom: "pc",
        rfqQty: "5",
        rfqUnitPrice: null,
        customerRfqId: 7,
        customerRfqNo: "CUST-001",
        customerName: "Acme",
        entryDate: null,
        expiryDate: null,
        buyerName: null,
        poItemId: 90,
        poNo: "CUST-PO-55",
        poDate: "2025-01-20",
        poQty: "3",
        poUnitPrice: "125.50",
      },
    ];
    // The supplier's PO prices the line; the customer PO price (125.50) does not.
    supplierPoRows = [
      {
        poItemId: 90,
        lineId: 501,
        finalActualCost: null,
        referencePrice: "118.75",
        poNo: "SUP-PO-77",
        internalPoNo: "PO-2025-0012",
        poCreatedAt: new Date("2025-01-20T00:00:00Z"),
        supplierName: "Delta Welding",
        poStatus: "sent",
        lineStatus: "pending",
      },
    ];
    manualPurchasePriceRows = [
      {
        rfqItemId: 10,
        poItemId: 90,
        price: "99.00",
        enteredByName: "Tester",
        enteredAt: new Date("2025-01-15T00:00:00Z"),
      },
    ];

    const res = await request(testApp)
      .put("/api/customer-rfq/purchase-price")
      .send({ poItemId: 90, rfqItemId: 10, ...payload });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      error: "السعر مقفول لأنه وارد في أمر الشراء الصادر للمورد",
      poPrice: "118.75",
      poNo: "SUP-PO-77",
    });
    expect(dbMock.insert).not.toHaveBeenCalled();
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.delete).not.toHaveBeenCalled();
    expect(auditInserts).toHaveLength(0);
  });

  it("rejects an omitted PO item id when the row is priced by a supplier PO", async () => {
    sheetRows = [
      {
        rfqItemId: 10,
        lineItem: "A1",
        partNo: "P-100",
        description: "Widget",
        uom: "pc",
        customerRfqId: 7,
        customerRfqNo: "CUST-001",
        poItemId: 90,
        poNo: "CUST-PO-55",
        poUnitPrice: "125.50",
      },
    ];
    supplierPoRows = [
      {
        poItemId: 90,
        lineId: 501,
        finalActualCost: null,
        referencePrice: "118.75",
        poNo: "SUP-PO-77",
        internalPoNo: "PO-2025-0012",
        poCreatedAt: new Date("2025-01-20T00:00:00Z"),
        supplierName: "Delta Welding",
        poStatus: "sent",
        lineStatus: "pending",
      },
    ];

    const res = await request(testApp)
      .put("/api/customer-rfq/purchase-price")
      .send({ rfqItemId: 10, poItemId: null, price: 99 });

    expect(res.status).toBe(409);
    expect(res.body.poPrice).toBe("118.75");
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it("allows a manual price on a line whose only PO is the customer's", async () => {
    sheetRows = [
      {
        rfqItemId: 10,
        lineItem: "A1",
        partNo: "P-100",
        description: "Widget",
        uom: "pc",
        rfqQty: "5",
        customerRfqId: 7,
        customerRfqNo: "CUST-001",
        poItemId: 90,
        poNo: "CUST-PO-55",
        poDate: "2025-01-20",
        poQty: "3",
        poUnitPrice: "125.50",
      },
    ];
    supplierPoRows = [];

    const res = await request(testApp)
      .put("/api/customer-rfq/purchase-price")
      .send({ rfqItemId: 10, poItemId: 90, price: 77 });

    expect(res.status).toBe(200);
    expect(res.body.purchasePrice).toBe("77");
    expect(dbMock.insert).toHaveBeenCalled();
  });

  it.each([
    ["a row with no PO", { rfqItemId: 11, poItemId: null, poNo: null, poUnitPrice: null }],
    [
      "a PO row without a price",
      { rfqItemId: 12, poItemId: 92, poNo: "CUST-PO-56", poUnitPrice: null },
    ],
  ])("allows a manual price on %s", async (_label, poFields) => {
    sheetRows = [
      {
        lineItem: "A1",
        partNo: "P-100",
        description: "Widget",
        uom: "pc",
        rfqQty: "5",
        customerRfqId: 7,
        customerRfqNo: "CUST-001",
        ...poFields,
      },
    ];

    const res = await request(testApp)
      .put("/api/customer-rfq/purchase-price")
      .send({ rfqItemId: poFields.rfqItemId, poItemId: poFields.poItemId, price: 77 });

    expect(res.status).toBe(200);
    expect(res.body.purchasePrice).toBe("77");
    expect(dbMock.insert).toHaveBeenCalled();
  });
});

// ── PO visibility in the items sheet view ───────────────────────────────────
// Reported bug: a customer PO existed at /customer-po/:id but its lines were
// absent from /items → «سجل البنود والطلبات». The sheet view is anchored on
// customer-RFQ items and joined the PO line only on
// `customer_po_items.customer_rfq_item_id`, so a line whose item FK was severed
// (the old save deleted + re-created the RFQ's items, and that FK is
// ON DELETE SET NULL) — or a PO entered with free/manual lines — produced no
// row at all.
describe("GET /api/customer-rfq/sheet-view — customer PO always visible", () => {
  const baseRfqRow = {
    lineItem: "A1",
    partNo: "P-100",
    description: "Widget",
    uom: "pc",
    rfqQty: "5",
    rfqUnitPrice: "120",
    customerRfqId: 7,
    customerRfqNo: "CUST-001",
    customerName: "Acme",
    entryDate: "2025-01-10",
    expiryDate: null,
    buyerName: "Sam",
  };

  it("shows a PO line whose RFQ-item link was severed, matched by partNo", async () => {
    // The stored PO line points at RFQ item 10 by partNo, but its
    // customer_rfq_item_id is NULL (nulled by ON DELETE SET NULL).
    sheetRows = [
      {
        ...baseRfqRow,
        rfqItemId: 10,
        poItemId: 90,
        poNo: "877",
        poDate: "2025-01-20",
        poQty: "3",
        poUnitPrice: "130",
        poLinkRfqItemId: null,
      },
    ];
    const res = await request(testApp).get("/api/customer-rfq/sheet-view");
    expect(res.status).toBe(200);
    expect(res.body.rows).toHaveLength(1);
    expect(res.body.rows[0].poNo).toBe("877");
    expect(res.body.rows[0].rfqItemId).toBe(10);
    expect(res.body.rows[0].poQty).toBe("3");
  });

  it("shows a PO entered with free/manual lines that link to no RFQ at all", async () => {
    // A manual PO line: no RFQ header, no RFQ item — it must still appear.
    sheetRows = [
      {
        rfqItemId: null,
        lineItem: "FREE-1",
        partNo: "P-FREE",
        description: "Manual line",
        uom: "pc",
        rfqQty: null,
        rfqUnitPrice: null,
        customerRfqId: null,
        customerRfqNo: null,
        customerName: null,
        entryDate: null,
        expiryDate: null,
        buyerName: null,
        poItemId: 91,
        poNo: "877",
        poDate: "2025-01-21",
        poQty: "2",
        poUnitPrice: "50",
      },
    ];
    const res = await request(testApp).get("/api/customer-rfq/sheet-view");
    expect(res.status).toBe(200);
    expect(res.body.rows).toHaveLength(1);
    expect(res.body.rows[0].poNo).toBe("877");
    expect(res.body.rows[0].rfqItemId).toBeNull();
    expect(res.body.rows[0].customerRfqNo).toBeNull();
  });

  it("still lists an RFQ item with no PO yet as a row with null PO columns", async () => {
    sheetRows = [{ ...baseRfqRow, rfqItemId: 11, poItemId: null }];
    const res = await request(testApp).get("/api/customer-rfq/sheet-view");
    expect(res.status).toBe(200);
    expect(res.body.rows).toHaveLength(1);
    expect(res.body.rows[0].rfqItemId).toBe(11);
    expect(res.body.rows[0].poNo).toBeNull();
    expect(res.body.rows[0].poItemId).toBeNull();
  });

  it("finds a severed-link PO line when searching by its PO number", async () => {
    sheetRows = [
      {
        ...baseRfqRow,
        rfqItemId: 10,
        poItemId: 90,
        poNo: "877",
        poDate: "2025-01-20",
        poQty: "3",
        poUnitPrice: "130",
        poLinkRfqItemId: null,
      },
    ];
    const res = await request(testApp).get("/api/customer-rfq/sheet-view?search=877");
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    expect(res.body.rows[0].poNo).toBe("877");
  });
});

describe("PATCH /api/customer-rfq/:id — saving preserves item ids", () => {
  // The save must UPDATE existing rows in place (never delete + re-insert), or
  // every customer-PO / supplier-offer link pointing at those ids is severed.
  const storedItem = {
    id: 1,
    customerRfqId: 42,
    partNo: "P1",
    lineItem: "ABCD",
    description: null,
    uom: "pc",
    qty: "3.0000",
    unitPrice: "10.0000",
    createdAt: new Date("2025-01-03"),
  };

  it("updates an edited item in place instead of recreating it", async () => {
    sessionState.role = "admin";
    detailRow = { ...insertedRfq };
    detailItems = [storedItem];
    approvedRows = [];
    const res = await request(testApp)
      .patch("/api/customer-rfq/42")
      .send({
        items: [{ partNo: "P1", lineItem: "ABCD", uom: "pc", qty: 4, unitPrice: 12 }],
      });
    expect(res.status).toBe(200);
    // Row 1 updated in place; nothing deleted, nothing re-inserted.
    expect(updatedItemIds).toContain(1);
    expect(deletedItemIds).toHaveLength(0);
    expect(insertedItems).toHaveLength(0);
  });

  it("soft-cancels (never deletes) the items the operator removed", async () => {
    sessionState.role = "admin";
    detailRow = { ...insertedRfq };
    detailItems = [storedItem, { ...storedItem, id: 2, partNo: "P2", lineItem: "EFGH" }];
    approvedRows = [];
    const res = await request(testApp)
      .patch("/api/customer-rfq/42")
      .send({ items: [{ partNo: "P1", lineItem: "ABCD", uom: "pc", qty: 4, unitPrice: 12 }] });
    expect(res.status).toBe(200);
    expect(updatedItemIds).toContain(1);
    // Removed item 2 is CANCELLED, not deleted — its history must survive.
    expect(deletedItemIds).toHaveLength(0);
    expect(cancelledItemIds).toContain(2);
    expect(insertedItems).toHaveLength(0);
  });

  it("inserts a genuinely new item without touching the existing one", async () => {
    sessionState.role = "admin";
    detailRow = { ...insertedRfq };
    detailItems = [storedItem];
    approvedRows = [];
    const res = await request(testApp)
      .patch("/api/customer-rfq/42")
      .send({
        items: [
          { partNo: "P1", lineItem: "ABCD", uom: "pc", qty: 4, unitPrice: 12 },
          { partNo: "P9", lineItem: "ZZZZ", uom: "pc", qty: 1, unitPrice: 99 },
        ],
      });
    expect(res.status).toBe(200);
    expect(updatedItemIds).toContain(1);
    expect(deletedItemIds).toHaveLength(0);
    expect(insertedItems).toHaveLength(1);
    expect(insertedItems[0].partNo).toBe("P9");
  });

  it("keeps repeated lines on distinct rows and inserts NOTHING on a re-save", async () => {
    // The reported defect (RFQ 5551): an item repeated in the submission
    // re-matched the SAME stored row every time, so the duplicate was pushed to
    // `toInsert` and a NEW row was added on every save — 14 rows for 3 items.
    // Three stored rows sharing a partNo must absorb three submitted copies.
    sessionState.role = "admin";
    detailRow = { ...insertedRfq };
    const repeated = (id: number) => ({
      ...storedItem,
      id,
      partNo: null,
      lineItem: "1511.002.GENRAL.0201",
      description: "FREON 22 25 LB",
      qty: `${id}.0000`,
    });
    detailItems = [repeated(1), repeated(2), repeated(3)];
    approvedRows = [];
    const res = await request(testApp)
      .patch("/api/customer-rfq/42")
      .send({
        items: [
          { lineItem: "1511.002.GENRAL.0201", description: "FREON 22 25 LB", qty: 1 },
          { lineItem: "1511.002.GENRAL.0201", description: "FREON 22 25 LB", qty: 2 },
          { lineItem: "1511.002.GENRAL.0201", description: "FREON 22 25 LB", qty: 3 },
        ],
      });
    expect(res.status).toBe(200);
    // All three stored rows updated in place — no duplicates created.
    expect(updatedItemIds.sort()).toEqual([1, 2, 3]);
    expect(insertedItems).toHaveLength(0);
    expect(cancelledItemIds).toHaveLength(0);
  });

  it("does not duplicate items across three consecutive saves of the same form", async () => {
    // The end-to-end shape of the report: the page renders the lines, the
    // operator saves, then saves again. The payload repeats one line (which is
    // what the buggy page produced once cancelled rows came back), and the live
    // row count must be STABLE — before the fix each save added another copy.
    sessionState.role = "admin";
    detailRow = { ...insertedRfq };
    statefulItems = true;
    detailItems = [
      {
        ...storedItem,
        id: 1,
        partNo: null,
        lineItem: "1511.002.GENRAL.0201",
        description: "FREON 22 25 LB",
      },
    ];
    approvedRows = [];
    const body = {
      items: [
        { lineItem: "1511.002.GENRAL.0201", description: "FREON 22 25 LB", qty: 4 },
        { lineItem: "1511.002.GENRAL.0201", description: "FREON 22 25 LB", qty: 4 },
      ],
    };
    for (let save = 1; save <= 3; save += 1) {
      const res = await request(testApp).patch("/api/customer-rfq/42").send(body);
      expect(res.status).toBe(200);
      // Two submitted copies must occupy exactly two rows, however many times
      // the same form is saved — the defect grew it 2 → 3 → 4.
      expect(detailItems.filter((it) => !it.isCancelled)).toHaveLength(2);
    }
    // The first save legitimately adds the second copy; the re-saves add none.
    expect(insertedItems).toHaveLength(1);
    expect(cancelledItemIds).toHaveLength(0);
  });

  it("does not resurrect a cancelled item on the next save", async () => {
    // A cancelled row is history: the detail query must not return it, so the
    // form cannot submit it and the matcher cannot revive it. Before the fix the
    // cancelled row came back in the payload, was matched again, and its
    // is_cancelled was flipped back to false.
    sessionState.role = "admin";
    detailRow = { ...insertedRfq };
    detailItems = [
      { ...storedItem, id: 1, isCancelled: false },
      { ...storedItem, id: 2, partNo: "P2", lineItem: "EFGH", isCancelled: true },
    ];
    approvedRows = [];
    const res = await request(testApp)
      .patch("/api/customer-rfq/42")
      .send({ items: [{ partNo: "P1", lineItem: "ABCD", uom: "pc", qty: 4 }] });
    expect(res.status).toBe(200);
    // Only the live row is touched; the cancelled row stays cancelled.
    expect(updatedItemIds).toEqual([1]);
    expect(updatedItemIds).not.toContain(2);
    expect(cancelledItemIds).not.toContain(2);
  });
});

describe("GET /api/customer-rfq/:id — cancelled items are history", () => {
  it("omits cancelled items from the detail payload", async () => {
    // The detail page renders `items` and re-submits them on save, so a cancelled
    // row returned here is exactly what made it reappear (and multiply).
    sessionState.role = "admin";
    detailItems = [
      {
        id: 1,
        customerRfqId: 42,
        partNo: "P1",
        lineItem: "ABCD",
        description: null,
        uom: "pc",
        qty: "3.0000",
        unitPrice: null,
        isCancelled: false,
        createdAt: new Date("2025-01-03"),
      },
      {
        id: 2,
        customerRfqId: 42,
        partNo: "P2",
        lineItem: "EFGH",
        description: null,
        uom: "pc",
        qty: "1.0000",
        unitPrice: null,
        isCancelled: true,
        createdAt: new Date("2025-01-03"),
      },
    ];
    detailRow = { ...insertedRfq };
    const res = await request(testApp).get("/api/customer-rfq/42");
    expect(res.status).toBe(200);
    expect(res.body.items.map((i: any) => i.id)).toEqual([1]);
    expect(res.body.itemCount).toBe(1);
  });
});

describe("customer-RFQ item multi-category (manager editor)", () => {
  it("returns the primary + extra categories with their owners", async () => {
    sessionState.role = "manager";
    catItemRow = { id: 7, categoryId: 3 };
    extraCatRows = [
      { categoryId: 5, employeeId: 11 },
      { categoryId: 9, employeeId: null },
    ];
    itemCategoryRows = [
      { id: 3, name: "أجهزة" },
      { id: 5, name: "قواطع" },
      { id: 9, name: "مقاومة حريق" },
    ];
    ownerRows = [{ categoryId: 5, employeeId: 11, isPrimary: true }];

    const res = await request(testApp).get("/api/customer-rfq/items/7/categories");
    expect(res.status).toBe(200);
    expect(res.body.customerRfqItemId).toBe(7);
    expect(res.body.primaryCategoryId).toBe(3);
    const cats = res.body.categories;
    expect(cats).toHaveLength(3);
    expect(cats[0]).toMatchObject({ categoryId: 3, categoryName: "أجهزة", isPrimary: true });
    expect(cats[1]).toMatchObject({
      categoryId: 5,
      categoryName: "قواطع",
      isPrimary: false,
      employeeId: 11,
    });
    expect(cats[2]).toMatchObject({ categoryId: 9, isPrimary: false, employeeId: null });
  });

  it("replaces the extra categories, resolving each category's owner", async () => {
    sessionState.role = "manager";
    catItemRow = {
      id: 7,
      categoryId: 3,
      description: "CIRCUIT BREAKER 3P 30A",
      partNo: "A9R41440",
      lineItem: null,
    };
    itemCategoryRows = [
      { id: 3, name: "أجهزة" },
      { id: 5, name: "قواطع" },
      { id: 9, name: "مقاومة حريق" },
    ];
    ownerRows = [
      { categoryId: 5, employeeId: 11, isPrimary: true },
      { categoryId: 9, employeeId: 12, isPrimary: false },
    ];

    const res = await request(testApp)
      .put("/api/customer-rfq/items/7/categories")
      .send({ categoryIds: [3, 5, 9] });

    expect(res.status).toBe(200);
    expect(res.body.categoryIds).toEqual([3, 5, 9]);
    // The primary category (3) is NOT duplicated in the junction.
    expect(junctionInserts).toHaveLength(2);
    const byCat = Object.fromEntries(junctionInserts.map((j) => [j.categoryId, j]));
    expect(byCat[5]).toMatchObject({ customerRfqItemId: 7, categoryId: 5, employeeId: 11 });
    expect(byCat[9]).toMatchObject({ customerRfqItemId: 7, categoryId: 9, employeeId: 12 });
    expect(byCat[3]).toBeUndefined();
    // Audited.
    expect(auditInserts.some((a) => a.action === "customer_rfq.item_categories_updated")).toBe(
      true,
    );
    // The manager's decision is recorded against the item IDENTITY so the SAME
    // item keeps this category in a later RFQ (the operator's rule that a manual
    // correction is authoritative).
    expect(memoryInserts).toHaveLength(1);
    expect(memoryInserts[0]).toMatchObject({ categoryId: 3, source: "manual" });
  });

  it("coverage: a BRAND extra gets NO owner; a SUBCATEGORY extra inherits its DOMAIN's owner", async () => {
    sessionState.role = "manager";
    catItemRow = { id: 7, categoryId: 3 };
    itemCategoryRows = [
      { id: 3, name: "كهرباء", kind: "functional", parentId: null },
      { id: 5, name: "قواطع", kind: "subcategory", parentId: 3 },
      { id: 9, name: "Siemens", kind: "brand", parentId: null },
    ];
    ownerRows = [
      { categoryId: 3, employeeId: 5, isPrimary: true }, // domain owner
      { categoryId: 5, employeeId: 99, isPrimary: true }, // a subcategory "owner" that must NOT be used
    ];

    const res = await request(testApp)
      .put("/api/customer-rfq/items/7/categories")
      .send({ categoryIds: [3, 5, 9] });

    expect(res.status).toBe(200);
    const byCat = Object.fromEntries(junctionInserts.map((j) => [j.categoryId, j]));
    // Subcategory 5 carries the DOMAIN (3) owner (5), never its own (99).
    expect(byCat[5]).toMatchObject({ categoryId: 5, employeeId: 5 });
    // Brand 9 never carries an owner.
    expect(byCat[9]).toMatchObject({ categoryId: 9, employeeId: null });
  });

  it("lets the manager move the PRIMARY category and stores it on the item", async () => {
    sessionState.role = "manager";
    catItemRow = { id: 7, categoryId: 3 };
    detailItems = [{ id: 7, categoryId: 3 }];
    itemCategoryRows = [
      { id: 3, name: "أجهزة" },
      { id: 5, name: "قواطع" },
      { id: 9, name: "مقاومة حريق" },
    ];
    ownerRows = [];

    const res = await request(testApp)
      .put("/api/customer-rfq/items/7/categories")
      .send({ categoryIds: [3, 5, 9], primaryCategoryId: 9 });

    expect(res.status).toBe(200);
    expect(res.body.primaryCategoryId).toBe(9);
    // The item row itself now carries the corrected primary category.
    expect(detailItems.find((it: any) => it.id === 7)?.categoryId).toBe(9);
    // The new primary (9) is not duplicated in the junction; the old one (3) is.
    const cats = junctionInserts.map((j) => j.categoryId).sort((a, b) => a - b);
    expect(cats).toEqual([3, 5]);
  });

  it("falls back to a chosen category when the requested primary is not in the list", async () => {
    sessionState.role = "manager";
    catItemRow = { id: 7, categoryId: 3 };
    detailItems = [{ id: 7, categoryId: 3 }];
    itemCategoryRows = [
      { id: 3, name: "أجهزة" },
      { id: 5, name: "قواطع" },
      { id: 9, name: "مقاومة حريق" },
    ];
    ownerRows = [];

    const res = await request(testApp)
      .put("/api/customer-rfq/items/7/categories")
      .send({ categoryIds: [5, 9], primaryCategoryId: 3 });

    expect(res.status).toBe(200);
    // 3 was not chosen — the stored primary is not among them, so the first
    // chosen category wins rather than leaving the item pointing elsewhere.
    expect(res.body.primaryCategoryId).toBe(5);
    expect(detailItems.find((it: any) => it.id === 7)?.categoryId).toBe(5);
  });

  it("rejects an empty category list", async () => {
    sessionState.role = "manager";
    catItemRow = { id: 7, categoryId: 3 };
    const res = await request(testApp)
      .put("/api/customer-rfq/items/7/categories")
      .send({ categoryIds: [] });
    expect(res.status).toBe(400);
  });

  it("404s for an unknown item", async () => {
    sessionState.role = "manager";
    catItemRow = null;
    const res = await request(testApp)
      .put("/api/customer-rfq/items/999/categories")
      .send({ categoryIds: [5] });
    expect(res.status).toBe(404);
  });

  it("lets a data-entry employee edit categories (customer-rfq edit permission)", async () => {
    sessionState.role = "data_entry";
    catItemRow = { id: 7, categoryId: 3 };
    const res = await request(testApp)
      .put("/api/customer-rfq/items/7/categories")
      .send({ categoryIds: [5] });
    expect(res.status).not.toBe(403);
  });
});

describe("GET /api/customer-rfq/item-categories (تصنيفات البنود tab)", () => {
  it("lists items with line item / part no / description / category for everyone", async () => {
    itemCategoryListRows = [
      {
        id: 1,
        partNo: "A9R41440",
        lineItem: "5720.011",
        description: "قاطع كهربائي",
        uom: "قطعة",
        qty: "4.0000",
        categoryId: 3,
        isCancelled: false,
        customerRfqId: 10,
        customerRfqNo: "CRFQ-2026-000001",
        customerName: "EDC",
      },
      {
        id: 2,
        partNo: null,
        lineItem: null,
        description: "بند غير مصنّف",
        uom: null,
        qty: null,
        categoryId: null,
        isCancelled: false,
        customerRfqId: 10,
        customerRfqNo: "CRFQ-2026-000001",
        customerName: "EDC",
      },
    ];
    itemCategoryRows = [{ id: 3, name: "قواطع" }];
    ownerRows = [{ categoryId: 3, employeeId: 20, isPrimary: true }];
    employeeRow = { id: 20, name: "أحمد" };

    const res = await request(testApp).get("/api/customer-rfq/item-categories");
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(2);
    const rows = res.body.rows;
    expect(rows[0]).toMatchObject({
      customerRfqItemId: 1,
      partNo: "A9R41440",
      lineItem: "5720.011",
      description: "قاطع كهربائي",
      qty: "4",
      categoryName: "قواطع",
      employeeId: 20,
      employeeName: "أحمد",
    });
    expect(rows[0].categories).toHaveLength(1);
    expect(rows[0].categories[0]).toMatchObject({
      categoryId: 3,
      categoryName: "قواطع",
      isPrimary: true,
    });
    // The primary category's responsible employee is resolved from
    // employee_categories (the junction row does not carry it).
    expect(rows[0].categories[0].employeeId).toBe(20);
    // The unclassified item is still listed.
    expect(rows[1]).toMatchObject({ customerRfqItemId: 2, categoryId: null });
    expect(rows[1].categories).toHaveLength(0);
  });

  it("filters to unclassified items", async () => {
    itemCategoryListRows = [
      { id: 1, categoryId: 3, isCancelled: false, customerRfqId: 10, customerRfqNo: "A" },
      { id: 2, categoryId: null, isCancelled: false, customerRfqId: 10, customerRfqNo: "A" },
    ];
    itemCategoryRows = [{ id: 3, name: "قواطع" }];
    const res = await request(testApp).get(
      "/api/customer-rfq/item-categories?categoryId=unclassified",
    );
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    expect(res.body.rows[0].customerRfqItemId).toBe(2);
  });

  it("filters by a specific category", async () => {
    itemCategoryListRows = [
      { id: 1, categoryId: 3, isCancelled: false, customerRfqId: 10, customerRfqNo: "A" },
      { id: 2, categoryId: null, isCancelled: false, customerRfqId: 10, customerRfqNo: "A" },
    ];
    itemCategoryRows = [{ id: 3, name: "قواطع" }];
    const res = await request(testApp).get("/api/customer-rfq/item-categories?categoryId=3");
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    expect(res.body.rows[0].customerRfqItemId).toBe(1);
  });

  it("is readable by a data-entry employee (view only)", async () => {
    sessionState.role = "data_entry";
    itemCategoryListRows = [];
    const res = await request(testApp).get("/api/customer-rfq/item-categories");
    expect(res.status).toBe(200);
  });

  it("lists the category options for the editor", async () => {
    itemCategoryRows = [
      { id: 3, name: "قواطع" },
      { id: 5, name: "كهرباء" },
    ];
    const res = await request(testApp).get("/api/customer-rfq/item-category-options");
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(2);
  });

  it("lists categories with NO responsible employee (the «بلا مسؤول» root cause)", async () => {
    unownedCategoryRows = [
      { id: 4, name: "أجهزة", itemCount: 12 },
      { id: 6, name: "مقاومة حريق", itemCount: 3 },
    ];
    const res = await request(testApp).get("/api/customer-rfq/unowned-categories");
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(2);
    expect(res.body[0]).toMatchObject({ id: 4, name: "أجهزة", itemCount: 12 });
  });

  it("returns an empty unowned list when every category has an owner", async () => {
    unownedCategoryRows = [];
    const res = await request(testApp).get("/api/customer-rfq/unowned-categories");
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });
});

describe("GET /api/customer-rfq/classification-review-queue (بنود تحتاج مراجعة)", () => {
  it("lists an unclassified item with reason `unclassified`", async () => {
    reviewCatalogueRows = [
      { id: 3, name: "كهرباء" },
      { id: 9, name: "أجهزة" },
    ];
    supplierCategoryRows = [{ name: "كهرباء" }, { name: "أجهزة" }];
    itemCategoryListRows = [
      {
        id: 501,
        partNo: "PN-1",
        lineItem: "LI-1",
        description: "مروحة تهوية صناعية",
        categoryId: null,
        classifyConfidence: null,
        classifyReason: null,
        customerRfqId: 7,
        customerRfqNo: "CRFQ-2026-000007",
        customerName: "Acme",
      },
    ];
    const res = await request(testApp).get("/api/customer-rfq/classification-review-queue");
    expect(res.status).toBe(200);
    // With no keyword evidence at all the classifier matches nothing, so the
    // item is reported as «غير مصنّف» rather than dropped from the queue.
    expect(res.body.count).toBe(1);
    expect(res.body.items[0]).toMatchObject({
      itemId: 501,
      reason: "unclassified",
      categoryId: null,
      categoryName: null,
    });
    expect(res.body.byReason.unclassified).toBe(1);
  });

  it("reports `category_not_in_suppliers` when the category is not a trade category", async () => {
    reviewCatalogueRows = [{ id: 77, name: "تصنيف داخلي قديم" }];
    supplierCategoryRows = [{ name: "كهرباء" }, { name: "أجهزة" }];
    itemCategoryListRows = [
      {
        id: 502,
        partNo: "PN-2",
        lineItem: "LI-2",
        description: "بند مصنَّف بتصنيف غير تجاري",
        categoryId: 77,
        classifyConfidence: "80",
        classifyReason: "keyword: x",
        customerRfqId: 7,
        customerRfqNo: "CRFQ-2026-000008",
        customerName: "Acme",
      },
    ];
    const res = await request(testApp).get("/api/customer-rfq/classification-review-queue");
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(1);
    expect(res.body.items[0]).toMatchObject({
      itemId: 502,
      reason: "category_not_in_suppliers",
      categoryId: 77,
      categoryName: "تصنيف داخلي قديم",
    });
    expect(res.body.byReason.category_not_in_suppliers).toBe(1);
  });

  it("turns a non-array trade-category list into no predicate at all", async () => {
    // The production failure: a value that was not an array reached
    // `<> ALL(...)` and Postgres raised
    // "op ANY/ALL (array) requires array on right side". The guard is the only
    // thing standing between that value and the database.
    const { safeTradeCategoryIds } = await import("../../modules/customer-rfq/routes");
    expect(safeTradeCategoryIds(undefined)).toBeNull();
    expect(safeTradeCategoryIds(null)).toBeNull();
    expect(safeTradeCategoryIds("3,14,27")).toBeNull();
    expect(safeTradeCategoryIds({ 0: 3 })).toBeNull();
    expect(safeTradeCategoryIds([])).toBeNull();
    expect(safeTradeCategoryIds([3, Number.NaN, "14", null, 27])).toEqual([3, 27]);
    expect(safeTradeCategoryIds([3, 14, 27])).toEqual([3, 14, 27]);
  });

  it("filters the actionable set in SQL, not after the LIMIT", async () => {
    // The defect this guards: applying `limit` to the SCAN and filtering in JS
    // afterwards reports an empty queue whenever the newest rows happen to be
    // fine — every real review case hides behind them. The mock cannot see a
    // filter, so the built WHERE is asserted directly: it must carry BOTH the
    // cancelled exclusion and the «not one of the trade categories» predicate.
    reviewCatalogueRows = [{ id: 3, name: "كهرباء" }];
    supplierCategoryRows = [{ name: "كهرباء" }];
    itemCategoryListRows = [];
    const res = await request(testApp).get("/api/customer-rfq/classification-review-queue");
    expect(res.status).toBe(200);
    const cond = JSON.stringify(reviewWhereCond);
    expect(cond).not.toBe("null");
    // `isCancelled` equality and the "not one of the trade categories"
    // predicate both present. The predicate must be drizzle's typed
    // `notInArray`, never a hand-written `<> ALL(...)`: an interpolated JS array
    // is bound one parameter per element and Postgres rejects it with
    // "op ANY/ALL (array) requires array on right side".
    expect(cond).toContain("isCancelled");
    expect(cond).toContain("notInArray");
    expect(cond).not.toContain("<> ALL");
    // The portal filters its category picker with this, so it must be the ids
    // the queue itself used — not a second, drifting computation.
    expect(res.body.tradeCategoryIds).toEqual([3]);
  });

  it("does NOT list an item whose category IS a trade category", async () => {
    reviewCatalogueRows = [{ id: 3, name: "كهرباء" }];
    supplierCategoryRows = [{ name: "كهرباء" }];
    itemCategoryListRows = [
      {
        id: 503,
        partNo: "PN-3",
        lineItem: "LI-3",
        description: "بند مصنَّف تصنيفًا تجاريًا سليمًا",
        categoryId: 3,
        classifyConfidence: "90",
        classifyReason: "keyword: cable",
        customerRfqId: 7,
        customerRfqNo: "CRFQ-2026-000009",
        customerName: "Acme",
      },
    ];
    const res = await request(testApp).get("/api/customer-rfq/classification-review-queue");
    expect(res.status).toBe(200);
    // The mock serves rows regardless of the WHERE, so the JS pass must still
    // exclude it: a correctly-classified item under a live trade category is not
    // actionable, and a queue that never empties is one nobody reads.
    expect(res.body.count).toBe(0);
    expect(res.body.items).toEqual([]);
  });
});

describe("GET /api/customer-rfq/open-requests", () => {
  // A request whose close date is `days` away, with one open item.
  function openRequest(id: number, days: number, over: Record<string, any> = {}) {
    const d = new Date();
    d.setDate(d.getDate() + days);
    const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
      d.getDate(),
    ).padStart(2, "0")}`;
    return {
      rfq: {
        ...insertedRfq,
        id,
        internalNo: `CRFQ-${id}`,
        customerRfqNo: `CRFQ-2026-00000${id}`,
        customerName: "عميل تجريبي",
        entryDate: "2026-01-01",
        expiryDate: iso,
        status: "sent",
        isCancelled: false,
        ...over,
      },
    };
  }

  it("returns an open request with its countdown and assigned employees", async () => {
    openRequestRows = [openRequest(1, 3)];
    detailItems = [
      {
        id: 10,
        customerRfqId: 1,
        partNo: "P1",
        lineItem: "A1",
        description: "بند أول",
        uom: "pc",
        qty: "3",
        unitPrice: "10",
        isCancelled: false,
      },
      {
        id: 11,
        customerRfqId: 1,
        partNo: "P2",
        lineItem: "A2",
        description: "بند ثانٍ",
        uom: "pc",
        qty: "2",
        unitPrice: null,
        isCancelled: false,
      },
    ];
    openAssignmentRows = [
      {
        customerRfqItemId: 10,
        employeeId: 5,
        employeeName: "أحمد",
        categoryId: 3,
        categoryName: "كهرباء",
      },
      {
        customerRfqItemId: 11,
        employeeId: 5,
        employeeName: "أحمد",
        categoryId: 3,
        categoryName: "كهرباء",
      },
    ];
    const res = await request(testApp).get("/api/customer-rfq/open-requests");
    expect(res.status).toBe(200);
    expect(res.body.rows).toHaveLength(1);
    const row = res.body.rows[0];
    expect(row.internalNo).toBe("CRFQ-1");
    expect(row.remainingDays).toBe(3);
    expect(row.urgency).toBe("soon");
    expect(row.remainingLabel).toBe("متبقي 3 أيام");
    expect(row.itemCount).toBe(2);
    expect(row.assignees).toEqual([{ employeeId: 5, employeeName: "أحمد", itemCount: 2 }]);
    expect(row.assignedItemCount).toBe(2);
    expect(row.unassignedItemCount).toBe(0);
    expect(res.body.totals).toMatchObject({ count: 1, soon: 1, overdue: 0, items: 2 });
  });

  it("counts the items with no responsible employee instead of hiding them", async () => {
    openRequestRows = [openRequest(2, 10)];
    detailItems = [
      {
        id: 20,
        customerRfqId: 2,
        partNo: "P1",
        lineItem: "A1",
        uom: "pc",
        qty: "1",
        unitPrice: null,
        isCancelled: false,
      },
      {
        id: 21,
        customerRfqId: 2,
        partNo: "P2",
        lineItem: "A2",
        uom: "pc",
        qty: "1",
        unitPrice: null,
        isCancelled: false,
      },
    ];
    openAssignmentRows = [
      {
        customerRfqItemId: 20,
        employeeId: 7,
        employeeName: "منى",
        categoryId: 3,
        categoryName: "كهرباء",
      },
    ];
    const res = await request(testApp).get("/api/customer-rfq/open-requests");
    expect(res.status).toBe(200);
    expect(res.body.rows[0].assignedItemCount).toBe(1);
    expect(res.body.rows[0].unassignedItemCount).toBe(1);
    expect(res.body.totals.unassignedItems).toBe(1);
    // The employee must appear with the count of the items they actually own.
    expect(res.body.rows[0].assignees).toEqual([
      { employeeId: 7, employeeName: "منى", itemCount: 1 },
    ]);
  });

  it("never lists a request whose close date has passed unless asked", async () => {
    // The reported defect: 26R012682 closed 2026-10-17 and appeared as «open»
    // because the window reached back `today - days`. A passed close date means
    // no quote can be submitted any more, so the lower bound must be TODAY.
    openRequestRows = [openRequest(3, -4)];
    detailItems = [
      {
        id: 30,
        customerRfqId: 3,
        partNo: "P1",
        lineItem: "A1",
        uom: "pc",
        qty: "1",
        unitPrice: "5",
        isCancelled: false,
      },
    ];
    await request(testApp).get("/api/customer-rfq/open-requests");
    // The mock serves whatever rows it is given, so only the built WHERE can
    // prove the bound — a route that lists everything would pass a row assert.
    const cond = JSON.stringify(openRequestWhereCond);
    expect(cond).toContain("expiryDate");
    const today = new Date();
    const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    expect(cond).toContain(todayStr);
  });

  it("lists overdue requests on request, labelled as past their close date", async () => {
    openRequestRows = [openRequest(3, -4)];
    detailItems = [
      {
        id: 30,
        customerRfqId: 3,
        partNo: "P1",
        lineItem: "A1",
        uom: "pc",
        qty: "1",
        unitPrice: "5",
        isCancelled: false,
      },
    ];
    const res = await request(testApp).get(
      "/api/customer-rfq/open-requests?includeOverdue=true&days=30",
    );
    expect(res.status).toBe(200);
    expect(res.body.rows[0].urgency).toBe("overdue");
    expect(res.body.rows[0].remainingLabel).toBe("متأخر 4 أيام");
    // The label must say plainly that the window is gone, not just «متأخر».
    expect(res.body.rows[0].closePassed).toBe(true);
    expect(res.body.rows[0].closePassedLabel).toContain("انتهى");
    expect(res.body.window.includeOverdue).toBe(true);
  });

  it("discloses how many overdue requests were left out", async () => {
    openRequestRows = [openRequest(13, 6)];
    detailItems = [];
    openOlderNotShown = 102;
    const res = await request(testApp).get("/api/customer-rfq/open-requests");
    expect(res.status).toBe(200);
    expect(res.body.window.hiddenOverdue).toBe(102);
    expect(res.body.window.includeOverdue).toBe(false);
  });

  it("drops a request the customer is no longer owed anything on", async () => {
    // Every PO'd item delivered → the derived status is `delivered` at 100%.
    openRequestRows = [openRequest(4, 5)];
    detailItems = [
      {
        id: 40,
        customerRfqId: 4,
        partNo: "P1",
        lineItem: "A1",
        uom: "pc",
        qty: "2",
        unitPrice: "5",
        isCancelled: false,
      },
    ];
    poItemRows = [
      {
        customerRfqItemId: 40,
        customerPoItemId: 400,
        qty: "2",
        totalDeliveredQty: "2",
        totalRejectedByCustomerQty: "0",
        deliveryStatus: "delivered",
      },
    ];
    const res = await request(testApp).get("/api/customer-rfq/open-requests");
    expect(res.status).toBe(200);
    expect(res.body.rows).toEqual([]);
    expect(res.body.totals.count).toBe(0);
  });

  it("keeps a PARTIALLY delivered request open", async () => {
    // The customer is still owed goods, so the request is not finished — a
    // request dropped here is work nobody sees again.
    openRequestRows = [openRequest(5, 2)];
    detailItems = [
      {
        id: 50,
        customerRfqId: 5,
        partNo: "P1",
        lineItem: "A1",
        uom: "pc",
        qty: "2",
        unitPrice: "5",
        isCancelled: false,
      },
    ];
    poItemRows = [
      {
        customerRfqItemId: 50,
        customerPoItemId: 500,
        qty: "2",
        totalDeliveredQty: "1",
        totalRejectedByCustomerQty: "0",
        deliveryStatus: "partial",
      },
    ];
    const res = await request(testApp).get("/api/customer-rfq/open-requests");
    expect(res.status).toBe(200);
    expect(res.body.rows).toHaveLength(1);
    expect(res.body.rows[0].requestStatus.deliveredPct).toBe(0);
  });

  it("excludes a request that failed (rejected delivery, nothing delivered)", async () => {
    openRequestRows = [openRequest(6, 1)];
    detailItems = [
      {
        id: 60,
        customerRfqId: 6,
        partNo: "P1",
        lineItem: "A1",
        uom: "pc",
        qty: "1",
        unitPrice: "5",
        isCancelled: false,
      },
    ];
    poItemRows = [
      {
        customerRfqItemId: 60,
        customerPoItemId: 600,
        qty: "1",
        totalDeliveredQty: "0",
        totalRejectedByCustomerQty: "1",
        deliveryStatus: "rejected",
      },
    ];
    const res = await request(testApp).get("/api/customer-rfq/open-requests");
    expect(res.status).toBe(200);
    expect(res.body.rows).toEqual([]);
  });

  it("applies the close-date window in SQL, not after loading every request", async () => {
    // The defect this guards: filtering 4,700 requests in JS. The mock serves
    // whatever rows it is given, so the only way to assert the bound is to read
    // the built WHERE — a route that loads everything would still pass a
    // rows-based assertion on a small fixture.
    openRequestRows = [openRequest(7, 3)];
    detailItems = [];
    await request(testApp).get("/api/customer-rfq/open-requests?days=30");
    expect(openRequestWhereCond).not.toBeNull();
    const cond = JSON.stringify(openRequestWhereCond);
    expect(cond).toContain("expiryDate");
    // BOTH bounds: a window with no lower bound reported 1,474 overdue rows on
    // live data and read as a total.
    expect(cond).toContain("lte");
    expect(cond).toContain("gte");
  });

  it("discloses the requests that close before the window instead of hiding them", async () => {
    openRequestRows = [openRequest(11, 3)];
    detailItems = [
      {
        id: 110,
        customerRfqId: 11,
        partNo: "P1",
        lineItem: "A1",
        uom: "pc",
        qty: "1",
        unitPrice: null,
        isCancelled: false,
      },
    ];
    openOlderNotShown = 1372;
    const res = await request(testApp).get("/api/customer-rfq/open-requests?days=30");
    expect(res.status).toBe(200);
    // A bounded list must never present itself as the whole set.
    expect(res.body.window.olderNotShown).toBe(1372);
    expect(res.body.window.from).toBeTruthy();
    expect(res.body.window.today).toBeTruthy();
    expect(res.body.rows).toHaveLength(1);
  });

  it("filters to requests with unassigned items when asked", async () => {
    openRequestRows = [openRequest(8, 3), openRequest(9, 4)];
    detailItems = [
      {
        id: 80,
        customerRfqId: 8,
        partNo: "P1",
        lineItem: "A1",
        uom: "pc",
        qty: "1",
        unitPrice: null,
        isCancelled: false,
      },
      {
        id: 90,
        customerRfqId: 9,
        partNo: "P2",
        lineItem: "A2",
        uom: "pc",
        qty: "1",
        unitPrice: null,
        isCancelled: false,
      },
    ];
    openAssignmentRows = [
      {
        customerRfqItemId: 80,
        employeeId: 5,
        employeeName: "أحمد",
        categoryId: 3,
        categoryName: "كهرباء",
      },
    ];
    const res = await request(testApp).get("/api/customer-rfq/open-requests?onlyUnassigned=true");
    expect(res.status).toBe(200);
    expect(res.body.rows.map((r: any) => r.id)).toEqual([9]);
  });

  it("ignores an item cancelled on the request when counting what is owed", async () => {
    openRequestRows = [openRequest(10, 6)];
    detailItems = [
      {
        id: 100,
        customerRfqId: 10,
        partNo: "P1",
        lineItem: "A1",
        uom: "pc",
        qty: "1",
        unitPrice: "5",
        isCancelled: false,
      },
      {
        id: 101,
        customerRfqId: 10,
        partNo: "P2",
        lineItem: "A2",
        uom: "pc",
        qty: "1",
        unitPrice: null,
        isCancelled: true,
      },
    ];
    openAssignmentRows = [
      {
        customerRfqItemId: 100,
        employeeId: 5,
        employeeName: "أحمد",
        categoryId: 3,
        categoryName: "كهرباء",
      },
      {
        customerRfqItemId: 101,
        employeeId: 6,
        employeeName: "سارة",
        categoryId: 3,
        categoryName: "كهرباء",
      },
    ];
    const res = await request(testApp).get("/api/customer-rfq/open-requests");
    expect(res.status).toBe(200);
    // A cancelled line is not work anyone owes, so it must not inflate the
    // item count nor the responsibility of the employee it used to belong to.
    expect(res.body.rows[0].itemCount).toBe(1);
    expect(res.body.rows[0].assignees).toEqual([
      { employeeId: 5, employeeName: "أحمد", itemCount: 1 },
    ]);
  });

  it("keeps a request whose ordered items are delivered but which still has un-ordered items", async () => {
    // The end-to-end shape of the live defect: 3 live items, 1 on a PO, that one
    // delivered → «نجح بالكامل», while 2 items were never ordered at all.
    openRequestRows = [openRequest(12, 5)];
    detailItems = [
      {
        id: 120,
        customerRfqId: 12,
        partNo: "P1",
        lineItem: "A1",
        uom: "pc",
        qty: "2",
        unitPrice: "5",
        isCancelled: false,
      },
      {
        id: 121,
        customerRfqId: 12,
        partNo: "P2",
        lineItem: "A2",
        uom: "pc",
        qty: "1",
        unitPrice: "5",
        isCancelled: false,
      },
      {
        id: 122,
        customerRfqId: 12,
        partNo: "P3",
        lineItem: "A3",
        uom: "pc",
        qty: "1",
        unitPrice: "5",
        isCancelled: false,
      },
    ];
    poItemRows = [
      {
        customerRfqItemId: 120,
        customerPoItemId: 1200,
        qty: "2",
        totalDeliveredQty: "2",
        totalRejectedByCustomerQty: "0",
        deliveryStatus: "delivered",
      },
    ];
    const res = await request(testApp).get("/api/customer-rfq/open-requests");
    expect(res.status).toBe(200);
    expect(res.body.rows).toHaveLength(1);
    expect(res.body.rows[0].requestStatus.stage).toBe("delivered");
    expect(res.body.rows[0].requestStatus.deliveredPct).toBe(100);
    // …and it is still OPEN, with the un-ordered items disclosed.
    expect(res.body.rows[0].unorderedItems).toBe(2);
    expect(res.body.rows[0].itemCount).toBe(3);
  });

  it("clamps the window to a sane range instead of trusting the caller", async () => {
    openRequestRows = [];
    const res = await request(testApp).get("/api/customer-rfq/open-requests?days=99999");
    expect(res.status).toBe(200);
    expect(res.body.window.days).toBe(365);
    const res2 = await request(testApp).get("/api/customer-rfq/open-requests?days=abc");
    expect(res2.body.window.days).toBe(30);
  });
});
