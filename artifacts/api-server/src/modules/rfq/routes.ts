import { Router } from "express";
import { requireNumericIdParam } from "../../shared/route-params";
import { pickSendablePhone } from "../../shared/phone";
import {
  loadDescriptionTranslationsByPart,
  translationForPart,
} from "../../shared/item-description-translation";
import {
  db,
  rfqTable,
  rfqItemsTable,
  sentLogTable,
  sentLogItemsTable,
  suppliersTable,
  employeesTable,
  offersTable,
  offerItemsTable,
  offerAttachmentsTable,
  auditLogTable,
  customerRfqsTable,
  customerRfqItemsTable,
  itemMasterTable,
  itemCategoriesTable,
  supplierCategoriesTable,
  supplierCategoryLinksTable,
} from "@workspace/db";
import { eq, and, ilike, or, count, inArray, sql } from "drizzle-orm";
import { requireAuth } from "../../middlewares/auth";
import { generateToken } from "../../shared/token";
import { generateOffersPdf } from "./offers-pdf.js";
import { generateDispatchReportPdf } from "../reports/dispatch-pdf.js";
import { sendRfqEmail, sendSupplierGreetingEmail } from "../../shared/email";
import {
  recordOutboundMessage,
  sendRfqWhatsApp,
  sendSupplierGreetingWhatsApp,
} from "../communications/service";
import {
  GREETING_REASON_LABEL,
  GREETING_TIER_LABEL,
  greetingChannels,
  greetingReasonFor,
  greetingTier,
} from "../../shared/supplier-greeting";
import { loadSupplierGuide, supplierGuideUrl } from "../../shared/supplier-guide";
import { resolvePublicBaseUrl } from "../../shared/base-url";
import { lookupRfqFromSheet, listSheetRfqNumbers, listSheetTabs } from "../../shared/google-sheets";
import { ensureAssignmentsForRfqSafe } from "./assignment";
import { buildCategoryTwinIndex, twinPairsForItemCategories } from "../../shared/category-twins";
import { descendantIds } from "../../shared/category-tree";
import { buildCategoryPaths } from "../../shared/category-path";
import { guardFor } from "../../shared/permissions";
import {
  customerNoMatchSql,
  normalizeRfqNumber,
  pickExistingRfq,
  planReuseItems,
  reuseUpdate,
} from "../../shared/rfq-identity";

const router = Router();
// Every `:id` on this router is a row id: a non-numeric segment is a 404, not
// a NaN that reaches Postgres as a 500.
requireNumericIdParam(router, "Invalid RFQ id — expected a number");

/** Public path of the supplier pricing guide PDF (served from the portal's public/). */
const SUPPLIER_GUIDE_PATH = "/supplier-pricing-guide.pdf";
router.use("/rfq", guardFor("/rfq"));

// Generate internal RFQ number: CRQ-YYYY-XXXXXX
async function generateInternalRfqNo(): Promise<string> {
  const year = new Date().getFullYear();
  const [result] = await db.select({ cnt: count() }).from(rfqTable);
  const seq = String((result?.cnt ?? 0) + 1).padStart(6, "0");
  return `CRQ-${year}-${seq}`;
}

// Auto-transition SENT RFQs with expired expiresAt and no offers → FAILED
async function autoFailExpiredRfqs(): Promise<void> {
  const now = new Date();
  // Find all SENT RFQs where expiresAt has passed
  const expiredSent = await db
    .select({ id: rfqTable.id, internalRfqNo: rfqTable.internalRfqNo })
    .from(rfqTable)
    .where(
      sql`${rfqTable.status} = 'SENT' AND ${rfqTable.expiresAt} IS NOT NULL AND ${rfqTable.expiresAt} < ${now.toISOString()}::timestamptz`,
    );

  if (expiredSent.length === 0) return;

  const expiredIds = expiredSent.map((r) => r.id);

  // Find which have at least one offer (those stay as-is or become QUOTED)
  const withOffers = await db
    .select({ rfqId: offersTable.rfqId })
    .from(offersTable)
    .where(inArray(offersTable.rfqId, expiredIds))
    .groupBy(offersTable.rfqId);

  const withOffersSet = new Set(withOffers.map((r) => r.rfqId));
  const toFail = expiredSent.filter((r) => !withOffersSet.has(r.id));

  if (toFail.length === 0) return;

  const toFailIds = toFail.map((r) => r.id);
  await db.update(rfqTable).set({ status: "FAILED" }).where(inArray(rfqTable.id, toFailIds));

  // Audit each auto-transition
  for (const rfq of toFail) {
    await db
      .insert(auditLogTable)
      .values({
        action: "rfq.auto_failed",
        entityType: "rfq",
        entityId: rfq.id,
        description: `RFQ ${rfq.internalRfqNo} auto-marked FAILED: closing date passed with no offers received`,
      })
      .catch(() => {
        /* non-fatal */
      });
  }
}

router.get("/rfq", requireAuth, async (req, res): Promise<void> => {
  const {
    status,
    employeeId,
    search,
    view,
    closedFrom,
    closedTo,
    createdFrom,
    createdTo,
    employeeName,
  } = req.query as Record<string, string>;

  // Auto-fail SENT RFQs whose closing date has passed with no offers received
  await autoFailExpiredRfqs().catch(() => {
    /* non-fatal */
  });

  const rows = await db
    .select({
      rfq: rfqTable,
      employeeName: employeesTable.name,
    })
    .from(rfqTable)
    .leftJoin(employeesTable, eq(rfqTable.employeeId, employeesTable.id))
    .orderBy(sql`${rfqTable.createdAt} DESC`);

  // Archive = closed RFQs: won or lost (SUCCESS / FAILED), or a closing date that has
  // passed. The active list shows the complement, so a closed RFQ moves out of it.
  const nowMs = Date.now();
  const isArchived = (r: (typeof rows)[number]): boolean =>
    r.rfq.status === "SUCCESS" ||
    r.rfq.status === "FAILED" ||
    (r.rfq.expiresAt != null && new Date(r.rfq.expiresAt).getTime() < nowMs);

  let filtered = rows.filter((r) => (view === "archive" ? isArchived(r) : !isArchived(r)));
  if (status) filtered = filtered.filter((r) => r.rfq.status === status);
  // Closing-date range, inclusive, on YYYY-MM-DD (UTC day boundaries).
  if (closedFrom) {
    const from = new Date(`${closedFrom}T00:00:00Z`).getTime();
    if (!Number.isNaN(from))
      filtered = filtered.filter(
        (r) => r.rfq.expiresAt != null && new Date(r.rfq.expiresAt).getTime() >= from,
      );
  }
  if (closedTo) {
    const to = new Date(`${closedTo}T00:00:00Z`).getTime() + 24 * 60 * 60 * 1000;
    if (!Number.isNaN(to))
      filtered = filtered.filter(
        (r) => r.rfq.expiresAt != null && new Date(r.rfq.expiresAt).getTime() < to,
      );
  }
  // Request-date range (createdAt), same inclusive UTC-day rule as the closing date.
  if (createdFrom) {
    const from = new Date(`${createdFrom}T00:00:00Z`).getTime();
    if (!Number.isNaN(from)) filtered = filtered.filter((r) => r.rfq.createdAt.getTime() >= from);
  }
  if (createdTo) {
    const to = new Date(`${createdTo}T00:00:00Z`).getTime() + 24 * 60 * 60 * 1000;
    if (!Number.isNaN(to)) filtered = filtered.filter((r) => r.rfq.createdAt.getTime() < to);
  }
  if (employeeName) {
    const n = employeeName.toLowerCase();
    filtered = filtered.filter((r) => (r.employeeName ?? "").toLowerCase().includes(n));
  }
  if (employeeId) filtered = filtered.filter((r) => r.rfq.employeeId === parseInt(employeeId, 10));
  if (search) {
    const s = search.toLowerCase();
    filtered = filtered.filter(
      (r) =>
        r.rfq.internalRfqNo.toLowerCase().includes(s) ||
        r.rfq.customerRfqNo.toLowerCase().includes(s),
    );
  }

  const rfqIds = filtered.map((r) => r.rfq.id);
  const itemCounts =
    rfqIds.length > 0
      ? await db
          .select({ rfqId: rfqItemsTable.rfqId, cnt: count() })
          .from(rfqItemsTable)
          .where(inArray(rfqItemsTable.rfqId, rfqIds))
          .groupBy(rfqItemsTable.rfqId)
      : [];
  const sentCounts =
    rfqIds.length > 0
      ? await db
          .select({ rfqId: sentLogTable.rfqId, cnt: count() })
          .from(sentLogTable)
          .where(inArray(sentLogTable.rfqId, rfqIds))
          .groupBy(sentLogTable.rfqId)
      : [];
  const offerCounts =
    rfqIds.length > 0
      ? await db
          .select({ rfqId: offersTable.rfqId, cnt: count() })
          .from(offersTable)
          .where(inArray(offersTable.rfqId, rfqIds))
          .groupBy(offersTable.rfqId)
      : [];

  // Approved supplier prices per RFQ: distinct RFQ items that have an approved offer item.
  const approvedCounts =
    rfqIds.length > 0
      ? await db
          .select({
            rfqId: rfqItemsTable.rfqId,
            cnt: sql<number>`count(distinct ${rfqItemsTable.id})`,
          })
          .from(offerItemsTable)
          .innerJoin(rfqItemsTable, eq(offerItemsTable.rfqItemId, rfqItemsTable.id))
          .where(and(inArray(rfqItemsTable.rfqId, rfqIds), eq(offerItemsTable.isApproved, true)))
          .groupBy(rfqItemsTable.rfqId)
      : [];
  const approvedMap = Object.fromEntries(
    approvedCounts.map((r) => [r.rfqId, Number(r.cnt)]),
  ) as Record<number, number>;
  // An RFQ whose supplier price was approved moves to the bottom of the list; the
  // rest keep their newest-first order (the sort is stable).
  filtered.sort(
    (a, b) => Number((approvedMap[a.rfq.id] ?? 0) > 0) - Number((approvedMap[b.rfq.id] ?? 0) > 0),
  );

  const itemMap = Object.fromEntries(itemCounts.map((r) => [r.rfqId, r.cnt]));
  const sentMap = Object.fromEntries(sentCounts.map((r) => [r.rfqId, r.cnt]));
  const offerMap = Object.fromEntries(offerCounts.map((r) => [r.rfqId, r.cnt]));

  res.json(
    filtered.map((r) => ({
      id: r.rfq.id,
      internalRfqNo: r.rfq.internalRfqNo,
      customerRfqNo: r.rfq.customerRfqNo,
      customerRfqDate: r.rfq.customerRfqDate,
      requiredResponseDate: r.rfq.requiredResponseDate,
      status: r.rfq.status,
      employeeId: r.rfq.employeeId,
      employeeName: r.employeeName,
      notes: r.rfq.notes,
      expiresAt: r.rfq.expiresAt?.toISOString() ?? null,
      itemCount: itemMap[r.rfq.id] ?? 0,
      supplierCount: sentMap[r.rfq.id] ?? 0,
      offerCount: offerMap[r.rfq.id] ?? 0,
      approvedCount: approvedMap[r.rfq.id] ?? 0,
      createdAt: r.rfq.createdAt.toISOString(),
      updatedAt: r.rfq.updatedAt.toISOString(),
    })),
  );
});

router.post("/rfq", requireAuth, async (req, res): Promise<void> => {
  const { customerRfqNo, notes, items, expiresAt } = req.body as {
    customerRfqNo?: string;
    notes?: string;
    expiresAt?: string | null;
    items?: Array<{
      lineItem?: string;
      partNo?: string;
      description: string;
      uom?: string;
      qty?: string | number | null;
      referencePrice?: string | number | null;
      customerRfqItemId?: number | null;
    }>;
  };

  if (!customerRfqNo) {
    res.status(400).json({ error: "customerRfqNo required" });
    return;
  }

  const normalizedNo = normalizeRfqNumber(customerRfqNo);
  // Resolve the customer RFQ header so the link is a real key, not only text.
  const [matchedCustomerRfq] = await db
    .select({ id: customerRfqsTable.id })
    .from(customerRfqsTable)
    .where(eq(customerRfqsTable.customerRfqNo, customerRfqNo))
    .limit(1);

  // ── Reuse instead of duplicating ─────────────────────────────────────────
  // The same customer request is routinely sent again — to a missed supplier,
  // or with a longer closing date once the first lapsed. Creating a second
  // `rfq` row splits the offers across two rows, so the comparison, analysis
  // and KPIs each see a fragment (measured: 29 duplicated numbers, one of them
  // with 5 rows and 55 sends). Match on the NORMALIZED number so the cosmetic
  // variants in real data (padding, letter case) are recognised as one request.
  const sameNumber = await db
    .select({
      id: rfqTable.id,
      internalRfqNo: rfqTable.internalRfqNo,
      customerRfqNo: rfqTable.customerRfqNo,
      status: rfqTable.status,
      expiresAt: rfqTable.expiresAt,
      createdAt: rfqTable.createdAt,
    })
    .from(rfqTable)
    .where(customerNoMatchSql(rfqTable.customerRfqNo, normalizedNo));

  // Count items per candidate in ONE query so the ranking can prefer the row
  // that actually carries the request.
  let existingRfq: (typeof sameNumber)[number] | null = null;
  if (sameNumber.length > 0) {
    const counts = await db
      .select({ rfqId: rfqItemsTable.rfqId, n: count() })
      .from(rfqItemsTable)
      .where(
        inArray(
          rfqItemsTable.rfqId,
          sameNumber.map((r) => r.id),
        ),
      )
      .groupBy(rfqItemsTable.rfqId);
    const countMap = new Map(counts.map((c) => [c.rfqId, Number(c.n)]));
    // Offers are the WORK. Reusing the row that already holds them is the whole
    // point — picking a newer sibling with fewer offers would split the
    // comparison further, which is the defect being repaired.
    const offerCounts = await db
      .select({ rfqId: offersTable.rfqId, n: count() })
      .from(offersTable)
      .where(
        inArray(
          offersTable.rfqId,
          sameNumber.map((r) => r.id),
        ),
      )
      .groupBy(offersTable.rfqId);
    const offerMap = new Map(offerCounts.map((c) => [c.rfqId, Number(c.n)]));
    existingRfq = pickExistingRfq(
      sameNumber.map((r) => ({
        ...r,
        itemCount: countMap.get(r.id) ?? 0,
        offerCount: offerMap.get(r.id) ?? 0,
      })),
    );
  }

  if (existingRfq) {
    const validItems = (items ?? []).filter((it) => it.description?.trim());
    const storedItems = await db
      .select()
      .from(rfqItemsTable)
      .where(eq(rfqItemsTable.rfqId, existingRfq.id));
    // Only the lines the row does not already carry are inserted — a re-send of
    // the same items must not double every quantity in the analysis.
    const { toInsert, addedCount, existingCount } = planReuseItems(storedItems, validItems);

    if (toInsert.length > 0) {
      const noteByCustomerLine = await customerLineNotes(
        toInsert.map((it) => it.customerRfqItemId),
      );
      await db.insert(rfqItemsTable).values(
        toInsert.map((it) => ({
          rfqId: existingRfq.id,
          lineItem: it.lineItem || null,
          partNo: it.partNo || null,
          description: it.description.trim(),
          uom: it.uom || null,
          qty: it.qty != null && it.qty !== "" ? String(it.qty) : null,
          referencePrice:
            it.referencePrice != null && it.referencePrice !== ""
              ? String(it.referencePrice)
              : null,
          customerRfqItemId: it.customerRfqItemId || null,
          notes: it.customerRfqItemId
            ? (noteByCustomerLine.get(it.customerRfqItemId) ?? null)
            : null,
        })),
      );
      await ensureAssignmentsForRfqSafe(existingRfq.id);
    }

    // Extend the closing window when the caller asks for a LATER one, and
    // revive a terminal RFQ so it can take offers again. An earlier date is
    // never applied — that would cut a live request nobody asked to cut.
    const patch = reuseUpdate(existingRfq, {
      expiresAt: expiresAt ? new Date(expiresAt) : null,
    });
    if (Object.keys(patch).length > 0) {
      await db.update(rfqTable).set(patch).where(eq(rfqTable.id, existingRfq.id));
    }

    await db.insert(auditLogTable).values({
      action: "rfq.reused",
      entityType: "rfq",
      entityId: existingRfq.id,
      employeeId: req.session.employeeId,
      description: `Reused RFQ ${existingRfq.internalRfqNo} for customer RFQ ${customerRfqNo} (added ${addedCount} item(s), ${existingCount} already present)`,
      ipAddress: req.ip,
      userAgent: req.get("user-agent"),
    });

    const [fresh] = await db.select().from(rfqTable).where(eq(rfqTable.id, existingRfq.id));
    req.log.info(
      { rfqId: existingRfq.id, customerRfqNo, added: addedCount, reused: true },
      "RFQ create: REUSED existing RFQ for the same customer request",
    );
    res.status(200).json({
      id: fresh.id,
      internalRfqNo: fresh.internalRfqNo,
      customerRfqNo: fresh.customerRfqNo,
      customerRfqDate: fresh.customerRfqDate,
      requiredResponseDate: fresh.requiredResponseDate,
      status: fresh.status,
      employeeId: fresh.employeeId,
      employeeName: null,
      notes: fresh.notes,
      expiresAt: fresh.expiresAt?.toISOString() ?? null,
      itemCount: existingCount + addedCount,
      supplierCount: 0,
      offerCount: 0,
      createdAt: fresh.createdAt.toISOString(),
      updatedAt: fresh.updatedAt.toISOString(),
      // Lets the portal say «أُضيف إلى الطلب القائم» instead of «تم الإنشاء».
      reused: true,
      addedItemCount: addedCount,
    });
    return;
  }

  const internalRfqNo = await generateInternalRfqNo();
  const [rfq] = await db
    .insert(rfqTable)
    .values({
      internalRfqNo,
      customerRfqNo,
      customerRfqId: matchedCustomerRfq?.id ?? null,
      status: "DRAFT",
      employeeId: req.session.employeeId,
      notes,
      expiresAt: expiresAt ? new Date(expiresAt) : undefined,
    })
    .returning();

  let itemCount = 0;
  if (items && items.length > 0) {
    const validItems = items.filter((it) => it.description?.trim());
    if (validItems.length > 0) {
      const noteByCustomerLine = await customerLineNotes(
        validItems.map((it) => it.customerRfqItemId),
      );
      await db.insert(rfqItemsTable).values(
        validItems.map((it) => ({
          rfqId: rfq.id,
          lineItem: it.lineItem || null,
          partNo: it.partNo || null,
          description: it.description.trim(),
          uom: it.uom || null,
          qty: it.qty != null && it.qty !== "" ? String(it.qty) : null,
          referencePrice:
            it.referencePrice != null && it.referencePrice !== ""
              ? String(it.referencePrice)
              : null,
          customerRfqItemId: it.customerRfqItemId || null,
          notes: it.customerRfqItemId
            ? (noteByCustomerLine.get(it.customerRfqItemId) ?? null)
            : null,
        })),
      );
      itemCount = validItems.length;
    }
  }

  // Classify + assign each item to the responsible employee (best-effort: a
  // classification failure must never fail the RFQ creation itself).
  await ensureAssignmentsForRfqSafe(rfq.id);

  await db.insert(auditLogTable).values({
    action: "rfq.created",
    entityType: "rfq",
    entityId: rfq.id,
    employeeId: req.session.employeeId,
    description: `Created RFQ ${internalRfqNo} for customer RFQ ${customerRfqNo} with ${itemCount} item(s)`,
    ipAddress: req.ip,
    userAgent: req.get("user-agent"),
  });

  res.status(201).json({
    id: rfq.id,
    internalRfqNo: rfq.internalRfqNo,
    customerRfqNo: rfq.customerRfqNo,
    customerRfqDate: rfq.customerRfqDate,
    requiredResponseDate: rfq.requiredResponseDate,
    status: rfq.status,
    employeeId: rfq.employeeId,
    employeeName: null,
    notes: rfq.notes,
    expiresAt: rfq.expiresAt?.toISOString() ?? null,
    itemCount,
    supplierCount: 0,
    offerCount: 0,
    createdAt: rfq.createdAt.toISOString(),
    updatedAt: rfq.updatedAt.toISOString(),
  });
});

/**
 * GET /api/rfq/existing/:customerRfqNo — is there already an RFQ for this
 * customer request? The portal asks this BEFORE creating, so the operator is
 * told «الطلب موجود» and sent to the row that already holds the work instead
 * of silently creating a second one.
 */
router.get("/rfq/existing/:customerRfqNo", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.customerRfqNo)
    ? req.params.customerRfqNo[0]
    : req.params.customerRfqNo;
  const customerRfqNo = decodeURIComponent(raw);
  const normalizedNo = normalizeRfqNumber(customerRfqNo);
  if (!normalizedNo) {
    res.status(400).json({ error: "customerRfqNo required" });
    return;
  }

  const rows = await db
    .select({
      id: rfqTable.id,
      internalRfqNo: rfqTable.internalRfqNo,
      customerRfqNo: rfqTable.customerRfqNo,
      status: rfqTable.status,
      expiresAt: rfqTable.expiresAt,
      createdAt: rfqTable.createdAt,
    })
    .from(rfqTable)
    .where(customerNoMatchSql(rfqTable.customerRfqNo, normalizedNo));

  if (rows.length === 0) {
    res.json({ exists: false, rfq: null, duplicates: 0 });
    return;
  }

  const counts = await db
    .select({ rfqId: rfqItemsTable.rfqId, n: count() })
    .from(rfqItemsTable)
    .where(
      inArray(
        rfqItemsTable.rfqId,
        rows.map((r) => r.id),
      ),
    )
    .groupBy(rfqItemsTable.rfqId);
  const countMap = new Map(counts.map((c) => [c.rfqId, Number(c.n)]));
  const offerCounts = await db
    .select({ rfqId: offersTable.rfqId, n: count() })
    .from(offersTable)
    .where(
      inArray(
        offersTable.rfqId,
        rows.map((r) => r.id),
      ),
    )
    .groupBy(offersTable.rfqId);
  const offerMap = new Map(offerCounts.map((c) => [c.rfqId, Number(c.n)]));
  const ranked = rows.map((r) => ({
    ...r,
    itemCount: countMap.get(r.id) ?? 0,
    offerCount: offerMap.get(r.id) ?? 0,
  }));
  const best = pickExistingRfq(ranked);

  res.json({
    exists: true,
    // `duplicates` lets the portal warn about the historical split explicitly.
    duplicates: rows.length,
    rfq: best
      ? {
          id: best.id,
          internalRfqNo: best.internalRfqNo,
          customerRfqNo: best.customerRfqNo,
          status: best.status,
          expiresAt: best.expiresAt?.toISOString() ?? null,
          itemCount: best.itemCount ?? 0,
          createdAt: best.createdAt?.toISOString() ?? null,
        }
      : null,
  });
});

router.get("/rfq/lookup/:customerRfqNo", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.customerRfqNo)
    ? req.params.customerRfqNo[0]
    : req.params.customerRfqNo;
  const customerRfqNo = decodeURIComponent(raw);
  const { sheet } = req.query as Record<string, string>;

  // 0. Customer RFQ (DB) — the new source of truth (replaces the sheet).
  //    Returns items with their customer_rfq_item_id so the supplier RFQ can
  //    be linked back exactly for margin checks.
  const [customerRfq] = await db
    .select()
    .from(customerRfqsTable)
    .where(eq(customerRfqsTable.customerRfqNo, customerRfqNo));
  if (customerRfq) {
    const cItems = await db
      .select()
      .from(customerRfqItemsTable)
      .where(eq(customerRfqItemsTable.customerRfqId, customerRfq.id));
    if (cItems.length > 0) {
      // The Arabic second line, resolved through each line's item master row.
      // Best-effort: a failed lookup leaves the item exactly as it renders today.
      const criTranslationById = new Map<number, string>();
      const masterIds = [
        ...new Set(cItems.map((i) => i.itemMasterId).filter((v): v is number => v != null)),
      ];
      if (masterIds.length) {
        try {
          const trRows = await db
            .select({ id: itemMasterTable.id, t: itemMasterTable.descriptionTranslation })
            .from(itemMasterTable)
            .where(inArray(itemMasterTable.id, masterIds));
          for (const row of trRows) {
            const t = (row.t ?? "").trim();
            if (t) criTranslationById.set(Number(row.id), t);
          }
        } catch (err) {
          console.error("rfq lookup translation failed", err);
        }
      }
      res.json(
        cItems.map((i) => ({
          customerRfqItemId: i.id,
          lineItem: i.lineItem,
          partNo: i.partNo,
          description: i.description || i.lineItem || i.partNo || "",
          descriptionTranslation: criTranslationById.get(Number(i.itemMasterId)) ?? null,
          uom: i.uom,
          qty: i.qty ? parseFloat(i.qty) : null,
          referencePrice: null,
          rfqNo: customerRfqNo,
          rfqDate: customerRfq.entryDate || "",
          requiredResponseDate: customerRfq.expiryDate || "",
        })),
      );
      return;
    }
  }

  // 1. Check DB first (already imported supplier RFQ — legacy re-import path)
  const existingRfq = await db
    .select()
    .from(rfqTable)
    .where(eq(rfqTable.customerRfqNo, customerRfqNo));
  if (existingRfq.length > 0) {
    const items = await db
      .select()
      .from(rfqItemsTable)
      .where(eq(rfqItemsTable.rfqId, existingRfq[0].id));
    if (items.length > 0) {
      res.json(
        items.map((i) => ({
          customerRfqItemId: i.customerRfqItemId,
          itemId: i.itemId,
          lineItem: i.lineItem,
          partNo: i.partNo,
          description: i.description,
          uom: i.uom,
          qty: i.qty ? parseFloat(i.qty) : null,
          referencePrice: i.referencePrice ? parseFloat(i.referencePrice) : null,
          rfqNo: customerRfqNo,
          rfqDate: existingRfq[0].customerRfqDate || "",
          requiredResponseDate: existingRfq[0].requiredResponseDate || "",
        })),
      );
      return;
    }
  }

  // 2. Lookup from Google Sheets (fallback for legacy entries)
  try {
    const sheetItems = await lookupRfqFromSheet(customerRfqNo, sheet || "DATA");
    res.json(sheetItems);
  } catch (err) {
    req.log.error({ err, customerRfqNo }, "Google Sheets lookup failed");
    res
      .status(500)
      .json({ error: "Failed to fetch from Google Sheets", details: (err as Error).message });
  }
});

// GET /api/rfq/sheets/tabs — list all tab names in the spreadsheet
router.get("/rfq/sheets/tabs", requireAuth, async (req, res): Promise<void> => {
  try {
    const tabs = await listSheetTabs();
    res.json({ tabs });
  } catch (err) {
    req.log.error({ err }, "Failed to list sheet tabs");
    res
      .status(500)
      .json({ error: "Failed to connect to Google Sheets", details: (err as Error).message });
  }
});

// GET /api/rfq/sheets/rfq-numbers?sheet=Sheet1 — list unique RFQ numbers in the sheet
router.get("/rfq/sheets/rfq-numbers", requireAuth, async (req, res): Promise<void> => {
  const { sheet } = req.query as Record<string, string>;
  try {
    const numbers = await listSheetRfqNumbers(sheet || "DATA");
    res.json({ rfqNumbers: numbers });
  } catch (err) {
    req.log.error({ err }, "Failed to list RFQ numbers from sheet");
    res
      .status(500)
      .json({ error: "Failed to connect to Google Sheets", details: (err as Error).message });
  }
});

// GET /api/rfq/closing-soon — RFQs closing today, tomorrow, or the day after.
// Sources checked (in priority order):
//   A) rfqTable.expiresAt          — set via new-RFQ form or send page
//   B) sentLogTable.closeDate       — set when sending to suppliers
//   C) rfqTable.requiredResponseDate — imported from customer sheet (fallback)
router.get("/rfq/closing-soon", requireAuth, async (req, res): Promise<void> => {
  try {
    const now = new Date();

    // Date strings in UTC (YYYY-MM-DD)
    const todayStr = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
      .toISOString()
      .split("T")[0]!;
    const tomorrowStr = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
    )
      .toISOString()
      .split("T")[0]!;
    const dayAfterStr = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 2),
    )
      .toISOString()
      .split("T")[0]!;

    const windowDates = new Set([todayStr, tomorrowStr, dayAfterStr]);
    const windowStart = new Date(todayStr + "T00:00:00Z");
    const windowEnd = new Date(dayAfterStr + "T23:59:59.999Z");

    /**
     * Parse a free-text date string into ISO "YYYY-MM-DD".
     * Handles: DD/MM/YYYY · DD-MM-YYYY · YYYY-MM-DD · M/D/YYYY · D MMM YYYY
     * Returns null when unparseable.
     */
    function parseDateStr(raw: string | null | undefined): string | null {
      if (!raw) return null;
      const s = raw.trim();
      if (!s) return null;

      // Already ISO: YYYY-MM-DD
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;

      // DD/MM/YYYY or DD-MM-YYYY (common Arabic/Egyptian format)
      const dmy = s.match(/^(\d{1,2})[/\-](\d{1,2})[/\-](\d{4})$/);
      if (dmy) {
        const [, d, m, y] = dmy;
        return `${y}-${m!.padStart(2, "0")}-${d!.padStart(2, "0")}`;
      }

      // "D MMM YYYY" or "D Month YYYY"
      const monthNames: Record<string, string> = {
        jan: "01",
        feb: "02",
        mar: "03",
        apr: "04",
        may: "05",
        jun: "06",
        jul: "07",
        aug: "08",
        sep: "09",
        oct: "10",
        nov: "11",
        dec: "12",
      };
      const verbal = s.match(/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/);
      if (verbal) {
        const mon = monthNames[verbal[2]!.toLowerCase().slice(0, 3)];
        if (mon) return `${verbal[3]}-${mon}-${verbal[1]!.padStart(2, "0")}`;
      }

      return null;
    }

    // ── Source A: rfqTable.expiresAt (precise timestamp) ──────────────────────
    // Guard: expires_at column may not exist in older prod DBs — degrade gracefully
    let rfqByExpiresAt: { rfq: typeof rfqTable.$inferSelect; employeeName: string | null }[] = [];
    try {
      rfqByExpiresAt = await db
        .select({ rfq: rfqTable, employeeName: employeesTable.name })
        .from(rfqTable)
        .leftJoin(employeesTable, eq(rfqTable.employeeId, employeesTable.id))
        .where(
          and(
            sql`${rfqTable.status} IN ('SENT', 'QUOTED')`,
            sql`${rfqTable.expiresAt} IS NOT NULL`,
            sql`${rfqTable.expiresAt} >= ${windowStart.toISOString()}::timestamptz`,
            sql`${rfqTable.expiresAt} <= ${windowEnd.toISOString()}::timestamptz`,
          ),
        );
    } catch (errA) {
      req.log.warn(
        { err: errA },
        "closing-soon: Source A (expiresAt) query failed — expires_at column may be missing in prod DB",
      );
    }

    // ── Source B: sentLogTable.closeDate (text YYYY-MM-DD) ────────────────────
    const matchingLogs = await db
      .selectDistinct({ rfqId: sentLogTable.rfqId, closeDate: sentLogTable.closeDate })
      .from(sentLogTable)
      .where(inArray(sentLogTable.closeDate, [todayStr, tomorrowStr, dayAfterStr]));

    const closeDateByRfq: Record<number, string> = {};
    for (const row of matchingLogs) {
      if (!row.closeDate) continue;
      const existing = closeDateByRfq[row.rfqId];
      if (!existing || row.closeDate < existing) {
        closeDateByRfq[row.rfqId] = row.closeDate;
      }
    }

    // ── Source C: rfqTable.requiredResponseDate (free-text from sheet) ─────────
    // Fetch all SENT/QUOTED RFQs without expiresAt and check requiredResponseDate
    let rfqsWithoutExpiresAt: { rfq: typeof rfqTable.$inferSelect; employeeName: string | null }[] =
      [];
    try {
      rfqsWithoutExpiresAt = await db
        .select({ rfq: rfqTable, employeeName: employeesTable.name })
        .from(rfqTable)
        .leftJoin(employeesTable, eq(rfqTable.employeeId, employeesTable.id))
        .where(
          and(sql`${rfqTable.status} IN ('SENT', 'QUOTED')`, sql`${rfqTable.expiresAt} IS NULL`),
        );
    } catch (errC) {
      // expires_at column missing — fall back: fetch all SENT/QUOTED without the IS NULL filter
      try {
        rfqsWithoutExpiresAt = await db
          .select({ rfq: rfqTable, employeeName: employeesTable.name })
          .from(rfqTable)
          .leftJoin(employeesTable, eq(rfqTable.employeeId, employeesTable.id))
          .where(sql`${rfqTable.status} IN ('SENT', 'QUOTED')`);
        req.log.warn(
          { err: errC },
          "closing-soon: Source C used fallback query (expiresAt IS NULL failed)",
        );
      } catch (errC2) {
        req.log.warn({ err: errC2 }, "closing-soon: Source C fallback also failed — skipping");
      }
    }
    const coveredByA = new Set(rfqByExpiresAt.map((r) => r.rfq.id));
    const rfqByRequiredDate: typeof rfqsWithoutExpiresAt = [];
    const requiredDateMap: Record<number, string> = {};

    for (const row of rfqsWithoutExpiresAt) {
      if (coveredByA.has(row.rfq.id)) continue;
      const parsed = parseDateStr(row.rfq.requiredResponseDate);
      if (parsed && windowDates.has(parsed)) {
        rfqByRequiredDate.push(row);
        requiredDateMap[row.rfq.id] = parsed;
      }
    }

    // ── Fetch RFQ rows for B-only ids (not covered by A or C) ─────────────────
    const coveredByAorC = new Set([...coveredByA, ...rfqByRequiredDate.map((r) => r.rfq.id)]);
    const sentLogOnlyIds = Object.keys(closeDateByRfq)
      .map(Number)
      .filter((id) => !coveredByAorC.has(id));

    const rfqBySentLog =
      sentLogOnlyIds.length > 0
        ? await db
            .select({ rfq: rfqTable, employeeName: employeesTable.name })
            .from(rfqTable)
            .leftJoin(employeesTable, eq(rfqTable.employeeId, employeesTable.id))
            .where(
              and(
                inArray(rfqTable.id, sentLogOnlyIds),
                sql`${rfqTable.status} IN ('SENT', 'QUOTED')`,
              ),
            )
        : [];

    const allRfqRows = [...rfqByExpiresAt, ...rfqBySentLog, ...rfqByRequiredDate];

    if (allRfqRows.length === 0) {
      res.json({ today: [], tomorrow: [], dayAfterTomorrow: [] });
      return;
    }

    // ── Counts ────────────────────────────────────────────────────────────────
    const activeIds = allRfqRows.map((r) => r.rfq.id);
    const [offerCounts, sentCounts] = await Promise.all([
      db
        .select({ rfqId: offersTable.rfqId, cnt: count() })
        .from(offersTable)
        .where(inArray(offersTable.rfqId, activeIds))
        .groupBy(offersTable.rfqId),
      db
        .select({ rfqId: sentLogTable.rfqId, cnt: count() })
        .from(sentLogTable)
        .where(inArray(sentLogTable.rfqId, activeIds))
        .groupBy(sentLogTable.rfqId),
    ]);

    const offerMap = Object.fromEntries(offerCounts.map((r) => [r.rfqId, r.cnt]));
    const sentMap = Object.fromEntries(sentCounts.map((r) => [r.rfqId, r.cnt]));

    // ── Shape results ─────────────────────────────────────────────────────────
    const shaped = allRfqRows.map((r) => {
      let expiresAtStr: string;
      if (r.rfq.expiresAt) {
        expiresAtStr = r.rfq.expiresAt.toISOString();
      } else if (closeDateByRfq[r.rfq.id]) {
        expiresAtStr = new Date(closeDateByRfq[r.rfq.id]! + "T00:00:00Z").toISOString();
      } else if (requiredDateMap[r.rfq.id]) {
        expiresAtStr = new Date(requiredDateMap[r.rfq.id]! + "T23:59:59Z").toISOString();
      } else {
        expiresAtStr = new Date(todayStr + "T23:59:59Z").toISOString();
      }
      return {
        id: r.rfq.id,
        internalRfqNo: r.rfq.internalRfqNo,
        customerRfqNo: r.rfq.customerRfqNo,
        status: r.rfq.status,
        expiresAt: expiresAtStr,
        employeeName: r.employeeName ?? null,
        supplierCount: sentMap[r.rfq.id] ?? 0,
        offerCount: offerMap[r.rfq.id] ?? 0,
      };
    });

    const todayCutoff = new Date(todayStr + "T23:59:59Z");
    const tomorrowCutoff = new Date(tomorrowStr + "T23:59:59Z");

    const today = shaped.filter((r) => new Date(r.expiresAt) <= todayCutoff);
    const tomorrow = shaped.filter(
      (r) => new Date(r.expiresAt) > todayCutoff && new Date(r.expiresAt) <= tomorrowCutoff,
    );
    const dayAfterTomorrow = shaped.filter((r) => new Date(r.expiresAt) > tomorrowCutoff);

    res.json({ today, tomorrow, dayAfterTomorrow });
  } catch (err) {
    req.log.error({ err }, "closing-soon: unhandled error — returning empty");
    res.json({ today: [], tomorrow: [], dayAfterTomorrow: [] });
  }
});

router.get("/rfq/:id", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  // A bad id is the caller's mistake, not a server fault: without this guard
  // the NaN went straight into "where rfq.id = $1" and Postgres rejected it,
  // so any client sending a non-numeric id got a 500.
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "Invalid RFQ id — expected a number" });
    return;
  }

  const [row] = await db
    .select({ rfq: rfqTable, employeeName: employeesTable.name })
    .from(rfqTable)
    .leftJoin(employeesTable, eq(rfqTable.employeeId, employeesTable.id))
    .where(eq(rfqTable.id, id));

  if (!row) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  const [itemCount] = await db
    .select({ cnt: count() })
    .from(rfqItemsTable)
    .where(eq(rfqItemsTable.rfqId, id));
  const [sentCount] = await db
    .select({ cnt: count() })
    .from(sentLogTable)
    .where(eq(sentLogTable.rfqId, id));
  const [offerCount] = await db
    .select({ cnt: count() })
    .from(offersTable)
    .where(eq(offersTable.rfqId, id));

  res.json({
    id: row.rfq.id,
    internalRfqNo: row.rfq.internalRfqNo,
    customerRfqNo: row.rfq.customerRfqNo,
    customerRfqDate: row.rfq.customerRfqDate,
    requiredResponseDate: row.rfq.requiredResponseDate,
    status: row.rfq.status,
    employeeId: row.rfq.employeeId,
    employeeName: row.employeeName,
    notes: row.rfq.notes,
    expiresAt: row.rfq.expiresAt?.toISOString() ?? null,
    itemCount: itemCount?.cnt ?? 0,
    supplierCount: sentCount?.cnt ?? 0,
    offerCount: offerCount?.cnt ?? 0,
    createdAt: row.rfq.createdAt.toISOString(),
    updatedAt: row.rfq.updatedAt.toISOString(),
  });
});

router.patch("/rfq/:id", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);

  // Only draft RFQs can be cancelled
  if (req.body.status === "FAILED" || req.body.status === "cancelled") {
    const [existing] = await db.select().from(rfqTable).where(eq(rfqTable.id, id));
    if (!existing) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    if (existing.status === "SUCCESS" || existing.status === "completed") {
      res.status(400).json({ error: "لا يمكن تغيير حالة الطلب في هذه المرحلة" });
      return;
    }
  }

  const updates: Record<string, unknown> = {};
  if (req.body.status) updates.status = req.body.status;
  if (req.body.notes !== undefined) updates.notes = req.body.notes;

  const [rfq] = await db.update(rfqTable).set(updates).where(eq(rfqTable.id, id)).returning();
  if (!rfq) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  if (req.body.status === "FAILED" || req.body.status === "cancelled") {
    await db.insert(auditLogTable).values({
      action: "rfq.failed",
      entityType: "rfq",
      entityId: id,
      employeeId: req.session.employeeId,
      description: `Marked RFQ ${rfq.internalRfqNo} as FAILED`,
      ipAddress: req.ip,
      userAgent: req.get("user-agent"),
    });
  }

  res.json({
    id: rfq.id,
    internalRfqNo: rfq.internalRfqNo,
    customerRfqNo: rfq.customerRfqNo,
    customerRfqDate: rfq.customerRfqDate,
    requiredResponseDate: rfq.requiredResponseDate,
    status: rfq.status,
    employeeId: rfq.employeeId,
    employeeName: null,
    notes: rfq.notes,
    expiresAt: rfq.expiresAt?.toISOString() ?? null,
    itemCount: 0,
    supplierCount: 0,
    offerCount: 0,
    createdAt: rfq.createdAt.toISOString(),
    updatedAt: rfq.updatedAt.toISOString(),
  });
});

router.get("/rfq/:id/items", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  const items = await db
    .select()
    .from(rfqItemsTable)
    .where(eq(rfqItemsTable.rfqId, id))
    .orderBy(rfqItemsTable.id);
  // The Arabic second line for the supplier-side item list. Resolved by part
  // number identity against the item master — never by matching descriptions.
  const normalizePart = (v: string | null | undefined) =>
    (v ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const wantedParts = [
    ...new Set(items.map((i) => normalizePart(i.partNo)).filter((v) => v.length >= 3)),
  ];
  const translationByPart = new Map<string, string>();
  if (wantedParts.length) {
    try {
      const trRows = await db
        .select({ partNo: itemMasterTable.partNo, t: itemMasterTable.descriptionTranslation })
        .from(itemMasterTable)
        .where(
          and(eq(itemMasterTable.status, "active"), inArray(itemMasterTable.partNo, wantedParts)),
        );
      for (const row of trRows) {
        const t = (row.t ?? "").trim();
        if (t && row.partNo) translationByPart.set(row.partNo, t);
      }
    } catch (err) {
      console.error("rfq item translation lookup failed", err);
    }
  }
  res.json(
    items.map((i) => ({
      id: i.id,
      rfqId: i.rfqId,
      itemId: i.itemId,
      lineItem: i.lineItem,
      partNo: i.partNo,
      description: i.description,
      notes: i.notes,
      descriptionTranslation: translationByPart.get(normalizePart(i.partNo)) ?? null,
      uom: i.uom,
      qty: i.qty ? parseFloat(i.qty) : null,
      referencePrice: i.referencePrice ? parseFloat(i.referencePrice) : null,
    })),
  );
});

/**
 * GET /rfq/:id/supplier-suggestions — «التصنيف يفتح الموردين الصح»
 *
 * The send screen knows the classification of every line, so the operator
 * should not have to hunt the trade tree for the matching branch. This answers
 * with the supplier branches that carry the SAME NAME as the item's category,
 * and the suppliers filed on them (whole subtree, so a branch answers for its
 * children too).
 *
 * Two honesty rules:
 *   • The correspondence is the EXACT-NAME twin of the two trees, nothing else
 *     (`shared/category-twins.ts`). A category with no twin, or a name two item
 *     nodes share, comes back as `unmatchedItemCategories` — the screen then
 *     behaves exactly as it does today instead of guessing a branch.
 *   • The item's category is read from the supplier-RFQ copy first and from the
 *     ORIGINATING customer line second, because a reviewer's correction lands on
 *     the customer line while the supplier copy keeps the old value.
 */
router.get("/rfq/:id/supplier-suggestions", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  if (!Number.isFinite(id)) {
    res.status(400).json({ error: "معرّف طلب التسعير غير صالح" });
    return;
  }

  const items = await db
    .select({
      id: rfqItemsTable.id,
      categoryId: rfqItemsTable.categoryId,
      customerRfqItemId: rfqItemsTable.customerRfqItemId,
    })
    .from(rfqItemsTable)
    .where(eq(rfqItemsTable.rfqId, id));

  const needsFallback = items.filter((i) => i.categoryId == null && i.customerRfqItemId != null);
  const fallback = new Map<number, number>();
  if (needsFallback.length) {
    const rows = await db
      .select({
        id: customerRfqItemsTable.id,
        categoryId: customerRfqItemsTable.categoryId,
      })
      .from(customerRfqItemsTable)
      .where(
        inArray(
          customerRfqItemsTable.id,
          needsFallback.map((i) => i.customerRfqItemId as number),
        ),
      );
    for (const row of rows) if (row.categoryId != null) fallback.set(row.id, row.categoryId);
  }

  // category id → how many lines carry it, and how many of those only know it
  // through the customer copy (shown as evidence, never hidden).
  const perCategory = new Map<number, { lines: number; fromCustomerCopy: number }>();
  for (const item of items) {
    const own = item.categoryId ?? null;
    const fromCustomer =
      item.customerRfqItemId != null ? (fallback.get(item.customerRfqItemId) ?? null) : null;
    const categoryId = own ?? fromCustomer;
    if (categoryId == null) continue;
    const entry = perCategory.get(categoryId) ?? { lines: 0, fromCustomerCopy: 0 };
    entry.lines += 1;
    if (own == null) entry.fromCustomerCopy += 1;
    perCategory.set(categoryId, entry);
  }
  const itemCategoryIds = [...perCategory.keys()];

  const empty = {
    rfqId: id,
    itemCategories: [] as unknown[],
    matches: [] as unknown[],
    unmatchedItemCategories: [] as unknown[],
    supplierIds: [] as number[],
    supplierCategoryIds: [] as number[],
  };
  if (itemCategoryIds.length === 0) {
    res.json(empty);
    return;
  }

  const [itemNodes, supplierNodes] = await Promise.all([
    db
      .select({
        id: itemCategoriesTable.id,
        name: itemCategoriesTable.name,
        kind: itemCategoriesTable.kind,
        parentId: itemCategoriesTable.parentId,
      })
      .from(itemCategoriesTable)
      .where(eq(itemCategoriesTable.isActive, true)),
    db
      .select({
        id: supplierCategoriesTable.id,
        name: supplierCategoriesTable.name,
        parentId: supplierCategoriesTable.parentId,
      })
      .from(supplierCategoriesTable)
      .where(eq(supplierCategoriesTable.isActive, true)),
  ]);

  const itemPaths = buildCategoryPaths(itemNodes);
  const supplierPaths = buildCategoryPaths(
    supplierNodes.map((n) => ({
      id: n.id,
      name: n.name,
      kind: null,
      parentId: n.parentId ?? null,
    })),
  );
  const index = buildCategoryTwinIndex(itemNodes, supplierNodes);
  const { pairs, unmatchedItemCategoryIds } = twinPairsForItemCategories(index, itemCategoryIds);

  // The suppliers of each matched branch, over its WHOLE subtree — the same
  // rule the picker uses when a branch is ticked.
  const subtreeByBranch = new Map<number, number[]>();
  const allSubtreeIds = new Set<number>();
  for (const pair of pairs) {
    const ids = [...descendantIds(supplierNodes, pair.supplierCategoryId)];
    subtreeByBranch.set(pair.supplierCategoryId, ids);
    for (const catId of ids) allSubtreeIds.add(catId);
  }
  const suppliersByCategory = new Map<number, number[]>();
  if (allSubtreeIds.size > 0) {
    const rows = await db
      .select({
        supplierId: supplierCategoryLinksTable.supplierId,
        categoryId: supplierCategoryLinksTable.categoryId,
      })
      .from(supplierCategoryLinksTable)
      .where(inArray(supplierCategoryLinksTable.categoryId, [...allSubtreeIds]));
    for (const row of rows) {
      const list = suppliersByCategory.get(row.categoryId);
      if (list) list.push(row.supplierId);
      else suppliersByCategory.set(row.categoryId, [row.supplierId]);
    }
  }

  // An INACTIVE supplier is never suggested: the picker hides him, so a ticked
  // id the operator cannot see would ride along into the send.
  const inactive = new Set<number>();
  if (allSubtreeIds.size > 0) {
    const rows = await db
      .select({ id: suppliersTable.id, isActive: suppliersTable.isActive })
      .from(suppliersTable)
      .where(inArray(suppliersTable.id, [...new Set([...suppliersByCategory.values()].flat())]));
    for (const row of rows) if (row.isActive === false) inactive.add(row.id);
  }

  const supplierIds = new Set<number>();
  const matches = pairs.map((pair) => {
    const ids = new Set<number>();
    for (const catId of subtreeByBranch.get(pair.supplierCategoryId) ?? []) {
      for (const supplierId of suppliersByCategory.get(catId) ?? []) {
        if (!inactive.has(supplierId)) ids.add(supplierId);
      }
    }
    for (const supplierId of ids) supplierIds.add(supplierId);
    const stats = perCategory.get(pair.itemCategoryId);
    return {
      itemCategoryId: pair.itemCategoryId,
      itemCategoryName: itemNodes.find((n) => n.id === pair.itemCategoryId)?.name ?? pair.name,
      itemCategoryPath: itemPaths.get(pair.itemCategoryId) ?? pair.name,
      itemLines: stats?.lines ?? 0,
      supplierCategoryId: pair.supplierCategoryId,
      supplierCategoryName: pair.name,
      supplierCategoryPath: supplierPaths.get(pair.supplierCategoryId) ?? pair.name,
      supplierCount: ids.size,
      supplierIds: [...ids],
    };
  });

  res.json({
    rfqId: id,
    itemCategories: itemCategoryIds.map((categoryId) => ({
      id: categoryId,
      name: itemNodes.find((n) => n.id === categoryId)?.name ?? "",
      path: itemPaths.get(categoryId) ?? "",
      lines: perCategory.get(categoryId)?.lines ?? 0,
      fromCustomerCopy: perCategory.get(categoryId)?.fromCustomerCopy ?? 0,
    })),
    matches,
    unmatchedItemCategories: unmatchedItemCategoryIds.map((categoryId) => ({
      id: categoryId,
      name: itemNodes.find((n) => n.id === categoryId)?.name ?? "",
      path: itemPaths.get(categoryId) ?? "",
      lines: perCategory.get(categoryId)?.lines ?? 0,
    })),
    supplierIds: [...supplierIds],
    supplierCategoryIds: matches
      .filter((m) => m.supplierCount > 0)
      .map((m) => m.supplierCategoryId),
  });
});

/**
 * Notes written against the CUSTOMER RFQ lines, keyed by customer_rfq_items.id.
 * A supplier RFQ line created from a customer line inherits its note, so the
 * buyer's remark follows the line from the request to the printed RFQ.
 */
async function customerLineNotes(
  ids: Array<number | null | undefined>,
): Promise<Map<number, string>> {
  const wanted = [...new Set(ids.filter((v): v is number => typeof v === "number" && v > 0))];
  const map = new Map<number, string>();
  if (wanted.length === 0) return map;
  try {
    const rows = await db
      .select({ id: customerRfqItemsTable.id, notes: customerRfqItemsTable.notes })
      .from(customerRfqItemsTable)
      .where(inArray(customerRfqItemsTable.id, wanted));
    for (const r of rows) if (r.notes) map.set(r.id, r.notes);
  } catch {
    // Best-effort: a note that cannot be read must never fail RFQ creation.
  }
  return map;
}

/**
 * PATCH /rfq/items/:id/notes — the note the buyer writes against ONE line.
 * Empty clears it. The note belongs to the line, never to the RFQ.
 */
router.patch("/rfq/items/:id/notes", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "Invalid RFQ item id — expected a number" });
    return;
  }
  const body = req.body as { notes?: unknown };
  const notes = typeof body.notes === "string" ? body.notes.trim() : "";
  const [updated] = await db
    .update(rfqItemsTable)
    .set({ notes: notes.length ? notes : null })
    .where(eq(rfqItemsTable.id, id))
    .returning({ id: rfqItemsTable.id, notes: rfqItemsTable.notes });
  if (!updated) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.json({ id: updated.id, notes: updated.notes });
});

router.post("/rfq/:id/send", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const rfqId = parseInt(raw, 10);
  const {
    supplierIds,
    closeDate,
    notes: sendNotes,
    force,
    itemIds,
    skipEmail,
  } = req.body as {
    supplierIds: number[];
    closeDate?: string;
    notes?: string;
    force?: boolean;
    itemIds?: number[];
    /** إرسال واتساب فقط — لا يُرسل بريد للمورد حتى لو عنده إيميل. */
    skipEmail?: boolean;
  };

  if (!supplierIds?.length) {
    res.status(400).json({ error: "supplierIds required" });
    return;
  }

  const [rfq] = await db.select().from(rfqTable).where(eq(rfqTable.id, rfqId));
  if (!rfq) {
    res.status(404).json({ error: "RFQ not found" });
    return;
  }

  const allItems = await db
    .select()
    .from(rfqItemsTable)
    .where(eq(rfqItemsTable.rfqId, rfqId))
    .orderBy(rfqItemsTable.id);

  // ── البنود اللي هتتبعت ──────────────────────────────────────────────────
  // The operator may tick only some lines. `itemIds` names them; leaving it out
  // means the whole RFQ, which is how every send worked before. The scope is
  // stored with the sent-log row (sent_log_items), so the supplier's link, the
  // email and the WhatsApp PDF all carry exactly these lines.
  const requestedItemIds = Array.isArray(itemIds)
    ? [...new Set(itemIds.filter((v) => Number.isInteger(v)))]
    : null;
  if (requestedItemIds) {
    const known = new Set(allItems.map((i) => i.id));
    const unknown = requestedItemIds.filter((id) => !known.has(id));
    if (unknown.length) {
      res.status(400).json({ error: `بنود مش من ضمن الطلب: ${unknown.join(", ")}` });
      return;
    }
    if (!requestedItemIds.length) {
      res.status(400).json({ error: "اختار بند واحد على الأقل" });
      return;
    }
  }
  const items = requestedItemIds
    ? allItems.filter((i) => requestedItemIds.includes(i.id))
    : allItems;
  // null = the whole RFQ, so no scope rows are written and the link shows every
  // line; a list = this send covers exactly those lines.
  const scopedItemIds = requestedItemIds ? items.map((i) => i.id) : null;

  const suppliers = await db
    .select()
    .from(suppliersTable)
    .where(inArray(suppliersTable.id, supplierIds));
  const [employee] = req.session.employeeId
    ? await db.select().from(employeesTable).where(eq(employeesTable.id, req.session.employeeId!))
    : [];

  const results: Array<{
    supplierId: number;
    supplierName: string;
    status: string;
    reason: string | null;
    email?: { status: string; error: string | null };
    whatsapp?: { status: string; error: string | null };
    greeting?: {
      sent: boolean;
      tier: string | null;
      reason: string | null;
      whatsapp: string;
      email: string;
      error: string | null;
    } | null;
  }> = [];
  let sent = 0;
  let failed = 0;
  let skipped = 0;

  const baseUrl = resolvePublicBaseUrl(req);

  req.log.info(
    {
      rfqId,
      rfqNo: rfq.internalRfqNo,
      supplierCount: suppliers.length,
      lineCount: items.length,
      scopedLines: scopedItemIds?.length ?? null,
      force: !!force,
      baseUrl,
    },
    "RFQ send: starting",
  );

  for (const supplier of suppliers) {
    // Duplicate check — bypassed when force=true (explicit resend)
    const [existing] = await db
      .select()
      .from(sentLogTable)
      .where(and(eq(sentLogTable.rfqId, rfqId), eq(sentLogTable.supplierId, supplier.id)));

    if (existing && !force) {
      skipped++;
      req.log.warn(
        { rfqId, supplierId: supplier.id, supplierName: supplier.name },
        "RFQ send: SKIPPED — already sent (pass force=true to resend)",
      );
      results.push({
        supplierId: supplier.id,
        supplierName: supplier.name,
        status: "skipped",
        reason: "Already sent",
      });
      continue;
    }

    let token: string;

    if (existing && force) {
      // Guard: if the supplier already submitted an offer referencing this sent-log row,
      // deleting it would violate the FK (offers.sent_log_id → sent_log.id). Skip instead.
      const [linkedOffer] = await db
        .select({ id: offersTable.id })
        .from(offersTable)
        .where(eq(offersTable.sentLogId, existing.id));

      if (linkedOffer) {
        skipped++;
        req.log.warn(
          { rfqId, supplierId: supplier.id, supplierName: supplier.name, offerId: linkedOffer.id },
          "RFQ send: force-resend SKIPPED — offer already submitted (FK protects sent-log row)",
        );
        results.push({
          supplierId: supplier.id,
          supplierName: supplier.name,
          status: "skipped",
          reason: "Offer already submitted",
        });
        continue;
      }

      // Atomically delete old row and insert new one with a fresh token
      token = generateToken();
      await db.transaction(async (tx) => {
        await tx
          .delete(sentLogTable)
          .where(and(eq(sentLogTable.rfqId, rfqId), eq(sentLogTable.supplierId, supplier.id)));
        const [created] = await tx
          .insert(sentLogTable)
          .values({
            rfqId,
            supplierId: supplier.id,
            employeeId: req.session.employeeId,
            token,
            closeDate,
          })
          .returning({ id: sentLogTable.id });
        // The old row's lines went with it (ON DELETE CASCADE); the new row
        // carries this send's scope.
        if (scopedItemIds) {
          await tx
            .insert(sentLogItemsTable)
            .values(scopedItemIds.map((rfqItemId) => ({ sentLogId: created.id, rfqItemId })));
        }
      });
      req.log.info(
        { rfqId, supplierId: supplier.id, supplierName: supplier.name },
        "RFQ send: force-resend — sent-log replaced atomically",
      );
    } else {
      // First-time send: insert fresh row
      token = generateToken();
      const [created] = await db
        .insert(sentLogTable)
        .values({
          rfqId,
          supplierId: supplier.id,
          employeeId: req.session.employeeId,
          token,
          closeDate,
        })
        .returning({ id: sentLogTable.id });
      if (scopedItemIds) {
        await db
          .insert(sentLogItemsTable)
          .values(scopedItemIds.map((rfqItemId) => ({ sentLogId: created.id, rfqItemId })));
      }
    }

    const pricingUrl = `${baseUrl}/q/${token}`;

    req.log.info(
      {
        rfqId,
        supplierId: supplier.id,
        supplierName: supplier.name,
        hasEmail: !!supplier.email,
        hasPhone: !!supplier.phone,
      },
      "RFQ send: processing supplier",
    );

    // ── الترحيب بالمورد ──────────────────────────────────────────────────────
    // First contact, or his phone/email changed since the last time we addressed
    // him. The comparison is against the contact we LAST USED (greetedPhone /
    // greetedEmail), not against the row's current values — comparing with
    // itself would make the reason undecidable.
    //
    // Deliberately FIRST, so the welcome introduces the company before the
    // request arrives — and best-effort: a greeting failure must never turn a
    // delivered RFQ into a failed send, so it is caught and only recorded. The
    // contact columns are stamped only for channels that actually succeeded, so
    // a supplier whose greeting failed is welcomed on the next attempt instead
    // of silently never being welcomed.
    const greetReason = greetingReasonFor(
      supplier.greetedAt ? { phone: supplier.greetedPhone, email: supplier.greetedEmail } : null,
      { phone: supplier.phone, email: supplier.email },
    );
    let greeting: {
      sent: boolean;
      tier: string | null;
      reason: string | null;
      whatsapp: string;
      email: string;
      error: string | null;
    } | null = null;

    // Only the CHANGED channel carries the re-welcome (see greetingChannels); a
    // first contact uses every channel we hold. A reason with no reachable
    // channel is not a greeting at all — recording one would put a non-event in
    // the audit trail.
    const greetChannels = greetReason
      ? greetingChannels(greetReason, { phone: supplier.phone, email: supplier.email })
      : { whatsapp: false, email: false };

    if (greetReason && (greetChannels.whatsapp || greetChannels.email)) {
      const tier = greetingTier(supplier);
      const guide = loadSupplierGuide();
      const channels = greetChannels;
      let waStatus = channels.whatsapp ? "failed" : "not_applicable";
      let mailStatus = channels.email ? "failed" : "not_applicable";
      const greetingErrors: string[] = [];

      if (channels.whatsapp && supplier.phone) {
        try {
          const picked = pickSendablePhone(supplier.phone);
          await sendSupplierGreetingWhatsApp({
            phone: picked.phone ?? supplier.phone,
            name: supplier.contactPerson || supplier.name,
            tier,
            guideAttached: Boolean(guide),
          });
          waStatus = "sent";
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          greetingErrors.push(`whatsapp: ${msg}`);
          req.log.warn(
            { err, supplierId: supplier.id },
            "RFQ send: supplier greeting WhatsApp FAILED",
          );
        }
      }

      if (channels.email && supplier.email) {
        try {
          await sendSupplierGreetingEmail({
            to: supplier.email,
            toName: supplier.contactPerson || supplier.name,
            tier,
            tierLabel: GREETING_TIER_LABEL[tier],
            guide,
            guideUrl: supplierGuideUrl(baseUrl),
            employeeName: employee?.name || "Procurement Team",
            employeePhone: employee?.phone,
          });
          mailStatus = "sent";
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          greetingErrors.push(`email: ${msg}`);
          req.log.warn(
            { err, supplierId: supplier.id },
            "RFQ send: supplier greeting email FAILED",
          );
        }
      }

      const delivered = waStatus === "sent" || mailStatus === "sent";
      if (delivered) {
        // Stamp the contact we actually reached him on, so the NEXT send compares
        // against it. Only the successful channels are stamped: stamping a
        // channel that failed would suppress the greeting he never received.
        await db
          .update(suppliersTable)
          .set({
            ...(waStatus === "sent" ? { greetedPhone: supplier.phone } : {}),
            ...(mailStatus === "sent" ? { greetedEmail: supplier.email } : {}),
            greetedAt: new Date(),
          })
          .where(eq(suppliersTable.id, supplier.id));
      }

      greeting = {
        sent: delivered,
        tier,
        reason: greetReason,
        whatsapp: waStatus,
        email: mailStatus,
        error: greetingErrors.length ? greetingErrors.join(" | ") : null,
      };

      await db.insert(auditLogTable).values({
        action: "supplier.greeted",
        entityType: "supplier",
        entityId: supplier.id,
        employeeId: req.session.employeeId,
        description: `ترحيب المورد ${supplier.name} (${GREETING_REASON_LABEL[greetReason]}) — ${GREETING_TIER_LABEL[tier]}: واتساب ${waStatus}، بريد ${mailStatus}`,
        ipAddress: req.ip,
        userAgent: req.get("user-agent"),
      });

      req.log.info(
        {
          supplierId: supplier.id,
          reason: greetReason,
          tier,
          waStatus,
          mailStatus,
          guideAttached: Boolean(guide),
        },
        "RFQ send: supplier greeted",
      );
    }

    const rfqItems = items.map((i) => ({
      lineItem: i.lineItem,
      partNo: i.partNo,
      description: i.description,
      qty: i.qty,
      uom: i.uom,
    }));

    // Send email if supplier has email — إلا لو الطلب «واتساب فقط»
    let emailStatus: "sent" | "failed" | "no_email" | "skipped" = "no_email";
    let emailError: string | null = null;

    if (skipEmail) {
      emailStatus = "skipped";
    } else if (supplier.email) {
      try {
        await sendRfqEmail({
          to: supplier.email,
          toName: supplier.contactPerson || supplier.name,
          rfqNo: rfq.internalRfqNo,
          items: rfqItems,
          pricingUrl,
          closeDate: closeDate || "To be confirmed",
          employeeName: employee?.name || "Procurement Team",
          employeePhone: employee?.phone,
          guideUrl: `${baseUrl}${SUPPLIER_GUIDE_PATH}`,
        });
        emailStatus = "sent";
        req.log.info({ supplierId: supplier.id, email: supplier.email }, "RFQ send: email OK");
      } catch (err) {
        emailStatus = "failed";
        emailError = err instanceof Error ? err.message : String(err);
        req.log.error(
          { err, supplierId: supplier.id, email: supplier.email },
          "RFQ send: email FAILED",
        );
      }
    } else {
      req.log.warn(
        { supplierId: supplier.id, supplierName: supplier.name },
        "RFQ send: no email on supplier",
      );
    }

    // Send WhatsApp if supplier has phone
    let whatsappStatus: "sent" | "failed" | "no_phone" = "no_phone";
    let whatsappError: string | null = null;

    if (supplier.phone) {
      try {
        const { pdfSent, waMessageId: sentWaId } = await sendRfqWhatsApp({
          phone: supplier.phone,
          toName: supplier.contactPerson || supplier.name,
          rfqNo: rfq.internalRfqNo,
          customerRfqNo: rfq.customerRfqNo,
          rfqDate: rfq.customerRfqDate ?? null,
          items: rfqItems,
          pricingUrl,
          closeDate: closeDate || "To be confirmed",
          employeeName: employee?.name || "Procurement Team",
          employeePhone: employee?.phone,
          notes: rfq.notes ?? null,
        });
        if (!sentWaId)
          throw new Error(
            "WhatsApp returned no message ID; sending could not be confirmed. Check before retrying.",
          );
        whatsappStatus = "sent";
        req.log.info(
          { supplierId: supplier.id, phone: supplier.phone, pdfSent },
          "RFQ send: WhatsApp OK",
        );

        // A supplier field may hold several numbers («a / b»); the shared picker
        // sends to the first sendable one instead of the joined string.
        const picked = pickSendablePhone(supplier.phone);
        const normalizedPhone = picked.phone ?? supplier.phone;
        if (picked.ignored.length) {
          req.log.warn(
            { supplierId: supplier.id, ignored: picked.ignored },
            "RFQ send: supplier has extra phone numbers — only the first was used",
          );
        }

        try {
          // `sendRfqWhatsApp` already recorded this message through the shared
          // outbound helper; upgrading that row with the real body is what the
          // console shows. `overwrite` keeps the rich text instead of the
          // generic «[قالب: …]» the safety net wrote.
          if (pdfSent) {
            await recordOutboundMessage(
              {
                waMessageId: sentWaId,
                phone: normalizedPhone,
                supplierId: supplier.id,
                body: `[PDF] RFQ-${rfq.internalRfqNo}.pdf — طلب عرض سعر`,
              },
              { overwrite: true },
            );
          }
          await recordOutboundMessage(
            {
              waMessageId: pdfSent ? null : sentWaId,
              phone: normalizedPhone,
              supplierId: supplier.id,
              body: `[RFQ ${rfq.internalRfqNo}] تم إرسال طلب عرض السعر — ${pricingUrl}`,
            },
            { overwrite: true },
          );
        } catch (chatErr) {
          req.log.warn(
            { err: chatErr, supplierId: supplier.id },
            "RFQ send: chat log insert failed (non-fatal)",
          );
        }
      } catch (err) {
        whatsappStatus = "failed";
        whatsappError = err instanceof Error ? err.message : String(err);
        req.log.error(
          { err, supplierId: supplier.id, phone: supplier.phone },
          "RFQ send: WhatsApp FAILED",
        );
      }
    } else {
      req.log.warn(
        { supplierId: supplier.id, supplierName: supplier.name },
        "RFQ send: no phone on supplier",
      );
    }

    const accepted = emailStatus === "sent" || whatsappStatus === "sent";
    if (accepted) sent++;
    else failed++;
    req.log.info(
      { supplierId: supplier.id, supplierName: supplier.name, emailStatus, whatsappStatus },
      "RFQ send: supplier done",
    );
    results.push({
      supplierId: supplier.id,
      supplierName: supplier.name,
      status: accepted ? "sent" : "failed",
      reason: accepted ? null : "Neither channel confirmed the RFQ send",
      email: { status: emailStatus, error: emailError },
      whatsapp: { status: whatsappStatus, error: whatsappError },
      greeting,
    });
  }

  // Update RFQ status to sent if it was draft, and set expiresAt from closeDate if provided
  if (rfq.status === "DRAFT" && sent > 0) {
    await db
      .update(rfqTable)
      .set({
        status: "SENT",
        ...(closeDate ? { expiresAt: new Date(closeDate) } : {}),
      })
      .where(eq(rfqTable.id, rfqId));
  } else if (sent > 0 && closeDate && !rfq.expiresAt) {
    // RFQ already SENT but expiresAt was never set — back-fill it now
    await db
      .update(rfqTable)
      .set({ expiresAt: new Date(closeDate) })
      .where(eq(rfqTable.id, rfqId));
  }

  await db.insert(auditLogTable).values({
    action: "rfq.sent",
    entityType: "rfq",
    entityId: rfqId,
    employeeId: req.session.employeeId,
    description: `RFQ ${rfq.internalRfqNo} sent to ${sent} suppliers, ${failed} failed, ${skipped} skipped`,
    ipAddress: req.ip,
    userAgent: req.get("user-agent"),
  });

  res.json({ sent, skipped, failed, details: results });
});

router.get("/rfq/:id/sent-log", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);

  const rows = await db
    .select({
      log: sentLogTable,
      supplierName: suppliersTable.name,
      contactPerson: suppliersTable.contactPerson,
      email: suppliersTable.email,
      phone: suppliersTable.phone,
      employeeName: employeesTable.name,
      internalRfqNo: rfqTable.internalRfqNo,
    })
    .from(sentLogTable)
    .leftJoin(suppliersTable, eq(sentLogTable.supplierId, suppliersTable.id))
    .leftJoin(employeesTable, eq(sentLogTable.employeeId, employeesTable.id))
    .leftJoin(rfqTable, eq(sentLogTable.rfqId, rfqTable.id))
    .where(eq(sentLogTable.rfqId, id));

  res.json(
    rows.map((r) => ({
      id: r.log.id,
      rfqId: r.log.rfqId,
      internalRfqNo: r.internalRfqNo || "",
      supplierId: r.log.supplierId,
      supplierName: r.supplierName || "",
      contactPerson: r.contactPerson,
      email: r.email,
      phone: r.phone,
      employeeId: r.log.employeeId,
      employeeName: r.employeeName,
      token: r.log.token,
      closeDate: r.log.closeDate,
      linkOpened: r.log.linkOpened,
      openCount: r.log.openCount,
      firstOpenedAt: r.log.firstOpenedAt?.toISOString() ?? null,
      lastOpenedAt: r.log.lastOpenedAt?.toISOString() ?? null,
      offerSubmitted: r.log.offerSubmitted,
      createdAt: r.log.createdAt.toISOString(),
    })),
  );
});

router.get("/rfq/:id/offers", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const rfqId = parseInt(raw, 10);

  const VAT_RATE = 0.14;

  const [rfqRow] = await db
    .select({ rfq: rfqTable, employeeName: employeesTable.name })
    .from(rfqTable)
    .leftJoin(employeesTable, eq(rfqTable.employeeId, employeesTable.id))
    .where(eq(rfqTable.id, rfqId));

  if (!rfqRow) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  const offers = await db
    .select({ offer: offersTable, supplierName: suppliersTable.name })
    .from(offersTable)
    .leftJoin(suppliersTable, eq(offersTable.supplierId, suppliersTable.id))
    .where(eq(offersTable.rfqId, rfqId));

  const offerIds = offers.map((o) => o.offer.id);
  const offerItems =
    offerIds.length > 0
      ? await db
          .select({ item: offerItemsTable, rfqItem: rfqItemsTable })
          .from(offerItemsTable)
          .leftJoin(rfqItemsTable, eq(offerItemsTable.rfqItemId, rfqItemsTable.id))
          .where(inArray(offerItemsTable.offerId, offerIds))
      : [];

  const itemsByOffer: Record<number, typeof offerItems> = {};
  for (const oi of offerItems) {
    if (!itemsByOffer[oi.item.offerId]) itemsByOffer[oi.item.offerId] = [];
    itemsByOffer[oi.item.offerId].push(oi);
  }

  // Fetch offer attachments uploaded by suppliers via the pricing page
  // Wrapped in try/catch: if the table doesn't exist yet in production this
  // should not break the entire offers endpoint — just return no attachments.
  let offerAttachmentRows: {
    id: number;
    offerId: number;
    originalName: string;
    mimeType: string;
    size: number;
  }[] = [];
  try {
    if (offerIds.length > 0) {
      offerAttachmentRows = await db
        .select({
          id: offerAttachmentsTable.id,
          offerId: offerAttachmentsTable.offerId,
          originalName: offerAttachmentsTable.originalName,
          mimeType: offerAttachmentsTable.mimeType,
          size: offerAttachmentsTable.size,
        })
        .from(offerAttachmentsTable)
        .where(inArray(offerAttachmentsTable.offerId, offerIds));
    }
  } catch (_e) {
    // table may not exist in older deployments — gracefully skip attachments
    offerAttachmentRows = [];
  }

  const _fmtAttSize = (bytes: number) => {
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
    return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  };

  const attachmentsByOffer: Record<
    number,
    Array<{
      id: number;
      originalName: string;
      mimeType: string;
      sizeLabel: string;
      downloadUrl: string;
    }>
  > = {};
  for (const a of offerAttachmentRows) {
    if (!attachmentsByOffer[a.offerId]) attachmentsByOffer[a.offerId] = [];
    attachmentsByOffer[a.offerId].push({
      id: a.id,
      originalName: a.originalName,
      mimeType: a.mimeType,
      sizeLabel: _fmtAttSize(a.size),
      downloadUrl: "/api/offer/attachments/" + a.id + "/download",
    });
  }

  // Price analysis per rfq item — all min/avg/max calculations use VAT-inclusive prices
  const rfqItems = await db.select().from(rfqItemsTable).where(eq(rfqItemsTable.rfqId, rfqId));
  // The Arabic second line for the comparison screen and its printed export.
  const translations = await loadDescriptionTranslationsByPart(rfqItems.map((i) => i.partNo));
  const itemAnalysis = rfqItems.map((rfqItem) => {
    const vatPrices: number[] = [];
    const offerDetails: Array<{
      offerItemId: number;
      supplierId: number;
      supplierName: string;
      price: number;
      priceWithVat: number;
      taxIncluded: boolean;
      isApproved: boolean;
      isRejected: boolean;
      rejectionReason: string | null;
      deliveryDays: number | null;
      notes: string | null;
      deviation: number;
      isLowest: boolean;
      isAnomaly: boolean;
      notPriced: boolean;
      attachments: Array<{
        id: number;
        originalName: string;
        sizeLabel: string;
        downloadUrl: string;
      }>;
    }> = [];

    for (const o of offers) {
      const ois = itemsByOffer[o.offer.id] || [];
      const oi = ois.find((x) => x.item.rfqItemId === rfqItem.id);
      if (oi) {
        const price = parseFloat(oi.item.price);
        // Normalize: if supplier did NOT include tax, add 14% VAT for fair comparison
        const priceWithVat = oi.item.taxIncluded ? price : price * (1 + VAT_RATE);
        const notPriced = price <= 0;
        // A rejected price is shown for the record but takes no part in the
        // comparison: it cannot be the lowest, and it does not move the average.
        const isRejected = oi.item.rejectedAt != null;
        if (!notPriced && !isRejected) vatPrices.push(priceWithVat);
        offerDetails.push({
          offerItemId: oi.item.id,
          supplierId: o.offer.supplierId,
          supplierName: o.supplierName || "",
          price,
          priceWithVat,
          taxIncluded: oi.item.taxIncluded,
          isApproved: oi.item.isApproved,
          isRejected,
          rejectionReason: oi.item.rejectionReason ?? null,
          deliveryDays: oi.item.deliveryDays,
          notes: oi.item.notes ?? null,
          deviation: 0,
          isLowest: false,
          isAnomaly: false,
          notPriced,
          attachments: attachmentsByOffer[o.offer.id] ?? [],
        });
      }
    }

    if (vatPrices.length > 0) {
      const minPrice = Math.min(...vatPrices);
      const maxPrice = Math.max(...vatPrices);
      const avgPrice = vatPrices.reduce((a, b) => a + b, 0) / vatPrices.length;
      const fairPrice = avgPrice;

      for (const od of offerDetails) {
        if (od.notPriced || od.isRejected) continue;
        od.deviation = avgPrice > 0 ? ((od.priceWithVat - avgPrice) / avgPrice) * 100 : 0;
        od.isLowest = od.priceWithVat === minPrice;
        od.isAnomaly = Math.abs(od.deviation) > 50;
      }

      return {
        rfqItemId: rfqItem.id,
        description: rfqItem.description,
        descriptionTranslation: translationForPart(translations, rfqItem.partNo),
        partNo: rfqItem.partNo,
        qty: rfqItem.qty ? parseFloat(rfqItem.qty) : null,
        uom: rfqItem.uom,
        referencePrice: rfqItem.referencePrice ? parseFloat(rfqItem.referencePrice) : null,
        minPrice,
        maxPrice,
        avgPrice,
        fairPrice,
        offers: offerDetails,
      };
    }

    return {
      rfqItemId: rfqItem.id,
      description: rfqItem.description,
      descriptionTranslation: translationForPart(translations, rfqItem.partNo),
      partNo: rfqItem.partNo,
      qty: rfqItem.qty ? parseFloat(rfqItem.qty) : null,
      uom: rfqItem.uom,
      referencePrice: rfqItem.referencePrice ? parseFloat(rfqItem.referencePrice) : null,
      minPrice: null,
      maxPrice: null,
      avgPrice: null,
      fairPrice: null,
      // No priced offer left (e.g. every price was rejected): keep the rows so
      // they still show on screen, struck through and marked as rejected.
      offers: offerDetails,
    };
  });

  const offersOut = offers.map((o) => ({
    id: o.offer.id,
    rfqId: o.offer.rfqId,
    supplierId: o.offer.supplierId,
    supplierName: o.supplierName,
    sentLogId: o.offer.sentLogId,
    employeeId: o.offer.employeeId,
    totalPrice: o.offer.totalPrice ? parseFloat(o.offer.totalPrice) : null,
    generalNotes: o.offer.generalNotes,
    createdAt: o.offer.createdAt.toISOString(),
    attachments: attachmentsByOffer[o.offer.id] ?? [],
    items: (itemsByOffer[o.offer.id] || []).map((oi) => ({
      id: oi.item.id,
      offerId: oi.item.offerId,
      rfqItemId: oi.item.rfqItemId,
      partNo: oi.rfqItem?.partNo ?? null,
      description: oi.rfqItem?.description ?? null,
      qty: oi.rfqItem?.qty ? parseFloat(oi.rfqItem.qty) : null,
      uom: oi.rfqItem?.uom ?? null,
      price: parseFloat(oi.item.price),
      taxIncluded: oi.item.taxIncluded,
      isApproved: oi.item.isApproved,
      deliveryDays: oi.item.deliveryDays,
      notes: oi.item.notes,
    })),
  }));

  const rfq = {
    id: rfqRow.rfq.id,
    internalRfqNo: rfqRow.rfq.internalRfqNo,
    customerRfqNo: rfqRow.rfq.customerRfqNo,
    customerRfqDate: rfqRow.rfq.customerRfqDate,
    requiredResponseDate: rfqRow.rfq.requiredResponseDate,
    status: rfqRow.rfq.status,
    employeeId: rfqRow.rfq.employeeId,
    employeeName: rfqRow.employeeName,
    notes: rfqRow.rfq.notes,
    expiresAt: rfqRow.rfq.expiresAt?.toISOString() ?? null,
    itemCount: rfqItems.length,
    supplierCount: offers.length,
    offerCount: offers.length,
    createdAt: rfqRow.rfq.createdAt.toISOString(),
    updatedAt: rfqRow.rfq.updatedAt.toISOString(),
  };

  res.json({ rfq, offers: offersOut, analysis: { rfqId, itemAnalysis } });
});

router.get("/rfq/:id/dispatch-report", requireAuth, async (req, res): Promise<void> => {
  const rfqId = parseInt(req.params.id as string, 10);
  if (isNaN(rfqId)) {
    res.status(400).json({ error: "Invalid RFQ ID" });
    return;
  }

  req.log.info({ rfqId }, "dispatch-report: start");

  try {
    // 1. Fetch the RFQ record
    const [rfqRow] = await db
      .select({ rfq: rfqTable })
      .from(rfqTable)
      .where(eq(rfqTable.id, rfqId));

    if (!rfqRow) {
      res.status(404).json({ error: "RFQ not found" });
      return;
    }

    // 2. Fetch sent-log joined with supplier details
    const rows = await db
      .select({
        log: sentLogTable,
        supplierName: suppliersTable.name,
        contactPerson: suppliersTable.contactPerson,
        phone: suppliersTable.phone,
        email: suppliersTable.email,
      })
      .from(sentLogTable)
      .leftJoin(suppliersTable, eq(sentLogTable.supplierId, suppliersTable.id))
      .where(eq(sentLogTable.rfqId, rfqId));

    req.log.info({ rfqId, rowCount: rows.length }, "dispatch-report: fetched sent-log");

    if (!rows.length) {
      res.status(404).json({ error: "لا يوجد سجل إرسال لهذا الطلب" });
      return;
    }

    // 3. Build supplier list for PDF
    const suppliers = rows.map((r) => ({
      supplierName: r.supplierName ?? "",
      contactPerson: r.contactPerson ?? null,
      phone: r.phone ?? null,
      email: r.email ?? null,
      linkOpened: r.log.linkOpened,
      openCount: r.log.openCount,
      offerSubmitted: r.log.offerSubmitted,
      createdAt: r.log.createdAt.toISOString(),
    }));

    // 4. Generate PDF buffer
    const pdfBuffer = await generateDispatchReportPdf({
      rfqNo: rfqRow.rfq.internalRfqNo,
      customerRfqNo: rfqRow.rfq.customerRfqNo ?? "",
      exportDate: new Date().toLocaleDateString("en-GB"),
      suppliers,
    });

    req.log.info({ rfqId, bytes: pdfBuffer.length }, "dispatch-report: sending pdf");

    // 5. Send the PDF
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="Dispatch-Report-${rfqRow.rfq.internalRfqNo}.pdf"`,
      "Content-Length": String(pdfBuffer.length),
    });
    res.send(pdfBuffer);
  } catch (err) {
    req.log.error({ err }, "dispatch-report: failed");
    if (!res.headersSent) {
      res.status(500).json({
        error: "فشل إنشاء تقرير الإرسال",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }
});

router.get("/rfq/:id/offers/pdf", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const rfqId = parseInt(raw, 10);
  // Guarantee client gets a response within 22 s regardless of DB/PDF hang
  const routeTimer = setTimeout(() => {
    if (!res.headersSent) {
      res.status(504).json({
        error: "Request timed out",
        detail: "PDF generation exceeded 22 s — DB or font issue",
      });
    }
  }, 22_000);
  try {
    const [rfqRow] = await db
      .select({ rfq: rfqTable, employeeName: employeesTable.name })
      .from(rfqTable)
      .leftJoin(employeesTable, eq(rfqTable.employeeId, employeesTable.id))
      .where(eq(rfqTable.id, rfqId));

    if (!rfqRow) {
      res.status(404).json({ error: "Not found" });
      return;
    }

    const rfqItems = await db.select().from(rfqItemsTable).where(eq(rfqItemsTable.rfqId, rfqId));
    const translations = await loadDescriptionTranslationsByPart(rfqItems.map((i) => i.partNo));
    const offers = await db
      .select({ offer: offersTable, supplierName: suppliersTable.name })
      .from(offersTable)
      .leftJoin(suppliersTable, eq(offersTable.supplierId, suppliersTable.id))
      .where(eq(offersTable.rfqId, rfqId));

    const offerIds = offers.map((o) => o.offer.id);
    const offerItems =
      offerIds.length > 0
        ? await db
            .select({ item: offerItemsTable, rfqItem: rfqItemsTable })
            .from(offerItemsTable)
            .leftJoin(rfqItemsTable, eq(offerItemsTable.rfqItemId, rfqItemsTable.id))
            .where(inArray(offerItemsTable.offerId, offerIds))
        : [];

    const itemsByOffer: Record<number, typeof offerItems> = {};
    for (const oi of offerItems) {
      if (!itemsByOffer[oi.item.offerId]) itemsByOffer[oi.item.offerId] = [];
      itemsByOffer[oi.item.offerId].push(oi);
    }

    const PDF_VAT_RATE = 0.14;
    const itemAnalysis = rfqItems.map((rfqItem) => {
      const vatPrices: number[] = [];
      const offerDetails: Array<{
        supplierName: string;
        price: number;
        priceWithVat: number;
        taxIncluded: boolean;
        deliveryDays: number | null;
        notes: string | null;
        deviation: number;
        isLowest: boolean;
        isAnomaly: boolean;
        notPriced: boolean;
        isRejected: boolean;
      }> = [];

      for (const o of offers) {
        const ois = itemsByOffer[o.offer.id] || [];
        const oi = ois.find((x) => x.item.rfqItemId === rfqItem.id);
        if (oi) {
          const price = parseFloat(oi.item.price);
          const priceWithVat = oi.item.taxIncluded ? price : price * (1 + PDF_VAT_RATE);
          const notPriced = price <= 0;
          // Rejected prices stay on record but do not enter the comparison.
          const isRejected = oi.item.rejectedAt != null;
          if (!notPriced && !isRejected) vatPrices.push(priceWithVat);
          offerDetails.push({
            supplierName: o.supplierName || "",
            price,
            priceWithVat,
            taxIncluded: oi.item.taxIncluded,
            deliveryDays: oi.item.deliveryDays,
            notes: oi.item.notes ?? null,
            deviation: 0,
            isLowest: false,
            isAnomaly: false,
            notPriced,
            isRejected,
          });
        }
      }

      if (vatPrices.length > 0) {
        const minPrice = Math.min(...vatPrices);
        const avgPrice = vatPrices.reduce((a, b) => a + b, 0) / vatPrices.length;
        const maxPrice = Math.max(...vatPrices);
        for (const od of offerDetails) {
          if (od.notPriced || od.isRejected) continue;
          od.deviation = avgPrice > 0 ? ((od.priceWithVat - avgPrice) / avgPrice) * 100 : 0;
          od.isLowest = od.priceWithVat === minPrice;
          od.isAnomaly = Math.abs(od.deviation) > 50;
        }
        return {
          rfqItemId: rfqItem.id,
          description: rfqItem.description,
          partNo: rfqItem.partNo,
          qty: rfqItem.qty ? parseFloat(rfqItem.qty) : null,
          uom: rfqItem.uom,
          referencePrice: rfqItem.referencePrice ? parseFloat(rfqItem.referencePrice) : null,
          minPrice,
          maxPrice,
          avgPrice,
          offers: offerDetails,
        };
      }

      return {
        rfqItemId: rfqItem.id,
        description: rfqItem.description,
        descriptionTranslation: translationForPart(translations, rfqItem.partNo),
        partNo: rfqItem.partNo,
        qty: rfqItem.qty ? parseFloat(rfqItem.qty) : null,
        uom: rfqItem.uom,
        referencePrice: rfqItem.referencePrice ? parseFloat(rfqItem.referencePrice) : null,
        minPrice: null,
        maxPrice: null,
        avgPrice: null,
        offers: [],
      };
    });

    const exportDate = new Date().toLocaleDateString("ar-EG", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    });

    // Fetch the close date from the sent log (use the first non-null entry)
    const sentLogRows = await db
      .select({ closeDate: sentLogTable.closeDate })
      .from(sentLogTable)
      .where(eq(sentLogTable.rfqId, rfqId));
    const closeDate = sentLogRows.find((r) => r.closeDate)?.closeDate ?? null;

    // Fetch offer attachments for PDF — including file content so images can be embedded
    let pdfAttRows: { offerId: number; originalName: string; mimeType: string; content: string }[] =
      [];
    if (offerIds.length > 0) {
      try {
        pdfAttRows = await db
          .select({
            offerId: offerAttachmentsTable.offerId,
            originalName: offerAttachmentsTable.originalName,
            mimeType: offerAttachmentsTable.mimeType,
            content: offerAttachmentsTable.content,
          })
          .from(offerAttachmentsTable)
          .where(inArray(offerAttachmentsTable.offerId, offerIds));
      } catch {
        // table may not exist in older deployments
      }
    }
    const pdfAttByOffer: Record<number, { fileName: string; mimeType: string; content: string }[]> =
      {};
    for (const a of pdfAttRows) {
      if (!pdfAttByOffer[a.offerId]) pdfAttByOffer[a.offerId] = [];
      pdfAttByOffer[a.offerId].push({
        fileName: a.originalName,
        mimeType: a.mimeType,
        content: a.content,
      });
    }

    // Build per-supplier summary (general notes + attachments) for PDF
    const supplierSummaries = offers
      .map((o) => ({
        supplierName: o.supplierName || "",
        generalNotes: o.offer.generalNotes ?? null,
        attachments: pdfAttByOffer[o.offer.id] ?? [],
      }))
      .filter((s) => s.generalNotes || s.attachments.length > 0);

    const pdfBuffer = await generateOffersPdf({
      rfqNo: rfqRow.rfq.internalRfqNo,
      customerRfqNo: rfqRow.rfq.customerRfqNo,
      exportDate,
      employeeName: rfqRow.employeeName ?? null,
      closeDate,
      itemAnalysis,
      supplierSummaries,
    });

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="RFQ-Comparison-${rfqRow.rfq.internalRfqNo}.pdf"`,
    );
    res.send(pdfBuffer);
  } catch (err) {
    req.log.error({ err }, "Failed to generate offers PDF");
    if (!res.headersSent) {
      res.status(500).json({
        error: "PDF generation failed",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  } finally {
    clearTimeout(routeTimer);
  }
});

export default router;
