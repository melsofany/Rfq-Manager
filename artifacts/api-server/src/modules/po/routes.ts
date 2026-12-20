import { Router } from "express";
import { requireNumericIdParam } from "../../shared/route-params";
import {
  db,
  purchaseOrdersTable,
  purchaseOrderItemsTable,
  suppliersTable,
  employeesTable,
  auditLogTable,
  offersTable,
  offerItemsTable,
  rfqItemsTable,
  whatsappChatsTable,
  rfqTable,
  workOrderAssignmentsTable,
  customerPosTable,
  customerPoItemsTable,
  customerRfqItemsTable,
  itemMasterTable,
  customerRfqsTable,
  poItemReceiptsTable,
  hrEmployeesTable,
  hrFieldAssignmentsTable,
  mobileNotificationsTable,
  WORK_ORDER_KIND,
} from "@workspace/db";
import { eq, count, inArray, sql, and, ilike, ne, desc, or } from "drizzle-orm";
import { linkNewPoItemsToRfq, createAllocation, getRfqItemQuantities } from "./rfq-allocations";
import { requireAuth } from "../../middlewares/auth";
import { lookupPoFromSheet, listSheetPoNumbers } from "../../shared/google-sheets";
import { generatePoPdf } from "./po-pdf";
import {
  sendPoWhatsApp,
  isWhatsAppConfigured,
  sendRepPoDispatchWhatsApp,
  formatQty as formatWaQty,
  sendPoCancelWhatsApp,
  sendPoCancelItemWhatsApp,
  recordOutboundMessage,
} from "../communications/service";
import { sendPoEmail } from "../../shared/email";
import { normalizeSinglePhone, pickSendablePhone, splitPhoneCandidates } from "../../shared/phone";
import {
  missingRegistrationFields,
  REGISTRATION_FIELD_LABELS,
} from "../../shared/supplier-registration";
import { createRegistrationRequest } from "../users/supplier-registration";
import { guardFor } from "../../shared/permissions";
import { loadFieldOpsSettings } from "../field-ops/service";
import { isCancelledLine } from "./line-status";

const router = Router();
// Every `:id` on this router is a row id: a non-numeric segment is a 404, not
// a NaN that reaches Postgres as a 500.
requireNumericIdParam(router);
/**
 * Item Code (كود الصنف) for a set of PO items, resolved the same way the line
 * itself is linked: PO item → customer PO item → customer RFQ line → item master.
 * One query, so a PO PDF never costs a round trip per row.
 */
async function loadPoItemCodes(poItemIds: number[]): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  const ids = poItemIds.filter((v) => Number.isInteger(v));
  if (!ids.length) return out;
  try {
    const rows = await db
      .select({ poItemId: purchaseOrderItemsTable.id, code: itemMasterTable.code })
      .from(purchaseOrderItemsTable)
      .innerJoin(
        customerPoItemsTable,
        eq(customerPoItemsTable.id, purchaseOrderItemsTable.customerPoItemId),
      )
      .innerJoin(
        customerRfqItemsTable,
        eq(customerRfqItemsTable.id, customerPoItemsTable.customerRfqItemId),
      )
      .innerJoin(itemMasterTable, eq(itemMasterTable.id, customerRfqItemsTable.itemMasterId))
      .where(inArray(purchaseOrderItemsTable.id, ids));
    for (const row of rows) {
      if (row.code == null) continue;
      out.set(Number(row.poItemId), String(row.code));
    }
  } catch (err) {
    // The code is a label, not the order: a failed lookup must never stop a PO
    // from being sent or printed. Log it, so the next silent failure shows up in
    // the server logs instead of only as a dash on the page.
    console.error("loadPoItemCodes failed", err);
  }
  return out;
}

/**
 * The stored Arabic translation of each PO line's description, batched. Same
 * chain as `loadPoItemCodes`: PO line -> customer PO line -> RFQ line -> item
 * master. Best-effort like the code lookup: a missing translation must never
 * stop a PO from being printed or sent.
 *
 * Both lookups used to be raw `db.execute(sql...)` read back as `res.rows`. On
 * the live server that came back empty for every row, so the PO PDF printed the
 * English description and a dash for the item code with no error logged
 * anywhere. The query builder returns the rows directly, in the same shape the
 * rest of the routes already use.
 */
async function loadPoItemTranslations(poItemIds: number[]): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  const ids = poItemIds.filter((v) => Number.isInteger(v));
  if (!ids.length) return out;
  try {
    const rows = await db
      .select({
        poItemId: purchaseOrderItemsTable.id,
        t: itemMasterTable.descriptionTranslation,
      })
      .from(purchaseOrderItemsTable)
      .innerJoin(
        customerPoItemsTable,
        eq(customerPoItemsTable.id, purchaseOrderItemsTable.customerPoItemId),
      )
      .innerJoin(
        customerRfqItemsTable,
        eq(customerRfqItemsTable.id, customerPoItemsTable.customerRfqItemId),
      )
      .innerJoin(itemMasterTable, eq(itemMasterTable.id, customerRfqItemsTable.itemMasterId))
      .where(inArray(purchaseOrderItemsTable.id, ids));
    for (const row of rows) {
      const t = (row.t ?? "").trim();
      if (t) out.set(Number(row.poItemId), t);
    }
  } catch (err) {
    console.error("loadPoItemTranslations failed", err);
  }
  return out;
}

router.use("/po", guardFor("/po"));

export function normalizePhone(phone: string): string {
  // Shared with every send path: a field holding several numbers resolves to the
  // first sendable one. Falls back to the cleaned first candidate so callers that
  // only persist the value still get a stable string.
  const { phone: sendable } = pickSendablePhone(phone);
  return sendable ?? normalizeSinglePhone(splitPhoneCandidates(phone)[0] ?? phone);
}

// Arbitrary advisory lock key used to serialize PO number generation.
// Only one transaction at a time can hold this lock, preventing duplicate
// internalPoNo values even under concurrent creates.
const PO_LOCK_KEY = 7_391_042;

/**
 * Generate the next internal PO number for the current year.
 * Must be called inside a Drizzle transaction with the advisory lock already held.
 * Uses MAX of existing numbers (not COUNT) so deletions never cause collisions.
 */
async function generateInternalPoNoInTx(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
): Promise<string> {
  const year = new Date().getFullYear();
  const prefix = `PO-${year}-`;

  const [result] = await tx
    .select({ maxNo: sql<string | null>`max(${purchaseOrdersTable.internalPoNo})` })
    .from(purchaseOrdersTable)
    .where(sql`${purchaseOrdersTable.internalPoNo} like ${prefix + "%"}`);

  let seq = 1;
  if (result?.maxNo) {
    const lastSeq = parseInt(result.maxNo.slice(prefix.length), 10);
    if (!isNaN(lastSeq) && lastSeq > 0) seq = lastSeq + 1;
  }

  return `${prefix}${String(seq).padStart(6, "0")}`;
}

router.get("/po", requireAuth, async (req, res): Promise<void> => {
  const { status, search, limit, offset: offsetQ } = req.query as Record<string, string>;

  // Filter + page in SQL (same reasoning as the customer-RFQ/PO lists): loading
  // every order and filtering in JS grows without bound, and the search box
  // re-issues the request as the operator types. `offset` keeps every row
  // reachable so a bounded page is never a silent truncation.
  const conditions = [];
  if (status) conditions.push(eq(purchaseOrdersTable.status, status));
  if (search) {
    const term = `%${search}%`;
    conditions.push(
      or(ilike(purchaseOrdersTable.internalPoNo, term), ilike(purchaseOrdersTable.sheetPoNo, term)),
    );
  }
  const maxRows = Math.min(Math.max(parseInt(String(limit ?? "200"), 10) || 200, 1), 1000);
  const offset = Math.max(parseInt(String(offsetQ ?? "0"), 10) || 0, 0);

  const rows = await db
    .select({
      po: purchaseOrdersTable,
      employeeName: employeesTable.name,
    })
    .from(purchaseOrdersTable)
    .leftJoin(employeesTable, eq(purchaseOrdersTable.employeeId, employeesTable.id))
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(sql`${purchaseOrdersTable.createdAt} DESC`)
    .limit(maxRows)
    .offset(offset);

  const filtered = rows;

  const poIds = filtered.map((r) => r.po.id);
  const itemCounts =
    poIds.length > 0
      ? await db
          .select({ poId: purchaseOrderItemsTable.poId, cnt: count() })
          .from(purchaseOrderItemsTable)
          .where(inArray(purchaseOrderItemsTable.poId, poIds))
          .groupBy(purchaseOrderItemsTable.poId)
      : [];
  const itemMap = Object.fromEntries(itemCounts.map((r) => [r.poId, r.cnt]));

  // Suppliers per PO, so the list shows who each order goes to without opening
  // it. One batched query for every visible PO — never one query per row.
  const supplierRows =
    poIds.length > 0
      ? await db
          .select({
            poId: purchaseOrderItemsTable.poId,
            supplierId: purchaseOrderItemsTable.supplierId,
            supplierName: suppliersTable.name,
          })
          .from(purchaseOrderItemsTable)
          .leftJoin(suppliersTable, eq(purchaseOrderItemsTable.supplierId, suppliersTable.id))
          .where(inArray(purchaseOrderItemsTable.poId, poIds))
      : [];
  const suppliersByPo = new Map<number, { id: number; name: string }[]>();
  for (const row of supplierRows) {
    if (row.supplierId == null) continue;
    const list = suppliersByPo.get(row.poId) ?? [];
    if (!list.some((s) => s.id === row.supplierId)) {
      list.push({ id: row.supplierId, name: row.supplierName ?? `#${row.supplierId}` });
    }
    suppliersByPo.set(row.poId, list);
  }

  res.json(
    filtered.map((r) => ({
      id: r.po.id,
      internalPoNo: r.po.internalPoNo,
      sheetPoNo: r.po.sheetPoNo,
      receiverName: r.po.receiverName,
      receiverPhone: r.po.receiverPhone,
      representativeHrEmployeeId: r.po.representativeHrEmployeeId ?? null,
      status: r.po.status,
      employeeId: r.po.employeeId,
      employeeName: r.employeeName,
      notes: r.po.notes,
      itemCount: itemMap[r.po.id] ?? 0,
      suppliers: suppliersByPo.get(r.po.id) ?? [],
      createdAt: r.po.createdAt.toISOString(),
      updatedAt: r.po.updatedAt.toISOString(),
    })),
  );
});

router.get("/po/progress", requireAuth, async (req, res): Promise<void> => {
  // Batched receipt progress per PO: total items, fulfilled, rejected.
  // Used by the PO list tab to show a "received/total" badge + rejected count.
  // Cancelled POs are excluded — their lines were reset to "pending" and a
  // cancelled order should not surface a (now meaningless) receipt badge.
  //
  // Also returns `receivable` / `receivableReceived` / `suppliers`: the
  // goods-receipt tab uses them to hide POs with no receivable lines (all
  // lines supplier-less or cancelled) and to show supplier names + a receipt
  // percentage on each PO row before expanding it.
  const rows = await db
    .select({
      poId: purchaseOrderItemsTable.poId,
      lineStatus: purchaseOrderItemsTable.lineStatus,
      supplierId: purchaseOrderItemsTable.supplierId,
      supplierName: suppliersTable.name,
    })
    .from(purchaseOrderItemsTable)
    .innerJoin(purchaseOrdersTable, eq(purchaseOrderItemsTable.poId, purchaseOrdersTable.id))
    .leftJoin(suppliersTable, eq(purchaseOrderItemsTable.supplierId, suppliersTable.id))
    .where(ne(purchaseOrdersTable.status, "cancelled"));
  const byPo = new Map<
    number,
    {
      total: number;
      received: number;
      rejected: number;
      receivable: number;
      receivableReceived: number;
      suppliers: string[];
    }
  >();
  for (const r of rows) {
    const e = byPo.get(r.poId) ?? {
      total: 0,
      received: 0,
      rejected: 0,
      receivable: 0,
      receivableReceived: 0,
      suppliers: [],
    };
    // Cancelled supplier lines are excluded from the badge entirely (they no
    // longer await receipt and are not a success/failure outcome).
    if (r.lineStatus === "cancelled") continue;
    e.total++;
    if (r.lineStatus === "fulfilled") e.received++;
    else if (r.lineStatus === "rejected") e.rejected++;
    // A line is "receivable" only when it has a supplier to receive from.
    if (r.supplierId != null) {
      e.receivable++;
      if (r.lineStatus === "fulfilled") e.receivableReceived++;
      const name = r.supplierName ?? `#${r.supplierId}`;
      if (!e.suppliers.includes(name)) e.suppliers.push(name);
    }
    byPo.set(r.poId, e);
  }
  res.json(Array.from(byPo.entries()).map(([poId, v]) => ({ poId, ...v })));
});

router.post("/po", requireAuth, async (req, res): Promise<void> => {
  const {
    sheetPoNo,
    receiverName,
    receiverPhone,
    notes,
    items,
    rfqId,
    representativeHrEmployeeId,
  } = req.body as {
    sheetPoNo?: string;
    receiverName?: string;
    receiverPhone?: string;
    notes?: string;
    rfqId?: number | null;
    /**
     * HR employee chosen as the field representative. Optional: the legacy
     * free-hand receiver still works, but only an HR employee linked here
     * produces a task in the mobile app.
     */
    representativeHrEmployeeId?: number | null;
    items?: Array<{
      itemId?: string | null;
      customerPoItemId?: number | null;
      offerItemId?: number | null;
      lineItem?: string;
      partNo?: string;
      description: string;
      uom?: string;
      qty?: string | number | null;
      referencePrice?: string | number | null;
      supplierId?: number | null;
      taxIncluded?: boolean;
      /** Agreed delivery date for this line, YYYY-MM-DD. */
      promisedDeliveryDate?: string | null;
      /** RFQ number typed for this line (internal or customer number). Internal only. */
      rfqNumber?: string | null;
      /** Explicit RFQ line id, when the PO is created from an RFQ screen. */
      rfqItemId?: number | null;
    }>;
  };

  if (!sheetPoNo) {
    res.status(400).json({ error: "sheetPoNo required" });
    return;
  }
  const validItems = (items ?? []).filter((it) => it.description?.trim());
  if (validItems.length === 0) {
    res.status(400).json({ error: "At least one item is required" });
    return;
  }
  const badPromisedDate = validItems.find(
    (it) => it.promisedDeliveryDate && !/^\d{4}-\d{2}-\d{2}$/.test(it.promisedDeliveryDate),
  );
  if (badPromisedDate) {
    res.status(400).json({ error: "promisedDeliveryDate must be YYYY-MM-DD" });
    return;
  }

  // A representative may only be a real, ACTIVE HR employee — never an arbitrary
  // id. The mobile task is created against the HR record, so an invalid link
  // would produce a task no one can see.
  let repHrEmployeeId: number | null = null;
  if (representativeHrEmployeeId != null && Number(representativeHrEmployeeId) > 0) {
    const [hrEmp] = await db
      .select({
        id: hrEmployeesTable.id,
        status: hrEmployeesTable.status,
        fullName: hrEmployeesTable.fullName,
        phone: hrEmployeesTable.phone,
        employeeNo: hrEmployeesTable.employeeNo,
      })
      .from(hrEmployeesTable)
      .where(eq(hrEmployeesTable.id, Number(representativeHrEmployeeId)));
    if (!hrEmp) {
      res.status(400).json({ error: "المندوب المحدد غير موجود في الموارد البشرية" });
      return;
    }
    if (hrEmp.status !== "active") {
      res.status(400).json({ error: "لا يمكن إسناد أمر الشراء لموظف غير نشط" });
      return;
    }
    repHrEmployeeId = hrEmp.id;
  }

  try {
    const created = await db.transaction(async (tx) => {
      // Acquire a transaction-level advisory lock so concurrent PO creates
      // are serialized and cannot generate duplicate internalPoNo values.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${PO_LOCK_KEY})`);

      const internalPoNo = await generateInternalPoNoInTx(tx);

      // Link to the supplier RFQ: explicit rfqId, else derived from the first
      // line that names an RFQ line. Without this the PO has no RFQ link.
      let resolvedRfqId: number | null = rfqId ?? null;
      if (resolvedRfqId == null) {
        const lineRfqItemId = validItems.find((it) => it.rfqItemId)?.rfqItemId;
        if (lineRfqItemId) {
          const [line] = await tx
            .select({ rfqId: rfqItemsTable.rfqId })
            .from(rfqItemsTable)
            .where(eq(rfqItemsTable.id, lineRfqItemId))
            .limit(1);
          resolvedRfqId = line?.rfqId ?? null;
        }
      }

      const [po] = await tx
        .insert(purchaseOrdersTable)
        .values({
          internalPoNo,
          sheetPoNo,
          receiverName: receiverName || null,
          receiverPhone: receiverPhone || null,
          representativeHrEmployeeId: repHrEmployeeId,
          status: "draft",
          employeeId: req.session.employeeId,
          notes: notes || null,
          rfqId: resolvedRfqId,
        })
        .returning();

      const insertedItems = await tx
        .insert(purchaseOrderItemsTable)
        .values(
          validItems.map((it) => ({
            poId: po.id,
            itemId: it.itemId || null,
            customerPoItemId: it.customerPoItemId ?? null,
            offerItemId: it.offerItemId ?? null,
            lineItem: it.lineItem || null,
            partNo: it.partNo || null,
            description: it.description.trim(),
            uom: it.uom || null,
            qty: it.qty != null && it.qty !== "" ? String(it.qty) : null,
            referencePrice:
              it.referencePrice != null && it.referencePrice !== ""
                ? String(it.referencePrice)
                : null,
            supplierId: it.supplierId ?? null,
            taxIncluded: it.taxIncluded ?? false,
            promisedDeliveryDate: it.promisedDeliveryDate || null,
          })),
        )
        .returning({ id: purchaseOrderItemsTable.id });

      const rfqLinks = await linkNewPoItemsToRfq(tx, insertedItems, validItems);

      await tx.insert(auditLogTable).values({
        action: "po.created",
        entityType: "po",
        entityId: po.id,
        employeeId: req.session.employeeId,
        description: `Created purchase order ${internalPoNo} for PO ${sheetPoNo} with ${validItems.length} item(s)`,
        ipAddress: req.ip,
        userAgent: req.get("user-agent"),
      });

      // If linked to an RFQ, mark it as SUCCESS
      if (resolvedRfqId) {
        await tx.update(rfqTable).set({ status: "SUCCESS" }).where(eq(rfqTable.id, resolvedRfqId));
        await tx.insert(auditLogTable).values({
          action: "rfq.success",
          entityType: "rfq",
          entityId: resolvedRfqId,
          employeeId: req.session.employeeId,
          description: `RFQ marked SUCCESS — PO ${internalPoNo} created`,
          ipAddress: req.ip,
          userAgent: req.get("user-agent"),
        });
      }

      return { po, rfqLinks };
    });

    res.status(201).json({
      rfqLinks: created.rfqLinks,
      id: created.po.id,
      internalPoNo: created.po.internalPoNo,
      sheetPoNo: created.po.sheetPoNo,
      receiverName: created.po.receiverName,
      receiverPhone: created.po.receiverPhone,
      representativeHrEmployeeId: created.po.representativeHrEmployeeId ?? null,
      status: created.po.status,
      employeeId: created.po.employeeId,
      employeeName: null,
      notes: created.po.notes,
      itemCount: validItems.length,
      createdAt: created.po.createdAt.toISOString(),
      updatedAt: created.po.updatedAt.toISOString(),
    });
  } catch (err) {
    req.log.error({ err }, "Failed to create purchase order");
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: "Failed to create purchase order", details: message });
  }
});

/**
 * The stored Arabic translation of each customer-PO line's description, batched
 * for the PO lookup that fills the new purchase order. Same chain the PO PDF
 * uses: customer PO line -> customer RFQ line -> item master. Best-effort, like
 * the PDF lookups: a missing translation must never block the lookup.
 */
async function loadCustomerPoItemTranslations(
  customerPoItemIds: number[],
): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  const ids = customerPoItemIds.filter((v) => Number.isInteger(v));
  if (!ids.length) return out;
  try {
    const rows = await db
      .select({ id: customerPoItemsTable.id, t: itemMasterTable.descriptionTranslation })
      .from(customerPoItemsTable)
      .innerJoin(
        customerRfqItemsTable,
        eq(customerRfqItemsTable.id, customerPoItemsTable.customerRfqItemId),
      )
      .innerJoin(itemMasterTable, eq(itemMasterTable.id, customerRfqItemsTable.itemMasterId))
      .where(inArray(customerPoItemsTable.id, ids));
    for (const row of rows) {
      const t = (row.t ?? "").trim();
      if (t) out.set(Number(row.id), t);
    }
  } catch (err) {
    console.error("loadCustomerPoItemTranslations failed", err);
  }
  return out;
}

router.get("/po/lookup/:poNo", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.poNo) ? req.params.poNo[0] : req.params.poNo;
  const poNo = decodeURIComponent(raw);
  const { sheet } = req.query as Record<string, string>;

  // Automatic source selection: prefer a matching customer PO (entered on
  // /customer-po) over Google Sheets. If no customer PO matches, fall back to
  // the sheet so legacy PO numbers still resolve.
  try {
    const [po] = await db
      .select()
      .from(customerPosTable)
      .where(ilike(customerPosTable.customerPoNo, poNo))
      .limit(1);
    if (po) {
      const items = await db
        .select()
        .from(customerPoItemsTable)
        .where(eq(customerPoItemsTable.customerPoId, po.id));
      if (items.length > 0) {
        const trByCpoItem = await loadCustomerPoItemTranslations(items.map((i) => i.id));
        res.json(
          items.map((i) => ({
            itemId: i.id != null ? String(i.id) : null,
            customerPoItemId: i.id ?? null,
            lineItem: i.lineItem,
            partNo: i.partNo,
            description: i.description ?? "",
            descriptionTranslation: trByCpoItem.get(i.id) ?? null,
            uom: i.uom,
            qty: i.qty != null ? Number(i.qty) : null,
            referencePrice: i.unitPrice != null ? Number(i.unitPrice) : null,
            poNo: po.customerPoNo,
          })),
        );
        return;
      }
    }
  } catch (err) {
    req.log.warn({ err, poNo }, "Customer PO lookup failed, falling back to Google Sheets");
  }

  try {
    const sheetItems = await lookupPoFromSheet(poNo, sheet || "DATA");
    res.json(sheetItems);
  } catch (err) {
    req.log.error({ err, poNo }, "Google Sheets PO lookup failed");
    res
      .status(500)
      .json({ error: "Failed to fetch from Google Sheets", details: (err as Error).message });
  }
});

// GET /api/po/sheets/po-numbers?sheet=Sheet1 — list unique PO numbers in the sheet (column K)
router.get("/po/sheets/po-numbers", requireAuth, async (req, res): Promise<void> => {
  const { sheet } = req.query as Record<string, string>;
  try {
    const numbers = await listSheetPoNumbers(sheet || "DATA");
    res.json({ poNumbers: numbers });
  } catch (err) {
    req.log.error({ err }, "Failed to list PO numbers from sheet");
    res
      .status(500)
      .json({ error: "Failed to connect to Google Sheets", details: (err as Error).message });
  }
});

// ── Customer PO numbers ─────────────────────────────────────────────────────
// Customer PO numbers feed the purchase-order combobox. The actual item
// lookup is handled by /po/lookup/:poNo above (which prefers a matching
// customer PO and falls back to Google Sheets automatically).

// GET /api/po/representatives — active HR employees eligible as field
// representatives, for the PO form's representative picker. Searchable by name,
// employee number and employee id, and enriched with the current assignment
// state so the operator sees who is already a representative.
router.get("/po/representatives", requireAuth, async (req, res): Promise<void> => {
  const q = String(req.query.q ?? "").trim();
  const rows = await db
    .select({
      id: hrEmployeesTable.id,
      employeeNo: hrEmployeesTable.employeeNo,
      fullName: hrEmployeesTable.fullName,
      fullNameEn: hrEmployeesTable.fullNameEn,
      jobTitle: hrEmployeesTable.jobTitle,
      department: hrEmployeesTable.department,
      phone: hrEmployeesTable.phone,
      status: hrEmployeesTable.status,
      mobileAccessEnabled: hrEmployeesTable.mobileAccessEnabled,
      fieldAssignmentId: hrFieldAssignmentsTable.id,
      fieldAssignmentStatus: hrFieldAssignmentsTable.status,
    })
    .from(hrEmployeesTable)
    .leftJoin(
      hrFieldAssignmentsTable,
      and(
        eq(hrFieldAssignmentsTable.employeeId, hrEmployeesTable.id),
        eq(hrFieldAssignmentsTable.status, "active"),
      ),
    )
    .where(
      q
        ? and(
            eq(hrEmployeesTable.status, "active"),
            or(
              ilike(hrEmployeesTable.fullName, `%${q}%`),
              ilike(hrEmployeesTable.employeeNo, `%${q}%`),
              sql`CAST(${hrEmployeesTable.id} AS TEXT) ILIKE ${`%${q}%`}`,
            ),
          )
        : eq(hrEmployeesTable.status, "active"),
    )
    // Active field representatives first: assigning to anyone else creates a
    // pickup task that employee can never open in the app, so the eligible
    // choices should be the ones an operator sees without scrolling.
    .orderBy(sql`${hrFieldAssignmentsTable.id} IS NULL`, hrEmployeesTable.employeeNo)
    .limit(100);

  res.json(
    rows.map((r) => ({
      id: r.id,
      employeeNo: r.employeeNo,
      fullName: r.fullName,
      fullNameEn: r.fullNameEn,
      jobTitle: r.jobTitle,
      department: r.department,
      phone: r.phone,
      isFieldRepresentative: r.fieldAssignmentId != null,
      mobileAccessEnabled: r.mobileAccessEnabled,
      // Only an active field representative can receive a mobile task; the
      // picker shows everyone active but marks who is actually eligible.
      eligibleForMobileTask: r.fieldAssignmentId != null,
    })),
  );
});

// GET /api/po/customer-po-numbers — list customer PO numbers for the combobox.
router.get("/po/customer-po-numbers", requireAuth, async (_req, res): Promise<void> => {
  const rows = await db
    .select({
      id: customerPosTable.id,
      customerPoNo: customerPosTable.customerPoNo,
      internalPoNo: customerPosTable.internalPoNo,
      customerName: customerPosTable.customerName,
      status: customerPosTable.status,
    })
    .from(customerPosTable)
    .orderBy(sql`${customerPosTable.createdAt} DESC`);
  res.json({
    poNumbers: rows.map((r) => ({
      value: r.customerPoNo,
      label: r.customerPoNo,
      internalNo: r.internalPoNo,
      customerName: r.customerName,
      status: r.status,
    })),
  });
});

// GET /api/po/supplier-price?supplierId=X&description=Y&partNo=Z
// Looks up the most recent quoted price from a supplier for an item matching description or partNo
router.get("/po/supplier-price", requireAuth, async (req, res): Promise<void> => {
  const { supplierId, description, partNo } = req.query as Record<string, string>;

  if (!supplierId || !description) {
    res.status(400).json({ error: "supplierId and description required" });
    return;
  }

  const supplierIdInt = parseInt(supplierId, 10);
  if (isNaN(supplierIdInt)) {
    res.status(400).json({ error: "Invalid supplierId" });
    return;
  }

  const descNorm = description.trim().toLowerCase();

  // Search by description (case-insensitive) first
  const byDesc = await db
    .select({
      offerItemId: offerItemsTable.id,
      price: offerItemsTable.price,
      taxIncluded: offerItemsTable.taxIncluded,
    })
    .from(offerItemsTable)
    .innerJoin(offersTable, eq(offerItemsTable.offerId, offersTable.id))
    .innerJoin(rfqItemsTable, eq(offerItemsTable.rfqItemId, rfqItemsTable.id))
    .where(
      and(
        eq(offersTable.supplierId, supplierIdInt),
        sql`lower(${rfqItemsTable.description}) = ${descNorm}`,
      ),
    )
    .orderBy(sql`${offersTable.createdAt} DESC`)
    .limit(1);

  if (byDesc.length > 0) {
    res.json({
      price: parseFloat(byDesc[0].price),
      taxIncluded: byDesc[0].taxIncluded ?? false,
      offerItemId: byDesc[0].offerItemId,
    });
    return;
  }

  // Fallback: search by part number if provided
  if (partNo && partNo.trim()) {
    const byPart = await db
      .select({
        offerItemId: offerItemsTable.id,
        price: offerItemsTable.price,
        taxIncluded: offerItemsTable.taxIncluded,
      })
      .from(offerItemsTable)
      .innerJoin(offersTable, eq(offerItemsTable.offerId, offersTable.id))
      .innerJoin(rfqItemsTable, eq(offerItemsTable.rfqItemId, rfqItemsTable.id))
      .where(
        and(eq(offersTable.supplierId, supplierIdInt), eq(rfqItemsTable.partNo, partNo.trim())),
      )
      .orderBy(sql`${offersTable.createdAt} DESC`)
      .limit(1);

    if (byPart.length > 0) {
      res.json({
        price: parseFloat(byPart[0].price),
        taxIncluded: byPart[0].taxIncluded ?? false,
        offerItemId: byPart[0].offerItemId,
      });
      return;
    }
  }

  res.json({ price: null, taxIncluded: false, offerItemId: null });
});

// POST /api/po/:id/dispatch — generate PDF per supplier and send via WhatsApp + email
router.post("/po/:id/dispatch", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);

  // Fetch PO + employee
  const [poRow] = await db
    .select({
      po: purchaseOrdersTable,
      employeeName: employeesTable.name,
      employeePhone: employeesTable.phone,
    })
    .from(purchaseOrdersTable)
    .leftJoin(employeesTable, eq(purchaseOrdersTable.employeeId, employeesTable.id))
    .where(eq(purchaseOrdersTable.id, id));

  if (!poRow) {
    res.status(404).json({ error: "Purchase order not found" });
    return;
  }

  // Fetch all items with supplier info
  const itemRows = await db
    .select({ item: purchaseOrderItemsTable, supplier: suppliersTable })
    .from(purchaseOrderItemsTable)
    .leftJoin(suppliersTable, eq(purchaseOrderItemsTable.supplierId, suppliersTable.id))
    .where(eq(purchaseOrderItemsTable.poId, id));

  // Group items by supplierId (skip items without a supplier)
  const bySupplier = new Map<
    number,
    { supplier: typeof suppliersTable.$inferSelect; items: typeof itemRows }
  >();
  for (const row of itemRows) {
    if (!row.item.supplierId || !row.supplier) continue;
    const sid = row.item.supplierId;
    if (!bySupplier.has(sid)) bySupplier.set(sid, { supplier: row.supplier, items: [] });
    bySupplier.get(sid)!.items.push(row);
  }

  if (bySupplier.size === 0) {
    res.status(400).json({ error: "No items have a supplier assigned" });
    return;
  }

  const results: Array<{
    supplierId: number;
    supplierName: string;
    emailSent: boolean;
    emailError: string | null;
    whatsappSent: boolean;
    whatsappError: string | null;
    /** True when the PO was WITHHELD because the supplier's data is incomplete. */
    registrationRequired: boolean;
    /** Arabic labels of the fields the supplier must supply himself. */
    missingFields: string[];
  }> = [];

  const poNo = poRow.po.internalPoNo;
  const poDate = poRow.po.createdAt.toISOString();
  const employeeName = poRow.employeeName ?? "Cortoba Supplies";
  const employeePhone = poRow.employeePhone ?? null;
  const receiverName = poRow.po.receiverName ?? null;
  const receiverPhone = poRow.po.receiverPhone ?? null;
  const notes = poRow.po.notes ?? null;
  // The HR representative chosen when the PO was created. When present, the
  // receipt assignments are linked to this employee so the task appears in the
  // mobile app — no manual task creation anywhere.
  const repHrEmployeeId = poRow.po.representativeHrEmployeeId ?? null;
  // An HR employee may be linked even when no phone-based receiver was typed,
  // so the mobile task is created independently of the WhatsApp receiver.
  const hasMobileRep = repHrEmployeeId != null;

  // ── Automatic mobile-task creation (Rule 1) ────────────────────────────────
  // When the PO names an HR representative, every pending line gets a receipt
  // assignment linked to that employee's HR id, so the task is visible in the
  // mobile app the moment the PO is dispatched. This runs BEFORE the supplier
  // loop so the mobile task does not depend on the WhatsApp send succeeding —
  // the previous ordering (assignment created inside the send loop) meant a
  // rate-limited WhatsApp send silently left the rep with no task at all.
  // Honour the control page's "auto-assign on dispatch" switch: when an
  // administrator turns it off they want tasks created by hand, so the dispatch
  // path must not quietly keep creating them.
  const fieldOpsSettings = await loadFieldOpsSettings();
  let mobileTasksCreated = 0;
  if (hasMobileRep && fieldOpsSettings.autoAssignOnDispatch) {
    const allPending = itemRows.filter(
      (r) =>
        r.item.lineStatus !== "fulfilled" &&
        r.item.lineStatus !== "rejected" &&
        !isCancelledLine(r.item.lineStatus),
    );
    for (const r of allPending) {
      const [existing] = await db
        .select({
          id: workOrderAssignmentsTable.id,
          hrEmployeeId: workOrderAssignmentsTable.hrEmployeeId,
        })
        .from(workOrderAssignmentsTable)
        .where(
          and(
            eq(workOrderAssignmentsTable.poItemId, r.item.id),
            eq(workOrderAssignmentsTable.kind, WORK_ORDER_KIND.RECEIPT),
            ne(workOrderAssignmentsTable.status, "received"),
            ne(workOrderAssignmentsTable.status, "rejected"),
          ),
        )
        .limit(1);
      if (existing) {
        // Backfill the HR link on an assignment created before the rep was known.
        if (existing.hrEmployeeId == null) {
          await db
            .update(workOrderAssignmentsTable)
            .set({ hrEmployeeId: repHrEmployeeId })
            .where(eq(workOrderAssignmentsTable.id, existing.id));
        }
        continue;
      }
      try {
        await db.insert(workOrderAssignmentsTable).values({
          poId: id,
          poItemId: r.item.id,
          representativeName: receiverName?.trim() || "مندوب ميداني",
          representativePhone: receiverPhone ? normalizePhone(receiverPhone) : "",
          hrEmployeeId: repHrEmployeeId,
          status: "sent",
          kind: WORK_ORDER_KIND.RECEIPT,
        });
        mobileTasksCreated++;
      } catch (err) {
        req.log.warn({ err, poItemId: r.item.id }, "Mobile receipt task insert failed");
      }
    }
    if (mobileTasksCreated > 0 && fieldOpsSettings.notifyOnAssignment) {
      await db.insert(mobileNotificationsTable).values({
        hrEmployeeId: repHrEmployeeId!,
        kind: "task_assigned",
        title: "تم إسناد أمر شراء إليك",
        body: `أمر الشراء ${poNo} يحتوي على ${mobileTasksCreated} بند للاستلام`,
        entityType: "po",
        entityId: id,
      });
    }
  }

  for (const [supplierId, { supplier, items }] of bySupplier) {
    // ── The registration gate ────────────────────────────────────────────
    // A purchase order we cannot pay for is not a purchase order. When the
    // supplier has no bank data the PO is NOT sent; he receives a one-time link
    // instead, and the PO goes out once he confirms his data. Sending it anyway
    // (the previous behaviour) produced an order he could not invoice against
    // and nobody noticed until the invoice arrived.
    const missing = missingRegistrationFields(supplier);
    if (missing.length > 0) {
      const labels = missing.map((f) => REGISTRATION_FIELD_LABELS[f]);
      let regWhatsappSent = false;
      let regWhatsappError: string | null = null;
      let regEmailSent = false;
      let regEmailError: string | null = null;
      try {
        const reg = await createRegistrationRequest({
          supplierId,
          poId: id,
          employeeId: req.session.employeeId ?? null,
          // The supplier is told a purchase order was issued FOR HIM and is held
          // pending his data. The clause is passed in full so the manual-request
          // path (no PO) can say something else truthfully.
          documentLabel: `أمر شراء رقم ${poNo}`,
          req,
        });
        regWhatsappSent = reg.whatsappSent;
        regWhatsappError = reg.whatsappError;
        regEmailSent = reg.emailSent;
        regEmailError = reg.emailError;
      } catch (err) {
        regWhatsappError = err instanceof Error ? err.message : String(err);
        req.log.error({ err, supplierId }, "PO dispatch: registration link failed");
      }

      results.push({
        supplierId,
        supplierName: supplier.name,
        emailSent: regEmailSent,
        emailError: regEmailError,
        whatsappSent: regWhatsappSent,
        whatsappError: regWhatsappError,
        registrationRequired: true,
        missingFields: labels,
      });
      continue;
    }

    // A cancelled line must never be dispatched again: the supplier already
    // received a cancellation notice for it, and the rep must not be sent to
    // collect goods that are no longer ordered.
    const activeItems = items.filter((r) => !isCancelledLine(r.item.lineStatus));
    if (activeItems.length === 0) {
      results.push({
        supplierId,
        supplierName: supplier.name,
        emailSent: false,
        emailError: "كل بنود المورد ملغاة — لم يُرسل أمر الشراء",
        whatsappSent: false,
        whatsappError: "كل بنود المورد ملغاة — لم يُرسل أمر الشراء",
        registrationRequired: false,
        missingFields: [],
      });
      continue;
    }

    const codeByPoItem = await loadPoItemCodes(activeItems.map((r) => r.item.id));
    const trByPoItem = await loadPoItemTranslations(activeItems.map((r) => r.item.id));
    const pdfItems = activeItems.map((r) => ({
      lineItem: r.item.lineItem,
      itemCode: codeByPoItem.get(r.item.id) ?? null,
      partNo: r.item.partNo,
      description: r.item.description,
      descriptionTranslation: trByPoItem.get(r.item.id) ?? null,
      qty: r.item.qty,
      uom: r.item.uom,
      unitPrice: r.item.referencePrice,
      taxIncluded: r.item.taxIncluded ?? false,
      promisedDeliveryDate: r.item.promisedDeliveryDate ?? null,
    }));

    // Generate PDF once per supplier
    let pdfBuffer: Buffer | null = null;
    try {
      pdfBuffer = await generatePoPdf({
        poNo,
        poDate,
        supplierName: supplier.name,
        contactPerson: supplier.contactPerson,
        receiverName,
        receiverPhone,
        employeeName,
        employeePhone,
        notes,
        items: pdfItems,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results.push({
        supplierId,
        supplierName: supplier.name,
        emailSent: false,
        emailError: `PDF error: ${msg}`,
        whatsappSent: false,
        whatsappError: `PDF error: ${msg}`,
        registrationRequired: false,
        missingFields: [],
      });
      continue;
    }

    let emailSent = false;
    let emailError: string | null = null;
    let whatsappSent = false;
    let whatsappError: string | null = null;

    // Send email if supplier has email
    if (supplier.email?.trim()) {
      try {
        await sendPoEmail({
          to: supplier.email.trim(),
          toName: supplier.contactPerson ?? supplier.name,
          poNo,
          poDate,
          receiverName,
          receiverPhone,
          employeeName,
          employeePhone,
          notes,
          items: pdfItems,
          pdfBuffer,
        });
        emailSent = true;
      } catch (err) {
        emailError = err instanceof Error ? err.message : String(err);
        req.log.error({ err, supplierId, email: supplier.email }, "PO dispatch: email failed");
      }
    }

    // Send WhatsApp if supplier has phone and WhatsApp is configured
    if (supplier.phone?.trim() && isWhatsAppConfigured) {
      try {
        const wamid = await sendPoWhatsApp({
          phone: supplier.phone.trim(),
          supplierName: supplier.name,
          contactPerson: supplier.contactPerson,
          poNo,
          poDate,
          receiverName,
          receiverPhone,
          employeeName,
          employeePhone,
          notes,
          items: pdfItems,
        });
        if (!wamid)
          throw new Error(
            "WhatsApp returned no message ID; sending could not be confirmed. Check before retrying.",
          );
        whatsappSent = true;

        // Save to whatsapp_chats so the message appears in the chat history
        const chatPhone = normalizePhone(supplier.phone.trim());
        try {
          await recordOutboundMessage(
            {
              waMessageId: wamid ?? null,
              phone: chatPhone,
              supplierId,
              body: `[أمر شراء PDF: ${poNo}]`,
              mediaType: "document",
              filename: `PO-${poNo}.pdf`,
            },
            { overwrite: true },
          );
        } catch (saveErr) {
          req.log.error(
            { err: saveErr, supplierId, poNo, chatPhone, wamid },
            "PO dispatch: failed to save WhatsApp chat record",
          );
        }
      } catch (err) {
        whatsappError = err instanceof Error ? err.message : String(err);
        req.log.error({ err, supplierId, phone: supplier.phone }, "PO dispatch: WhatsApp failed");
      }
    } else if (!isWhatsAppConfigured) {
      whatsappError = "WhatsApp not configured";
    } else if (!supplier.phone?.trim()) {
      whatsappError = "No phone number";
    }

    results.push({
      supplierId,
      supplierName: supplier.name,
      emailSent,
      emailError,
      whatsappSent,
      whatsappError,
      registrationRequired: false,
      missingFields: [],
    });
  }

  let workOrderSent = false;
  let workOrderError: string | null = null;
  if (receiverName?.trim() && receiverPhone?.trim()) {
    if (!isWhatsAppConfigured) {
      workOrderError = "WhatsApp not configured";
    } else {
      // Send the representative ONE consolidated receipt notification per
      // supplier (not one message per item). The message lists the supplier
      // (name / address / phone), the PO number, and ALL pending line items
      // with clean quantities, plus a «بدء الاستلام» button that opens the rep
      // bot receipt menu. Assignment rows are created up front for every
      // pending item so the menu shows all items even if the WhatsApp send
      // is rate-limited or fails — this was the root cause of items going
      // missing (a failed second send also skipped its assignment insert).
      const repName = receiverName.trim();
      const repPhone = normalizePhone(receiverPhone.trim());
      let sentCount = 0;
      let firstError: string | null = null;

      // Group pending items by supplier (reuse the bySupplier map).
      for (const [supplierId, { supplier, items }] of bySupplier) {
        // A supplier whose PO was withheld (registration incomplete) must NOT
        // be queued for receipt: the rep would be sent to collect goods from an
        // order that was never issued. The rep notification follows the PO, not
        // the item list.
        if (missingRegistrationFields(supplier).length > 0) continue;

        const pending = items.filter(
          (r) =>
            r.item.lineStatus !== "fulfilled" &&
            r.item.lineStatus !== "rejected" &&
            !isCancelledLine(r.item.lineStatus),
        );
        if (pending.length === 0) continue;

        // Create assignment rows for ALL pending items first (independent of WA).
        // Idempotent: skip items that already have an active receipt assignment
        // (so re-dispatching doesn't pile up duplicate rows).
        for (const r of pending) {
          const [existing] = await db
            .select({
              id: workOrderAssignmentsTable.id,
              hrEmployeeId: workOrderAssignmentsTable.hrEmployeeId,
            })
            .from(workOrderAssignmentsTable)
            .where(
              and(
                eq(workOrderAssignmentsTable.poItemId, r.item.id),
                eq(workOrderAssignmentsTable.kind, WORK_ORDER_KIND.RECEIPT),
                ne(workOrderAssignmentsTable.status, "received"),
                ne(workOrderAssignmentsTable.status, "rejected"),
              ),
            )
            .limit(1);
          if (existing) {
            // Link the WhatsApp assignment to the HR representative too, so the
            // rep bot and the mobile app address the SAME task — but only while
            // auto-assignment is on. With it off, the operator wants tasks
            // created by hand, so the WhatsApp row must stay off the app.
            if (
              fieldOpsSettings.autoAssignOnDispatch &&
              existing.hrEmployeeId == null &&
              repHrEmployeeId != null
            ) {
              await db
                .update(workOrderAssignmentsTable)
                .set({ hrEmployeeId: repHrEmployeeId })
                .where(eq(workOrderAssignmentsTable.id, existing.id));
            }
            continue;
          }
          try {
            await db.insert(workOrderAssignmentsTable).values({
              poId: id,
              poItemId: r.item.id,
              representativeName: repName,
              representativePhone: repPhone,
              // Null means "not a mobile task": the row still drives the
              // WhatsApp conversation, it just does not appear in the app.
              hrEmployeeId: fieldOpsSettings.autoAssignOnDispatch ? repHrEmployeeId : null,
              status: "sent",
              kind: WORK_ORDER_KIND.RECEIPT,
            });
          } catch (err) {
            req.log.warn({ err, poItemId: r.item.id }, "Rep receipt assignment insert failed");
          }
        }

        try {
          const waId = await sendRepPoDispatchWhatsApp({
            phone: repPhone,
            poNo,
            supplierName: supplier.name,
            supplierAddress: supplier.address,
            supplierPhone: supplier.phone,
            items: pending.map((r) => ({
              lineItem: r.item.lineItem,
              description: r.item.description,
              qty: formatWaQty(r.item.qty),
              uom: r.item.uom,
            })),
          });
          if (waId) {
            sentCount++;
          } else {
            if (!firstError) firstError = "WhatsApp send returned no message id";
          }
        } catch (err) {
          if (!firstError) firstError = err instanceof Error ? err.message : String(err);
          req.log.warn(
            { err, supplierId, poNo },
            "Representative consolidated receipt notification failed",
          );
        }
      }
      workOrderSent = sentCount > 0;
      workOrderError = firstError;
    }
  }

  // Update PO status to "sent" only when an actual PURCHASE ORDER went out. A
  // registration link is not a PO — marking the PO "sent" because we emailed a
  // form would tell the operator the supplier has the order when he does not.
  const poDelivered = results.filter((r) => !r.registrationRequired);
  const anySent = poDelivered.some((r) => r.emailSent || r.whatsappSent);
  const withheld = results.filter((r) => r.registrationRequired);
  if (anySent) {
    await db
      .update(purchaseOrdersTable)
      .set({ status: "sent", updatedAt: new Date() })
      .where(eq(purchaseOrdersTable.id, id));

    await db.insert(auditLogTable).values({
      action: "po.dispatched",
      entityType: "po",
      entityId: id,
      employeeId: req.session.employeeId,
      description:
        `Dispatched PO ${poNo} to ${poDelivered.filter((r) => r.emailSent || r.whatsappSent).length} supplier(s)` +
        (withheld.length > 0
          ? ` — withheld from ${withheld.length} supplier(s) pending registration data: ${withheld.map((r) => r.supplierName).join("، ")}`
          : ""),
      ipAddress: req.ip,
      userAgent: req.get("user-agent"),
    });
  }

  res.json({
    poNo,
    results,
    workOrderSent,
    workOrderError,
    // Explicit so the UI can say «لم يُرسل أمر الشراء» without re-deriving it
    // from per-supplier flags.
    registrationWithheld: withheld.length,
    poDelivered: anySent,
  });
});

// POST /api/po/:id/cancel — cancel a single supplier's lines within a
// dispatched ("sent") purchase order (per-supplier cancellation, NOT the
// whole PO). Marks that supplier's purchase_order_items lines as
// "cancelled", resets their receipt totals + wipes their receipt rows and
// work-order assignments so they vanish from the rep bot's receipt/delivery
// lists and the analytics receipt counters. Allowed even when the lines were
// already received from the supplier (e.g. the customer then rejected the
// delivery). Sends a WhatsApp cancellation notice to that supplier only
// (best-effort). If the supplier was the LAST active one (no non-cancelled
// lines remain), the whole PO is flipped to "cancelled".
//
// Body: { supplierId: number, reason?: string | null, itemIds?: number[] }
// itemIds cancels ONLY those lines of the supplier (e.g. one line of two);
// omitted → all of the supplier's lines (the whole-supplier path).
router.post("/po/:id/cancel", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  const { supplierId, reason, itemIds } = (req.body ?? {}) as {
    supplierId?: number;
    reason?: string | null;
    itemIds?: number[];
  };

  if (supplierId == null || !Number.isFinite(supplierId)) {
    res.status(400).json({ error: "يجب تحديد المورد المراد إلغاؤه" });
    return;
  }

  const [poRow] = await db.select().from(purchaseOrdersTable).where(eq(purchaseOrdersTable.id, id));
  if (!poRow) {
    res.status(404).json({ error: "Purchase order not found" });
    return;
  }
  if (poRow.status === "draft") {
    res.status(400).json({ error: "لا يمكن إلغاء أمر شراء في حالة Draft — احذفه بدلاً من ذلك" });
    return;
  }
  if (poRow.status === "cancelled") {
    res.status(400).json({ error: "أمر الشراء ملغي بالفعل" });
    return;
  }

  // The supplier whose lines we are cancelling + the items that belong to it.
  const [supplier] = await db
    .select({
      id: suppliersTable.id,
      name: suppliersTable.name,
      phone: suppliersTable.phone,
      contactPerson: suppliersTable.contactPerson,
      email: suppliersTable.email,
    })
    .from(suppliersTable)
    .where(eq(suppliersTable.id, supplierId));
  if (!supplier) {
    res.status(404).json({ error: "المورد غير موجود" });
    return;
  }

  const itemRows = await db
    .select({
      id: purchaseOrderItemsTable.id,
      lineStatus: purchaseOrderItemsTable.lineStatus,
      partNo: purchaseOrderItemsTable.partNo,
      lineItem: purchaseOrderItemsTable.lineItem,
      description: purchaseOrderItemsTable.description,
      qty: purchaseOrderItemsTable.qty,
      uom: purchaseOrderItemsTable.uom,
    })
    .from(purchaseOrderItemsTable)
    .where(
      and(eq(purchaseOrderItemsTable.poId, id), eq(purchaseOrderItemsTable.supplierId, supplierId)),
    );
  if (itemRows.length === 0) {
    res.status(400).json({ error: "لا توجد بنود لهذا المورد في أمر الشراء" });
    return;
  }

  // When itemIds is given, cancel ONLY those lines of this supplier (e.g. one
  // line out of two); anything not both in this PO and owned by this supplier
  // is simply not in the intersection → 400 with a clear message.
  const requestedIds = Array.isArray(itemIds)
    ? [...new Set(itemIds.filter((n) => Number.isFinite(n)))]
    : null;
  const selectedRows = requestedIds
    ? itemRows.filter((r) => requestedIds.includes(r.id))
    : itemRows;
  if (selectedRows.length === 0) {
    res.status(400).json({ error: "البنود المحددة لا تتبع هذا المورد في أمر الشراء" });
    return;
  }
  // Cancelling is allowed even for lines already received from the supplier
  // (e.g. the customer then rejected the delivery) — the receipt rows are
  // wiped inside the transaction below so the line is fully reset.
  const itemIdsToCancel = selectedRows.map((r) => r.id);

  const poNo = poRow.internalPoNo;
  const baseReason = (reason ?? "").trim() || null;
  // Partial (per-item) cancel → the supplier gets the po_cancel_item_ar
  // template with each cancelled line's full details.
  const isPartialCancel = selectedRows.length < itemRows.length;
  let itemLabel: string | null = null;
  if (isPartialCancel) {
    const labels = selectedRows.map((r) => r.partNo?.trim() || r.lineItem?.trim() || `بند ${r.id}`);
    itemLabel = labels.join("، ");
  }
  // Fallback reason for the plain po_cancel_ar template (names the items).
  const cancelReason = itemLabel
    ? `${baseReason ? `${baseReason} — ` : ""}البند الملغى: ${itemLabel}`
    : baseReason;

  // Notify only this supplier via WhatsApp (best-effort — a failed send never
  // blocks the cancellation itself).
  let whatsappSent = false;
  let whatsappError: string | null = null;
  if (supplier.phone?.trim() && isWhatsAppConfigured) {
    try {
      let waId: string | null = null;
      if (isPartialCancel) {
        // One po_cancel_item_ar message per cancelled line (full item
        // details). If the item template isn't approved by Meta yet, fall
        // back to the plain po_cancel_ar template naming the items.
        try {
          for (const it of selectedRows) {
            const w = await sendPoCancelItemWhatsApp({
              phone: supplier.phone.trim(),
              supplierName: supplier.name,
              contactPerson: supplier.contactPerson,
              poNo,
              item: {
                lineItem: it.lineItem,
                partNo: it.partNo,
                description: it.description,
                qty: it.qty,
                uom: it.uom,
              },
              reason: baseReason,
            });
            if (w && !waId) waId = w;
          }
        } catch (itemErr) {
          req.log.warn(
            { err: itemErr, poNo },
            "po_cancel_item_ar template failed — falling back to po_cancel_ar",
          );
          waId = await sendPoCancelWhatsApp({
            phone: supplier.phone.trim(),
            supplierName: supplier.name,
            contactPerson: supplier.contactPerson,
            poNo,
            reason: cancelReason,
          });
        }
      } else {
        waId = await sendPoCancelWhatsApp({
          phone: supplier.phone.trim(),
          supplierName: supplier.name,
          contactPerson: supplier.contactPerson,
          poNo,
          reason: cancelReason,
        });
      }
      whatsappSent = Boolean(waId);
      if (!waId) whatsappError = "WhatsApp send returned no message id";
      try {
        const partialNote =
          itemIdsToCancel.length < itemRows.length
            ? ` (${itemIdsToCancel.length}/${itemRows.length} بنود)`
            : "";
        await recordOutboundMessage(
          {
            waMessageId: waId ?? null,
            phone: normalizePhone(supplier.phone.trim()),
            supplierId: supplier.id,
            body: `[إلغاء أمر شراء: ${poNo} — ${supplier.name}${partialNote}]${cancelReason ? ` — ${cancelReason}` : ""}`,
          },
          { overwrite: true },
        );
      } catch (saveErr) {
        req.log.error(
          { err: saveErr, supplierId: supplier.id, poNo },
          "PO cancel: failed to save WhatsApp chat record",
        );
      }
    } catch (err) {
      whatsappError = err instanceof Error ? err.message : String(err);
      req.log.error(
        { err, supplierId: supplier.id, phone: supplier.phone },
        "PO cancel: WhatsApp failed",
      );
    }
  } else {
    whatsappError = !isWhatsAppConfigured ? "WhatsApp not configured" : "No phone number";
  }

  try {
    // If this supplier was the LAST active one (every remaining non-cancelled
    // line belongs to it), the whole PO becomes "cancelled"; otherwise it stays
    // "sent" with the other suppliers' lines intact.
    const allItems = await db
      .select({
        id: purchaseOrderItemsTable.id,
        lineStatus: purchaseOrderItemsTable.lineStatus,
        supplierId: purchaseOrderItemsTable.supplierId,
      })
      .from(purchaseOrderItemsTable)
      .where(eq(purchaseOrderItemsTable.poId, id));
    const remainingActive = allItems.filter(
      (r) => r.lineStatus !== "cancelled" && !itemIdsToCancel.includes(r.id),
    );
    const wholePoCancelled = remainingActive.length === 0;

    await db.transaction(async (tx) => {
      // Reset the cancelled lines to "cancelled" + zeroed receipt totals so
      // they no longer count as received/success anywhere.
      await tx
        .update(purchaseOrderItemsTable)
        .set({
          lineStatus: "cancelled",
          totalReceivedQty: null,
          totalAcceptedQty: null,
          totalRejectedQty: null,
          finalActualCost: null,
        })
        .where(inArray(purchaseOrderItemsTable.id, itemIdsToCancel));
      // Wipe the receipt history for these lines so the zeroed totals above
      // stay consistent (a later receipt edit/delete can't resurrect them).
      await tx
        .delete(poItemReceiptsTable)
        .where(inArray(poItemReceiptsTable.poItemId, itemIdsToCancel));
      // Wipe the rep-bot receipt/delivery assignments for these lines only.
      await tx
        .delete(workOrderAssignmentsTable)
        .where(inArray(workOrderAssignmentsTable.poItemId, itemIdsToCancel));
      if (wholePoCancelled) {
        await tx
          .update(purchaseOrdersTable)
          .set({ status: "cancelled", updatedAt: new Date() })
          .where(eq(purchaseOrdersTable.id, id));
      }

      const partialNote =
        itemIdsToCancel.length < itemRows.length
          ? ` (${itemIdsToCancel.length}/${itemRows.length} items)`
          : " (all items)";
      await tx.insert(auditLogTable).values({
        action: "po.supplier_cancelled",
        entityType: "po",
        entityId: id,
        employeeId: req.session.employeeId,
        description: `Cancelled supplier ${supplier.name} (id ${supplierId})${partialNote} on PO ${poNo}${cancelReason ? ` — ${cancelReason}` : ""}${wholePoCancelled ? " (whole PO now cancelled)" : ""}`,
        ipAddress: req.ip,
        userAgent: req.get("user-agent"),
      });
    });

    res.json({
      ok: true,
      id,
      poStatus: wholePoCancelled ? "cancelled" : poRow.status,
      cancelledSupplier: { id: supplier.id, name: supplier.name },
      cancelledItemIds: itemIdsToCancel,
      whatsapp: { whatsappSent, whatsappError },
    });
  } catch (err) {
    req.log.error({ err, id, supplierId }, "Failed to cancel supplier on purchase order");
    const message = err instanceof Error ? err.message : String(err);
    res
      .status(500)
      .json({ error: "Failed to cancel supplier on purchase order", details: message });
  }
});

// GET /api/po/:id/pdf/:supplierId — download PO PDF for a specific supplier
router.get("/po/:id/pdf/:supplierId", requireAuth, async (req, res): Promise<void> => {
  const poId = parseInt(req.params.id as string, 10);
  const supplierId = parseInt(req.params.supplierId as string, 10);

  const [poRow] = await db
    .select({
      po: purchaseOrdersTable,
      employeeName: employeesTable.name,
      employeePhone: employeesTable.phone,
    })
    .from(purchaseOrdersTable)
    .leftJoin(employeesTable, eq(purchaseOrdersTable.employeeId, employeesTable.id))
    .where(eq(purchaseOrdersTable.id, poId));

  if (!poRow) {
    res.status(404).json({ error: "PO not found" });
    return;
  }

  const [supplierRow] = await db
    .select()
    .from(suppliersTable)
    .where(eq(suppliersTable.id, supplierId));
  if (!supplierRow) {
    res.status(404).json({ error: "Supplier not found" });
    return;
  }

  const itemRows = await db
    .select({ item: purchaseOrderItemsTable })
    .from(purchaseOrderItemsTable)
    .where(
      and(
        eq(purchaseOrderItemsTable.poId, poId),
        eq(purchaseOrderItemsTable.supplierId, supplierId),
      ),
    );

  // A cancelled line is not an order. Printing it on the PO tells the supplier
  // to supply goods we already told him (over WhatsApp) we do not want, and he
  // invoices against it.
  const items = itemRows.filter((r) => !isCancelledLine(r.item.lineStatus));
  if (items.length === 0) {
    res.status(409).json({
      error: itemRows.length
        ? "كل بنود هذا المورد على أمر الشراء ملغاة — لا يوجد ما يُطبع"
        : "لا توجد بنود لهذا المورد على أمر الشراء",
    });
    return;
  }

  const codeByPoItem = await loadPoItemCodes(items.map((r) => r.item.id));
  const trByPoItem = await loadPoItemTranslations(items.map((r) => r.item.id));
  let pdfBuffer: Buffer;
  try {
    pdfBuffer = await generatePoPdf({
      poNo: poRow.po.internalPoNo,
      poDate: poRow.po.createdAt.toISOString(),
      supplierName: supplierRow.name,
      contactPerson: supplierRow.contactPerson,
      receiverName: poRow.po.receiverName,
      receiverPhone: poRow.po.receiverPhone,
      employeeName: poRow.employeeName ?? "Cortoba Supplies",
      employeePhone: poRow.employeePhone ?? null,
      notes: poRow.po.notes,
      items: items.map((r) => ({
        lineItem: r.item.lineItem,
        itemCode: codeByPoItem.get(r.item.id) ?? null,
        partNo: r.item.partNo,
        description: r.item.description,
        descriptionTranslation: trByPoItem.get(r.item.id) ?? null,
        qty: r.item.qty,
        uom: r.item.uom,
        unitPrice: r.item.referencePrice,
        taxIncluded: r.item.taxIncluded ?? false,
        promisedDeliveryDate: r.item.promisedDeliveryDate ?? null,
      })),
    });
  } catch (err) {
    req.log.error({ err, poId, supplierId }, "Failed to generate PO PDF");
    res.status(500).json({ error: "Failed to generate PDF" });
    return;
  }

  // Use a plain ASCII base filename for old browsers, plus RFC 5987 encoded
  // full filename (may include Arabic supplier name) for modern browsers.
  const baseFilename = `PO-${poRow.po.internalPoNo}.pdf`;
  const fullFilename = `PO-${poRow.po.internalPoNo}-${supplierRow.name}.pdf`;
  const encodedFilename = encodeURIComponent(fullFilename);

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Length", pdfBuffer.length);
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="${baseFilename}"; filename*=UTF-8''${encodedFilename}`,
  );
  res.send(pdfBuffer);
});

router.get("/po/:id", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);

  const [row] = await db
    .select({
      po: purchaseOrdersTable,
      employeeName: employeesTable.name,
    })
    .from(purchaseOrdersTable)
    .leftJoin(employeesTable, eq(purchaseOrdersTable.employeeId, employeesTable.id))
    .where(eq(purchaseOrdersTable.id, id));

  if (!row) {
    res.status(404).json({ error: "Purchase order not found" });
    return;
  }

  const [{ cnt: itemCount }] = await db
    .select({ cnt: count() })
    .from(purchaseOrderItemsTable)
    .where(eq(purchaseOrderItemsTable.poId, id));

  // Fetch linked RFQ info if present
  let linkedRfq: { id: number; internalRfqNo: string; status: string } | null = null;
  if (row.po.rfqId) {
    const [rfqRow] = await db
      .select({ id: rfqTable.id, internalRfqNo: rfqTable.internalRfqNo, status: rfqTable.status })
      .from(rfqTable)
      .where(eq(rfqTable.id, row.po.rfqId));
    if (rfqRow) linkedRfq = rfqRow;
  }

  res.json({
    id: row.po.id,
    internalPoNo: row.po.internalPoNo,
    sheetPoNo: row.po.sheetPoNo,
    receiverName: row.po.receiverName,
    receiverPhone: row.po.receiverPhone,
    representativeHrEmployeeId: row.po.representativeHrEmployeeId ?? null,
    status: row.po.status,
    employeeId: row.po.employeeId,
    employeeName: row.employeeName,
    rfqId: row.po.rfqId ?? null,
    linkedRfq,
    notes: row.po.notes,
    itemCount,
    createdAt: row.po.createdAt.toISOString(),
    updatedAt: row.po.updatedAt.toISOString(),
  });
});

// PUT /api/po/:id — update a DRAFT purchase order (PO-level fields + full items replacement).
// Only POs still in "draft" status may be edited. Once dispatched ("sent") the PO is locked.
router.put("/po/:id", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);

  const {
    sheetPoNo,
    receiverName,
    receiverPhone,
    notes,
    employeeId,
    items,
    representativeHrEmployeeId,
  } = req.body as {
    sheetPoNo?: string;
    receiverName?: string;
    receiverPhone?: string;
    notes?: string;
    employeeId?: number | null;
    /** HR employee chosen as the field representative (hr_employees.id). */
    representativeHrEmployeeId?: number | null;
    items?: Array<{
      itemId?: string | null;
      customerPoItemId?: number | null;
      offerItemId?: number | null;
      lineItem?: string;
      partNo?: string;
      description: string;
      uom?: string;
      qty?: string | number | null;
      referencePrice?: string | number | null;
      supplierId?: number | null;
      taxIncluded?: boolean;
      /** Agreed delivery date for this line, YYYY-MM-DD. */
      promisedDeliveryDate?: string | null;
    }>;
  };

  const [existing] = await db
    .select()
    .from(purchaseOrdersTable)
    .where(eq(purchaseOrdersTable.id, id));
  if (!existing) {
    res.status(404).json({ error: "Purchase order not found" });
    return;
  }
  if (existing.status !== "draft") {
    res.status(400).json({
      error: "لا يمكن تعديل أمر الشراء بعد إرساله — فقط الأوامر في حالة Draft قابلة للتعديل",
    });
    return;
  }

  if (!sheetPoNo || !sheetPoNo.trim()) {
    res.status(400).json({ error: "sheetPoNo required" });
    return;
  }
  const validItems = (items ?? []).filter((it) => it.description?.trim());
  if (validItems.length === 0) {
    res.status(400).json({ error: "At least one item is required" });
    return;
  }
  const badPromisedDate = validItems.find(
    (it) => it.promisedDeliveryDate && !/^\d{4}-\d{2}-\d{2}$/.test(it.promisedDeliveryDate),
  );
  if (badPromisedDate) {
    res.status(400).json({ error: "promisedDeliveryDate must be YYYY-MM-DD" });
    return;
  }

  // Validate the representative against HR (active only), same rule as create.
  let repHrEmployeeId: number | null = existing.representativeHrEmployeeId ?? null;
  if (representativeHrEmployeeId !== undefined) {
    if (representativeHrEmployeeId == null || Number(representativeHrEmployeeId) <= 0) {
      repHrEmployeeId = null;
    } else {
      const [hrEmp] = await db
        .select({ id: hrEmployeesTable.id, status: hrEmployeesTable.status })
        .from(hrEmployeesTable)
        .where(eq(hrEmployeesTable.id, Number(representativeHrEmployeeId)));
      if (!hrEmp) {
        res.status(400).json({ error: "المندوب المحدد غير موجود في الموارد البشرية" });
        return;
      }
      if (hrEmp.status !== "active") {
        res.status(400).json({ error: "لا يمكن إسناد أمر الشراء لموظف غير نشط" });
        return;
      }
      repHrEmployeeId = hrEmp.id;
    }
  }

  try {
    const updated = await db.transaction(async (tx) => {
      const [po] = await tx
        .update(purchaseOrdersTable)
        .set({
          sheetPoNo: sheetPoNo.trim(),
          receiverName: receiverName?.trim() || null,
          receiverPhone: receiverPhone?.trim() || null,
          representativeHrEmployeeId: repHrEmployeeId,
          notes: notes?.trim() || null,
          employeeId: employeeId ?? null,
          updatedAt: new Date(),
        })
        .where(eq(purchaseOrdersTable.id, id))
        .returning();

      // Full replacement of items: delete then re-insert. Keeps add/edit/remove trivial.
      await tx.delete(purchaseOrderItemsTable).where(eq(purchaseOrderItemsTable.poId, id));
      await tx.insert(purchaseOrderItemsTable).values(
        validItems.map((it) => ({
          poId: id,
          itemId: it.itemId || null,
          customerPoItemId: it.customerPoItemId ?? null,
          offerItemId: it.offerItemId ?? null,
          lineItem: it.lineItem || null,
          partNo: it.partNo || null,
          description: it.description.trim(),
          uom: it.uom || null,
          qty: it.qty != null && it.qty !== "" ? String(it.qty) : null,
          referencePrice:
            it.referencePrice != null && it.referencePrice !== ""
              ? String(it.referencePrice)
              : null,
          supplierId: it.supplierId ?? null,
          taxIncluded: it.taxIncluded ?? false,
          promisedDeliveryDate: it.promisedDeliveryDate || null,
        })),
      );

      await tx.insert(auditLogTable).values({
        action: "po.updated",
        entityType: "po",
        entityId: id,
        employeeId: req.session.employeeId,
        description: `Updated draft purchase order ${po.internalPoNo} (${validItems.length} item(s))`,
        ipAddress: req.ip,
        userAgent: req.get("user-agent"),
      });

      return po;
    });

    const [{ cnt: itemCount }] = await db
      .select({ cnt: count() })
      .from(purchaseOrderItemsTable)
      .where(eq(purchaseOrderItemsTable.poId, id));

    let linkedRfq: { id: number; internalRfqNo: string; status: string } | null = null;
    if (updated.rfqId) {
      const [rfqRow] = await db
        .select({ id: rfqTable.id, internalRfqNo: rfqTable.internalRfqNo, status: rfqTable.status })
        .from(rfqTable)
        .where(eq(rfqTable.id, updated.rfqId));
      if (rfqRow) linkedRfq = rfqRow;
    }

    let employeeName: string | null = null;
    if (updated.employeeId) {
      const [empRow] = await db
        .select({ name: employeesTable.name })
        .from(employeesTable)
        .where(eq(employeesTable.id, updated.employeeId));
      employeeName = empRow?.name ?? null;
    }

    res.json({
      id: updated.id,
      internalPoNo: updated.internalPoNo,
      sheetPoNo: updated.sheetPoNo,
      receiverName: updated.receiverName,
      receiverPhone: updated.receiverPhone,
      representativeHrEmployeeId: updated.representativeHrEmployeeId ?? null,
      status: updated.status,
      employeeId: updated.employeeId,
      employeeName,
      rfqId: updated.rfqId ?? null,
      linkedRfq,
      notes: updated.notes,
      itemCount,
      createdAt: updated.createdAt.toISOString(),
      updatedAt: updated.updatedAt.toISOString(),
    });
  } catch (err) {
    req.log.error({ err, id }, "Failed to update purchase order");
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: "Failed to update purchase order", details: message });
  }
});

// DELETE /api/po/:id — delete a DRAFT purchase order and all its line items.
router.delete("/po/:id", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);

  const [existing] = await db
    .select()
    .from(purchaseOrdersTable)
    .where(eq(purchaseOrdersTable.id, id));
  if (!existing) {
    res.status(404).json({ error: "Purchase order not found" });
    return;
  }
  if (existing.status !== "draft") {
    res
      .status(400)
      .json({ error: "لا يمكن حذف أمر الشراء بعد إرساله — فقط الأوامر في حالة Draft قابلة للحذف" });
    return;
  }

  try {
    await db.transaction(async (tx) => {
      // Child rows are onDelete: cascade, but delete explicitly for clarity + transactional safety.
      await tx.delete(purchaseOrderItemsTable).where(eq(purchaseOrderItemsTable.poId, id));
      await tx.delete(workOrderAssignmentsTable).where(eq(workOrderAssignmentsTable.poId, id));
      await tx.delete(purchaseOrdersTable).where(eq(purchaseOrdersTable.id, id));

      await tx.insert(auditLogTable).values({
        action: "po.deleted",
        entityType: "po",
        entityId: id,
        employeeId: req.session.employeeId,
        description: `Deleted draft purchase order ${existing.internalPoNo}`,
        ipAddress: req.ip,
        userAgent: req.get("user-agent"),
      });
    });

    res.json({ ok: true, id });
  } catch (err) {
    req.log.error({ err, id }, "Failed to delete purchase order");
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: "Failed to delete purchase order", details: message });
  }
});

// PATCH /api/po/:id/representative — reassign the field representative.
//
// Separate from PUT /po/:id because that route is draft-only, while a
// representative can change at any time — including after dispatch, which is
// exactly when a rep goes on leave or resigns (section 3B). Only still-pending
// receipt tasks move: received and rejected ones keep the employee who actually
// performed them, because Rule 7 forbids rewriting history.
router.patch("/po/:id/representative", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }

  const { representativeHrEmployeeId } = req.body as {
    representativeHrEmployeeId?: number | null;
  };
  if (representativeHrEmployeeId === undefined) {
    res.status(400).json({ error: "representativeHrEmployeeId required (null to unassign)" });
    return;
  }

  const [existing] = await db
    .select()
    .from(purchaseOrdersTable)
    .where(eq(purchaseOrdersTable.id, id));
  if (!existing) {
    res.status(404).json({ error: "Purchase order not found" });
    return;
  }

  // A representative must be a real, ACTIVE HR employee — the same gate as
  // creation, so a resigned employee can never be handed new work.
  let newRepId: number | null = null;
  if (representativeHrEmployeeId != null && Number(representativeHrEmployeeId) > 0) {
    const [hrEmp] = await db
      .select({ id: hrEmployeesTable.id, status: hrEmployeesTable.status })
      .from(hrEmployeesTable)
      .where(eq(hrEmployeesTable.id, Number(representativeHrEmployeeId)));
    if (!hrEmp) {
      res.status(400).json({ error: "المندوب المحدد غير موجود في الموارد البشرية" });
      return;
    }
    if (hrEmp.status !== "active") {
      res.status(400).json({ error: "لا يمكن إسناد أمر الشراء لموظف غير نشط" });
      return;
    }
    newRepId = hrEmp.id;
  }

  try {
    const updated = await db.transaction(async (tx) => {
      const [po] = await tx
        .update(purchaseOrdersTable)
        .set({ representativeHrEmployeeId: newRepId, updatedAt: new Date() })
        .where(eq(purchaseOrdersTable.id, id))
        .returning();

      await tx
        .update(workOrderAssignmentsTable)
        .set({ hrEmployeeId: newRepId })
        .where(
          and(
            eq(workOrderAssignmentsTable.poId, id),
            eq(workOrderAssignmentsTable.kind, WORK_ORDER_KIND.RECEIPT),
            ne(workOrderAssignmentsTable.status, "received"),
            ne(workOrderAssignmentsTable.status, "rejected"),
          ),
        );

      await tx.insert(auditLogTable).values({
        action: "po.representative_changed",
        entityType: "po",
        entityId: id,
        employeeId: req.session.employeeId,
        description: `Field representative of ${existing.internalPoNo} changed from ${
          existing.representativeHrEmployeeId ?? "none"
        } to ${newRepId ?? "none"}`,
        ipAddress: req.ip,
        userAgent: req.get("user-agent"),
      });

      return po;
    });

    // Pending lines that were never linked to anyone (a PO dispatched with no
    // representative) still need a task, otherwise the new rep sees nothing.
    let createdTasks = 0;
    if (newRepId != null) {
      const linked = new Set(
        (
          await db
            .select({ poItemId: workOrderAssignmentsTable.poItemId })
            .from(workOrderAssignmentsTable)
            .where(
              and(
                eq(workOrderAssignmentsTable.poId, id),
                eq(workOrderAssignmentsTable.kind, WORK_ORDER_KIND.RECEIPT),
                ne(workOrderAssignmentsTable.status, "received"),
                ne(workOrderAssignmentsTable.status, "rejected"),
              ),
            )
        ).map((r) => r.poItemId),
      );
      const missing = (
        await db
          .select({
            id: purchaseOrderItemsTable.id,
            lineStatus: purchaseOrderItemsTable.lineStatus,
          })
          .from(purchaseOrderItemsTable)
          .where(eq(purchaseOrderItemsTable.poId, id))
      ).filter((r) => !linked.has(r.id) && !isCancelledLine(r.lineStatus));

      if (missing.length > 0) {
        await db.insert(workOrderAssignmentsTable).values(
          missing.map((r) => ({
            poId: id,
            poItemId: r.id,
            representativeName: updated.receiverName?.trim() || "مندوب ميداني",
            representativePhone: updated.receiverPhone
              ? normalizeSinglePhone(updated.receiverPhone)
              : "",
            hrEmployeeId: newRepId,
            status: "sent",
            kind: WORK_ORDER_KIND.RECEIPT,
          })),
        );
        createdTasks = missing.length;
      }

      await db.insert(mobileNotificationsTable).values({
        hrEmployeeId: newRepId,
        kind: "task_assigned",
        title: "تم إسناد أمر شراء إليك",
        body: `أمر الشراء ${updated.sheetPoNo} أصبح ضمن مهامك`,
        entityType: "po",
        entityId: id,
      });
    }

    res.json({
      ok: true,
      id,
      representativeHrEmployeeId: newRepId,
      createdTasks,
    });
  } catch (err) {
    req.log.error({ err, id }, "Failed to change purchase order representative");
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: "Failed to change representative", details: message });
  }
});

// PATCH /api/po/:id/link-rfq — link an existing PO to an RFQ and mark the RFQ as SUCCESS
router.patch("/po/:id/link-rfq", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const poId = parseInt(raw, 10);
  const { rfqId } = req.body as { rfqId: number | null };

  const [po] = await db.select().from(purchaseOrdersTable).where(eq(purchaseOrdersTable.id, poId));
  if (!po) {
    res.status(404).json({ error: "PO not found" });
    return;
  }

  if (rfqId != null) {
    const [rfq] = await db.select().from(rfqTable).where(eq(rfqTable.id, rfqId));
    if (!rfq) {
      res.status(404).json({ error: "RFQ not found" });
      return;
    }

    await db.transaction(async (tx) => {
      await tx.update(purchaseOrdersTable).set({ rfqId }).where(eq(purchaseOrdersTable.id, poId));
      await tx.update(rfqTable).set({ status: "SUCCESS" }).where(eq(rfqTable.id, rfqId));
      await tx.insert(auditLogTable).values({
        action: "po.linked_rfq",
        entityType: "po",
        entityId: poId,
        description: `PO ${po.internalPoNo} linked to RFQ ${rfq.internalRfqNo} — RFQ marked SUCCESS`,
      });
    });

    res.json({ ok: true, rfqId, rfqStatus: "SUCCESS" });
  } else {
    // Unlink: just clear rfqId (do NOT revert the RFQ status)
    await db
      .update(purchaseOrdersTable)
      .set({ rfqId: null })
      .where(eq(purchaseOrdersTable.id, poId));
    res.json({ ok: true, rfqId: null });
  }
});

router.get("/po/:id/items", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);

  const rows = await db
    .select({
      item: purchaseOrderItemsTable,
      supplierName: suppliersTable.name,
    })
    .from(purchaseOrderItemsTable)
    .leftJoin(suppliersTable, eq(purchaseOrderItemsTable.supplierId, suppliersTable.id))
    .where(eq(purchaseOrderItemsTable.poId, id));

  // Load the latest receipt row per item so the portal can show the rejection
  // reason alongside the line status (the item row itself only carries totals).
  const itemIds = rows.map((r) => r.item.id);
  const receiptRows =
    itemIds.length > 0
      ? await db
          .select({
            poItemId: poItemReceiptsTable.poItemId,
            rejectionReason: poItemReceiptsTable.rejectionReason,
            receiptStatus: poItemReceiptsTable.receiptStatus,
            receivedAt: poItemReceiptsTable.receivedAt,
          })
          .from(poItemReceiptsTable)
          .where(inArray(poItemReceiptsTable.poItemId, itemIds))
          .orderBy(desc(poItemReceiptsTable.receivedAt))
      : [];
  // Most recent receipt per item (first after desc ordering).
  const latestReceipt = new Map<number, (typeof receiptRows)[number]>();
  for (const rc of receiptRows) {
    if (!latestReceipt.has(rc.poItemId)) latestReceipt.set(rc.poItemId, rc);
  }

  // The Arabic translation of each line's description, batched. The chain is
  // PO line -> customer PO line -> RFQ line -> item master, because the stored
  // translation lives on the item, never on the line.
  const translationByPoItemId = new Map<number, string>();
  try {
    if (itemIds.length) {
      const trRows = await db
        .select({
          poItemId: purchaseOrderItemsTable.id,
          t: itemMasterTable.descriptionTranslation,
        })
        .from(purchaseOrderItemsTable)
        .innerJoin(
          customerPoItemsTable,
          eq(customerPoItemsTable.id, purchaseOrderItemsTable.customerPoItemId),
        )
        .innerJoin(
          customerRfqItemsTable,
          eq(customerRfqItemsTable.id, customerPoItemsTable.customerRfqItemId),
        )
        .innerJoin(itemMasterTable, eq(itemMasterTable.id, customerRfqItemsTable.itemMasterId))
        .where(inArray(purchaseOrderItemsTable.id, itemIds));
      for (const r of trRows) {
        const t = (r.t ?? "").trim();
        if (t) translationByPoItemId.set(r.poItemId, t);
      }
    }
  } catch {
    // Best-effort: a missing translation must never fail the item list.
  }

  res.json(
    rows.map((r) => {
      const rc = latestReceipt.get(r.item.id);
      return {
        id: r.item.id,
        poId: r.item.poId,
        supplierId: r.item.supplierId,
        supplierName: r.supplierName,
        itemId: r.item.itemId,
        customerPoItemId: r.item.customerPoItemId ?? null,
        lineItem: r.item.lineItem,
        partNo: r.item.partNo,
        description: r.item.description,
        descriptionTranslation: translationByPoItemId.get(r.item.id) ?? null,
        uom: r.item.uom,
        qty: r.item.qty ? parseFloat(r.item.qty) : null,
        referencePrice: r.item.referencePrice ? parseFloat(r.item.referencePrice) : null,
        taxIncluded: r.item.taxIncluded ?? false,
        promisedDeliveryDate: r.item.promisedDeliveryDate ?? null,
        totalReceivedQty: r.item.totalReceivedQty ? parseFloat(r.item.totalReceivedQty) : null,
        totalAcceptedQty: r.item.totalAcceptedQty ? parseFloat(r.item.totalAcceptedQty) : null,
        totalRejectedQty: r.item.totalRejectedQty ? parseFloat(r.item.totalRejectedQty) : null,
        finalActualCost: r.item.finalActualCost ? parseFloat(r.item.finalActualCost) : null,
        lineStatus: r.item.lineStatus,
        rejectionReason: rc?.rejectionReason ?? null,
      };
    }),
  );
});

/**
 * Quantities for one RFQ line: requested, purchased, remaining to purchase,
 * received and delivered, plus warnings for over- or under-purchase.
 */
router.get("/po/rfq-items/:rfqItemId/quantities", requireAuth, async (req, res): Promise<void> => {
  const rfqItemId = Number(req.params.rfqItemId);
  if (!Number.isInteger(rfqItemId) || rfqItemId <= 0) {
    res.status(400).json({ error: "invalid rfqItemId" });
    return;
  }
  const out = await getRfqItemQuantities(db, rfqItemId);
  if (!out.found) {
    res.status(404).json({ error: "RFQ item not found" });
    return;
  }
  res.json(out);
});

/**
 * Creator confirms a suggested RFQ link for one PO line. Quantity is the line's
 * quantity; any excess shows up as a warning in the quantities endpoint.
 */
router.post("/po/items/:poItemId/rfq-allocations", requireAuth, async (req, res): Promise<void> => {
  const poItemId = Number(req.params.poItemId);
  const rfqItemId = Number((req.body as { rfqItemId?: unknown })?.rfqItemId);
  if (!Number.isInteger(poItemId) || !Number.isInteger(rfqItemId) || rfqItemId <= 0) {
    res.status(400).json({ error: "poItemId and rfqItemId are required" });
    return;
  }
  const [poItem] = await db
    .select({
      id: purchaseOrderItemsTable.id,
      qty: purchaseOrderItemsTable.qty,
      lineStatus: purchaseOrderItemsTable.lineStatus,
    })
    .from(purchaseOrderItemsTable)
    .where(eq(purchaseOrderItemsTable.id, poItemId));
  if (!poItem) {
    res.status(404).json({ error: "PO item not found" });
    return;
  }
  if (poItem.lineStatus === "cancelled") {
    res.status(409).json({ error: "PO line is cancelled" });
    return;
  }
  const [rfqItem] = await db
    .select({ id: rfqItemsTable.id })
    .from(rfqItemsTable)
    .where(eq(rfqItemsTable.id, rfqItemId));
  if (!rfqItem) {
    res.status(404).json({ error: "RFQ item not found" });
    return;
  }
  await createAllocation(db, {
    rfqItemId,
    poItemId,
    qty: poItem.qty != null ? Number(poItem.qty) : 0,
    matchBasis: "manual",
    confidence: "confirmed",
  });
  res.status(201).json({ poItemId, rfqItemId, status: "linked" });
});

/** Document chain of one supplier PO: its RFQ, customer RFQ, customer POs and offers. */
router.get("/po/:id/chain", async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const [po] = await db
    .select({
      id: purchaseOrdersTable.id,
      internalPoNo: purchaseOrdersTable.internalPoNo,
      status: purchaseOrdersTable.status,
      rfqId: purchaseOrdersTable.rfqId,
    })
    .from(purchaseOrdersTable)
    .where(eq(purchaseOrdersTable.id, id));
  if (!po) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const items = await db
    .select({
      customerPoItemId: purchaseOrderItemsTable.customerPoItemId,
      offerItemId: purchaseOrderItemsTable.offerItemId,
    })
    .from(purchaseOrderItemsTable)
    .where(eq(purchaseOrderItemsTable.poId, id));
  const [rfq] = po.rfqId
    ? await db
        .select({
          id: rfqTable.id,
          internalRfqNo: rfqTable.internalRfqNo,
          status: rfqTable.status,
          customerRfqId: rfqTable.customerRfqId,
        })
        .from(rfqTable)
        .where(eq(rfqTable.id, po.rfqId))
    : [undefined];
  const [customerRfq] = rfq?.customerRfqId
    ? await db
        .select({
          id: customerRfqsTable.id,
          customerRfqNo: customerRfqsTable.customerRfqNo,
          status: customerRfqsTable.status,
        })
        .from(customerRfqsTable)
        .where(eq(customerRfqsTable.id, rfq.customerRfqId))
    : [undefined];
  const customerPoItemIds = items
    .map((i) => i.customerPoItemId)
    .filter((x): x is number => x != null);
  const customerPoIds = customerPoItemIds.length
    ? [
        ...new Set(
          (
            await db
              .select({ customerPoId: customerPoItemsTable.customerPoId })
              .from(customerPoItemsTable)
              .where(inArray(customerPoItemsTable.id, customerPoItemIds))
          ).map((r) => r.customerPoId),
        ),
      ]
    : [];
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
  const offerItemIds = items.map((i) => i.offerItemId).filter((x): x is number => x != null);
  const offers = offerItemIds.length
    ? await db
        .select({
          id: offersTable.id,
          supplierId: offersTable.supplierId,
          supplierName: suppliersTable.name,
        })
        .from(offerItemsTable)
        .innerJoin(offersTable, eq(offerItemsTable.offerId, offersTable.id))
        .innerJoin(suppliersTable, eq(offersTable.supplierId, suppliersTable.id))
        .where(inArray(offerItemsTable.id, offerItemIds))
    : [];
  res.json({
    purchaseOrder: po,
    supplierRfq: rfq ? { id: rfq.id, internalRfqNo: rfq.internalRfqNo, status: rfq.status } : null,
    customerRfq: customerRfq ?? null,
    customerPos,
    offers: [...new Map(offers.map((o) => [o.id, o])).values()],
  });
});

export default router;
