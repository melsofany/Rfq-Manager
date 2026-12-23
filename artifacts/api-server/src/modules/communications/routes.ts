import { createHmac, timingSafeEqual } from "node:crypto";
import { Router, type Request, type Response } from "express";
import { freezeOnDelivery } from "../rfq/attribution";
import {
  db,
  suppliersTable,
  whatsappChatsTable,
  whatsappReactionsTable,
  whatsappMediaTable,
  workOrderAssignmentsTable,
  purchaseOrdersTable,
  purchaseOrderItemsTable,
  poItemReceiptsTable,
  customerPosTable,
  customerPoItemsTable,
  customerPoItemDeliveriesTable,
  representativesTable,
  WORK_ORDER_KIND,
  rfqTable,
  rfqItemsTable,
  employeesTable,
  whatsappRfqLinksTable,
  whatsappPhoneLinksTable,
} from "@workspace/db";
import { eq, desc, sql, and, inArray, ne, isNotNull } from "drizzle-orm";
import {
  Whatsapp,
  PHONE_NUMBER_ID,
  WEBHOOK_VERIFY_TOKEN,
  isWhatsAppConfigured,
  sendWhatsAppText,
  sendWhatsAppInteractiveConfirmation,
  sendRepresentativeItemReceiptWhatsApp,
  sendRejectionReasonOptions,
  uploadWhatsAppMedia,
  sendRepMainMenu,
  sendRepPoPicker,
  sendRepItemPicker,
  sendRepItemAction,
  sendRepConfirm,
  sendDeliveryRejectionReasonOptions,
  CUSTOMER_REJECTION_REASONS,
  formatQty as formatWaQty,
} from "./service";
import { requireAuth } from "../../middlewares/auth";
import { logger } from "../../shared/logger";
import { REJECTION_REASONS } from "../po/receipts";
import { handleAiAssistantMessage, type WaInboundMessage } from "../ai-assistant/handler";
import { isAiAssistantPhone } from "../ai-assistant/config";
import multer from "multer";
const _upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

import { resolveCustomerPoLinks } from "../../shared/po-links";
import { guardFor } from "../../shared/permissions";
import { supplierByPhone } from "./supplier-requests";
import { applyWelcomeStatus } from "../../shared/supplier-welcome";
import { linkInboundMessage } from "./rfq-links";
import { matchQuotedMessage, wamidToken } from "./reply-quote";
import { splitPhoneCandidates, normalizeSinglePhone } from "../../shared/phone";

const router = Router();
router.use("/whatsapp", guardFor("/whatsapp"));

const WA_TOKEN = process.env.WHATSAPP_TOKEN;
const WA_PHONE_ID = PHONE_NUMBER_ID;
const WA_API_VERSION = "v22.0";

export function normalizePhone(phone: string): string {
  // Strip the invisible directional/formatting marks that paste in from
  // WhatsApp and browsers. A supplier whose stored phone carried one
  // (\u2066+201155351999) never matched the bare wa_id the webhook sends, so
  // their inbound rows were stored with supplier_id = NULL and the chat list —
  // which groups by (phone, supplier_id) — split one conversation in two.
  // eslint-disable-next-line no-control-regex
  let cleaned = phone
    .replace(/[\u2066\u2067\u2068\u2069\u200e\u200f\u202a\u202b\u202c\u202d\u202e]/g, "")
    .replace(/[\s\-()]/g, "")
    .replace(/^\+/, "");
  if (cleaned.startsWith("00")) cleaned = cleaned.slice(2);
  if (cleaned.length === 11 && cleaned.startsWith("0")) cleaned = "2" + cleaned;
  if (cleaned.length === 10 && cleaned.startsWith("1")) cleaned = "20" + cleaned;
  return cleaned;
}

/**
 * Canonical phone form: digits only, country code prefixed, no "+", no leading
 * "00", Egyptian local numbers expanded to international. Used to match a
 * representative across whatever format their phone was stored in (the
 * representatives API historically kept the "+", while Meta webhooks send a
 * bare "20…"). Two phones match iff their canonical forms are equal.
 */
function canonicalPhone(phone: string): string {
  // eslint-disable-next-line no-control-regex
  let cleaned = phone.replace(
    /[\u2066\u2067\u2068\u2069\u200e\u200f\u202a\u202b\u202c\u202d\u202e]/g,
    "",
  );
  cleaned = cleaned.replace(/[^\d]/g, "");
  if (cleaned.startsWith("00")) cleaned = cleaned.slice(2);
  if (cleaned.length === 11 && cleaned.startsWith("0")) cleaned = "2" + cleaned;
  if (cleaned.length === 10 && cleaned.startsWith("1")) cleaned = "20" + cleaned;
  return cleaned;
}

// ─── SSE: real-time push to connected browser clients ─────────────────────
const sseClients = new Set<Response>();

export function broadcastWaEvent(event: { type: string; phone?: string; [key: string]: unknown }) {
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const client of sseClients) {
    try {
      (client as Response).write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}

router.get("/whatsapp/events", requireAuth, (req, res): void => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();
  // 15s heartbeat: keeps the SSE stream alive behind Render's reverse proxy,
  // which otherwise closes idle connections before the old 25s interval fired.
  const hb = setInterval(() => {
    try {
      res.write(": heartbeat\n\n");
    } catch {
      clearInterval(hb);
      sseClients.delete(res);
    }
  }, 15000);
  sseClients.add(res);
  req.on("close", () => {
    clearInterval(hb);
    sseClients.delete(res);
  });
});

// ─── Webhook GET: Meta subscription handshake ─────────────────────────────
router.get("/webhook/whatsapp", (req, res): void => {
  if (!WEBHOOK_VERIFY_TOKEN) {
    res.status(500).json({ error: "WHATSAPP_VERIFY_TOKEN not configured" });
    return;
  }
  const mode = req.query["hub.mode"];
  const verifyToken = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode !== "subscribe" || typeof verifyToken !== "string" || typeof challenge !== "string") {
    res.status(403).json({ error: "Verification failed" });
    return;
  }
  let result: string | undefined;
  try {
    result = Whatsapp.get({
      "hub.mode": mode,
      "hub.verify_token": verifyToken,
      "hub.challenge": challenge,
    });
  } catch {
    result = undefined;
  }
  if (typeof result === "string") {
    logger.info("WhatsApp webhook verified by Meta");
    res.status(200).send(result);
  } else {
    res.status(403).json({ error: "Verification failed" });
  }
});

// Meta signs the exact request bytes, not a decoded or re-serialized JSON string.
export function isVerifiedWhatsAppWebhook(
  rawBody: Buffer | undefined,
  signature: string | undefined,
  appSecret: string,
): boolean {
  if (!rawBody || !signature || !/^sha256=[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = createHmac("sha256", appSecret).update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"));
}

router.post(
  "/webhook/whatsapp",
  async (req: Request & { rawBody?: Buffer }, res): Promise<void> => {
    const appSecret = process.env.WHATSAPP_APP_SECRET;
    if (!appSecret) {
      logger.error("WhatsApp webhook is not configured: missing WHATSAPP_APP_SECRET");
      res.sendStatus(503);
      return;
    }
    if (!isVerifiedWhatsAppWebhook(req.rawBody, req.get("x-hub-signature-256"), appSecret)) {
      logger.warn("WhatsApp webhook signature rejected");
      res.sendStatus(403);
      return;
    }
    // Preserve the current early acknowledgment of verified callbacks. A durable
    // inbox is needed before changing acknowledgment/retry behavior.
    res.sendStatus(200);
    try {
      await dispatchWebhookPayload(req.body as MetaWebhookBody);
    } catch (err) {
      logger.error({ err }, "WhatsApp webhook processing error");
    }
  },
);

// ─── Types for the raw Meta webhook body ─────────────────────────────────
interface MetaWebhookBody {
  object?: string;
  entry?: Array<{
    changes?: Array<{
      field?: string;
      value?: {
        metadata?: { phone_number_id?: string };
        messages?: ServerMessage[];
        contacts?: Array<{ wa_id?: string; profile?: { name?: string } }>;
        statuses?: Array<{
          id?: string;
          recipient_id?: string;
          status?: string;
          errors?: Array<{ code?: number; error_data?: { details?: string } }>;
        }>;
      };
    }>;
  }>;
}

/** Dispatch every notification in a verified Meta delivery. */
async function dispatchWebhookPayload(body: MetaWebhookBody): Promise<void> {
  if (body.object !== "whatsapp_business_account") return;
  for (const entry of body.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field !== "messages" || !change.value) continue;
      const { metadata, messages, contacts, statuses } = change.value;
      const phoneID = metadata?.phone_number_id ?? PHONE_NUMBER_ID;
      for (const message of messages ?? []) {
        const from = message.from;
        const name = contacts?.find((contact) => contact.wa_id === from)?.profile?.name;
        if (!message.id || !from) continue;
        try {
          if (message.type !== "reaction") await recordInboundAndAnswer(from, message, name);
          if (message.type === "reaction") {
            await handleReactionWebhook(from, message);
          } else if (await handleAiAssistantMessage(from, message as unknown as WaInboundMessage)) {
            logger.info({ from }, "AI assistant message handled");
          } else if (await handleRepMessage(from, message)) {
            logger.info({ from }, "Representative bot message handled");
          } else if (
            message.type === "interactive" &&
            (await handleWorkOrderButton(from, message))
          ) {
            logger.info({ from }, "Work-order interactive button handled");
          } else {
            await handleInboundMessage(phoneID, from, message, name);
          }
        } catch (err) {
          logger.error({ err, waMessageId: message.id }, "WhatsApp inbound message handling error");
        }
      }
      for (const { status, id, errors } of statuses ?? []) {
        if (!id || !status) continue;
        // A supplier welcome proves the number works only when it is delivered,
        // and proves it does not only on 131026 — the same rule the create flow
        // applies before it saves anything.
        try {
          await applyWelcomeStatus(id, status, errors?.[0]?.code ?? null);
        } catch (err) {
          logger.warn({ err, id, status }, "Could not apply the supplier welcome status");
        }
        if (status !== "failed") {
          logger.info({ id, status }, "WhatsApp status update");
          continue;
        }
        const errCode = errors?.[0]?.code;
        const errDetails = errors?.[0]?.error_data?.details;
        let failureReason = "فشل تسليم رسالة واتساب";
        if (errCode === 131042) {
          failureReason =
            "⚠️ فواتير واتساب بيزنس غير مسددة — يرجى تسوية الفاتورة على Meta Business لاستئناف إرسال الرسائل.";
        } else if (errCode === 131026) failureReason = "رقم المستلم غير مسجل على واتساب";
        else if (errCode === 131047) failureReason = "انتهت نافذة المحادثة (24 ساعة)";
        else if (errDetails) failureReason = errDetails;
        broadcastWaEvent({
          type: "delivery_failed",
          waMessageId: id,
          reason: failureReason,
          codes: errCode ? [errCode] : [],
        });
        try {
          await db.delete(whatsappChatsTable).where(eq(whatsappChatsTable.waMessageId, id));
        } catch (err) {
          logger.warn({ err, waMessageId: id }, "Could not remove failed delivery chat records");
        }
      }
    }
  }
}

interface ServerMessage {
  id: string;
  from: string;
  type: string;
  timestamp: string;
  text?: { body: string };
  image?: { id?: string; caption?: string; mime_type?: string };
  document?: { id?: string; filename?: string; mime_type?: string };
  audio?: { id?: string; mime_type?: string };
  video?: { id?: string; caption?: string; mime_type?: string };
  sticker?: { id?: string; mime_type?: string };
  reaction?: { message_id: string; emoji: string };
  interactive?: {
    type?: string;
    button_reply?: { id?: string; title?: string };
    list_reply?: { id?: string; title?: string; description?: string };
    nfm_reply?: { name?: string; body?: string; response_json?: string };
  };
  button?: { text?: string; payload?: string };
  location?: { latitude?: number; longitude?: number; name?: string; address?: string };
  contacts?: Array<{
    name?: { formatted_name?: string };
    phones?: Array<{ phone?: string; wa_id?: string }>;
  }>;
  order?: {
    catalog_id?: string;
    text?: string;
    product_items?: Array<{
      product_retailer_id?: string;
      quantity?: string;
      item_price?: string;
      currency?: string;
    }>;
  };
  system?: { body?: string; type?: string };
  context?: { id: string; from?: string }; // message being replied to
}

/**
 * Resolve the pending (or most recent) work_order_assignment for a phone,
 * optionally constrained to a specific PO line item. Whole-PO assignments
 * (legacy, poItemId null) are matched by representativePhone; per-item
 * assignments additionally match poItemId.
 */
async function findAssignment(
  phone: string,
  poItemId?: number,
): Promise<typeof workOrderAssignmentsTable.$inferSelect | undefined> {
  const target = canonicalPhone(phone);
  const candidates = await db.select().from(workOrderAssignmentsTable);
  return (
    candidates
      .filter((a) => canonicalPhone(a.representativePhone) === target)
      .filter((a) => a.status !== "received" && a.status !== "rejected")
      .filter((a) => (poItemId == null ? true : a.poItemId === poItemId))
      .sort((a, b) => b.id - a.id)[0] ?? undefined
  );
}

/**
 * Handle per-item goods-receipt buttons and the rejection-reason list.
 * Payloads:
 *   work_order_item:<poNo>:<poItemId>:received   → show confirmation (don't record yet)
 *   work_order_item:<poNo>:<poItemId>:rejected   → prompt for reason
 *   work_order_confirm_item:<poNo>:<poItemId>:received → record the receipt (confirm)
 *   work_order_cancel_item:<poNo>:<poItemId>     → re-send item action buttons (تراجع)
 *   work_order_reason:<poNo>:<poItemId>:<encodedReason>   (from the list reply)
 *
 * "received" (after confirm) creates a po_item_receipts row using the ordered
 * qty as both received and accepted (full receipt). "rejected" prompts for the
 * reason via a list; the chosen reason creates a receipt row with rejectedQty.
 */
async function handleWorkOrderItemButton(phone: string, msg: ServerMessage): Promise<boolean> {
  const buttonId = msg.interactive?.button_reply?.id;
  const listId = msg.interactive?.list_reply?.id;
  const payload = buttonId ?? listId ?? "";
  if (
    !payload.startsWith("work_order_item:") &&
    !payload.startsWith("work_order_reason:") &&
    !payload.startsWith("work_order_confirm_item:") &&
    !payload.startsWith("work_order_cancel_item:")
  ) {
    return false;
  }

  // work_order_cancel_item:<poNo>:<poItemId> → re-send the item action buttons.
  if (payload.startsWith("work_order_cancel_item:")) {
    const parts = payload.split(":");
    const poNo = parts[1];
    const poItemId = parseInt(parts[2], 10);
    if (!isFinite(poItemId)) {
      await sendWhatsAppText(phone, "تعذر تحديد البند المرتبط بهذا الزر.");
      return true;
    }
    await resendItemActionReceipt(phone, poNo, poItemId);
    return true;
  }

  // work_order_confirm_item:<poNo>:<poItemId>:received → record the receipt.
  if (payload.startsWith("work_order_confirm_item:")) {
    const parts = payload.split(":");
    const poNo = parts[1];
    const poItemId = parseInt(parts[2], 10);
    if (!isFinite(poItemId)) {
      await sendWhatsAppText(phone, "تعذر تحديد البند المرتبط بهذا الزر.");
      return true;
    }
    const created = await recordItemReceipt(poItemId, {
      receivedQtyFromOrdered: true,
      acceptedQtyFromOrdered: true,
    });
    await sendWhatsAppText(
      phone,
      created
        ? `تم تسجيل استلام البند في أمر الشراء ${poNo}.`
        : `تعذر العثور على البند في أمر الشراء ${poNo}.`,
    );
    return true;
  }

  // work_order_item:<poNo>:<poItemId>:<received|rejected>
  if (payload.startsWith("work_order_item:")) {
    const parts = payload.split(":");
    const poNo = parts[1];
    const poItemId = parseInt(parts[2], 10);
    const action = parts[3];
    if (!isFinite(poItemId)) {
      await sendWhatsAppText(phone, "تعذر تحديد البند المرتبط بهذا الزر.");
      return true;
    }
    if (action === "rejected") {
      await sendRejectionReasonOptions(phone, poNo, poItemId, REJECTION_REASONS);
      return true;
    }
    if (action === "received") {
      // Show a confirm/cancel step before recording.
      await sendRepConfirm(phone, {
        kind: "receipt",
        no: poNo,
        itemId: poItemId,
        action: "received",
      });
      return true;
    }
    return true;
  }

  // work_order_reason:<poNo>:<poItemId>:<encodedReason>
  const parts = payload.split(":");
  const poNo = parts[1];
  const poItemId = parseInt(parts[2], 10);
  const reason = decodeURIComponent(parts.slice(3).join(":"));
  if (!isFinite(poItemId)) {
    await sendWhatsAppText(phone, "تعذر تحديد البند المرتبط بهذا الرد.");
    return true;
  }
  const created = await recordItemReceipt(poItemId, {
    rejectedQtyFromOrdered: true,
    rejectionReason: reason,
  });
  await sendWhatsAppText(
    phone,
    created
      ? `تم تسجيل رفض البند في أمر الشراء ${poNo} — السبب: ${reason}.`
      : `تعذر العثور على البند في أمر الشراء ${poNo}.`,
  );
  return true;
}

/** Re-send the item action buttons (استلام/رفض/رجوع) for a receipt item. */
async function resendItemActionReceipt(
  phone: string,
  poNo: string,
  poItemId: number,
): Promise<void> {
  const [line] = await db
    .select({
      poId: purchaseOrderItemsTable.poId,
      description: purchaseOrderItemsTable.description,
      lineItem: purchaseOrderItemsTable.lineItem,
      qty: purchaseOrderItemsTable.qty,
      supplierName: suppliersTable.name,
      supplierAddress: suppliersTable.address,
      supplierPhone: suppliersTable.phone,
    })
    .from(purchaseOrderItemsTable)
    .leftJoin(suppliersTable, eq(purchaseOrderItemsTable.supplierId, suppliersTable.id))
    .where(eq(purchaseOrderItemsTable.id, poItemId));
  await sendRepItemAction(phone, {
    kind: "receipt",
    no: poNo,
    itemId: poItemId,
    poId: line?.poId ?? 0,
    label: [line?.lineItem, line?.description].filter(Boolean).join(" - ") || "بند",
    qty: formatWaQty(line?.qty),
    supplierName: line?.supplierName,
    supplierAddress: line?.supplierAddress,
    supplierPhone: line?.supplierPhone,
  });
}

/**
 * Inserts a po_item_receipts row for a supplier PO line and re-aggregates the
 * item's totals. Uses the ordered qty on the purchase_order_item as the basis
 * (full receipt / full rejection). Returns false when the line is not found.
 *
 * The representative-driven WhatsApp flow records a single full-qty event; for
 * partial shipments or cost adjustments the operator should use the receipt
 * screen in the portal (POST /po/:id/receipts) where qty/cost are explicit.
 */
export async function recordItemReceipt(
  poItemId: number,
  opts: {
    receivedQtyFromOrdered?: boolean;
    acceptedQtyFromOrdered?: boolean;
    rejectedQtyFromOrdered?: boolean;
    rejectionReason?: string;
  },
): Promise<boolean> {
  const [line] = await db
    .select({
      id: purchaseOrderItemsTable.id,
      poId: purchaseOrderItemsTable.poId,
      qty: purchaseOrderItemsTable.qty,
      lineItem: purchaseOrderItemsTable.lineItem,
      partNo: purchaseOrderItemsTable.partNo,
      customerPoItemId: purchaseOrderItemsTable.customerPoItemId,
      lineStatus: purchaseOrderItemsTable.lineStatus,
    })
    .from(purchaseOrderItemsTable)
    .where(eq(purchaseOrderItemsTable.id, poItemId));
  if (!line) return false;
  // A cancelled supplier line cannot be received/delivered. Treat it as a no-op
  // (the assignment was already wiped on cancel, but a rep could still have a
  // stale menu open) so the rep's "received"/"rejected" tap doesn't resurrect it.
  if (line.lineStatus === "cancelled") return false;

  const ordered = line.qty ? String(line.qty) : null;
  // The WhatsApp rep flow records a single full-qty event per line. To keep the
  // item's state authoritative (and avoid a "received" + "rejected" pair both
  // summing in and leaving the line in a misleading 'fulfilled' state), remove
  // any prior bot receipts for this line before inserting the new one. Portal-
  // entered receipts are preserved because they use a different receivedBy.
  await db
    .delete(poItemReceiptsTable)
    .where(
      and(eq(poItemReceiptsTable.poItemId, line.id), eq(poItemReceiptsTable.receivedBy, "واتساب")),
    );
  await db.insert(poItemReceiptsTable).values({
    poItemId: line.id,
    poId: line.poId,
    receivedQty: opts.receivedQtyFromOrdered ? ordered : null,
    acceptedQty: opts.acceptedQtyFromOrdered ? ordered : null,
    rejectedQty: opts.rejectedQtyFromOrdered ? ordered : null,
    rejectionReason: opts.rejectionReason ?? null,
    receiptStatus: opts.rejectedQtyFromOrdered ? "rejected" : "received",
    receivedBy: "واتساب",
  });

  // Re-aggregate the line's totals (mirrors the receipts endpoint logic).
  const rows = await db
    .select()
    .from(poItemReceiptsTable)
    .where(eq(poItemReceiptsTable.poItemId, line.id));
  const sum = (sel: (r: (typeof rows)[number]) => string | null) =>
    rows.reduce((acc, r) => acc + (sel(r) ? Number(sel(r)) : 0), 0);
  const received = sum((r) => r.receivedQty);
  const accepted = sum((r) => r.acceptedQty);
  const rejected = sum((r) => r.rejectedQty);

  // Weighted average actual cost across batches.
  let actualCost: number | null = null;
  const weighted = rows.reduce(
    (acc, r) => {
      const q = r.acceptedQty ? Number(r.acceptedQty) : 0;
      const c = r.actualCost ? Number(r.actualCost) : null;
      if (q > 0 && c != null) {
        acc.total += q * c;
        acc.weight += q;
      }
      return acc;
    },
    { total: 0, weight: 0 },
  );
  if (weighted.weight > 0) actualCost = weighted.total / weighted.weight;

  const orderedNum = ordered ? Number(ordered) : null;
  let lineStatus = "pending";
  if (accepted > 0) {
    lineStatus = orderedNum != null && accepted >= orderedNum ? "fulfilled" : "partial";
  } else if (rejected > 0) {
    lineStatus = "rejected";
  }

  await db
    .update(purchaseOrderItemsTable)
    .set({
      totalReceivedQty: String(received),
      totalAcceptedQty: String(accepted),
      totalRejectedQty: String(rejected),
      finalActualCost: actualCost != null ? String(actualCost) : null,
      lineStatus,
    })
    .where(eq(purchaseOrderItemsTable.id, line.id));

  // Mark the receipt work-order assignment as done so the rep menu's receipt
  // count drops to 0 (it counts assignments still in 'sent' status).
  const assignmentStatus = opts.acceptedQtyFromOrdered
    ? "received"
    : opts.rejectedQtyFromOrdered
      ? "rejected"
      : lineStatus;
  await db
    .update(workOrderAssignmentsTable)
    .set({ status: assignmentStatus, updatedAt: new Date() })
    .where(
      and(
        eq(workOrderAssignmentsTable.poItemId, line.id),
        eq(workOrderAssignmentsTable.kind, WORK_ORDER_KIND.RECEIPT),
      ),
    );

  // Auto-create a delivery work-order assignment when this supplier PO line is
  // linked to a customer PO item and the receipt was accepted (not rejected).
  // The representative can then deliver it to the customer via the bot menu.
  // Guarded: never allows delivering something that wasn't received.
  if (opts.acceptedQtyFromOrdered) {
    let customerPoItemId = line.customerPoItemId;
    // Fallback: supplier PO items created from a sheet lookup (no direct FK)
    // may still correspond to a customer PO with the same po number. Resolve
    // the matching customer_po_item by sheetPoNo + lineItem/partNo so the rep
    // can still deliver without a manual link.
    if (!customerPoItemId) {
      customerPoItemId = await resolveCustomerPoItemId(line.poId, line.lineItem, line.partNo);
      if (customerPoItemId) {
        // Persist the link so future receipts chain directly.
        await db
          .update(purchaseOrderItemsTable)
          .set({ customerPoItemId })
          .where(eq(purchaseOrderItemsTable.id, line.id));
      }
    }
    if (customerPoItemId) {
      try {
        await ensureDeliveryAssignment(line.id, line.poId, customerPoItemId);
      } catch (err) {
        logger.warn({ err, poItemId: line.id }, "Auto delivery-assignment creation failed");
      }
    }
  }
  // Notify connected portal clients so the receipts screen live-refreshes.
  broadcastWaEvent({
    type: "receipt_recorded",
    poId: line.poId,
    poItemId: line.id,
    lineStatus,
  });
  return true;
}

/**
 * Resolve a customer_po_item for a supplier PO line that has no direct FK link,
 * by matching the supplier PO's sheetPoNo to a customer PO's customerPoNo and
 * then matching the line's lineItem (or partNo) to one of that customer PO's
 * items. Returns the customer_po_item id, or null if no match.
 */
export async function resolveCustomerPoItemId(
  poId: number,
  lineItem: string | null,
  partNo: string | null,
  description: string | null = null,
): Promise<number | null> {
  // One shared ladder: FK-less lines are matched through the supplier PO's
  // number against the customer PO, then by lineItem / partNo / description.
  const { linkByLineId } = await resolveCustomerPoLinks([
    { id: poId, poId, customerPoItemId: null, lineItem, partNo, description },
  ]);
  return linkByLineId.get(poId)?.customerPoItemId ?? null;
}

/**
 * Create a delivery work-order assignment for a customer PO line linked to a
 * supplier PO item, reusing the representative from the receipt assignment if
 * available (so the same rep who received delivers), and resolving the
 * customerPoId from the customer_po_item. Idempotent: skips if an active
 * delivery assignment already exists for this customer_po_item_id.
 */
export async function ensureDeliveryAssignment(
  poItemId: number,
  poId: number,
  customerPoItemId: number,
): Promise<void> {
  // Resolve the owning customer PO + customer_po_item row.
  const [cpi] = await db
    .select({
      id: customerPoItemsTable.id,
      customerPoId: customerPoItemsTable.customerPoId,
      deliveryStatus: customerPoItemsTable.deliveryStatus,
    })
    .from(customerPoItemsTable)
    .where(eq(customerPoItemsTable.id, customerPoItemId));
  if (!cpi) return;
  // Already fully delivered/rejected — no new assignment needed.
  if (cpi.deliveryStatus === "delivered" || cpi.deliveryStatus === "rejected") return;

  // Already has an active delivery assignment? skip.
  const existing = await db
    .select({ id: workOrderAssignmentsTable.id })
    .from(workOrderAssignmentsTable)
    .where(
      and(
        eq(workOrderAssignmentsTable.customerPoItemId, customerPoItemId),
        eq(workOrderAssignmentsTable.kind, WORK_ORDER_KIND.DELIVERY),
      ),
    );
  if (existing.length > 0) return;

  // Inherit representative from the receipt assignment of the linked PO item.
  const [receiptAssign] = await db
    .select({
      repName: workOrderAssignmentsTable.representativeName,
      repPhone: workOrderAssignmentsTable.representativePhone,
      repId: workOrderAssignmentsTable.representativeId,
      hrEmployeeId: workOrderAssignmentsTable.hrEmployeeId,
    })
    .from(workOrderAssignmentsTable)
    .where(
      and(
        eq(workOrderAssignmentsTable.poItemId, poItemId),
        eq(workOrderAssignmentsTable.kind, WORK_ORDER_KIND.RECEIPT),
      ),
    )
    .orderBy(desc(workOrderAssignmentsTable.id));
  if (!receiptAssign) return; // no rep on record → wait for explicit assignment

  await db.insert(workOrderAssignmentsTable).values({
    poId,
    representativeId: receiptAssign.repId,
    representativeName: receiptAssign.repName,
    representativePhone: receiptAssign.repPhone,
    // Carry the HR link across. Without it the delivery task has no owner, so
    // the mobile app (which keys visibility on hr_employee_id) shows the rep
    // nothing to deliver even though the goods were received.
    hrEmployeeId: receiptAssign.hrEmployeeId,
    status: "sent",
    kind: WORK_ORDER_KIND.DELIVERY,
    customerPoId: cpi.customerPoId,
    customerPoItemId,
  });
}

// ─── Representative bot (menu-driven receipts & deliveries) ────────────────
// A registered representative interacting with the business number gets a
// menu-driven bot: any text → main menu; list replies drill into POs → items →
// action buttons. Non-reps fall through to the normal chat flow.

/** Is this phone number a registered, active representative? */
async function findRepresentative(phone: string) {
  const target = canonicalPhone(phone);
  const reps = await db.select().from(representativesTable);
  const rep = reps.find((r) => canonicalPhone(r.phone) === target);
  return rep && rep.isActive ? rep : undefined;
}

/** Count pending receipt + delivery assignments for a rep phone. */
async function countRepTasks(repPhone: string): Promise<{ receipt: number; delivery: number }> {
  const target = canonicalPhone(repPhone);
  const rows = await db
    .select({
      kind: workOrderAssignmentsTable.kind,
      status: workOrderAssignmentsTable.status,
      poItemId: workOrderAssignmentsTable.poItemId,
      customerPoItemId: workOrderAssignmentsTable.customerPoItemId,
      representativePhone: workOrderAssignmentsTable.representativePhone,
    })
    .from(workOrderAssignmentsTable);
  const mine = rows.filter((r) => canonicalPhone(r.representativePhone) === target);
  let receipt = 0;
  let delivery = 0;
  for (const r of mine) {
    if (r.kind === WORK_ORDER_KIND.DELIVERY) {
      if (r.status === "delivered" || r.status === "rejected") continue;
      delivery++;
    } else {
      if (r.status === "received" || r.status === "rejected") continue;
      receipt++;
    }
  }
  return { receipt, delivery };
}

/**
 * Group pending receipt assignments for a rep by supplier PO, returning the POs
 * with their pending item counts (for the PO picker list).
 */
async function repReceiptPoList(
  repPhone: string,
): Promise<Array<{ id: number; no: string; label: string; pendingItems: number }>> {
  const target = canonicalPhone(repPhone);
  const assigns = await db
    .select({
      poItemId: workOrderAssignmentsTable.poItemId,
      poId: workOrderAssignmentsTable.poId,
      status: workOrderAssignmentsTable.status,
      representativePhone: workOrderAssignmentsTable.representativePhone,
    })
    .from(workOrderAssignmentsTable)
    .where(eq(workOrderAssignmentsTable.kind, WORK_ORDER_KIND.RECEIPT));
  const active = assigns
    .filter((a) => canonicalPhone(a.representativePhone) === target)
    .filter((a) => a.poItemId && a.status !== "received" && a.status !== "rejected");
  const poIds = [...new Set(active.map((a) => a.poId))];
  if (poIds.length === 0) return [];
  const pos = await db
    .select({ id: purchaseOrdersTable.id, no: purchaseOrdersTable.sheetPoNo })
    .from(purchaseOrdersTable)
    .where(inArray(purchaseOrdersTable.id, poIds));
  return pos.map((po) => ({
    id: po.id,
    no: po.no,
    label: `أمر شراء`,
    pendingItems: active.filter((a) => a.poId === po.id).length,
  }));
}

/**
 * Group pending delivery assignments for a rep by customer PO. Each row is a
 * customer PO with pending delivery items. Only items whose linked supplier PO
 * line was *accepted* appear (no delivering what wasn't received).
 */
async function repDeliveryPoList(
  repPhone: string,
): Promise<Array<{ id: number; no: string; label: string; pendingItems: number }>> {
  const target = canonicalPhone(repPhone);
  const assigns = await db
    .select({
      customerPoId: workOrderAssignmentsTable.customerPoId,
      customerPoItemId: workOrderAssignmentsTable.customerPoItemId,
      status: workOrderAssignmentsTable.status,
      representativePhone: workOrderAssignmentsTable.representativePhone,
    })
    .from(workOrderAssignmentsTable)
    .where(eq(workOrderAssignmentsTable.kind, WORK_ORDER_KIND.DELIVERY));
  const active = assigns
    .filter((a) => canonicalPhone(a.representativePhone) === target)
    .filter(
      (a) =>
        a.customerPoId && a.customerPoItemId && a.status !== "delivered" && a.status !== "rejected",
    );
  const poIds = [...new Set(active.map((a) => a.customerPoId!))];
  if (poIds.length === 0) return [];
  const pos = await db
    .select({
      id: customerPosTable.id,
      no: customerPosTable.customerPoNo,
      name: customerPosTable.customerName,
    })
    .from(customerPosTable)
    .where(inArray(customerPosTable.id, poIds));
  return pos.map((po) => ({
    id: po.id,
    no: po.no,
    label: po.name || "أمر شراء عميل",
    pendingItems: active.filter((a) => a.customerPoId === po.id).length,
  }));
}

/** Pending receipt items for a supplier PO (not yet received/rejected). */
async function repReceiptItems(
  poId: number,
): Promise<Array<{ id: number; label: string; qty: string | null; statusHint: string }>> {
  const rows = await db
    .select({
      id: purchaseOrderItemsTable.id,
      description: purchaseOrderItemsTable.description,
      lineItem: purchaseOrderItemsTable.lineItem,
      qty: purchaseOrderItemsTable.qty,
      lineStatus: purchaseOrderItemsTable.lineStatus,
    })
    .from(purchaseOrderItemsTable)
    .where(eq(purchaseOrderItemsTable.poId, poId));
  const pending = rows.filter((r) => r.lineStatus === "pending" || r.lineStatus === "partial");
  return pending.map((r) => ({
    id: r.id,
    label: [r.lineItem, r.description].filter(Boolean).join(" - ") || "بند",
    qty: formatWaQty(r.qty),
    statusHint: r.lineStatus === "partial" ? "استلام جزئي" : "بانتظار الاستلام",
  }));
}

/**
 * Pending delivery items for a customer PO that THIS rep is assigned to deliver
 * and hasn't yet (not delivered/rejected). Only items with an active delivery
 * assignment for the rep appear — assignments are created only after the linked
 * supplier line was accepted, so an item the rep hasn't received is never shown
 * (no delivering what wasn't received).
 */
async function repDeliveryItems(
  customerPoId: number,
  repPhone: string,
): Promise<Array<{ id: number; label: string; qty: string | null; statusHint: string }>> {
  const target = canonicalPhone(repPhone);
  // Pending delivery assignments for this rep + customer PO.
  const assigns = await db
    .select({
      customerPoItemId: workOrderAssignmentsTable.customerPoItemId,
      status: workOrderAssignmentsTable.status,
      representativePhone: workOrderAssignmentsTable.representativePhone,
    })
    .from(workOrderAssignmentsTable)
    .where(
      and(
        eq(workOrderAssignmentsTable.kind, WORK_ORDER_KIND.DELIVERY),
        eq(workOrderAssignmentsTable.customerPoId, customerPoId),
      ),
    );
  const assignedItemIds = new Set(
    assigns
      .filter((a) => canonicalPhone(a.representativePhone) === target)
      .filter((a) => a.status !== "delivered" && a.status !== "rejected")
      .map((a) => a.customerPoItemId),
  );
  if (assignedItemIds.size === 0) return [];

  const rows = await db
    .select({
      id: customerPoItemsTable.id,
      description: customerPoItemsTable.description,
      lineItem: customerPoItemsTable.lineItem,
      qty: customerPoItemsTable.qty,
      deliveryStatus: customerPoItemsTable.deliveryStatus,
    })
    .from(customerPoItemsTable)
    .where(eq(customerPoItemsTable.customerPoId, customerPoId));
  const pending = rows.filter(
    (r) =>
      assignedItemIds.has(r.id) &&
      (r.deliveryStatus === "pending" || r.deliveryStatus === "partial"),
  );
  return pending.map((r) => ({
    id: r.id,
    label: [r.lineItem, r.description].filter(Boolean).join(" - ") || "بند",
    qty: formatWaQty(r.qty),
    statusHint: r.deliveryStatus === "partial" ? "تسليم جزئي" : "بانتظار التسليم",
  }));
}

/**
 * Handle an inbound message from a registered representative. Returns true if
 * handled (rep bot owns the message), false to let it fall through to the
 * normal chat flow. Triggers on: any text, or a list_reply/button_reply with a
 * `rep_` prefix.
 */
/**
 * Record EVERY inbound message once, at the dispatch point.
 *
 * Every handler the webhook tries before `handleInboundMessage` owns the
 * message it returns `true` for, so the persisting handler never sees it.
 * Making each interceptor remember to record itself failed three times in one
 * session — the bot's media path, the request pick, the representative bot — and
 * the symptom was identical and misleading every time: the menu appears to work
 * and then the conversation stops.
 *
 * Recording HERE, before any handler is consulted, means a new interceptor
 * cannot be silently invisible. Idempotent on `waMessageId`.
 *
 * This writes the DB row ONLY. Mirroring belongs to the handlers: only they
 * know which REQUEST the message belongs to, and a conversation is per request
 * — mirroring here as well would file the same message under a second,
 * context-free conversation.
 */
/**
 * The ONE description of what an inbound row holds.
 *
 * There are TWO writers for an inbound message — this early recorder and the
 * main `handleInboundMessage` — and they drifted: the early one wrote a row
 * WITHOUT `reply_to_message_id`, so the later writer saw the row already
 * present, skipped its own insert, and the reply link was lost. Measured live:
 * 51 inbound messages on 2026-11-14 with 0 reply links, against 2 of 6 the day
 * before.
 *
 * A field added to one writer but not the other disappears silently, so both
 * now build their values here. Add new inbound fields HERE, never at a call
 * site.
 */
function inboundChatValues(
  phone: string,
  msg: ServerMessage,
  senderName?: string | null,
  supplierId: number | null = null,
): typeof whatsappChatsTable.$inferInsert {
  const { body, mediaId, mediaType, mimeType, filename } = describeInboundBody(msg);
  return {
    waMessageId: msg.id,
    direction: "inbound",
    phone,
    supplierId,
    body,
    contactName: senderName?.trim() || null,
    mediaId,
    mediaType,
    mimeType,
    filename,
    replyToMessageId: msg.context?.id ?? null,
    isRead: false,
  };
}

async function recordInboundOnce(
  phone: string,
  msg: ServerMessage,
  senderName?: string | null,
): Promise<void> {
  if (!msg.id) return;
  // A message to the ASSISTANT is private: `/whatsapp` is the shared supplier
  // inbox, and the operator's own requests and reports must not appear in it.
  // Checked before the insert (not after dispatch) because this runs before any
  // handler is consulted.
  if (await isAiAssistantPhone(phone)) return;
  try {
    const existing = await db
      .select({ id: whatsappChatsTable.id })
      .from(whatsappChatsTable)
      .where(eq(whatsappChatsTable.waMessageId, msg.id))
      .limit(1);
    if (existing.length > 0) return;

    // Resolve the supplier the same way the unlinked list does: an operator's
    // decision about the number first, then every number written in the
    // supplier's phone fields. The old comparison took the whole field as one
    // string, so a supplier holding two numbers («a / b») never matched either.
    const matched = await supplierByPhone(phone);

    const [row] = await db
      .insert(whatsappChatsTable)
      .values(inboundChatValues(phone, msg, senderName, matched?.id ?? null))
      .returning({ id: whatsappChatsTable.id });
    // Which request the supplier is answering — read from the sends already
    // linked on this number. Best-effort: the message is the record.
    if (row) await linkInboundMessage(row.id);
    broadcastWaEvent({ type: "new_message", phone });
  } catch (err) {
    logger.warn({ err, phone }, "inbound record failed — non-fatal");
  }
}

/**
 * Record an inbound message, then answer it when Meta told us it withheld the
 * content.
 *
 * The verified webhook dispatcher calls this before handing off the message.
 */
async function recordInboundAndAnswer(
  phone: string,
  msg: ServerMessage,
  senderName?: string | null,
): Promise<void> {
  await recordInboundOnce(phone, msg, senderName);
  await answerUnsupportedOnce(phone, msg);
}

export async function handleRepMessage(phone: string, msg: ServerMessage): Promise<boolean> {
  const listId = msg.interactive?.list_reply?.id;
  const buttonId = msg.interactive?.button_reply?.id;
  const payload = listId ?? buttonId ?? "";
  const isRepPayload = payload.startsWith("rep_");
  const isText = msg.type === "text" && Boolean(msg.text?.body);

  // Only engage the bot for registered reps. If a rep sent a rep_ payload (from
  // a previous menu) always handle it; otherwise any text from a rep opens the
  // main menu.
  const rep = await findRepresentative(phone);
  if (!rep && !isRepPayload) return false;
  if (!rep && isRepPayload) {
    await sendWhatsAppText(phone, "هذا الرقم غير مسجل كمندوب. تواصل مع الإدارة.");
    return true;
  }
  // rep is defined from here on.

  if (isText && !isRepPayload) {
    // A number that is BOTH a registered rep and a SUPPLIER is in a two-way
    // business conversation: what they write has to reach the shared inbox,
    // where an employee answers it. The bot still owns explicit `rep_` taps
    // below and still answers media with its menu, but it must not swallow the
    // text — it was eating exactly the messages the employee was waiting for.
    //
    // A rep-only number keeps the menu-on-any-text entry point, which is how
    // the bot is opened at all.
    if (await supplierByPhone(phone)) return false;
    const counts = await countRepTasks(phone);
    await sendRepMainMenu(phone, counts);
    return true;
  }
  if (!isRepPayload) return false;

  // rep_menu:<kind>
  if (payload.startsWith("rep_menu:")) {
    const kind = payload.split(":")[1] as "receipt" | "delivery";
    if (kind === "receipt") {
      await sendRepPoPicker(phone, "receipt", await repReceiptPoList(phone));
    } else {
      await sendRepPoPicker(phone, "delivery", await repDeliveryPoList(phone));
    }
    return true;
  }
  // rep_po:<kind>:<poId>
  if (payload.startsWith("rep_po:")) {
    const [, kind, poIdStr] = payload.split(":");
    const poId = parseInt(poIdStr, 10);
    if (kind === "receipt") {
      await sendRepItemPicker(phone, "receipt", poId, await repReceiptItems(poId));
    } else {
      await sendRepItemPicker(phone, "delivery", poId, await repDeliveryItems(poId, phone));
    }
    return true;
  }
  // rep_item:<kind>:<poId>:<itemId> → action buttons
  if (payload.startsWith("rep_item:")) {
    const [, kind, poIdStr, itemIdStr] = payload.split(":");
    const poId = parseInt(poIdStr, 10);
    const itemId = parseInt(itemIdStr, 10);
    if (kind === "receipt") {
      // Resolve poNo + line label + supplier info.
      const [po] = await db
        .select({ no: purchaseOrdersTable.sheetPoNo })
        .from(purchaseOrdersTable)
        .where(eq(purchaseOrdersTable.id, poId));
      const [it] = await db
        .select({
          description: purchaseOrderItemsTable.description,
          lineItem: purchaseOrderItemsTable.lineItem,
          qty: purchaseOrderItemsTable.qty,
          supplierName: suppliersTable.name,
          supplierAddress: suppliersTable.address,
          supplierPhone: suppliersTable.phone,
        })
        .from(purchaseOrderItemsTable)
        .leftJoin(suppliersTable, eq(purchaseOrderItemsTable.supplierId, suppliersTable.id))
        .where(eq(purchaseOrderItemsTable.id, itemId));
      await sendRepItemAction(phone, {
        kind: "receipt",
        no: po?.no ?? poIdStr,
        itemId,
        poId,
        label: [it?.lineItem, it?.description].filter(Boolean).join(" - ") || "بند",
        qty: formatWaQty(it?.qty),
        supplierName: it?.supplierName,
        supplierAddress: it?.supplierAddress,
        supplierPhone: it?.supplierPhone,
      });
    } else {
      const [po] = await db
        .select({ no: customerPosTable.customerPoNo })
        .from(customerPosTable)
        .where(eq(customerPosTable.id, poId));
      const [it] = await db
        .select({
          description: customerPoItemsTable.description,
          lineItem: customerPoItemsTable.lineItem,
          qty: customerPoItemsTable.qty,
        })
        .from(customerPoItemsTable)
        .where(eq(customerPoItemsTable.id, itemId));
      await sendRepItemAction(phone, {
        kind: "delivery",
        no: po?.no ?? poIdStr,
        itemId,
        poId,
        label: [it?.lineItem, it?.description].filter(Boolean).join(" - ") || "بند",
        qty: formatWaQty(it?.qty),
      });
    }
    return true;
  }
  // rep_back:<target> — re-send the previous menu so the rep can navigate back.
  //   rep_back:menu        → main menu
  //   rep_back:po:<kind>   → PO picker
  //   rep_back:item:<kind>:<poId> → item picker (back from an item's action)
  if (payload.startsWith("rep_back:")) {
    const [, target, kind, poIdStr] = payload.split(":");
    if (target === "menu") {
      const counts = await countRepTasks(phone);
      await sendRepMainMenu(phone, counts);
    } else if (target === "po" && (kind === "receipt" || kind === "delivery")) {
      const pos =
        kind === "receipt" ? await repReceiptPoList(phone) : await repDeliveryPoList(phone);
      await sendRepPoPicker(phone, kind, pos);
    } else if (target === "item" && (kind === "receipt" || kind === "delivery")) {
      const poId = parseInt(poIdStr, 10);
      const items =
        kind === "receipt" ? await repReceiptItems(poId) : await repDeliveryItems(poId, phone);
      await sendRepItemPicker(phone, kind, poId, items);
    }
    return true;
  }
  return false;
}

/**
 * Handle per-item customer-delivery buttons and the customer-rejection list.
 * Payloads:
 *   work_order_delivery:<customerPoNo>:<customerPoItemId>:delivered → show confirmation
 *   work_order_delivery:<customerPoNo>:<customerPoItemId>:customer_rejected → prompt reason
 *   work_order_confirm_delivery:<customerPoNo>:<customerPoItemId>:delivered → record delivery (confirm)
 *   work_order_cancel_delivery:<customerPoNo>:<customerPoItemId> → re-send item action (تراجع)
 *   work_order_delivery_reason:<customerPoNo>:<customerPoItemId>:<reason>
 *
 * "delivered" (after confirm) creates a customer_po_item_deliveries row using
 * the ordered qty (full delivery). "customer_rejected" prompts for the reason;
 * the chosen reason creates a delivery row with rejectedByCustomerQty = ordered qty.
 * Guard: the customer_po_item must be linked to a supplier PO item whose line
 * was *accepted* (received) — no delivering what wasn't received.
 */
async function handleWorkOrderDeliveryButton(phone: string, msg: ServerMessage): Promise<boolean> {
  const buttonId = msg.interactive?.button_reply?.id;
  const listId = msg.interactive?.list_reply?.id;
  const payload = buttonId ?? listId ?? "";
  if (
    !payload.startsWith("work_order_delivery:") &&
    !payload.startsWith("work_order_delivery_reason:") &&
    !payload.startsWith("work_order_confirm_delivery:") &&
    !payload.startsWith("work_order_cancel_delivery:")
  ) {
    return false;
  }

  // work_order_cancel_delivery:<customerPoNo>:<customerPoItemId> → re-send item action.
  if (payload.startsWith("work_order_cancel_delivery:")) {
    const parts = payload.split(":");
    const customerPoNo = parts[1];
    const customerPoItemId = parseInt(parts[2], 10);
    if (!isFinite(customerPoItemId)) {
      await sendWhatsAppText(phone, "تعذر تحديد البند المرتبط بهذا الزر.");
      return true;
    }
    await resendItemActionDelivery(phone, customerPoNo, customerPoItemId);
    return true;
  }

  // work_order_confirm_delivery:<customerPoNo>:<customerPoItemId>:delivered → record.
  if (payload.startsWith("work_order_confirm_delivery:")) {
    const parts = payload.split(":");
    const customerPoNo = parts[1];
    const customerPoItemId = parseInt(parts[2], 10);
    if (!isFinite(customerPoItemId)) {
      await sendWhatsAppText(phone, "تعذر تحديد البند المرتبط بهذا الزر.");
      return true;
    }
    const created = await recordItemDelivery(customerPoItemId, { deliveredFromOrdered: true });
    await sendWhatsAppText(
      phone,
      created
        ? `تم تسجيل تسليم البند للعميل في أمر الشراء ${customerPoNo}.`
        : `تعذر تسجيل التسليم — تأكد أن البند قد استُلم من المورد أولاً.`,
    );
    return true;
  }

  // work_order_delivery:<customerPoNo>:<customerPoItemId>:<delivered|customer_rejected>
  if (payload.startsWith("work_order_delivery:")) {
    const parts = payload.split(":");
    const customerPoNo = parts[1];
    const customerPoItemId = parseInt(parts[2], 10);
    const action = parts[3];
    if (!isFinite(customerPoItemId)) {
      await sendWhatsAppText(phone, "تعذر تحديد البند المرتبط بهذا الزر.");
      return true;
    }
    if (action === "customer_rejected") {
      await sendDeliveryRejectionReasonOptions(
        phone,
        customerPoNo,
        customerPoItemId,
        CUSTOMER_REJECTION_REASONS,
      );
      return true;
    }
    if (action === "delivered") {
      // Show a confirm/cancel step before recording.
      await sendRepConfirm(phone, {
        kind: "delivery",
        no: customerPoNo,
        itemId: customerPoItemId,
        action: "delivered",
      });
      return true;
    }
    return true;
  }

  // work_order_delivery_reason:<customerPoNo>:<customerPoItemId>:<encodedReason>
  const parts = payload.split(":");
  const customerPoNo = parts[1];
  const customerPoItemId = parseInt(parts[2], 10);
  const reason = decodeURIComponent(parts.slice(3).join(":"));
  if (!isFinite(customerPoItemId)) {
    await sendWhatsAppText(phone, "تعذر تحديد البند المرتبط بهذا الرد.");
    return true;
  }
  const created = await recordItemDelivery(customerPoItemId, {
    customerRejectedFromOrdered: true,
    rejectionReason: reason,
  });
  await sendWhatsAppText(
    phone,
    created
      ? `تم تسجيل رفض العميل للبند في أمر الشراء ${customerPoNo} — السبب: ${reason}.`
      : `تعذر تسجيل الرفض — تأكد أن البند قد استُلم من المورد أولاً.`,
  );
  return true;
}

/** Re-send the item action buttons (تسليم/رفض العميل/رجوع) for a delivery item. */
async function resendItemActionDelivery(
  phone: string,
  customerPoNo: string,
  customerPoItemId: number,
): Promise<void> {
  const [line] = await db
    .select({
      customerPoId: customerPoItemsTable.customerPoId,
      description: customerPoItemsTable.description,
      lineItem: customerPoItemsTable.lineItem,
      qty: customerPoItemsTable.qty,
    })
    .from(customerPoItemsTable)
    .where(eq(customerPoItemsTable.id, customerPoItemId));
  await sendRepItemAction(phone, {
    kind: "delivery",
    no: customerPoNo,
    itemId: customerPoItemId,
    poId: line?.customerPoId ?? 0,
    label: [line?.lineItem, line?.description].filter(Boolean).join(" - ") || "بند",
    qty: formatWaQty(line?.qty),
  });
}

/**
 * Inserts a customer_po_item_deliveries row and re-aggregates the customer
 * PO item's delivery totals. Uses the ordered qty as the basis (full delivery
 * / full rejection). Returns false when the line is not found OR has not been
 * received from the supplier yet (no accepted supplier receipt on a linked
 * purchase_order_item).
 */
export async function recordItemDelivery(
  customerPoItemId: number,
  opts: {
    deliveredFromOrdered?: boolean;
    customerRejectedFromOrdered?: boolean;
    rejectionReason?: string;
  },
): Promise<boolean> {
  const [cpi] = await db
    .select({
      id: customerPoItemsTable.id,
      customerPoId: customerPoItemsTable.customerPoId,
      qty: customerPoItemsTable.qty,
      deliveryStatus: customerPoItemsTable.deliveryStatus,
    })
    .from(customerPoItemsTable)
    .where(eq(customerPoItemsTable.id, customerPoItemId));
  if (!cpi) return false;

  // Guard: confirm a linked supplier PO item was *accepted* (received).
  const [linked] = await db
    .select({
      lineStatus: purchaseOrderItemsTable.lineStatus,
      totalAcceptedQty: purchaseOrderItemsTable.totalAcceptedQty,
    })
    .from(purchaseOrderItemsTable)
    .where(eq(purchaseOrderItemsTable.customerPoItemId, customerPoItemId));
  if (!linked) return false;
  const accepted = linked.totalAcceptedQty ? Number(linked.totalAcceptedQty) : 0;
  if (accepted <= 0 || linked.lineStatus === "rejected" || linked.lineStatus === "cancelled")
    return false;

  const ordered = cpi.qty ? String(cpi.qty) : null;
  // A removed-from-PO (detached, customerPoId=null) item can no longer be
  // delivered to the customer.
  if (cpi.customerPoId == null) return false;
  // Mirror the receipt flow: a WhatsApp delivery action is a single full-qty
  // event, so VOID (never delete) the prior bot deliveries for this line before
  // inserting the new one — the latest action is authoritative, conflicting rows
  // don't both sum in, and the superseded rows keep their history.
  await db
    .update(customerPoItemDeliveriesTable)
    .set({ voided: true, voidedAt: new Date(), voidedByName: "واتساب" })
    .where(
      and(
        eq(customerPoItemDeliveriesTable.customerPoItemId, cpi.id),
        eq(customerPoItemDeliveriesTable.deliveredBy, "واتساب"),
        eq(customerPoItemDeliveriesTable.voided, false),
      ),
    );
  await db.insert(customerPoItemDeliveriesTable).values({
    customerPoItemId: cpi.id,
    customerPoId: cpi.customerPoId,
    deliveredQty: opts.deliveredFromOrdered ? ordered : null,
    rejectedByCustomerQty: opts.customerRejectedFromOrdered ? ordered : null,
    rejectionReason: opts.rejectionReason ?? null,
    deliveryStatus: opts.customerRejectedFromOrdered ? "rejected" : "delivered",
    deliveredBy: "واتساب",
  });
  if (opts.deliveredFromOrdered && ordered) {
    await db.transaction((tx) => freezeOnDelivery(tx, cpi.id));
  }

  // Re-aggregate (mirrors the deliveries endpoint logic) — voided rows never count.
  const rows = await db
    .select()
    .from(customerPoItemDeliveriesTable)
    .where(
      and(
        eq(customerPoItemDeliveriesTable.customerPoItemId, cpi.id),
        eq(customerPoItemDeliveriesTable.voided, false),
      ),
    );
  const sum = (sel: (r: (typeof rows)[number]) => string | null) =>
    rows.reduce((acc, r) => acc + (sel(r) ? Number(sel(r)) : 0), 0);
  const delivered = sum((r) => r.deliveredQty);
  const rejected = sum((r) => r.rejectedByCustomerQty);

  let status = "pending";
  if (rejected > 0 && delivered === 0) status = "rejected";
  else if (ordered != null && delivered >= Number(ordered)) status = "delivered";
  else if (delivered > 0) status = "partial";

  await db
    .update(customerPoItemsTable)
    .set({
      totalDeliveredQty: String(delivered),
      totalRejectedByCustomerQty: String(rejected),
      deliveryStatus: status,
    })
    .where(eq(customerPoItemsTable.id, cpi.id));

  // Mark the delivery assignment as done.
  await db
    .update(workOrderAssignmentsTable)
    .set({
      status: opts.customerRejectedFromOrdered ? "rejected" : "delivered",
      rejectionReason: opts.rejectionReason ?? null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(workOrderAssignmentsTable.customerPoItemId, cpi.id),
        eq(workOrderAssignmentsTable.kind, WORK_ORDER_KIND.DELIVERY),
      ),
    );
  return true;
}

/**
 * Apply the same side-effects the rep bot applies after a receipt is recorded:
 * mark the receipt work-order assignment done, chain a delivery assignment for
 * linked customer PO items, and broadcast a live-refresh event to portal
 * clients. Used by the manual POST /po/:id/receipts portal path so a portal
 * receipt has the same downstream effect as a rep WhatsApp receipt.
 */
export async function applyReceiptSideEffects(
  poId: number,
  poItemId: number,
  lineStatus: string,
): Promise<void> {
  // Mark the receipt work-order assignment as done so the rep menu count drops.
  const assignmentStatus =
    lineStatus === "fulfilled" ? "received" : lineStatus === "rejected" ? "rejected" : "received";
  await db
    .update(workOrderAssignmentsTable)
    .set({ status: assignmentStatus, updatedAt: new Date() })
    .where(
      and(
        eq(workOrderAssignmentsTable.poItemId, poItemId),
        eq(workOrderAssignmentsTable.kind, WORK_ORDER_KIND.RECEIPT),
      ),
    );

  // Chain a delivery assignment when the line was accepted and links to a customer PO item.
  if (lineStatus === "fulfilled" || lineStatus === "partial") {
    const [line] = await db
      .select({
        id: purchaseOrderItemsTable.id,
        lineItem: purchaseOrderItemsTable.lineItem,
        partNo: purchaseOrderItemsTable.partNo,
        customerPoItemId: purchaseOrderItemsTable.customerPoItemId,
      })
      .from(purchaseOrderItemsTable)
      .where(eq(purchaseOrderItemsTable.id, poItemId));
    if (line) {
      let customerPoItemId = line.customerPoItemId;
      if (!customerPoItemId) {
        customerPoItemId = await resolveCustomerPoItemId(poId, line.lineItem, line.partNo);
        if (customerPoItemId) {
          await db
            .update(purchaseOrderItemsTable)
            .set({ customerPoItemId })
            .where(eq(purchaseOrderItemsTable.id, line.id));
        }
      }
      if (customerPoItemId) {
        try {
          await ensureDeliveryAssignment(line.id, poId, customerPoItemId);
        } catch (err) {
          logger.warn({ err, poItemId }, "Auto delivery-assignment creation failed (portal)");
        }
      }
    }
  }

  broadcastWaEvent({ type: "receipt_recorded", poId, poItemId, lineStatus });
}

/**
 * Apply the same side-effects the rep bot applies after a delivery is recorded:
 * mark the delivery work-order assignment done and broadcast a live event.
 * Used by the manual POST /customer-po/:id/deliveries portal path so a portal
 * delivery has the same downstream effect as a rep WhatsApp delivery.
 */
export async function applyDeliverySideEffects(
  customerPoId: number,
  customerPoItemId: number,
  deliveryStatus: string,
): Promise<void> {
  await db
    .update(workOrderAssignmentsTable)
    .set({
      status: deliveryStatus === "rejected" ? "rejected" : "delivered",
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(workOrderAssignmentsTable.customerPoItemId, customerPoItemId),
        eq(workOrderAssignmentsTable.kind, WORK_ORDER_KIND.DELIVERY),
      ),
    );
  broadcastWaEvent({ type: "delivery_recorded", customerPoId, customerPoItemId, deliveryStatus });
}

async function handleWorkOrderButton(phone: string, msg: ServerMessage): Promise<boolean> {
  // Delivery flow (to customer) — checked first so delivery payloads don't
  // fall through to the receipt/legacy handlers.
  if (await handleWorkOrderDeliveryButton(phone, msg)) return true;
  // Per-item goods-receipt flow takes precedence over the legacy whole-PO flow.
  if (await handleWorkOrderItemButton(phone, msg)) return true;

  const payload = msg.interactive?.button_reply?.id;
  if (!payload?.startsWith("work_order:")) return false;
  const [, poNo, action, decision] = payload.split(":");
  const assignment = await findAssignment(phone);
  if (!assignment) {
    await sendWhatsAppText(phone, "تعذر العثور على أمر الشغل المرتبط بهذا الزر.");
    return true;
  }
  if (action === "received" || action === "rejected") {
    await db
      .update(workOrderAssignmentsTable)
      .set({ pendingAction: action, status: `pending_${action}`, updatedAt: new Date() })
      .where(eq(workOrderAssignmentsTable.id, assignment.id));
    await sendWhatsAppInteractiveConfirmation(phone, poNo, action);
    return true;
  }
  if (decision === "cancel") {
    await db
      .update(workOrderAssignmentsTable)
      .set({ pendingAction: null, status: "sent", updatedAt: new Date() })
      .where(eq(workOrderAssignmentsTable.id, assignment.id));
    await sendWhatsAppText(phone, "تم التراجع، ولم يتم تغيير حالة أمر الشغل.");
    return true;
  }
  if (decision === "confirm" && (action === "received" || action === "rejected")) {
    await db
      .update(workOrderAssignmentsTable)
      .set({ pendingAction: null, status: action, updatedAt: new Date() })
      .where(eq(workOrderAssignmentsTable.id, assignment.id));
    await sendWhatsAppText(
      phone,
      action === "received"
        ? `تم تأكيد استلام أمر الشغل ${poNo}.`
        : `تم تأكيد رفض أمر الشغل ${poNo}.`,
    );
    return true;
  }
  return true;
}

/**
 * Meta reports a message whose CONTENT it did not deliver: the type is one it
 * does not support (error 131051). Both of Meta's spellings arrive this way —
 * `unsupported` and the older `unknown` — and neither carries the message.
 */
const UNSUPPORTED_MESSAGE_TYPES = new Set(["unsupported", "unknown"]);

/**
 * Left-to-right isolate (LRI) and its terminator (PDI). Inside Arabic text the
 * bidi algorithm otherwise reorders an English run, and the operator sees the
 * words of the error scrambled rather than the error.
 */
const LRI = "\u2066";
const PDI = "\u2069";

type MetaInboundError = {
  code?: number | string;
  details?: string;
  title?: string;
  error_data?: { details?: string };
};

export function isUnsupportedInbound(msg: ServerMessage): boolean {
  const type = (msg as { type?: unknown }).type;
  return typeof type === "string" && UNSUPPORTED_MESSAGE_TYPES.has(type);
}

/**
 * Meta's OWN words for why the content was withheld, verbatim.
 *
 * Returns null when the payload carries no error block, so a message with no
 * stated reason gets no invented one.
 */
export function unsupportedInboundReason(
  msg: ServerMessage,
): { code: string | null; details: string | null } | null {
  const first = ((msg as { errors?: MetaInboundError[] }).errors ?? [])[0];
  if (!first) return null;
  const details = [first.details, first.error_data?.details].find((d) => (d ?? "").trim()) ?? null;
  const code = first.code == null || first.code === "" ? null : String(first.code);
  if (!code && !details) return null;
  return { code, details };
}

/**
 * The inbox line for a message whose content Meta never sent us.
 *
 * The old line — «⚠️ نوع رسالة غير مدعوم من واتساب (لم يُقرأ محتواها)» — told
 * the operator nothing they could act on. This one says who did what, what is
 * missing, and what to ask the sender to do, and appends Meta's error code and
 * details when the payload has them.
 */
export function describeUnsupportedInbound(msg: ServerMessage): string {
  const reason = unsupportedInboundReason(msg);
  const body =
    "⚠️ رسالة من نوع غير مدعوم على واتساب — المحتوى لم يصل. اطلب من المرسل إرسالها كنص عادي.";
  if (!reason) return body;
  // The Arabic sentence stands alone on its own line, and the technical detail
  // sits BELOW it. On one line the two directions collided: the operator read
  // «Message type is currently not — 131051 (كود الخطأ ... supported)», which is
  // bidi reordering, not our text. The English run is wrapped in an LTR isolate
  // (LRI … PDI) so it keeps its order even when the console collapses the
  // newline into a space.
  const detail = reason.details ? `${LRI}${reason.details}${PDI}` : null;
  if (reason.code && detail) return `${body}\nكود الخطأ ${reason.code} — ${detail}`;
  if (reason.code) return `${body}\nكود الخطأ ${reason.code}`;
  return detail ? `${body}\n${detail}` : body;
}

/**
 * Ask the sender to resend as text — at most ONCE per sender per day.
 *
 * One reply per message would turn a phone that keeps sending the same
 * unsupported type into a loop of our own making, so the cooldown is the loop
 * guard; the map only ever holds senders we answered in the last day.
 */
const UNSUPPORTED_REPLY_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const unsupportedReplySentAt = new Map<string, number>();

export const UNSUPPORTED_RESEND_AS_TEXT =
  "وصلتنا رسالة منك نوعها غير مدعوم على واتساب، ولم نتمكن من قراءة محتواها. برجاء إرسالها مرة أخرى كنص عادي.";

export function unsupportedReplyDue(phone: string, now: number = Date.now()): boolean {
  const key = normalizePhone(phone);
  if (!key) return false;
  const last = unsupportedReplySentAt.get(key);
  return last == null || now - last >= UNSUPPORTED_REPLY_COOLDOWN_MS;
}

export function markUnsupportedReplySent(phone: string, now: number = Date.now()): void {
  const key = normalizePhone(phone);
  if (!key) return;
  if (unsupportedReplySentAt.size >= 500) {
    // Entries whose cooldown already expired cannot block anything, so
    // forgetting them changes no answer and keeps the map bounded.
    for (const [k, at] of unsupportedReplySentAt) {
      if (now - at >= UNSUPPORTED_REPLY_COOLDOWN_MS) unsupportedReplySentAt.delete(k);
    }
  }
  unsupportedReplySentAt.set(key, now);
}

/** Test seam: the cooldown is module state, so each test starts from empty. */
export function clearUnsupportedReplyCooldown(): void {
  unsupportedReplySentAt.clear();
}

async function answerUnsupportedOnce(phone: string, msg: ServerMessage): Promise<void> {
  if (!isUnsupportedInbound(msg)) return;
  if (!unsupportedReplyDue(phone)) return;
  // The operator's own assistant thread is private and is not a supplier
  // conversation; nobody there is waiting to be told to resend as text.
  if (await isAiAssistantPhone(phone)) return;
  try {
    await sendWhatsAppText(phone, UNSUPPORTED_RESEND_AS_TEXT);
    markUnsupportedReplySent(phone);
    logger.info({ phone }, "WhatsApp unsupported message: asked the sender to resend as text");
  } catch (err) {
    // A failed courtesy reply must not swallow the message itself: the row is
    // already recorded and the operator still sees it in the inbox.
    logger.warn({ err, phone }, "WhatsApp unsupported-message auto-reply failed — non-fatal");
  }
}

/**
 * Describe an inbound WhatsApp message as the console should show it.
 *
 * Extracted so the supplier bot and the generic handler render a message the
 * SAME way. The bot answers before the generic handler runs, so it has to record
 * the message itself; two copies of this mapping would drift and the same
 * message would read differently depending on which path consumed it.
 */
export function describeInboundBody(msg: ServerMessage): {
  body: string;
  mediaId: string | null;
  mediaType: string | null;
  mimeType: string | null;
  filename: string | null;
} {
  let body: string;
  let mediaId: string | null = null;
  let mediaType: string | null = null;
  let mimeType: string | null = null;
  let filename: string | null = null;

  if (msg.type === "text" && msg.text) {
    body = msg.text.body;
  } else if (msg.type === "image" && msg.image) {
    body = `[صورة مرسلة]${msg.image.caption ? " — " + msg.image.caption : ""}`;
    mediaId = msg.image.id ?? null;
    mediaType = "image";
    mimeType = msg.image.mime_type ?? null;
  } else if (msg.type === "document" && msg.document) {
    body = `[مستند: ${msg.document.filename ?? "ملف"}]`;
    mediaId = msg.document.id ?? null;
    mediaType = "document";
    mimeType = msg.document.mime_type ?? null;
    filename = msg.document.filename ?? null;
  } else if (msg.type === "audio" && msg.audio) {
    body = "[رسالة صوتية]";
    mediaId = msg.audio.id ?? null;
    mediaType = "audio";
    mimeType = msg.audio.mime_type ?? null;
  } else if (msg.type === "video" && msg.video) {
    body = `[فيديو]${msg.video.caption ? " — " + msg.video.caption : ""}`;
    mediaId = msg.video.id ?? null;
    mediaType = "video";
    mimeType = msg.video.mime_type ?? null;
  } else if (msg.type === "sticker" && msg.sticker) {
    // Stickers arrive as image/webp media — render as an image.
    body = "[ملصق]";
    mediaId = msg.sticker.id ?? null;
    mediaType = "image";
    mimeType = msg.sticker.mime_type ?? "image/webp";
  } else if (msg.type === "location" && msg.location) {
    const { latitude, longitude, name, address } = msg.location;
    const label = name || address ? ` (${name ?? ""}${address ? " — " + address : ""})`.trim() : "";
    body = `📍 موقع${label}: ${latitude ?? ""}, ${longitude ?? ""}`;
    if (latitude != null && longitude != null)
      body += ` — https://maps.google.com/?q=${latitude},${longitude}`;
  } else if (msg.type === "contacts" && msg.contacts?.length) {
    body =
      "👤 جهة اتصال:\n" +
      msg.contacts
        .map((c) => {
          const nm = c.name?.formatted_name ?? "";
          const nums = (c.phones ?? []).map((p) => p.phone ?? p.wa_id ?? "").filter(Boolean);
          return `${nm}${nums.length ? " — " + nums.join("، ") : ""}`.trim();
        })
        .join("\n");
  } else if (msg.type === "button" && msg.button) {
    body = `🔘 رد على زر: ${msg.button.text ?? msg.button.payload ?? ""}`;
  } else if (msg.type === "interactive" && msg.interactive) {
    const ir = msg.interactive;
    if (ir.list_reply)
      body = `📋 ${ir.list_reply.title ?? ""}${ir.list_reply.description ? " — " + ir.list_reply.description : ""}`;
    else if (ir.nfm_reply)
      body = `📝 ${ir.nfm_reply.name ?? "نموذج"}: ${ir.nfm_reply.body ?? ir.nfm_reply.response_json ?? ""}`;
    else body = `🔘 رد تفاعلي: ${ir.button_reply?.title ?? ""}`;
  } else if (msg.type === "order" && msg.order) {
    const items = msg.order.product_items ?? [];
    body =
      `🛒 طلب${msg.order.text ? " — " + msg.order.text : ""}:\n` +
      items
        .map(
          (it) =>
            `${it.quantity ?? "1"} × ${it.product_retailer_id ?? "منتج"}${it.item_price ? ` (${it.currency ?? ""} ${it.item_price})` : ""}`,
        )
        .join("\n");
  } else if (msg.type === "reaction" && msg.reaction) {
    // A reaction is a reply to a message, not a message. Rendering the raw type
    // as text put the literal words «رسالة من نوع: reaction» in the operator's
    // inbox; the emoji and the message it answers are what they can act on.
    const emoji = msg.reaction.emoji ?? "";
    body = emoji ? `↩️ تفاعل ${emoji}` : "↩️ تفاعل على رسالة";
  } else if (msg.type === "system" && msg.system) {
    // `??` is wrong here: WhatsApp sends an EMPTY STRING, not undefined, so
    // `"" ?? fallback` is `""` and the operator gets a bare «ℹ️ » with nothing
    // after it. Pick the first non-blank value instead.
    const sys = [msg.system.body, msg.system.type].find((v) => (v ?? "").trim());
    body = `ℹ️ ${sys ?? "رسالة نظام من واتساب"}`;
  } else if (msg.type === "system") {
    body = "ℹ️ رسالة نظام من واتساب";
  } else if (isUnsupportedInbound(msg)) {
    body = describeUnsupportedInbound(msg);
  } else {
    // NEVER put the raw type token in the body. It is our own diagnostic and it
    // reached the operator as a message («الرساله مش واضحه؟» was a reply to it).
    // Say that something arrived and could not be interpreted — which is the
    // truth, and is actionable — instead of naming an internal enum.
    body = "⚠️ رسالة غير مفهومة — أرسل نصًا أو مرفقًا";
  }
  return { body, mediaId, mediaType, mimeType, filename };
}

async function handleInboundMessage(
  phoneID: string,
  phone: string,
  msg: ServerMessage,
  senderName: string | undefined,
): Promise<void> {
  const waMessageId = msg.id;
  const { mediaId, mimeType } = describeInboundBody(msg);

  const allSuppliers = await db.select().from(suppliersTable);
  const target = normalizePhone(phone);
  const matchedSupplier = allSuppliers.find(
    (s) => s.phone != null && normalizePhone(s.phone) === target,
  );

  // `recordInboundOnce` runs before dispatch and has usually written the row
  // already. Returning here would skip the MIRROR — so the console would show
  // nothing at all, which is the opposite of the point. The row is inserted
  // only when absent; the mirror below always runs.
  const existing = await db
    .select({ id: whatsappChatsTable.id })
    .from(whatsappChatsTable)
    .where(eq(whatsappChatsTable.waMessageId, waMessageId))
    .limit(1);

  if (existing.length === 0) {
    // One description of an inbound row, shared with `recordInboundOnce`, so a
    // field can never be written by one path and dropped by the other.
    await db
      .insert(whatsappChatsTable)
      .values(inboundChatValues(phone, msg, senderName, matchedSupplier?.id ?? null));
  }

  try {
    await Whatsapp.markAsRead(phoneID, waMessageId);
  } catch {
    /* non-critical */
  }

  // Cache media binary in background so it survives Meta's 30-day expiry
  if (mediaId) {
    void downloadAndStoreMedia(mediaId, mimeType ?? "application/octet-stream");
  }

  logger.info(
    { from: phone, type: msg.type, supplier: matchedSupplier?.name },
    "WhatsApp inbound message saved",
  );
  broadcastWaEvent({ type: "new_message", phone, senderName });
}

// ─── Background: download + store media binary ─────────────────────────
async function downloadAndStoreMedia(
  mediaId: string,
  fallbackMime: string,
): Promise<Buffer | null> {
  try {
    // Already cached: hand the bytes back so a caller that NEEDS them (the
    // console mirror) does not download the same file twice.
    const existing = await db
      .select({ data: whatsappMediaTable.data })
      .from(whatsappMediaTable)
      .where(eq(whatsappMediaTable.waMediaId, mediaId))
      .limit(1);
    if (existing.length > 0) return (existing[0].data as Buffer) ?? null;

    const metaRes = await Whatsapp.$$apiFetch$$(
      `https://graph.facebook.com/${WA_API_VERSION}/${mediaId}`,
    );
    if (!metaRes.ok) return null;
    const metaData = (await metaRes.json()) as { url?: string; mime_type?: string };
    if (!metaData.url) return null;

    const mediaRes = await Whatsapp.$$apiFetch$$(metaData.url);
    if (!mediaRes.ok) return null;
    const buffer = Buffer.from(await mediaRes.arrayBuffer());

    await db
      .insert(whatsappMediaTable)
      .values({
        waMediaId: mediaId,
        data: buffer,
        mimeType: metaData.mime_type ?? fallbackMime,
      })
      .onConflictDoNothing();

    logger.info({ mediaId, bytes: buffer.length }, "WhatsApp media cached to DB");
    return buffer;
  } catch (err) {
    logger.warn({ err, mediaId }, "Background media cache failed (non-critical)");
    return null;
  }
}

// ─── Handle reaction webhook ──────────────────────────────────────────────
async function handleReactionWebhook(from: string, msg: ServerMessage): Promise<void> {
  const phone = normalizePhone(from);
  const reaction = msg.reaction;
  if (!reaction) return;
  const { message_id: waMessageId, emoji } = reaction;

  if (!emoji || emoji.trim() === "") {
    // Remove reaction
    await db
      .delete(whatsappReactionsTable)
      .where(
        and(
          eq(whatsappReactionsTable.waMessageId, waMessageId),
          eq(whatsappReactionsTable.reactorPhone, phone),
        ),
      );
  } else {
    // Upsert reaction
    await db
      .insert(whatsappReactionsTable)
      .values({
        waMessageId,
        reactorPhone: phone,
        emoji,
      })
      .onConflictDoUpdate({
        target: [whatsappReactionsTable.waMessageId, whatsappReactionsTable.reactorPhone],
        set: { emoji },
      });
  }
  broadcastWaEvent({ type: "reaction", waMessageId, reactorPhone: phone, emoji });
  logger.info({ waMessageId, phone, emoji }, "WhatsApp reaction processed");
}

// ─── GET /api/whatsapp/media/:mediaId ────────────────────────────────────
router.get("/whatsapp/media/:mediaId", requireAuth, async (req, res): Promise<void> => {
  const mediaId = req.params.mediaId as string;
  if (!isWhatsAppConfigured) {
    res.status(503).json({ error: "WhatsApp not configured" });
    return;
  }
  try {
    // Try DB cache first (avoids Meta 30-day expiry)
    const cached = await db
      .select()
      .from(whatsappMediaTable)
      .where(eq(whatsappMediaTable.waMediaId, mediaId))
      .limit(1);
    if (cached.length > 0) {
      res.setHeader("Content-Type", cached[0].mimeType);
      res.setHeader("Cache-Control", "private, max-age=86400");
      res.send(cached[0].data);
      return;
    }

    // Fallback: fetch from Meta and store for next time
    const metaRes = await Whatsapp.$$apiFetch$$(
      `https://graph.facebook.com/${WA_API_VERSION}/${mediaId}`,
    );
    const metaData = (await metaRes.json()) as { url?: string; mime_type?: string; error?: object };
    if (!metaRes.ok || !metaData.url) {
      res.status(404).json({ error: "Media not found", detail: metaData.error });
      return;
    }
    const mediaRes = await Whatsapp.$$apiFetch$$(metaData.url);
    if (!mediaRes.ok) {
      res.status(404).json({ error: "Media download failed" });
      return;
    }
    const buffer = Buffer.from(await mediaRes.arrayBuffer());
    const mime = metaData.mime_type || "application/octet-stream";

    // Store in DB (fire-and-forget)
    void db
      .insert(whatsappMediaTable)
      .values({ waMediaId: mediaId, data: buffer, mimeType: mime })
      .onConflictDoNothing();

    res.setHeader("Content-Type", mime);
    res.setHeader("Cache-Control", "private, max-age=86400");
    res.send(buffer);
  } catch (err) {
    logger.error({ err, mediaId }, "Failed to proxy WhatsApp media");
    res.status(500).json({ error: "Failed to fetch media" });
  }
});

// ─── GET /api/whatsapp/chats ──────────────────────────────────────────────
router.get("/whatsapp/chats", requireAuth, async (req, res): Promise<void> => {
  // Grouped by PHONE ALONE. Grouping by (phone, supplier_id) split one
  // conversation in two whenever a message arrived with supplier_id = NULL
  // beside outbound rows carrying the supplier — the supplier's thread showed
  // up twice with its history halved. The supplier is resolved per phone from
  // whichever row carries it, not from the grouping key.
  const rows = await db
    .select({
      phone: whatsappChatsTable.phone,
      // Any non-null supplier id seen on this phone's rows.
      supplierId: sql<number | null>`MAX(${whatsappChatsTable.supplierId})`,
      // Most recent non-null WhatsApp profile name for this phone. Outbound
      // rows carry no name, so filter them out before picking the latest.
      contactName: sql<
        string | null
      >`(array_agg(${whatsappChatsTable.contactName} ORDER BY ${whatsappChatsTable.createdAt} DESC) FILTER (WHERE ${whatsappChatsTable.contactName} IS NOT NULL))[1]`,
      lastMessage: sql<string>`(array_agg(${whatsappChatsTable.body} ORDER BY ${whatsappChatsTable.createdAt} DESC))[1]`,
      lastAt: sql<Date>`MAX(${whatsappChatsTable.createdAt})`,
      lastInboundAt: sql<Date | null>`MAX(${whatsappChatsTable.createdAt}) FILTER (WHERE ${whatsappChatsTable.direction} = 'inbound')`,
      unread: sql<number>`COUNT(*) FILTER (WHERE ${whatsappChatsTable.direction} = 'inbound' AND ${whatsappChatsTable.isRead} = false)`,
    })
    .from(whatsappChatsTable)
    .groupBy(whatsappChatsTable.phone)
    .orderBy(sql`MAX(${whatsappChatsTable.createdAt}) DESC`);

  // Resolve each phone's supplier name in ONE query rather than a join on a
  // nullable column, so a phone whose supplier_id appears on only some rows
  // still gets its name.
  const supplierIds = [
    ...new Set(rows.map((r) => r.supplierId).filter((x): x is number => x != null)),
  ];
  const nameById = new Map<number, string>();
  if (supplierIds.length > 0) {
    const sups = await db
      .select({ id: suppliersTable.id, name: suppliersTable.name })
      .from(suppliersTable)
      .where(inArray(suppliersTable.id, supplierIds));
    for (const sp of sups) nameById.set(sp.id, sp.name);
  }

  res.json(
    rows.map((r) => ({
      ...r,
      supplierName: r.supplierId != null ? (nameById.get(r.supplierId) ?? null) : null,
    })),
  );
});

// ─── GET /api/whatsapp/chats/:phone ──────────────────────────────────────
router.get("/whatsapp/chats/:phone", requireAuth, async (req, res): Promise<void> => {
  const phone = req.params.phone as string;
  const messages = await db
    .select()
    .from(whatsappChatsTable)
    .where(eq(whatsappChatsTable.phone, phone))
    .orderBy(desc(whatsappChatsTable.createdAt))
    .limit(200);
  // Mark the conversation read. Only the unread rows: rewriting every message on
  // the number turned a chat open into a wide UPDATE that deadlocked against the
  // WhatsApp ingest writer and timed out under load (500 on GET /whatsapp/chats/:phone).
  await db
    .update(whatsappChatsTable)
    .set({ isRead: true })
    .where(and(eq(whatsappChatsTable.phone, phone), eq(whatsappChatsTable.isRead, false)));

  // Attach reactions to each message
  const msgIds = messages.map((m) => m.waMessageId).filter(Boolean) as string[];
  const reactionMap = new Map<string, Array<{ reactorPhone: string; emoji: string }>>();
  if (msgIds.length > 0) {
    const reactions = await db
      .select()
      .from(whatsappReactionsTable)
      .where(inArray(whatsappReactionsTable.waMessageId, msgIds));
    for (const r of reactions) {
      const list = reactionMap.get(r.waMessageId) ?? [];
      list.push({ reactorPhone: r.reactorPhone, emoji: r.emoji });
      reactionMap.set(r.waMessageId, list);
    }
  }

  // Which request each message is about, with how we know. The console marks a
  // request number printed in the message itself differently from a reply that
  // follows the last send — the second is an inference and must read as one.
  const messageIds = messages.map((m) => m.id);
  const linkRows = messageIds.length
    ? await db
        .select({
          messageId: whatsappRfqLinksTable.messageId,
          rfqId: whatsappRfqLinksTable.rfqId,
          rfqNo: rfqTable.internalRfqNo,
          method: whatsappRfqLinksTable.method,
          confidence: whatsappRfqLinksTable.confidence,
        })
        .from(whatsappRfqLinksTable)
        .innerJoin(rfqTable, eq(rfqTable.id, whatsappRfqLinksTable.rfqId))
        .where(inArray(whatsappRfqLinksTable.messageId, messageIds))
    : [];
  const linkByMessage = new Map(linkRows.map((l) => [l.messageId, l]));

  const enriched = messages.reverse().map((m) => {
    const link = linkByMessage.get(m.id);
    return {
      ...m,
      reactions: m.waMessageId ? (reactionMap.get(m.waMessageId) ?? []) : [],
      rfqId: link?.rfqId ?? null,
      rfqNo: link?.rfqNo ?? null,
      rfqLinkMethod: link?.method ?? null,
      rfqLinkConfidence: link?.confidence ?? null,
    };
  });
  res.json(enriched);
});

// ─── GET /api/whatsapp/chats/:phone/quoted?waMessageId=… ──────────────────
// Resolve the message a reply quotes when it is NOT in the 200-message page the
// console loads. The quote is a `wamid`; it is matched exactly first, then by
// its inner token, because the same message can carry more than one wamid
// (phone-scoped vs BSUID-scoped) — the case Chatwoot's InReplyToMessageFinder
// exists for. An ambiguous token resolves to nothing rather than to a guess.
//
// The id travels as a QUERY parameter, not a path segment: a wamid is base64
// and contains `/`, `+` and `=`, which a path segment would split or mangle.
router.get("/whatsapp/chats/:phone/quoted", requireAuth, async (req, res): Promise<void> => {
  const phone = req.params.phone as string;
  const target = (req.query.waMessageId as string | undefined) ?? "";
  if (!target) {
    res.status(400).json({ error: "waMessageId is required" });
    return;
  }
  // Scoped to the conversation: a wamid from another supplier's thread must
  // not be readable here even by an authenticated employee.
  const rows = await db
    .select()
    .from(whatsappChatsTable)
    .where(eq(whatsappChatsTable.phone, phone))
    .orderBy(desc(whatsappChatsTable.createdAt))
    .limit(2000);
  const found = matchQuotedMessage(target, rows);
  if (!found) {
    // `not_stored` = we could derive the id's token, so the message simply was
    // never recorded (the 2,980-row gap). `unresolvable` = the id itself is not
    // something we can key on. The console says which, instead of a blanket
    // «رسالة غير موجودة» that reads as a bug.
    res.json({ found: false, reason: wamidToken(target) ? "not_stored" : "unresolvable" });
    return;
  }
  res.json({ found: true, message: { ...found, reactions: [] } });
});

// ─── POST /api/whatsapp/react ─────────────────────────────────────────────
router.post("/whatsapp/react", requireAuth, async (req, res): Promise<void> => {
  const { waMessageId, toPhone, emoji } = req.body as {
    waMessageId: string;
    toPhone: string;
    emoji: string;
  };
  if (!waMessageId || !toPhone) {
    res.status(400).json({ error: "waMessageId and toPhone are required" });
    return;
  }
  if (!isWhatsAppConfigured) {
    res.status(503).json({ error: "WhatsApp not configured" });
    return;
  }
  try {
    // Send reaction via Meta API
    await Whatsapp.$$apiFetch$$(
      `https://graph.facebook.com/${WA_API_VERSION}/${WA_PHONE_ID}/messages`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: toPhone,
          type: "reaction",
          reaction: { message_id: waMessageId, emoji: emoji ?? "" },
        }),
      },
    );

    // Persist locally (reactorPhone = "me" = our account)
    if (emoji && emoji.trim() !== "") {
      await db
        .insert(whatsappReactionsTable)
        .values({
          waMessageId,
          reactorPhone: "me",
          emoji,
        })
        .onConflictDoUpdate({
          target: [whatsappReactionsTable.waMessageId, whatsappReactionsTable.reactorPhone],
          set: { emoji },
        });
    } else {
      await db
        .delete(whatsappReactionsTable)
        .where(
          and(
            eq(whatsappReactionsTable.waMessageId, waMessageId),
            eq(whatsappReactionsTable.reactorPhone, "me"),
          ),
        );
    }

    broadcastWaEvent({ type: "reaction", waMessageId, reactorPhone: "me", emoji });
    res.json({ ok: true });
  } catch (err) {
    logger.error({ err, waMessageId }, "Failed to send WhatsApp reaction");
    res.status(500).json({ error: "Failed to send reaction" });
  }
});

// ─── POST /api/whatsapp/send ──────────────────────────────────────────────
router.post("/whatsapp/send", requireAuth, async (req, res): Promise<void> => {
  const { phone, message, supplierId, replyToWaMessageId } = req.body as {
    phone: string;
    message: string;
    supplierId?: number;
    replyToWaMessageId?: string;
  };
  if (!phone || !message) {
    res.status(400).json({ error: "phone and message are required" });
    return;
  }
  const normalized = normalizePhone(phone);
  let outboundWaId: string | null = null;
  try {
    if (replyToWaMessageId && isWhatsAppConfigured) {
      // Send with reply context using Meta API directly
      const apiBody = JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: normalized,
        context: { message_id: replyToWaMessageId },
        type: "text",
        text: { body: message, preview_url: false },
      });
      const r = await Whatsapp.$$apiFetch$$(
        `https://graph.facebook.com/${WA_API_VERSION}/${WA_PHONE_ID}/messages`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: apiBody },
      );
      const data = (await r.json()) as { messages?: Array<{ id: string }>; error?: unknown };
      if (!r.ok || data.error) throw new Error(`WhatsApp API error: ${JSON.stringify(data.error)}`);
      outboundWaId = data.messages?.[0]?.id ?? null;
    } else {
      outboundWaId = await sendWhatsAppText(phone, message);
    }
    if (!outboundWaId)
      throw new Error(
        "WhatsApp returned no message ID; sending could not be confirmed. Check before retrying.",
      );
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logger.error({ err, phone: normalized }, "WhatsApp send failed");
    let userMessage = "فشل إرسال الرسالة عبر WhatsApp.";
    if (errMsg.includes("131047"))
      userMessage =
        "انتهت نافذة المحادثة (24 ساعة). لا يمكن إرسال رسائل حرة بعد 24 ساعة من آخر رسالة من المورد.";
    else if (errMsg.includes("131026")) userMessage = "رقم الهاتف غير مسجل على WhatsApp.";
    res.status(400).json({ error: userMessage, detail: errMsg });
    return;
  }
  try {
    await db.insert(whatsappChatsTable).values({
      waMessageId: outboundWaId,
      direction: "outbound",
      phone: normalized,
      supplierId: supplierId ?? null,
      body: message,
      replyToMessageId: replyToWaMessageId ?? null,
      isRead: true,
    });
    res.json({ ok: true, waMessageId: outboundWaId, historyRecorded: true });
  } catch (err) {
    // Meta accepted the send. A history failure must not invite a duplicate send.
    logger.error({ err, waMessageId: outboundWaId }, "WhatsApp sent but history write failed");
    res.json({ ok: true, waMessageId: outboundWaId, historyRecorded: false });
  }
});

// ─── POST /api/whatsapp/forward ──────────────────────────────────────────
router.post("/whatsapp/forward", requireAuth, async (req, res): Promise<void> => {
  const { messageId, toPhone } = req.body as { messageId: number; toPhone: string };
  if (!messageId || !toPhone) {
    res.status(400).json({ error: "messageId and toPhone are required" });
    return;
  }
  if (!isWhatsAppConfigured) {
    res.status(503).json({ error: "WhatsApp not configured" });
    return;
  }
  const [msg] = await db
    .select()
    .from(whatsappChatsTable)
    .where(eq(whatsappChatsTable.id, messageId))
    .limit(1);
  if (!msg) {
    res.status(404).json({ error: "Message not found" });
    return;
  }
  const normalizedTo = normalizePhone(toPhone);
  let outboundWaId: string | null = null;
  try {
    if (msg.mediaId && msg.mediaType) {
      // Helper: given a buffer+mimeType, upload to Meta then send as typed media message.
      // Uses uploadWhatsAppMedia (proven in service.ts) + Whatsapp.sendMessage (proven in send-media route).
      const uploadAndSend = async (buffer: Buffer, mimeType: string): Promise<string | null> => {
        const filename = msg.filename || "file";
        const newMediaId = await uploadWhatsAppMedia(buffer, filename, mimeType);
        const {
          Image,
          Video,
          Audio,
          Document: WADocument,
        } = await import("whatsapp-api-js/messages");
        const waMessage =
          msg.mediaType === "image"
            ? new Image(newMediaId, true)
            : msg.mediaType === "video"
              ? new Video(newMediaId, true)
              : msg.mediaType === "audio"
                ? new Audio(newMediaId, true)
                : new WADocument(newMediaId, true, undefined, filename);
        const result = await Whatsapp.sendMessage(WA_PHONE_ID, normalizedTo, waMessage);
        if ("error" in result && result.error) {
          logger.warn({ error: result.error }, "Forward: Whatsapp.sendMessage returned error");
          return null;
        }
        return result.messages?.[0]?.id ?? null;
      };

      // Step 1: try DB cache first
      const [cached] = await db
        .select()
        .from(whatsappMediaTable)
        .where(eq(whatsappMediaTable.waMediaId, msg.mediaId))
        .limit(1);

      if (cached) {
        logger.info({ mediaId: msg.mediaId }, "Forward: using DB-cached media");
        outboundWaId = await uploadAndSend(Buffer.from(cached.data), cached.mimeType);
      }

      // Step 2: not in cache (or send failed) — download fresh from Meta
      if (!outboundWaId) {
        logger.info({ mediaId: msg.mediaId }, "Forward: cache miss — fetching fresh from Meta");
        try {
          const metaRes = await Whatsapp.$$apiFetch$$(
            `https://graph.facebook.com/${WA_API_VERSION}/${msg.mediaId}`,
          );
          if (metaRes.ok) {
            const metaData = (await metaRes.json()) as { url?: string; mime_type?: string };
            if (metaData.url) {
              const mediaRes = await Whatsapp.$$apiFetch$$(metaData.url);
              if (mediaRes.ok) {
                const buffer = Buffer.from(await mediaRes.arrayBuffer());
                const mimeType = metaData.mime_type || msg.mimeType || "application/octet-stream";
                // Store in cache for future forwards (fire-and-forget)
                void db
                  .insert(whatsappMediaTable)
                  .values({
                    waMediaId: msg.mediaId,
                    data: buffer,
                    mimeType,
                    filename: msg.filename ?? undefined,
                  })
                  .onConflictDoNothing()
                  .catch(() => {
                    /* non-critical */
                  });
                outboundWaId = await uploadAndSend(buffer, mimeType);
              }
            }
          }
        } catch (fetchErr) {
          logger.warn({ err: fetchErr, mediaId: msg.mediaId }, "Forward: fresh Meta fetch failed");
        }
      }

      // Step 3: last resort — plain text (e.g. Meta media link expired after 30 days)
      if (!outboundWaId) {
        logger.warn(
          { mediaId: msg.mediaId },
          "Forward: all media attempts failed — sending text fallback",
        );
        outboundWaId = await sendWhatsAppText(toPhone, `↩️ مُعاد توجيهه:\n${msg.body}`);
      }
    } else {
      outboundWaId = await sendWhatsAppText(toPhone, `↩️ مُعاد توجيهه:\n${msg.body}`);
    }
  } catch (err) {
    logger.error({ err, messageId, toPhone }, "WhatsApp forward failed");
    res.status(500).json({ error: "فشل إعادة التوجيه" });
    return;
  }
  await db.insert(whatsappChatsTable).values({
    waMessageId: outboundWaId,
    direction: "outbound",
    phone: normalizedTo,
    body: msg.mediaId ? `[مُعاد توجيهه] ${msg.body}` : `↩️ مُعاد توجيهه:\n${msg.body}`,
    mediaId: null,
    mediaType: null,
    isRead: true,
  });
  broadcastWaEvent({ type: "new_message", phone: normalizedTo });
  res.json({ ok: true });
});

// ─── POST /api/whatsapp/send-media (multipart/form-data via multer) ─────────
router.post(
  "/whatsapp/send-media",
  requireAuth,
  _upload.single("file"),
  async (req, res): Promise<void> => {
    const phone = (req.body as Record<string, string>).phone;
    const supplierIdRaw = (req.body as Record<string, string>).supplierId;
    const supplierId = supplierIdRaw ? parseInt(supplierIdRaw, 10) : undefined;
    // Optional caption sent WITH the file in the same WhatsApp message. Meta
    // caps captions at 1024 chars; trim and ignore an empty one.
    const caption = ((req.body as Record<string, string>).caption ?? "").trim().slice(0, 1024);
    const file = req.file;
    if (!phone || !file) {
      res.status(400).json({ error: "phone and file are required" });
      return;
    }
    if (!isWhatsAppConfigured) {
      res.status(500).json({ error: "WhatsApp not configured" });
      return;
    }
    const fileMime = file.mimetype;
    const fileFilename = file.originalname || "file";
    try {
      // uploadWhatsAppMedia uses the proven $apiFetch$ authenticated method from service.ts
      const mediaId = await uploadWhatsAppMedia(file.buffer, fileFilename, fileMime);
      const mediaType = fileMime.startsWith("image/")
        ? "image"
        : fileMime.startsWith("video/")
          ? "video"
          : fileMime.startsWith("audio/")
            ? "audio"
            : "document";
      const {
        Image,
        Video,
        Audio,
        Document: WADocument,
      } = await import("whatsapp-api-js/messages");
      // WhatsApp shows a caption on image / video / document messages; audio
      // has no caption field, so it is sent without one.
      const cap = caption.length > 0 ? caption : undefined;
      const message =
        mediaType === "image"
          ? new Image(mediaId, true, cap)
          : mediaType === "video"
            ? new Video(mediaId, true, cap)
            : mediaType === "audio"
              ? new Audio(mediaId, true)
              : new WADocument(mediaId, true, cap, fileFilename);
      const normalized = normalizePhone(phone);
      const sendResult = await Whatsapp.sendMessage(WA_PHONE_ID, normalized, message);
      if ("error" in sendResult && sendResult.error) {
        logger.error({ sendResult }, "WhatsApp send media failed");
        res.status(500).json({ error: "فشل إرسال الملف عبر WhatsApp" });
        return;
      }
      const outboundWaId = sendResult.messages?.[0]?.id ?? null;
      // The placeholder names the file so the console can render it; the
      // operator's caption is appended so the message text survives too.
      const placeholder =
        mediaType === "image"
          ? `[صورة: ${fileFilename}]`
          : mediaType === "video"
            ? `[فيديو: ${fileFilename}]`
            : mediaType === "audio"
              ? `[صوت: ${fileFilename}]`
              : `[مستند: ${fileFilename}]`;
      const bodyText = caption.length > 0 ? `${placeholder}\n${caption}` : placeholder;
      await db.insert(whatsappChatsTable).values({
        waMessageId: outboundWaId,
        direction: "outbound",
        phone: normalized,
        supplierId: supplierId ?? null,
        body: bodyText,
        mediaId,
        mediaType,
        mimeType: fileMime,
        filename: fileFilename,
        isRead: true,
      });
      // Cache the binary so this outbound file can be forwarded later.
      // Meta does not allow re-downloading uploaded media, so we must store it ourselves.
      void db
        .insert(whatsappMediaTable)
        .values({
          waMediaId: mediaId,
          data: file.buffer,
          mimeType: fileMime,
          filename: fileFilename,
        })
        .onConflictDoNothing()
        .catch((cacheErr) =>
          logger.warn({ cacheErr, mediaId }, "send-media: failed to cache binary"),
        );
      logger.info({ phone: normalized, mediaType, filename: fileFilename }, "WhatsApp media sent");
      res.json({ ok: true });
    } catch (err) {
      logger.error({ err }, "Error in send-media");
      const msg = err instanceof Error ? err.message : "خطأ غير معروف";
      res.status(500).json({ error: msg });
    }
  },
);
// ─── PATCH /api/whatsapp/messages/:id ────────────────────────────────────
router.patch("/whatsapp/messages/:id", requireAuth, async (req, res): Promise<void> => {
  const id = parseInt(req.params.id as string, 10);
  const { body } = req.body as { body: string };
  if (!body?.trim()) {
    res.status(400).json({ error: "body is required" });
    return;
  }
  const [updated] = await db
    .update(whatsappChatsTable)
    .set({ body: body.trim() })
    .where(eq(whatsappChatsTable.id, id))
    .returning();
  if (!updated) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.json(updated);
});

// ─── DELETE /api/whatsapp/messages/:id ───────────────────────────────────
router.delete("/whatsapp/messages/:id", requireAuth, async (req, res): Promise<void> => {
  const id = parseInt(req.params.id as string, 10);
  const [msg] = await db
    .select()
    .from(whatsappChatsTable)
    .where(eq(whatsappChatsTable.id, id))
    .limit(1);
  if (!msg) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  let waDeletedOnPlatform = false;
  if (isWhatsAppConfigured && msg.waMessageId && msg.direction === "outbound") {
    try {
      const waDelRes = await Whatsapp.$$apiFetch$$(
        `https://graph.facebook.com/${WA_API_VERSION}/${WA_PHONE_ID}/messages/${msg.waMessageId}`,
        { method: "DELETE" },
      );
      const waDelData = (await waDelRes.json()) as {
        success?: boolean;
        error?: { message?: string };
      };
      if (waDelRes.ok && waDelData.success) {
        waDeletedOnPlatform = true;
        logger.info({ msgId: msg.waMessageId }, "WhatsApp message deleted for all participants");
      } else {
        logger.warn({ waDelData, msgId: msg.waMessageId }, "WhatsApp delete API rejected");
      }
    } catch (err) {
      logger.warn({ err }, "Error calling WhatsApp delete API — removing from DB only");
    }
  }
  await db.delete(whatsappChatsTable).where(eq(whatsappChatsTable.id, id));
  res.json({ ok: true, waDeletedOnPlatform });
});

// ─── GET /api/whatsapp/templates (Meta Business API templates) ────────────
router.get("/whatsapp/templates", requireAuth, async (req, res): Promise<void> => {
  const WABA_ID = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
  if (!isWhatsAppConfigured) {
    res.status(503).json({ error: "WhatsApp not configured" });
    return;
  }
  if (!WABA_ID) {
    res
      .status(400)
      .json({ error: "WHATSAPP_BUSINESS_ACCOUNT_ID not set — يجب إضافة هذا المتغير البيئي" });
    return;
  }
  try {
    const r = await Whatsapp.$$apiFetch$$(
      `https://graph.facebook.com/${WA_API_VERSION}/${WABA_ID}/message_templates?limit=100&fields=name,status,quality_score,language,category,components`,
    );
    const data = (await r.json()) as { data?: unknown[]; error?: unknown; paging?: unknown };
    if (!r.ok) {
      res.status(500).json({ error: data.error || "Failed to fetch templates" });
      return;
    }
    res.json({ templates: data.data ?? [], paging: data.paging ?? null });
  } catch (err) {
    logger.error({ err }, "Failed to fetch WhatsApp templates");
    res.status(500).json({ error: "Failed to fetch templates from Meta" });
  }
});

// ─── POST /api/whatsapp/send-template ────────────────────────────────────
router.post("/whatsapp/send-template", requireAuth, async (req, res): Promise<void> => {
  const { phone, templateName, language, components, supplierId } = req.body as {
    phone: string;
    templateName: string;
    language?: string;
    components?: unknown[];
    supplierId?: number;
  };
  if (!phone || !templateName) {
    res.status(400).json({ error: "phone and templateName required" });
    return;
  }
  if (!isWhatsAppConfigured) {
    res.status(503).json({ error: "WhatsApp not configured" });
    return;
  }
  const normalized = normalizePhone(phone);
  try {
    const body = JSON.stringify({
      messaging_product: "whatsapp",
      to: normalized,
      type: "template",
      template: {
        name: templateName,
        language: { code: language || "ar" },
        components: components || [],
      },
    });
    const r = await Whatsapp.$$apiFetch$$(
      `https://graph.facebook.com/${WA_API_VERSION}/${WA_PHONE_ID}/messages`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      },
    );
    const data = (await r.json()) as { messages?: Array<{ id: string }>; error?: unknown };
    if (!r.ok) {
      logger.error({ data, phone: normalized, templateName }, "WhatsApp template send failed");
      res.status(400).json({ error: data.error || "Failed to send template" });
      return;
    }
    const waId = data.messages?.[0]?.id ?? null;
    await db.insert(whatsappChatsTable).values({
      waMessageId: waId,
      direction: "outbound",
      phone: normalized,
      supplierId: supplierId ?? null,
      body: `[قالب: ${templateName}]`,
      isRead: true,
    });
    logger.info({ phone: normalized, templateName, waId }, "WhatsApp template sent");
    res.json({ ok: true, waMessageId: waId });
  } catch (err) {
    logger.error({ err, phone: normalized, templateName }, "Error sending WhatsApp template");
    res.status(500).json({ error: "Failed to send template" });
  }
});

// ─── GET /api/whatsapp/contacts ──────────────────────────────────────────
router.get("/whatsapp/contacts", requireAuth, async (req, res): Promise<void> => {
  try {
    const suppliers = await db
      .select()
      .from(suppliersTable)
      .where(eq(suppliersTable.isActive, true))
      .orderBy(suppliersTable.name);
    const withPhone = suppliers.filter((s) => s.phone && s.phone.trim());
    res.json(withPhone);
  } catch (err) {
    logger.error({ err }, "Failed to fetch WhatsApp contacts");
    res.status(500).json({ error: "Failed to fetch contacts" });
  }
});

// ─── GET /api/whatsapp/stats ──────────────────────────────────────────────
router.get("/whatsapp/stats", requireAuth, async (req, res): Promise<void> => {
  try {
    const [stats] = await db
      .select({
        total: sql<number>`COUNT(*)`,
        unread: sql<number>`COUNT(*) FILTER (WHERE ${whatsappChatsTable.direction} = 'inbound' AND ${whatsappChatsTable.isRead} = false)`,
        totalChats: sql<number>`COUNT(DISTINCT ${whatsappChatsTable.phone})`,
        outbound: sql<number>`COUNT(*) FILTER (WHERE ${whatsappChatsTable.direction} = 'outbound')`,
        inbound: sql<number>`COUNT(*) FILTER (WHERE ${whatsappChatsTable.direction} = 'inbound')`,
      })
      .from(whatsappChatsTable);
    res.json(stats);
  } catch (err) {
    logger.error({ err }, "Failed to fetch WhatsApp stats");
    res.status(500).json({ error: "Failed to fetch stats" });
  }
});

// ─── GET /api/whatsapp/link-stats ─────────────────────────────────────────
// The state of the linking layer in numbers: how much of the history is attached
// to a request, how it was decided, and how many numbers still belong to nobody.
router.get("/whatsapp/link-stats", requireAuth, async (_req, res): Promise<void> => {
  try {
    // One row, one read. The counters are precomputed by `wa_refresh_link_stats`
    // (init-db) and kept fresh by triggers on the message, link and phone tables,
    // so this endpoint never touches the supplier map and cannot queue behind a
    // map refresh — which is what made it take 7-10s under load.
    const cached = await db.execute(sql`
      SELECT messages_total, messages_inbound, messages_outbound,
             linked, linked_inbound, linked_outbound,
             exact_count, high_count, medium_count, rfqs,
             numbers_total, numbers_resolved, numbers_unlinked, numbers_dismissed,
             (refreshed_at < now() - interval '5 seconds') AS stale
      FROM whatsapp_link_stats
      WHERE id
    `);
    let row = cached.rows[0] as Record<string, number | boolean> | undefined;
    // A write marked the counters stale: refresh now, once. Normally ~80ms; the
    // function gives up after 2s rather than hold a reader behind a map refresh.
    if (row?.stale) {
      await db.execute(sql`SELECT wa_refresh_link_stats(false)`);
      const again = await db.execute(sql`
        SELECT messages_total, messages_inbound, messages_outbound,
               linked, linked_inbound, linked_outbound,
               exact_count, high_count, medium_count, rfqs,
               numbers_total, numbers_resolved, numbers_unlinked, numbers_dismissed
        FROM whatsapp_link_stats
        WHERE id
      `);
      row = (again.rows[0] as Record<string, number | boolean> | undefined) ?? row;
    }
    if (row) {
      res.json({
        messages: {
          total: Number(row.messages_total),
          inbound: Number(row.messages_inbound),
          outbound: Number(row.messages_outbound),
        },
        links: {
          linked: Number(row.linked),
          linkedInbound: Number(row.linked_inbound),
          linkedOutbound: Number(row.linked_outbound),
          exact: Number(row.exact_count),
          high: Number(row.high_count),
          medium: Number(row.medium_count),
          rfqs: Number(row.rfqs),
        },
        numbers: {
          total: Number(row.numbers_total),
          resolved: Number(row.numbers_resolved),
          unlinked: Number(row.numbers_unlinked),
          dismissed: Number(row.numbers_dismissed),
        },
      });
      return;
    }

    // No cache row yet (a boot whose refresh failed): count live rather than
    // answer with zeros.
    const [messages] = await db
      .select({
        total: sql<number>`COUNT(*)::int`,
        inbound: sql<number>`COUNT(*) FILTER (WHERE ${whatsappChatsTable.direction} = 'inbound')::int`,
        outbound: sql<number>`COUNT(*) FILTER (WHERE ${whatsappChatsTable.direction} = 'outbound')::int`,
      })
      .from(whatsappChatsTable);

    const [links] = await db
      .select({
        linked: sql<number>`COUNT(*)::int`,
        linkedInbound: sql<number>`COUNT(*) FILTER (WHERE ${whatsappChatsTable.direction} = 'inbound')::int`,
        linkedOutbound: sql<number>`COUNT(*) FILTER (WHERE ${whatsappChatsTable.direction} = 'outbound')::int`,
        exact: sql<number>`COUNT(*) FILTER (WHERE ${whatsappRfqLinksTable.confidence} = 'exact')::int`,
        high: sql<number>`COUNT(*) FILTER (WHERE ${whatsappRfqLinksTable.confidence} = 'high')::int`,
        medium: sql<number>`COUNT(*) FILTER (WHERE ${whatsappRfqLinksTable.confidence} = 'medium')::int`,
        rfqs: sql<number>`COUNT(DISTINCT ${whatsappRfqLinksTable.rfqId})::int`,
      })
      .from(whatsappRfqLinksTable)
      .innerJoin(whatsappChatsTable, eq(whatsappChatsTable.id, whatsappRfqLinksTable.messageId));

    const numbers = await db.execute(sql`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE resolved)::int AS resolved,
        COUNT(*) FILTER (WHERE NOT resolved AND status IS DISTINCT FROM 'dismissed')::int AS unlinked,
        COUNT(*) FILTER (WHERE NOT resolved AND status = 'dismissed')::int AS dismissed
      FROM (
        SELECT
          w.phone_canon,
          bool_or(w.supplier_id IS NOT NULL) OR v.supplier_id IS NOT NULL AS resolved,
          max(l.status) AS status
        FROM whatsapp_chats w
        LEFT JOIN whatsapp_supplier_numbers_mv v ON v.phone = w.phone_canon
        LEFT JOIN whatsapp_phone_links l ON l.phone = w.phone_canon
        GROUP BY w.phone_canon, v.supplier_id
      ) p
    `);

    res.json({
      messages,
      links,
      numbers: (numbers.rows[0] as Record<string, number> | undefined) ?? {
        total: 0,
        resolved: 0,
        unlinked: 0,
        dismissed: 0,
      },
    });
  } catch (err) {
    logger.error({ err }, "Failed to read WhatsApp link stats");
    res.status(500).json({ error: "Failed to read link stats" });
  }
});

// ─── GET /api/whatsapp/unlinked-numbers ───────────────────────────────────
// Numbers the console cannot attribute to a supplier: no message carries a
// supplier and the number is not in any supplier's phone fields. These are the
// conversations that were invisible per supplier — the operator either knows the
// number and attaches it, or dismisses it so the list stops asking.
router.get("/whatsapp/unlinked-numbers", requireAuth, async (_req, res): Promise<void> => {
  try {
    const result = await db.execute(sql`
      WITH phones AS (
        SELECT
          w.phone_canon,
          -- The number as the operator would type it: the most recent spelling.
          (array_agg(w.phone ORDER BY w.created_at DESC))[1] AS phone,
          COUNT(*)::int AS messages,
          COUNT(*) FILTER (WHERE w.direction = 'inbound')::int AS inbound,
          COUNT(*) FILTER (WHERE w.direction = 'outbound')::int AS outbound,
          MIN(w.created_at) AS first_at,
          MAX(w.created_at) AS last_at,
          (array_agg(w.body ORDER BY w.created_at DESC))[1] AS last_message,
          (array_agg(w.contact_name ORDER BY w.created_at DESC)
            FILTER (WHERE w.contact_name IS NOT NULL))[1] AS contact_name,
          bool_or(w.supplier_id IS NOT NULL) AS has_supplier
        FROM whatsapp_chats w
        GROUP BY w.phone_canon
      )
      SELECT p.phone, p.messages, p.inbound, p.outbound, p.first_at, p.last_at,
             p.last_message, p.contact_name
      FROM phones p
      LEFT JOIN whatsapp_supplier_numbers v ON v.phone = p.phone_canon
      LEFT JOIN whatsapp_phone_links l ON l.phone = p.phone_canon
      WHERE NOT p.has_supplier
        AND v.supplier_id IS NULL
        AND coalesce(l.status, '') <> 'dismissed'
      ORDER BY p.last_at DESC
    `);
    res.json(result.rows);
  } catch (err) {
    logger.error({ err }, "Failed to list unlinked WhatsApp numbers");
    res.status(500).json({ error: "Failed to list unlinked numbers" });
  }
});

// ─── POST /api/whatsapp/phone-links ───────────────────────────────────────
// Attach a number to a supplier, or dismiss it. The decision is stored, applied
// to the messages already recorded on that number, and used to resolve every
// later inbound message from it.
router.post("/whatsapp/phone-links", requireAuth, async (req, res): Promise<void> => {
  const { phone, action, supplierId } = req.body as {
    phone?: string;
    action?: "link" | "dismiss";
    supplierId?: number;
  };
  const canonical = canonicalPhone(phone ?? "");
  if (!canonical || (action !== "link" && action !== "dismiss")) {
    res.status(400).json({ error: "phone and action (link|dismiss) are required" });
    return;
  }
  if (action === "link" && !supplierId) {
    res.status(400).json({ error: "supplierId is required to link a number" });
    return;
  }

  try {
    if (action === "link") {
      const [supplier] = await db
        .select({ id: suppliersTable.id, name: suppliersTable.name })
        .from(suppliersTable)
        .where(eq(suppliersTable.id, Number(supplierId)))
        .limit(1);
      if (!supplier) {
        res.status(404).json({ error: "Supplier not found" });
        return;
      }
      await db
        .insert(whatsappPhoneLinksTable)
        .values({
          phone: canonical,
          supplierId: supplier.id,
          status: "linked",
          source: "manual",
          employeeId: req.session.employeeId ?? null,
        })
        .onConflictDoUpdate({
          target: whatsappPhoneLinksTable.phone,
          set: {
            supplierId: supplier.id,
            status: "linked",
            source: "manual",
            employeeId: req.session.employeeId ?? null,
            updatedAt: new Date(),
          },
        });
      // The messages already on this number are the same fact: attach them too,
      // so the per-supplier screen counts the history, not only what comes next.
      await db.execute(sql`
        UPDATE whatsapp_chats
        SET supplier_id = ${supplier.id}
        WHERE phone_canon = ${canonical}
      `);
      res.json({ phone: canonical, status: "linked", supplierId: supplier.id });
      return;
    }

    await db
      .insert(whatsappPhoneLinksTable)
      .values({
        phone: canonical,
        supplierId: null,
        status: "dismissed",
        source: "manual",
        employeeId: req.session.employeeId ?? null,
      })
      .onConflictDoUpdate({
        target: whatsappPhoneLinksTable.phone,
        set: {
          supplierId: null,
          status: "dismissed",
          employeeId: req.session.employeeId ?? null,
          updatedAt: new Date(),
        },
      });
    res.json({ phone: canonical, status: "dismissed", supplierId: null });
  } catch (err) {
    logger.error({ err, phone, action }, "Failed to save the WhatsApp phone link");
    res.status(500).json({ error: "Failed to save the phone link" });
  }
});

// ─── GET /api/whatsapp/suppliers/:id/stats ────────────────────────────────
// One supplier's WhatsApp history: what we sent, what came back, and how long a
// reply took. Reply time is measured from the send to the FIRST answer after it,
// so a burst of five messages is one reply, not five.
router.get("/whatsapp/suppliers/:id/stats", requireAuth, async (req, res): Promise<void> => {
  const supplierId = Number(req.params.id);
  if (!Number.isFinite(supplierId)) {
    res.status(400).json({ error: "Invalid supplier id" });
    return;
  }
  try {
    const [supplier] = await db
      .select({
        id: suppliersTable.id,
        name: suppliersTable.name,
        phone: suppliersTable.phone,
        phone2: suppliersTable.phone2,
      })
      .from(suppliersTable)
      .where(eq(suppliersTable.id, supplierId))
      .limit(1);
    if (!supplier) {
      res.status(404).json({ error: "Supplier not found" });
      return;
    }

    const numbers = [
      ...new Set(
        [supplier.phone, supplier.phone2]
          .flatMap((raw) => splitPhoneCandidates(raw))
          .map((part) => normalizeSinglePhone(part))
          .filter(Boolean),
      ),
    ];

    const rows = (
      await db.execute(sql`
        SELECT id, direction, created_at, phone
        FROM whatsapp_chats
        WHERE supplier_id = ${supplierId}
          -- A row with NO supplier is matched by number (the history the link
          -- layer filled in). A row that already names a supplier is never
          -- claimed by number, so a number two supplier records share cannot
          -- count the other supplier's messages here twice.
          OR (
            supplier_id IS NULL
            AND phone_canon = ANY(${sql.raw(`ARRAY[${numbers.length ? numbers.map((n) => `'${n}'`).join(",") : "''"}]::text[]`)})
          )
        ORDER BY created_at ASC
      `)
    ).rows as Array<{ id: number; direction: string; created_at: Date | string; phone: string }>;

    // Read each conversation on its own. A supplier can hold two numbers, and a
    // reply on one of them must never be timed against a send on the other.
    const byPhone = new Map<string, typeof rows>();
    for (const row of rows) {
      const key = row.phone;
      const list = byPhone.get(key);
      if (list) list.push(row);
      else byPhone.set(key, [row]);
    }

    let sent = 0;
    let received = 0;
    let answered = 0;
    let replyMs = 0;
    let lastSendAt: Date | null = null;
    let lastReplyAt: Date | null = null;
    for (const thread of byPhone.values()) {
      let awaitingReply = false;
      let pendingSendAt: Date | null = null;
      for (const row of thread) {
        const at = new Date(row.created_at);
        if (row.direction === "outbound") {
          sent += 1;
          pendingSendAt = at;
          awaitingReply = true;
          if (!lastSendAt || at > lastSendAt) lastSendAt = at;
          continue;
        }
        received += 1;
        if (!lastReplyAt || at > lastReplyAt) lastReplyAt = at;
        if (awaitingReply && pendingSendAt) {
          answered += 1;
          replyMs += at.getTime() - pendingSendAt.getTime();
          awaitingReply = false;
        }
      }
    }

    const linkedRfqs = rows.length
      ? ((
          await db.execute(sql`
            SELECT COUNT(DISTINCT rfq_id)::int AS n
            FROM whatsapp_rfq_links
            WHERE message_id = ANY(${sql.raw(`ARRAY[${rows.map((r) => r.id).join(",")}]::int[]`)})
          `)
        ).rows[0] as { n: number } | undefined)
      : undefined;

    res.json({
      supplierId,
      name: supplier.name,
      numbers,
      messages: rows.length,
      sent,
      replies: received,
      answeredSends: answered,
      replyRate: sent > 0 ? answered / sent : null,
      avgReplySeconds: answered > 0 ? Math.round(replyMs / answered / 1000) : null,
      lastSentAt: lastSendAt ? lastSendAt.toISOString() : null,
      lastReplyAt: lastReplyAt ? lastReplyAt.toISOString() : null,
      rfqCount: linkedRfqs?.n ?? 0,
    });
  } catch (err) {
    logger.error({ err, supplierId }, "Failed to read supplier WhatsApp stats");
    res.status(500).json({ error: "Failed to read supplier WhatsApp stats" });
  }
});

// ─── POST /api/whatsapp/broadcast ─────────────────────────────────────────
router.post("/whatsapp/broadcast", requireAuth, async (req, res): Promise<void> => {
  const { phones, message, supplierIds } = req.body as {
    phones: string[];
    message: string;
    supplierIds?: number[];
  };
  if (!phones?.length || !message?.trim()) {
    res.status(400).json({ error: "phones and message are required" });
    return;
  }
  if (!isWhatsAppConfigured) {
    res.status(503).json({ error: "WhatsApp not configured" });
    return;
  }

  const results: Array<{
    phone: string;
    supplierId?: number;
    ok: boolean;
    error?: string;
    waId?: string | null;
    historyRecorded?: boolean;
  }> = [];
  for (let i = 0; i < phones.length; i++) {
    const phone = phones[i];
    const supplierId = supplierIds?.[i];
    try {
      const waId = await sendWhatsAppText(phone, message);
      if (!waId)
        throw new Error(
          "WhatsApp returned no message ID; sending could not be confirmed. Check before retrying.",
        );
      const normalized = normalizePhone(phone);
      let historyRecorded = false;
      try {
        await db.insert(whatsappChatsTable).values({
          waMessageId: waId,
          direction: "outbound",
          phone: normalized,
          supplierId: supplierId ?? null,
          body: message,
          isRead: true,
        });
        historyRecorded = true;
      } catch (err) {
        logger.error({ err, waMessageId: waId }, "WhatsApp sent but history write failed");
      }
      results.push({ phone, supplierId, ok: true, waId, historyRecorded });
      logger.info({ phone: normalized, supplierId }, "Broadcast message sent");
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      results.push({ phone, supplierId, ok: false, error: errMsg });
      logger.warn({ err, phone }, "Broadcast message failed for one recipient");
    }
  }

  const successCount = results.filter((r) => r.ok).length;
  const failCount = results.filter((r) => !r.ok).length;
  logger.info({ successCount, failCount, total: phones.length }, "Broadcast completed");
  res.json({ ok: true, results, successCount, failCount });
});

// ─── GET /api/whatsapp/diagnose ───────────────────────────────────────────
router.get("/whatsapp/diagnose", requireAuth, async (req, res): Promise<void> => {
  const WABA_ID = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
  const TEMPLATE_LANG = process.env.WHATSAPP_TEMPLATE_LANG || "ar";
  const TEMPLATE_NAMES = [
    process.env.WHATSAPP_TEMPLATE_PDF || "rfq_pdf_ar",
    process.env.WHATSAPP_TEMPLATE_TEXT || "rfq_send_ar",
    process.env.WHATSAPP_TEMPLATE_UTILITY || "rfq_utility_ar",
  ];

  if (!isWhatsAppConfigured) {
    res.json({ configured: false, error: "Missing WHATSAPP_PHONE_NUMBER_ID or WHATSAPP_TOKEN" });
    return;
  }

  let phoneInfo: Record<string, unknown> = {};
  try {
    const r = await Whatsapp.$$apiFetch$$(
      `https://graph.facebook.com/${WA_API_VERSION}/${WA_PHONE_ID}?fields=display_phone_number,verified_name,quality_rating,status,platform_type,name_status,code_verification_status,messaging_limit_tier,is_official_business_account`,
    );
    phoneInfo = (await r.json()) as Record<string, unknown>;
  } catch (e) {
    phoneInfo = { error: String(e) };
  }

  // Account-level verification state. This lives on the BUSINESS PORTFOLIO, not
  // the phone or the WABA, so it is invisible to the checks above — which is how
  // "the business is unverified" came to be misread as "sending is blocked".
  interface BusinessDiagnostics {
    id?: string;
    name?: string;
    account_review_status?: string;
    business_verification_status?: string;
    ownership_type?: string;
    ownerBusiness?: { id?: string; name?: string } | null;
    portfolio?: Record<string, unknown>;
    warning?: string;
    error?: string;
  }
  let businessInfo: BusinessDiagnostics = {
    warning: "WHATSAPP_BUSINESS_ACCOUNT_ID not set",
  };
  let templateCategories: Record<string, number> = {};
  if (WABA_ID) {
    try {
      const r = await Whatsapp.$$apiFetch$$(
        `https://graph.facebook.com/${WA_API_VERSION}/${WABA_ID}?fields=id,name,account_review_status,business_verification_status,ownership_type`,
      );
      const waba = (await r.json()) as {
        id?: string;
        name?: string;
        account_review_status?: string;
        business_verification_status?: string;
        ownership_type?: string;
        error?: unknown;
      };
      businessInfo = {
        id: waba.id,
        name: waba.name,
        account_review_status: waba.account_review_status,
        business_verification_status: waba.business_verification_status,
        ownership_type: waba.ownership_type,
      };
      if (waba.error) businessInfo.error = JSON.stringify(waba.error);

      const ownerRes = await Whatsapp.$$apiFetch$$(
        `https://graph.facebook.com/${WA_API_VERSION}/${WABA_ID}?fields=owner_business_info`,
      );
      const owner = (await ownerRes.json()) as {
        owner_business_info?: { id?: string; name?: string };
      };
      const ownerId = owner.owner_business_info?.id;
      businessInfo.ownerBusiness = owner.owner_business_info ?? null;

      if (ownerId) {
        const bRes = await Whatsapp.$$apiFetch$$(
          `https://graph.facebook.com/${WA_API_VERSION}/${ownerId}?fields=id,name,verification_status,created_time`,
        );
        businessInfo.portfolio = (await bRes.json()) as Record<string, unknown>;
      }
    } catch (e) {
      businessInfo = { error: String(e) };
    }
  }

  let templates: Record<string, unknown> = {};
  if (WABA_ID) {
    try {
      const r = await Whatsapp.$$apiFetch$$(
        `https://graph.facebook.com/${WA_API_VERSION}/${WABA_ID}/message_templates?limit=30&fields=name,status,quality_score,language,category`,
      );
      const data = (await r.json()) as {
        data?: Array<{
          name: string;
          status: string;
          language: string;
          category?: string;
          quality_score?: unknown;
        }>;
      };
      const all = data.data ?? [];
      const ourTemplates = all.filter(
        (t) => TEMPLATE_NAMES.includes(t.name) || t.language === TEMPLATE_LANG,
      );
      // Category tally: proves at a glance whether any AUTHENTICATION template
      // exists. This project uses none — verification gates that category, so a
      // tally of zero is the fact that keeps "unverified" from reading as
      // "blocked".
      templateCategories = all.reduce<Record<string, number>>((acc, t) => {
        const key = (t.category || "UNKNOWN").toUpperCase();
        acc[key] = (acc[key] ?? 0) + 1;
        return acc;
      }, {});
      templates = {
        total: all.length,
        by_category: templateCategories,
        our_templates: ourTemplates,
        all_names: all.map((t) => ({ name: t.name, status: t.status, lang: t.language })),
      };
    } catch (e) {
      templates = { error: String(e) };
    }
  } else {
    templates = { warning: "WHATSAPP_BUSINESS_ACCOUNT_ID not set — cannot check template status" };
  }

  const creds = {
    WHATSAPP_PHONE_NUMBER_ID: WA_PHONE_ID
      ? "✓ set (" + WA_PHONE_ID.slice(0, 5) + "...)"
      : "✗ missing",
    WHATSAPP_TOKEN: WA_TOKEN ? "✓ set" : "✗ missing",
    WHATSAPP_APP_SECRET: process.env.WHATSAPP_APP_SECRET
      ? "✓ set (required for webhook signature verification)"
      : "✗ missing — inbound webhook requests will not be processed",
    WHATSAPP_BUSINESS_ACCOUNT_ID: WABA_ID
      ? "✓ set"
      : "✗ missing — add this env var to check template status",
    WHATSAPP_VERIFY_TOKEN: WEBHOOK_VERIFY_TOKEN ? "✓ set" : "✗ missing",
    template_names: TEMPLATE_NAMES,
    template_lang: TEMPLATE_LANG,
    library:
      "whatsapp-api-js v6 (open-source, official Meta Cloud API wrapper — github.com/Secreto31126/whatsapp-api-js)",
  };

  // The green tick is ONE field on the phone number, and it is not something an
  // API call can grant: Meta awards it, and only to an account that already
  // meets every prerequisite. Reading the prerequisites individually is what
  // turns "no badge yet" into a list of what is actually missing, instead of a
  // guess — the same reason the mail census reports what it examined.
  const p = phoneInfo as {
    is_official_business_account?: boolean;
    name_status?: string;
    verified_name?: string;
    code_verification_status?: string;
    quality_rating?: string;
  };
  const officialAccount = {
    granted: p.is_official_business_account === true,
    // null (not false) when Meta did not answer — an unread value must never be
    // reported as a negative fact.
    grantedKnown: typeof p.is_official_business_account === "boolean",
    displayName: p.verified_name ?? null,
    displayNameStatus: p.name_status ?? null,
    displayNameApproved: p.name_status === "APPROVED",
    // An EXPIRED code blocks the display name from being reviewed at all, so it
    // is a prerequisite of the badge rather than a separate cosmetic issue.
    phoneCodeVerified: p.code_verification_status === "VERIFIED",
    phoneCodeStatus: p.code_verification_status ?? null,
    businessVerified: businessInfo.business_verification_status === "verified",
    accountReviewStatus: businessInfo.account_review_status ?? null,
    qualityRating: p.quality_rating ?? null,
  };
  const requirements = [
    {
      key: "business_verified",
      met: officialAccount.businessVerified,
      value: officialAccount.accountReviewStatus ?? "UNKNOWN",
    },
    {
      key: "display_name_approved",
      met: officialAccount.displayNameApproved,
      value: officialAccount.displayNameStatus ?? "UNKNOWN",
    },
    {
      key: "phone_code_verified",
      met: officialAccount.phoneCodeVerified,
      value: officialAccount.phoneCodeStatus ?? "UNKNOWN",
    },
  ];
  const officialAccountSummary = officialAccount.granted
    ? "granted"
    : officialAccount.grantedKnown
      ? requirements.every((r) => r.met)
        ? "eligible_pending_meta_review"
        : "missing_requirements"
      : "unknown";

  res.json({
    configured: true,
    phone: phoneInfo,
    business: businessInfo,
    officialAccount: { ...officialAccount, requirements, summary: officialAccountSummary },
    templates,
    // Plain-language reading of the facts above, so nobody has to infer whether
    // an unverified business blocks the channel. Sending works on UTILITY and
    // MARKETING templates regardless; AUTHENTICATION is the category Meta gates
    // behind verification, and this project defines none.
    sendingImpact: {
      // Derived, never hardcoded. `null` means the status could not be read —
      // reporting that as "blocked" would be the same class of false claim as
      // reporting an unread mailbox as empty.
      blocked:
        businessInfo.account_review_status == null
          ? null
          : businessInfo.account_review_status !== "APPROVED",
      accountReviewStatus: businessInfo.account_review_status ?? "UNKNOWN",
      businessVerificationStatus: businessInfo.business_verification_status ?? "UNKNOWN",
      authenticationTemplatesInUse: (templateCategories.AUTHENTICATION ?? 0) > 0,
      summary:
        (templateCategories.AUTHENTICATION ?? 0) > 0
          ? "يوجد قوالب تحقق (AUTHENTICATION) — هذه الفئة تتطلب توثيق النشاط التجاري."
          : "لا توجد قوالب تحقق (AUTHENTICATION) في الحساب. قوالب UTILITY/MARKETING تعمل بدون توثيق النشاط التجاري، لذلك الإرسال غير متوقف.",
    },
    creds,
  });
});

export default router;
