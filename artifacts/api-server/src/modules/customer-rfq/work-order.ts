/**
 * Employee work order — أمر الشغل
 *
 * The signed-in employee's own slice of the procurement work: every customer-RFQ
 * line whose OPEN responsibility period is theirs, with the customer it came
 * from, the RFQ numbers, the category path, and what has happened to the line so
 * far (offers received, converted to a purchase order).
 *
 *   GET /work-order/mine?search=&categoryId=&pending=1&includeCancelled=1
 *
 * READ-ONLY. This file never writes: no assignment, category or RFQ is changed
 * here, and nothing on another screen moves.
 *
 * Not to be confused with `work_order_assignments` (أوامر شغل الاستلام والتسليم
 * للمندوبين) — those are PO receipt/delivery tasks handed to field
 * representatives. This is the purchasing employee's line-level work order.
 *
 * Responsibility lives on the CUSTOMER item (`customer_rfq_item_assignments`),
 * and only a human-approved row counts as work — a `pending` suggestion is shown
 * but marked «بانتظار الاعتماد», because it carries no responsibility yet.
 */
import { Router } from "express";
import {
  db,
  customerRfqItemAssignmentsTable,
  customerRfqItemsTable,
  customerRfqsTable,
  rfqItemsTable,
  offerItemsTable,
  purchaseOrdersTable,
  purchaseOrderItemsTable,
  itemMasterTable,
  employeesTable,
} from "@workspace/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { requireAuth } from "../../middlewares/auth";
import { loadCategoryPaths } from "../../shared/category-path";

const router = Router();

export interface WorkOrderRow {
  itemId: number;
  customerRfqId: number;
  /** كود الصنف — item_master.code, when the line is linked to a master item. */
  itemCode: string | null;
  partNo: string | null;
  lineItem: string | null;
  description: string | null;
  descriptionTranslation: string | null;
  uom: string | null;
  qty: string | null;
  customerName: string | null;
  customerRfqNo: string | null;
  internalNo: string | null;
  rfqStatus: string | null;
  entryDate: string | null;
  categoryId: number | null;
  categoryName: string | null;
  categoryPath: string | null;
  reviewStatus: string;
  /** When this responsibility period started — the date the line became theirs. */
  assignedAt: string | null;
  /** Supplier lines linked to this customer item that received at least one offer. */
  offers: number;
  /** A PO line exists for one of this item's supplier lines (identity match). */
  converted: boolean;
  isCancelled: boolean;
}

export interface WorkOrderKpis {
  lines: number;
  rfqs: number;
  pending: number;
  withOffers: number;
  converted: number;
}

function normKey(v: string | null | undefined): string {
  return (v ?? "").trim().toLowerCase();
}

/** The company's calendar — every "today" on this page is Cairo's, not UTC's. */
const CAIRO_TZ = "Africa/Cairo";

/** Cairo's offset from UTC, in milliseconds, at a given instant. */
function cairoOffsetMs(at: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: CAIRO_TZ,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(at);
  const pick = (type: string): number =>
    Number.parseInt(parts.find((p) => p.type === type)?.value ?? "0", 10);
  const asUtc = Date.UTC(
    pick("year"),
    pick("month") - 1,
    pick("day"),
    pick("hour") % 24,
    pick("minute"),
    pick("second"),
  );
  return asUtc - at.getTime();
}

/** Today in Cairo as `YYYY-MM-DD` — the day the operator is working in. */
export function cairoDay(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: CAIRO_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/**
 * The instant today started in Cairo. The KPI cards count from here, so a line
 * assigned at 00:30 Cairo belongs to today even though UTC still reads
 * yesterday.
 */
export function cairoDayStart(now: Date = new Date()): Date {
  const [y, m, d] = cairoDay(now)
    .split("-")
    .map((v) => Number.parseInt(v, 10));
  const midnightUtc = Date.UTC(y, m - 1, d, 0, 0, 0);
  // Two passes: the offset in force at local midnight can differ from the one
  // at the UTC guess (Egypt switches to summer time at midnight), and a
  // one-hour shift would move the boundary.
  const first = midnightUtc - cairoOffsetMs(new Date(midnightUtc));
  return new Date(midnightUtc - cairoOffsetMs(new Date(first)));
}

/**
 * Does one of the PO lines of the supplier RFQs linked to this item fulfil the
 * supplier line? Identity matching only (lineItem → partNo → description), the
 * same rule the item KPIs use: a part number alone is not an item identity.
 */
function matchesPoLine(
  line: { lineItem: string | null; partNo: string | null; description: string | null },
  poLines: { lineItem: string | null; partNo: string | null; description: string | null }[],
): boolean {
  const by = (pick: (l: typeof line) => string | null): boolean => {
    const key = normKey(pick(line));
    if (!key) return false;
    return poLines.some((p) => normKey(pick(p)) === key);
  };
  return by((l) => l.lineItem) || by((l) => l.partNo) || by((l) => l.description);
}

router.get("/work-order/mine", requireAuth, async (req, res): Promise<void> => {
  const session = (req as unknown as { session?: { employeeId?: number } }).session;
  const employeeId = session?.employeeId ?? null;
  if (!employeeId) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const search = String(req.query.search ?? "").trim();
  const categoryIdQ = Number(req.query.categoryId ?? "");
  const onlyPending = String(req.query.pending ?? "") === "1";
  const includeCancelled = String(req.query.includeCancelled ?? "") === "1";
  // The KPI cards count today unless the operator asks for the whole history.
  const kpiScope: "today" | "all" = String(req.query.kpiScope ?? "") === "all" ? "all" : "today";
  const today = cairoDay();
  const dayStart = cairoDayStart();

  const [employee] = await db
    .select({ id: employeesTable.id, name: employeesTable.name })
    .from(employeesTable)
    .where(eq(employeesTable.id, employeeId))
    .limit(1);

  const empty = (name: string | null): void => {
    res.json({
      employee: { id: employeeId, name },
      kpiScope: {
        scope: kpiScope,
        today,
        from: kpiScope === "all" ? null : dayStart.toISOString(),
      },
      kpis: { lines: 0, rfqs: 0, pending: 0, withOffers: 0, converted: 0 } as WorkOrderKpis,
      counts: { open: 0, today: 0, filtered: 0 },
      rows: [] as WorkOrderRow[],
    });
  };

  // Every OPEN responsibility period of this employee. A closed period is
  // history: the line has moved on to someone else and is no longer their work.
  const assignments = await db
    .select({
      customerRfqItemId: customerRfqItemAssignmentsTable.customerRfqItemId,
      categoryId: customerRfqItemAssignmentsTable.categoryId,
      reviewStatus: customerRfqItemAssignmentsTable.reviewStatus,
      validFrom: customerRfqItemAssignmentsTable.validFrom,
    })
    .from(customerRfqItemAssignmentsTable)
    .where(
      and(
        eq(customerRfqItemAssignmentsTable.employeeId, employeeId),
        isNull(customerRfqItemAssignmentsTable.validTo),
      ),
    );

  if (assignments.length === 0) {
    empty(employee?.name ?? null);
    return;
  }

  const itemIds = [...new Set(assignments.map((a) => a.customerRfqItemId))];
  const assignmentByItem = new Map(assignments.map((a) => [a.customerRfqItemId, a]));

  const items = await db
    .select({
      id: customerRfqItemsTable.id,
      customerRfqId: customerRfqItemsTable.customerRfqId,
      itemMasterId: customerRfqItemsTable.itemMasterId,
      partNo: customerRfqItemsTable.partNo,
      lineItem: customerRfqItemsTable.lineItem,
      description: customerRfqItemsTable.description,
      uom: customerRfqItemsTable.uom,
      qty: customerRfqItemsTable.qty,
      categoryId: customerRfqItemsTable.categoryId,
      isCancelled: customerRfqItemsTable.isCancelled,
    })
    .from(customerRfqItemsTable)
    .where(inArray(customerRfqItemsTable.id, itemIds));

  if (items.length === 0) {
    empty(employee?.name ?? null);
    return;
  }

  const rfqIds = [...new Set(items.map((i) => i.customerRfqId))];
  const rfqs = await db
    .select({
      id: customerRfqsTable.id,
      customerName: customerRfqsTable.customerName,
      customerRfqNo: customerRfqsTable.customerRfqNo,
      internalNo: customerRfqsTable.internalNo,
      status: customerRfqsTable.status,
      entryDate: customerRfqsTable.entryDate,
      createdAt: customerRfqsTable.createdAt,
    })
    .from(customerRfqsTable)
    .where(inArray(customerRfqsTable.id, rfqIds));
  const rfqById = new Map(rfqs.map((r) => [r.id, r]));

  // Item code + stored Arabic translation, resolved through the item-master link.
  const masterIds = [
    ...new Set(items.map((i) => i.itemMasterId).filter((v): v is number => v != null)),
  ];
  const masters = masterIds.length
    ? await db
        .select({
          id: itemMasterTable.id,
          code: itemMasterTable.code,
          descriptionTranslation: itemMasterTable.descriptionTranslation,
        })
        .from(itemMasterTable)
        .where(inArray(itemMasterTable.id, masterIds))
    : [];
  const masterById = new Map(masters.map((m) => [m.id, m]));

  // Supplier lines linked to these customer items (one customer item may have
  // been sent to several suppliers; all of them belong to the same item).
  const supplierLines = await db
    .select({
      id: rfqItemsTable.id,
      customerRfqItemId: rfqItemsTable.customerRfqItemId,
      rfqId: rfqItemsTable.rfqId,
      lineItem: rfqItemsTable.lineItem,
      partNo: rfqItemsTable.partNo,
      description: rfqItemsTable.description,
    })
    .from(rfqItemsTable)
    .where(inArray(rfqItemsTable.customerRfqItemId, itemIds));

  const supplierLineIds = supplierLines.map((s) => s.id);
  const offerItems = supplierLineIds.length
    ? await db
        .select({ rfqItemId: offerItemsTable.rfqItemId })
        .from(offerItemsTable)
        .where(inArray(offerItemsTable.rfqItemId, supplierLineIds))
    : [];
  const offersByLine = new Map<number, number>();
  for (const oi of offerItems) {
    if (oi.rfqItemId == null) continue;
    offersByLine.set(oi.rfqItemId, (offersByLine.get(oi.rfqItemId) ?? 0) + 1);
  }

  // POs issued against the supplier RFQs of these lines, with their lines.
  const supplierRfqIds = [...new Set(supplierLines.map((s) => s.rfqId))];
  const pos = supplierRfqIds.length
    ? await db
        .select({ id: purchaseOrdersTable.id, rfqId: purchaseOrdersTable.rfqId })
        .from(purchaseOrdersTable)
        .where(inArray(purchaseOrdersTable.rfqId, supplierRfqIds))
    : [];
  const poIds = pos.map((p) => p.id);
  const poLines = poIds.length
    ? await db
        .select({
          poId: purchaseOrderItemsTable.poId,
          lineItem: purchaseOrderItemsTable.lineItem,
          partNo: purchaseOrderItemsTable.partNo,
          description: purchaseOrderItemsTable.description,
        })
        .from(purchaseOrderItemsTable)
        .where(inArray(purchaseOrderItemsTable.poId, poIds))
    : [];
  const poIdsByRfq = new Map<number, number[]>();
  for (const p of pos) {
    if (p.rfqId == null) continue;
    poIdsByRfq.set(p.rfqId, [...(poIdsByRfq.get(p.rfqId) ?? []), p.id]);
  }
  const linesByRfq = new Map<number, typeof poLines>();
  for (const [rfqId, ids] of poIdsByRfq) {
    const idSet = new Set(ids);
    linesByRfq.set(
      rfqId,
      poLines.filter((l) => idSet.has(l.poId)),
    );
  }

  const categoryPaths = await loadCategoryPaths();

  const rows: WorkOrderRow[] = items.map((it) => {
    const a = assignmentByItem.get(it.id);
    const rfq = rfqById.get(it.customerRfqId);
    const master = it.itemMasterId != null ? masterById.get(it.itemMasterId) : undefined;
    const linked = supplierLines.filter((s) => s.customerRfqItemId === it.id);
    let offers = 0;
    let converted = false;
    for (const line of linked) {
      offers += offersByLine.get(line.id) ?? 0;
      if (!converted && matchesPoLine(line, linesByRfq.get(line.rfqId) ?? [])) converted = true;
    }
    const categoryId = a?.categoryId ?? it.categoryId ?? null;
    return {
      itemId: it.id,
      customerRfqId: it.customerRfqId,
      itemCode: master?.code ?? null,
      partNo: it.partNo,
      lineItem: it.lineItem,
      description: it.description,
      descriptionTranslation: master?.descriptionTranslation ?? null,
      uom: it.uom,
      qty: it.qty,
      customerName: rfq?.customerName ?? null,
      customerRfqNo: rfq?.customerRfqNo ?? null,
      internalNo: rfq?.internalNo ?? null,
      rfqStatus: rfq?.status ?? null,
      entryDate: rfq?.entryDate ?? null,
      categoryId,
      categoryName: null,
      categoryPath: categoryId != null ? (categoryPaths.get(categoryId) ?? null) : null,
      reviewStatus: a?.reviewStatus ?? "approved",
      assignedAt: a?.validFrom ? a.validFrom.toISOString() : null,
      offers,
      converted,
      isCancelled: it.isCancelled,
    };
  });

  // The category name is the last leg of its path; the path itself is what the
  // operator reads, so the row keeps both.
  for (const row of rows) {
    if (!row.categoryPath) continue;
    const parts = row.categoryPath.split(" / ");
    row.categoryName = parts[parts.length - 1] ?? null;
  }

  const needle = search.toLowerCase();
  const filtered = rows
    .filter((r) => (includeCancelled ? true : !r.isCancelled))
    .filter((r) => (onlyPending ? r.reviewStatus === "pending" : true))
    .filter((r) =>
      Number.isInteger(categoryIdQ) && categoryIdQ > 0 ? r.categoryId === categoryIdQ : true,
    )
    .filter((r) => {
      if (!needle) return true;
      const haystack = [
        r.itemCode,
        r.partNo,
        r.lineItem,
        r.description,
        r.descriptionTranslation,
        r.customerName,
        r.customerRfqNo,
        r.internalNo,
        r.categoryPath,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return haystack.includes(needle);
    })
    .sort((a, b) => {
      const ra = rfqById.get(a.customerRfqId)?.createdAt;
      const rb = rfqById.get(b.customerRfqId)?.createdAt;
      const ta = ra ? new Date(ra).getTime() : 0;
      const tb = rb ? new Date(rb).getTime() : 0;
      if (ta !== tb) return tb - ta;
      return a.itemId - b.itemId;
    });

  // Cancelled lines are not work: they stay out of every counter, exactly like
  // the table's default view.
  const openRows = rows.filter((r) => !r.isCancelled);
  const assignedToday = (r: WorkOrderRow): boolean =>
    r.assignedAt != null && new Date(r.assignedAt).getTime() >= dayStart.getTime();
  const todayRows = openRows.filter(assignedToday);
  // The cards read the PERIOD, not the search box: typing in the table's search
  // must not move a number that says "today".
  const kpiRows = kpiScope === "all" ? openRows : todayRows;

  const kpis: WorkOrderKpis = {
    lines: kpiRows.length,
    rfqs: new Set(kpiRows.map((r) => r.customerRfqId)).size,
    pending: kpiRows.filter((r) => r.reviewStatus === "pending").length,
    withOffers: kpiRows.filter((r) => r.offers > 0).length,
    converted: kpiRows.filter((r) => r.converted).length,
  };

  res.json({
    employee: { id: employeeId, name: employee?.name ?? null },
    kpiScope: { scope: kpiScope, today, from: kpiScope === "all" ? null : dayStart.toISOString() },
    kpis,
    counts: { open: openRows.length, today: todayRows.length, filtered: filtered.length },
    rows: filtered,
  });
});

export default router;
