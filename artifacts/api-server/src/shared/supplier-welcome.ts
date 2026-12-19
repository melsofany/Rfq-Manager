import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { db, suppliersTable, supplierWhatsappWelcomesTable } from "@workspace/db";
import { logger } from "./logger";
import {
  sendSupplierGreetingWhatsApp,
  sendSupplierGuideImageWhatsApp,
  supplierGreetingTemplateName,
  supplierGuideImageTemplateName,
} from "../modules/communications/service";

/**
 * The WhatsApp welcome a new supplier gets, and what it proves.
 *
 * The operator's rule: a supplier is registered only when his number really is
 * on WhatsApp, and the ONLY evidence that it is not is the provider's own
 * «not on WhatsApp» answer (Meta error 131026). Everything else — no network,
 * a rate limit, a provider timeout, a rejected template — proves nothing, so it
 * must never refuse a registration: the supplier is saved as «لسه ما اتأكدش»
 * and the welcome is retried later. Refusing on a transient error would throw
 * away a real supplier because WhatsApp had a bad minute.
 *
 * One send per supplier: the create flow is the only caller, and a retry
 * updates the attempt row instead of sending a second welcome.
 */

/** Meta's «recipient is not a WhatsApp user» — the only refusal signal. */
export const NOT_ON_WHATSAPP_CODE = 131026;

export type WelcomeStatus = "sent" | "delivered" | "not_on_whatsapp" | "failed";

export interface WelcomeResult {
  status: WelcomeStatus;
  waMessageId: string | null;
  errorCode: number | null;
  errorDetail: string | null;
  templateName: string;
}

/**
 * The provider's numeric error code, out of whatever the send threw.
 *
 * The WhatsApp client wraps Meta's payload in the message text
 * (`WhatsApp API error: {"message":…,"code":131026,…}`) and only sometimes
 * carries a code field, so the code is read from the payload itself. A throw
 * that has no code at all is a local/transport failure, which is exactly the
 * case that must NOT refuse a registration.
 */
export function whatsappErrorCode(err: unknown): number | null {
  const anyErr = err as { waCode?: unknown; message?: unknown; error?: unknown } | null;
  const direct = Number(anyErr?.waCode);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const text = [anyErr?.message, anyErr?.error, String(err)]
    .filter((v) => typeof v === "string")
    .join(" ");
  const parsed = text.match(/"code"\s*:\s*(\d+)/);
  if (parsed) return Number(parsed[1]);
  const bare = text.match(/\b131026\b/);
  return bare ? NOT_ON_WHATSAPP_CODE : null;
}

/** Send the welcome. Never throws: the outcome is the result. */
export async function sendSupplierWelcome(input: {
  phone: string;
  name: string;
}): Promise<WelcomeResult> {
  const templateName = supplierGreetingTemplateName();
  try {
    const waMessageId = await sendSupplierGreetingWhatsApp({
      phone: input.phone,
      name: input.name,
      // The operator named this template himself and approved its text:
      // «supplier_greeting_ar» — the registered tier.
      tier: "registered",
      guideAttached: true,
    });
    // The cover, right after the greeting is accepted. WhatsApp renders an
    // image inside the thread and a document only as a file bubble, so this is
    // what makes the guide visible at all. It never changes the greeting's
    // outcome: while the image template is unusable the send returns null and
    // the supplier keeps the document exactly as before.
    await sendGuideCoverOnce(input.phone);
    return { status: "sent", waMessageId, errorCode: null, errorDetail: null, templateName };
  } catch (err) {
    const code = whatsappErrorCode(err);
    const detail = err instanceof Error ? err.message : String(err);
    const status: WelcomeStatus = code === NOT_ON_WHATSAPP_CODE ? "not_on_whatsapp" : "failed";
    logger.warn(
      { phone: input.phone, code, status },
      status === "not_on_whatsapp"
        ? "Supplier welcome refused: the number is not on WhatsApp"
        : "Supplier welcome could not be sent — the supplier is kept as unconfirmed",
    );
    return { status, waMessageId: null, errorCode: code, errorDetail: detail, templateName };
  }
}

/**
 * The guide's cover, sent once per number.
 *
 * «Once» is checked against the log itself: a cover row for this phone means it
 * already went out, so a retry of the welcome does not repeat the picture. The
 * row lives in the same table as the greeting so the two are read together, and
 * `findRecentWelcome` skips it by template name.
 */
async function sendGuideCoverOnce(phone: string): Promise<void> {
  try {
    const [existing] = await db
      .select({ id: supplierWhatsappWelcomesTable.id })
      .from(supplierWhatsappWelcomesTable)
      .where(
        and(
          eq(supplierWhatsappWelcomesTable.phone, phone),
          eq(supplierWhatsappWelcomesTable.templateName, supplierGuideImageTemplateName()),
        ),
      )
      .limit(1);
    if (existing) return;
    const waMessageId = await sendSupplierGuideImageWhatsApp({ phone });
    if (!waMessageId) return;
    await db.insert(supplierWhatsappWelcomesTable).values({
      supplierId: null,
      phone,
      templateName: supplierGuideImageTemplateName(),
      waMessageId,
      status: "sent",
      errorCode: null,
      errorDetail: null,
    });
    logger.info({ phone, waMessageId }, "Supplier guide cover sent after the welcome");
  } catch (err) {
    // The greeting is already delivered; a missing cover must not undo it.
    logger.info({ err, phone }, "Supplier guide cover skipped — the welcome stands");
  }
}

/**
 * The welcome already sent to this number, if it is recent.
 *
 * The form verifies the number as soon as it is typed, so by the time the
 * operator saves, a welcome for that number has usually just gone out. Sending
 * a second one would be two welcomes for one supplier; the check reuses the
 * row (and the create links it to the new supplier instead of sending again).
 */
export async function findRecentWelcome(phone: string, minutes = 30) {
  const [row] = await db
    .select()
    .from(supplierWhatsappWelcomesTable)
    .where(
      and(
        eq(supplierWhatsappWelcomesTable.phone, phone),
        // Only the greeting counts as "the welcome": the cover that follows it is
        // logged in the same table, and reusing THAT row would lose the document's
        // media id and leave the greeting unlinked.
        sql`${supplierWhatsappWelcomesTable.templateName} <> ${supplierGuideImageTemplateName()}`,
        sql`${supplierWhatsappWelcomesTable.createdAt} > now() - (${minutes} || ' minutes')::interval`,
      ),
    )
    .orderBy(desc(supplierWhatsappWelcomesTable.id))
    .limit(1);
  return row ?? null;
}

/** Record the attempt (and its outcome) — the provider's message id lives here. */
export async function logWelcome(input: {
  supplierId: number | null;
  phone: string;
  result: WelcomeResult;
}): Promise<void> {
  try {
    await db.insert(supplierWhatsappWelcomesTable).values({
      supplierId: input.supplierId,
      phone: input.phone,
      templateName: input.result.templateName,
      waMessageId: input.result.waMessageId,
      status: input.result.status,
      errorCode: input.result.errorCode === null ? null : String(input.result.errorCode),
      errorDetail: input.result.errorDetail,
    });
  } catch (err) {
    // The welcome is already sent; losing the log line must not fail the create.
    logger.error({ err, phone: input.phone }, "Could not record the supplier welcome attempt");
  }
}

/**
 * A delivery status arrived from the provider. `delivered`/`read` is the only
 * proof the number works; 131026 is the only proof it does not.
 */
export async function applyWelcomeStatus(
  waMessageId: string,
  status: string,
  errorCode: number | null,
): Promise<void> {
  const [row] = await db
    .select()
    .from(supplierWhatsappWelcomesTable)
    .where(eq(supplierWhatsappWelcomesTable.waMessageId, waMessageId))
    .limit(1);
  if (!row) return;
  const next: WelcomeStatus =
    status === "delivered" || status === "read"
      ? "delivered"
      : errorCode === NOT_ON_WHATSAPP_CODE
        ? "not_on_whatsapp"
        : row.status === "delivered"
          ? row.status
          : "failed";
  await db
    .update(supplierWhatsappWelcomesTable)
    .set({
      status: next,
      errorCode: errorCode === null ? row.errorCode : String(errorCode),
      updatedAt: new Date(),
    })
    .where(eq(supplierWhatsappWelcomesTable.id, row.id));
  if (!row.supplierId) return;
  if (next === "delivered") {
    await db
      .update(suppliersTable)
      .set({ whatsappVerified: "verified", whatsappVerifiedAt: new Date() })
      .where(eq(suppliersTable.id, row.supplierId));
  } else if (next === "not_on_whatsapp") {
    await db
      .update(suppliersTable)
      .set({ whatsappVerified: "not_on_whatsapp" })
      .where(eq(suppliersTable.id, row.supplierId));
  }
}

/**
 * Retry the welcomes that failed transiently. One attempt per supplier per run,
 * never more than three attempts in total, and never for a supplier the provider
 * has already answered about.
 */
export async function retryUnconfirmedWelcomes(limit = 5): Promise<number> {
  // No provider credentials (local, tests, a half-configured deploy): there is
  // nothing to retry, and a boot-time send loop would only log noise.
  if (!process.env.WHATSAPP_TOKEN || !process.env.WHATSAPP_PHONE_NUMBER_ID) return 0;
  const rows = await db
    .select({
      id: supplierWhatsappWelcomesTable.id,
      supplierId: supplierWhatsappWelcomesTable.supplierId,
      phone: supplierWhatsappWelcomesTable.phone,
      attempts: sql<number>`(SELECT count(*) FROM supplier_whatsapp_welcomes w2 WHERE w2.supplier_id = ${supplierWhatsappWelcomesTable.supplierId})`,
    })
    .from(supplierWhatsappWelcomesTable)
    .where(
      and(
        eq(supplierWhatsappWelcomesTable.status, "failed"),
        sql`${supplierWhatsappWelcomesTable.supplierId} IS NOT NULL`,
        sql`NOT EXISTS (SELECT 1 FROM supplier_whatsapp_welcomes w3 WHERE w3.supplier_id = ${supplierWhatsappWelcomesTable.supplierId} AND w3.status IN ('sent','delivered','not_on_whatsapp'))`,
      ),
    )
    .orderBy(desc(supplierWhatsappWelcomesTable.id))
    .limit(limit);

  let retried = 0;
  for (const row of rows) {
    if (!row.supplierId || Number(row.attempts) >= 3) continue;
    const [supplier] = await db
      .select({ name: suppliersTable.name, contactPerson: suppliersTable.contactPerson })
      .from(suppliersTable)
      .where(eq(suppliersTable.id, row.supplierId))
      .limit(1);
    if (!supplier) continue;
    const result = await sendSupplierWelcome({
      phone: row.phone,
      name: supplier.contactPerson?.trim() || supplier.name,
    });
    await logWelcome({ supplierId: row.supplierId, phone: row.phone, result });
    if (result.status === "sent") {
      await db
        .update(suppliersTable)
        .set({ whatsappVerified: "unconfirmed" })
        .where(and(eq(suppliersTable.id, row.supplierId), isNull(suppliersTable.whatsappVerified)));
      retried++;
    }
  }
  return retried;
}
