import { Router } from "express";
import {
  db,
  sentLogTable,
  sentLogItemsTable,
  rfqTable,
  rfqItemsTable,
  suppliersTable,
  offersTable,
  offerItemsTable,
  auditLogTable,
} from "@workspace/db";
import { eq, and, inArray, desc } from "drizzle-orm";
import {
  loadDescriptionTranslationsByPart,
  translationForPart,
} from "../../shared/item-description-translation";

const router = Router();

/**
 * The lines one send covers, or null when it covers the whole RFQ.
 *
 * A send with no sent_log_items rows predates per-line sending, and a send that
 * ticked every line writes none either — both mean "every line".
 */
async function sentLogScope(sentLogId: number): Promise<Set<number> | null> {
  const rows = await db
    .select({ rfqItemId: sentLogItemsTable.rfqItemId })
    .from(sentLogItemsTable)
    .where(eq(sentLogItemsTable.sentLogId, sentLogId));
  return rows.length ? new Set(rows.map((r) => r.rfqItemId)) : null;
}

router.get("/pricing/:token", async (req, res): Promise<void> => {
  const { token } = req.params;

  const [log] = await db
    .select({
      log: sentLogTable,
      rfq: rfqTable,
      supplier: suppliersTable,
    })
    .from(sentLogTable)
    .leftJoin(rfqTable, eq(sentLogTable.rfqId, rfqTable.id))
    .leftJoin(suppliersTable, eq(sentLogTable.supplierId, suppliersTable.id))
    .where(eq(sentLogTable.token, token));

  if (!log || !log.rfq) {
    res.status(404).json({ error: "Token not found or expired" });
    return;
  }

  const now = new Date();

  // Helper: is a plain date string ("YYYY-MM-DD") expired?
  // Adds 1 day because new Date("2026-07-20") = midnight UTC, which would
  // expire the link at the START of that day rather than the END.
  const isDateStringExpired = (ds: string) => {
    const d = new Date(ds);
    d.setDate(d.getDate() + 1);
    return d <= now;
  };

  // Helper: is an expiresAt timestamp expired?
  // Adds 1 day to handle old records saved as local midnight (UTC+3 = T21:00Z)
  // so the full intended day stays valid.
  const isTimestampExpired = (ts: Date | string) => {
    const d = new Date(ts);
    d.setDate(d.getDate() + 1);
    return d <= now;
  };

  // Priority: closeDate on sentLog is the supplier-specific deadline set by
  // the employee. If present, it is the sole authority. We only fall back to
  // rfq.expiresAt when no per-supplier closeDate was recorded (legacy links).
  const isExpired =
    log.log.closeDate != null
      ? isDateStringExpired(log.log.closeDate)
      : log.rfq.expiresAt != null && isTimestampExpired(log.rfq.expiresAt);
  const allItems = await db
    .select()
    .from(rfqItemsTable)
    .where(eq(rfqItemsTable.rfqId, log.rfq.id))
    .orderBy(rfqItemsTable.id);
  // Only the lines this send carried: the link is the supplier's whole view of
  // the request, so filtering here is what keeps a partial send partial.
  const scope = await sentLogScope(log.log.id);
  const items = scope ? allItems.filter((i) => scope.has(i.id)) : allItems;
  // The Arabic second line the supplier reads under each description. Resolved
  // by part number against the item master — never by matching descriptions.
  const translations = await loadDescriptionTranslationsByPart(items.map((i) => i.partNo));

  // Check if already submitted
  const [existingOffer] = await db
    .select()
    .from(offersTable)
    .where(and(eq(offersTable.rfqId, log.rfq.id), eq(offersTable.supplierId, log.log.supplierId)));

  let existingOfferOut = undefined;
  if (existingOffer) {
    const offerItems = await db
      .select({ item: offerItemsTable, rfqItem: rfqItemsTable })
      .from(offerItemsTable)
      .leftJoin(rfqItemsTable, eq(offerItemsTable.rfqItemId, rfqItemsTable.id))
      .where(eq(offerItemsTable.offerId, existingOffer.id));

    existingOfferOut = {
      id: existingOffer.id,
      rfqId: existingOffer.rfqId,
      supplierId: existingOffer.supplierId,
      supplierName: log.supplier?.name ?? null,
      sentLogId: existingOffer.sentLogId,
      employeeId: existingOffer.employeeId,
      totalPrice: existingOffer.totalPrice ? parseFloat(existingOffer.totalPrice) : null,
      generalNotes: existingOffer.generalNotes,
      createdAt: existingOffer.createdAt.toISOString(),
      items: offerItems.map((oi) => ({
        id: oi.item.id,
        offerId: oi.item.offerId,
        rfqItemId: oi.item.rfqItemId,
        partNo: oi.rfqItem?.partNo ?? null,
        description: oi.rfqItem?.description ?? null,
        descriptionTranslation: translationForPart(translations, oi.rfqItem?.partNo),
        qty: oi.rfqItem?.qty ? parseFloat(oi.rfqItem.qty) : null,
        uom: oi.rfqItem?.uom ?? null,
        price: parseFloat(oi.item.price),
        taxIncluded: oi.item.taxIncluded,
        deliveryDays: oi.item.deliveryDays,
        notes: oi.item.notes,
      })),
    };
  }

  res.json({
    rfqNo: log.rfq.internalRfqNo,
    supplierName: log.supplier?.name ?? "",
    contactPerson: log.supplier?.contactPerson ?? null,
    items: items.map((i) => ({
      id: i.id,
      rfqId: i.rfqId,
      itemId: i.itemId,
      lineItem: i.lineItem,
      partNo: i.partNo,
      description: i.description,
      descriptionTranslation: translationForPart(translations, i.partNo),
      uom: i.uom,
      qty: i.qty ? parseFloat(i.qty) : null,
      referencePrice: i.referencePrice ? parseFloat(i.referencePrice) : null,
    })),
    closeDate: log.log.closeDate || "N/A",
    isExpired,
    alreadySubmitted: !!existingOffer,
    existingOffer: existingOfferOut,
  });
});

router.post("/pricing/:token/track", async (req, res): Promise<void> => {
  const { token } = req.params;
  const [log] = await db.select().from(sentLogTable).where(eq(sentLogTable.token, token));
  if (!log) {
    res.json({ success: false });
    return;
  }

  const now = new Date();
  await db
    .update(sentLogTable)
    .set({
      linkOpened: true,
      openCount: log.openCount + 1,
      firstOpenedAt: log.firstOpenedAt || now,
      lastOpenedAt: now,
    })
    .where(eq(sentLogTable.token, token));

  res.json({ success: true });
});

router.post("/pricing/:token/submit", async (req, res): Promise<void> => {
  const { token } = req.params;

  const [log] = await db
    .select({
      log: sentLogTable,
      rfq: rfqTable,
    })
    .from(sentLogTable)
    .leftJoin(rfqTable, eq(sentLogTable.rfqId, rfqTable.id))
    .where(eq(sentLogTable.token, token));

  if (!log || !log.rfq) {
    res.status(404).json({ error: "Token not found" });
    return;
  }

  const now2 = new Date();
  const isDateExp2 = (ds: string) => {
    const d = new Date(ds);
    d.setDate(d.getDate() + 1);
    return d <= now2;
  };
  const isTsExp2 = (ts: Date | string) => {
    const d = new Date(ts);
    d.setDate(d.getDate() + 1);
    return d <= now2;
  };
  const isExpired =
    log.log.closeDate != null
      ? isDateExp2(log.log.closeDate)
      : log.rfq.expiresAt != null && isTsExp2(log.rfq.expiresAt);
  if (isExpired) {
    res.status(400).json({ error: "This link has expired" });
    return;
  }

  const { items, generalNotes } = req.body as {
    items: Array<{
      rfqItemId: number;
      price: number;
      taxIncluded?: boolean;
      deliveryDays?: number;
      notes?: string;
    }>;
    generalNotes?: string;
  };

  if (!items?.length) {
    res.status(400).json({ error: "Items required" });
    return;
  }

  // Every submitted line must be one this supplier was actually sent. A line
  // the operator held back, or one from another RFQ, is refused rather than
  // priced.
  const rfqLineIds = new Set(
    (
      await db
        .select({ id: rfqItemsTable.id })
        .from(rfqItemsTable)
        .where(eq(rfqItemsTable.rfqId, log.rfq.id))
    ).map((r) => r.id),
  );
  const allowedLineIds = (await sentLogScope(log.log.id)) ?? rfqLineIds;
  if (items.some((i) => !allowedLineIds.has(i.rfqItemId))) {
    res.status(400).json({ error: "في بنود مش من ضمن اللي اتبعتتلك في اللينك ده" });
    return;
  }

  const totalPrice = items.reduce((sum, i) => sum + (i.price || 0), 0);

  // Check if this supplier already submitted an offer for this RFQ
  const [existingOffer] = await db
    .select()
    .from(offersTable)
    .where(and(eq(offersTable.rfqId, log.rfq.id), eq(offersTable.supplierId, log.log.supplierId!)))
    .orderBy(desc(offersTable.id))
    .limit(1);

  let offerId: number;
  const isUpdate = !!existingOffer;

  if (existingOffer) {
    // UPDATE existing offer (supplier is revising their submission). The
    // attributing employee is the one who SENT the RFQ to this supplier
    // (`sent_log.employee_id`), so a revision keeps the same owner.
    await db
      .update(offersTable)
      .set({
        totalPrice: String(totalPrice),
        generalNotes,
        employeeId: log.log.employeeId ?? existingOffer.employeeId ?? null,
      })
      .where(eq(offersTable.id, existingOffer.id));

    // Replace all offer items
    await db.delete(offerItemsTable).where(eq(offerItemsTable.offerId, existingOffer.id));
    offerId = existingOffer.id;
  } else {
    // INSERT new offer
    const [newOffer] = await db
      .insert(offersTable)
      .values({
        rfqId: log.rfq.id,
        supplierId: log.log.supplierId,
        sentLogId: log.log.id,
        // «من أحضر السعر» — the employee who sent the RFQ to this supplier.
        // Read from the sent-log row, never from a client-supplied value.
        employeeId: log.log.employeeId ?? null,
        totalPrice: String(totalPrice),
        generalNotes,
      })
      .returning();
    offerId = newOffer.id;
  }

  for (const item of items) {
    await db.insert(offerItemsTable).values({
      offerId,
      rfqItemId: item.rfqItemId,
      price: String(item.price),
      taxIncluded: item.taxIncluded ?? false,
      deliveryDays: item.deliveryDays,
      notes: item.notes,
    });
  }

  // Mark offer submitted in sent log
  await db.update(sentLogTable).set({ offerSubmitted: true }).where(eq(sentLogTable.token, token));

  // Auto-transition RFQ to QUOTED on first offer (SENT → QUOTED)
  if (log.rfq.status === "SENT") {
    await db.update(rfqTable).set({ status: "QUOTED" }).where(eq(rfqTable.id, log.rfq.id));
  }

  // Audit
  await db.insert(auditLogTable).values({
    action: isUpdate ? "offer.updated" : "offer.submitted",
    entityType: "offer",
    entityId: offerId,
    description: isUpdate
      ? `Supplier revised offer for RFQ ${log.rfq.internalRfqNo} via pricing link`
      : `Supplier submitted offer for RFQ ${log.rfq.internalRfqNo} via pricing link`,
    ipAddress: req.ip,
    userAgent: req.get("user-agent"),
  });

  res.status(201).json({
    id: offerId,
    rfqId: log.rfq.id,
    supplierId: log.log.supplierId,
    supplierName: null,
    sentLogId: log.log.id,
    employeeId: log.log.employeeId ?? null,
    totalPrice,
    generalNotes: generalNotes ?? null,
    createdAt: new Date().toISOString(),
    items: [],
  });
});

export default router;
