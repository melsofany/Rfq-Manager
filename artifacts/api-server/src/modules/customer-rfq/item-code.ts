/**
 * Item Code on an RFQ line — كود الصنف على بند طلب تسعير العميل
 *
 * The line stores a LINK (`customer_rfq_items.item_master_id`); the code the
 * operator sees is `item_master.code`. Until now nothing in the app could write
 * that link: the item master attached lines on save (a pending PROPOSAL with no
 * code) and the approval that allocates the code had no route at all, so a line
 * either arrived coded from an import or stayed blank forever.
 *
 * Three operations, all master-data writes (permission `items:edit`):
 *   • search   — find the item master rows an operator may link to
 *   • suggest  — the candidates for ONE line: existing items by its own terms,
 *                and the UNSPSC commodities its description points at
 *   • assign   — link an existing item, or create the item and allocate its
 *                code through the ONE approval path (`approveItemMaster`)
 *
 * A code is never invented here: `approveItemMaster` allocates the next suffix
 * for the chosen UNSPSC commodity, which is the same `<unspsc>.<0000>` convention
 * every existing code follows. The route never edits the line's description,
 * quantity, price or UOM — only the link.
 */
import { Router, type IRouter } from "express";
import {
  db,
  auditLogTable,
  customerRfqItemsTable,
  itemMasterTable,
  unspscCodeTable,
} from "@workspace/db";
import { and, eq, ilike, or, sql } from "drizzle-orm";
import { requireAuth } from "../../middlewares/auth";
import { requirePermission } from "../../shared/permissions";
import {
  approveItemMaster,
  normalizeItemDescription,
  searchTerms,
  searchUnspsc,
} from "../rfq/item-master";

const router: IRouter = Router();

/** Item master data is edited by whoever may edit the item catalogue. */
const canEditItems = requirePermission("items:edit");

interface LineRow {
  id: number;
  customerRfqId: number;
  description: string | null;
  partNo: string | null;
  lineItem: string | null;
  uom: string | null;
  qty: string | null;
  categoryId: number | null;
  itemMasterId: number | null;
}

async function loadLine(itemId: number): Promise<LineRow | null> {
  const [row] = await db
    .select({
      id: customerRfqItemsTable.id,
      customerRfqId: customerRfqItemsTable.customerRfqId,
      description: customerRfqItemsTable.description,
      partNo: customerRfqItemsTable.partNo,
      lineItem: customerRfqItemsTable.lineItem,
      uom: customerRfqItemsTable.uom,
      qty: customerRfqItemsTable.qty,
      categoryId: customerRfqItemsTable.categoryId,
      itemMasterId: customerRfqItemsTable.itemMasterId,
    })
    .from(customerRfqItemsTable)
    .where(eq(customerRfqItemsTable.id, itemId));
  return row ?? null;
}

async function loadMaster(itemMasterId: number | null) {
  if (itemMasterId == null) return null;
  const [row] = await db
    .select({
      id: itemMasterTable.id,
      code: itemMasterTable.code,
      status: itemMasterTable.status,
      displayDescription: itemMasterTable.displayDescription,
      partNo: itemMasterTable.partNo,
      uom: itemMasterTable.uom,
      unspscCode: itemMasterTable.unspscCode,
      proposedUnspscCode: itemMasterTable.proposedUnspscCode,
    })
    .from(itemMasterTable)
    .where(eq(itemMasterTable.id, itemMasterId));
  return row ?? null;
}

/**
 * Existing item-master rows that could BE this line, found by the line's own
 * English search terms (the synonym layer turns «نحاس» into copper, «مواسير»
 * into pipe …). Ranked by how many of those terms the row's description holds,
 * so a row that matches "copper" AND "pipe" AND "3/8" outranks one that only
 * matches "copper".
 */
async function existingCandidates(description: string | null, partNo: string | null) {
  const terms = searchTerms(description ?? "", partNo ?? null);
  if (terms.length === 0) return [];
  const patterns = terms.slice(0, 6).map((t) => `%${t}%`);
  const rows = await db
    .select({
      id: itemMasterTable.id,
      code: itemMasterTable.code,
      status: itemMasterTable.status,
      displayDescription: itemMasterTable.displayDescription,
      partNo: itemMasterTable.partNo,
      uom: itemMasterTable.uom,
    })
    .from(itemMasterTable)
    .where(
      and(
        eq(itemMasterTable.status, "active"),
        or(...patterns.map((p) => ilike(itemMasterTable.displayDescription, p))),
      ),
    )
    .limit(80);

  const scored = rows.map((r) => {
    const text = (r.displayDescription ?? "").toLowerCase();
    let score = 0;
    for (const t of terms) {
      if (text.includes(t)) score += t.length >= 6 ? 2 : 1;
    }
    return { ...r, score };
  });
  scored.sort(
    (a, b) => b.score - a.score || a.displayDescription.length - b.displayDescription.length,
  );
  return scored.slice(0, 12);
}

// ── GET /customer-rfq/items/:itemId/item-code ────────────────────────────────
// Everything the picker needs for ONE line. Read-only: nothing is created.
router.get(
  "/customer-rfq/items/:itemId/item-code",
  requireAuth,
  canEditItems,
  async (req, res): Promise<void> => {
    const itemId = parseInt(String(req.params.itemId), 10);
    if (!Number.isInteger(itemId) || itemId <= 0) {
      res.status(400).json({ error: "معرّف البند غير صالح" });
      return;
    }
    const line = await loadLine(itemId);
    if (!line) {
      res.status(404).json({ error: "البند غير موجود" });
      return;
    }
    const linked = await loadMaster(line.itemMasterId);
    const [candidates, unspsc] = await Promise.all([
      existingCandidates(line.description, line.partNo),
      searchUnspsc(line.description ?? line.partNo ?? "", { limit: 10 }),
    ]);
    res.json({
      line: {
        id: line.id,
        customerRfqId: line.customerRfqId,
        description: line.description,
        partNo: line.partNo,
        lineItem: line.lineItem,
        uom: line.uom,
        qty: line.qty,
      },
      linked,
      // The pending proposal the save path already created for this line, if any.
      pending: linked && linked.status === "pending" ? linked : null,
      candidates,
      unspsc,
    });
  },
);

// ── GET /customer-rfq/item-code/items?q= ─────────────────────────────────────
// Free-text search of the item master (code, description, part number).
router.get(
  "/customer-rfq/item-code/items",
  requireAuth,
  canEditItems,
  async (req, res): Promise<void> => {
    const q = String(req.query.q ?? "").trim();
    if (q.length < 2) {
      res.json({ query: q, items: [] });
      return;
    }
    const like = `%${q}%`;
    const rows = await db
      .select({
        id: itemMasterTable.id,
        code: itemMasterTable.code,
        status: itemMasterTable.status,
        displayDescription: itemMasterTable.displayDescription,
        partNo: itemMasterTable.partNo,
        uom: itemMasterTable.uom,
      })
      .from(itemMasterTable)
      .where(
        and(
          eq(itemMasterTable.status, "active"),
          or(
            ilike(itemMasterTable.code, like),
            ilike(itemMasterTable.displayDescription, like),
            ilike(itemMasterTable.partNo, like),
          ),
        ),
      )
      .orderBy(itemMasterTable.code)
      .limit(25);
    res.json({ query: q, items: rows });
  },
);

// ── GET /customer-rfq/item-code/unspsc?q= ────────────────────────────────────
// The UNSPSC commodity codeset, so an operator can pick a classification by
// code or by title instead of accepting the suggestion blind.
router.get(
  "/customer-rfq/item-code/unspsc",
  requireAuth,
  canEditItems,
  async (req, res): Promise<void> => {
    const q = String(req.query.q ?? "").trim();
    if (q.length < 2) {
      res.json({ query: q, codes: [] });
      return;
    }
    const like = `%${q}%`;
    const rows = await db
      .select({
        code: unspscCodeTable.code,
        title: unspscCodeTable.title,
        classTitle: unspscCodeTable.classTitle,
      })
      .from(unspscCodeTable)
      .where(or(ilike(unspscCodeTable.code, `${q}%`), ilike(unspscCodeTable.title, like)))
      .orderBy(unspscCodeTable.code)
      .limit(25);
    res.json({ query: q, codes: rows });
  },
);

// ── PATCH /customer-rfq/items/:itemId/item-code ──────────────────────────────
/**
 * Two shapes, never mixed:
 *   { itemMasterId }            link this line to an EXISTING active item
 *   { unspscCode, newItem:true } create the item for this line and allocate its
 *                                code (or approve the line's pending proposal)
 *
 * Nothing else on the line is touched.
 */
router.patch(
  "/customer-rfq/items/:itemId/item-code",
  requireAuth,
  canEditItems,
  async (req, res): Promise<void> => {
    const itemId = parseInt(String(req.params.itemId), 10);
    if (!Number.isInteger(itemId) || itemId <= 0) {
      res.status(400).json({ error: "معرّف البند غير صالح" });
      return;
    }
    const body = req.body as {
      itemMasterId?: unknown;
      unspscCode?: unknown;
      newItem?: unknown;
    };
    const line = await loadLine(itemId);
    if (!line) {
      res.status(404).json({ error: "البند غير موجود" });
      return;
    }

    const employeeId = req.session?.employeeId ?? null;
    const wantsNew = body.newItem === true || body.unspscCode != null;

    try {
      // ── Link an existing item ──────────────────────────────────────────────
      if (!wantsNew) {
        const masterId = Number(body.itemMasterId);
        if (!Number.isInteger(masterId) || masterId <= 0) {
          res.status(400).json({ error: "اختر صنفاً أو كود UNSPSC" });
          return;
        }
        const master = await loadMaster(masterId);
        if (!master) {
          res.status(404).json({ error: "الصنف غير موجود في السجل" });
          return;
        }
        if (master.status !== "active" || !master.code) {
          res.status(409).json({
            error: "هذا الصنف بلا كود بعد — اعتمد له كوداً أولاً",
          });
          return;
        }
        await db
          .update(customerRfqItemsTable)
          .set({ itemMasterId: master.id })
          .where(eq(customerRfqItemsTable.id, itemId));
        await db.insert(auditLogTable).values({
          action: "customer_rfq.item_code_linked",
          entityType: "customer_rfq",
          entityId: line.customerRfqId,
          employeeId,
          description: `Linked line ${itemId} to item ${master.code}`,
          ipAddress: req.ip,
          userAgent: req.get("user-agent"),
        });
        res.json({ itemId, itemMasterId: master.id, itemCode: master.code, created: false });
        return;
      }

      // ── Create the item and allocate its code ──────────────────────────────
      const unspsc = String(body.unspscCode ?? "").trim();
      if (!/^\d{8}$/.test(unspsc)) {
        res.status(400).json({ error: "كود UNSPSC لازم يكون 8 أرقام" });
        return;
      }
      const [ref] = await db
        .select({ code: unspscCodeTable.code })
        .from(unspscCodeTable)
        .where(eq(unspscCodeTable.code, unspsc));
      if (!ref) {
        res.status(400).json({ error: `الكود ${unspsc} غير موجود في دليل UNSPSC` });
        return;
      }

      const normalized = normalizeItemDescription(line.description);
      if (!normalized) {
        res.status(400).json({ error: "البند بلا توصيف — لا يمكن إنشاء صنف له" });
        return;
      }
      // One row per normalised item: reuse the line's existing row (the pending
      // proposal the save path created, or an item this description already
      // owns) instead of inserting a second one for the same item.
      const [existing] = await db
        .select({
          id: itemMasterTable.id,
          status: itemMasterTable.status,
          code: itemMasterTable.code,
        })
        .from(itemMasterTable)
        .where(eq(itemMasterTable.normalizedDescription, normalized));

      let masterId: number;
      if (existing) {
        if (existing.status === "active" && existing.code) {
          res.status(409).json({
            error: `هذا البند له صنف بكود ${existing.code} بالفعل — اربطه بدل إنشاء كود جديد`,
            itemMasterId: existing.id,
            itemCode: existing.code,
          });
          return;
        }
        masterId = existing.id;
      } else {
        const [created] = await db
          .insert(itemMasterTable)
          .values({
            code: null,
            partNo: null,
            unspscCode: null,
            proposedUnspscCode: unspsc,
            normalizedDescription: normalized,
            displayDescription: (line.description ?? "").trim().slice(0, 500),
            categoryId: line.categoryId,
            uom: line.uom,
            status: "pending",
            matchSource: "manual",
            sourceLine: (line.description ?? "").slice(0, 1000) || null,
            occurrences: 1,
          })
          .returning({ id: itemMasterTable.id });
        masterId = created.id;
      }

      const approved = await approveItemMaster(masterId, {
        unspscCode: unspsc,
        approvedBy: employeeId,
      });
      if (!approved) {
        res.status(404).json({ error: "تعذّر اعتماد الصنف" });
        return;
      }
      await db
        .update(customerRfqItemsTable)
        .set({ itemMasterId: masterId })
        .where(eq(customerRfqItemsTable.id, itemId));
      await db.insert(auditLogTable).values({
        action: "customer_rfq.item_code_created",
        entityType: "customer_rfq",
        entityId: line.customerRfqId,
        employeeId,
        description: `Allocated item code ${approved.code} (UNSPSC ${unspsc}) for line ${itemId}`,
        ipAddress: req.ip,
        userAgent: req.get("user-agent"),
      });
      res.json({
        itemId,
        itemMasterId: masterId,
        itemCode: approved.code,
        created: !existing,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(400).json({ error: message });
    }
  },
);

export default router;
