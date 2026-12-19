import { db, suppliersTable, whatsappPhoneLinksTable } from "@workspace/db";
import { eq, ilike, sql } from "drizzle-orm";
import { logger } from "../../shared/logger";

/**
 * Resolve the supplier behind an inbound phone number.
 *
 * Shared by the inbound webhook and the representative bot (a number that is
 * both a rep and a supplier keeps its rep behaviour). The supplier-facing bot
 * that used to browse a supplier's open requests was removed; this lookup
 * remains because identifying the sender is not a bot feature.
 */

/** Digits-only canonical phone, matching the form Meta sends. */
export function canonicalPhone(phone: string): string {
  let c = (phone || "").replace(/[^\d]/g, "");
  if (c.startsWith("00")) c = c.slice(2);
  // A LOCAL Egyptian number: mobile `010…` (11 digits) and landline `02…`
  // (10 digits) both carry a trunk `0`, which is dropped in the international
  // form. The landline branch was missing, so `0227538195` stayed local and
  // Meta sends the international form, so a local number must be widened.
  if (c.startsWith("0")) c = "2" + c;
  // A bare mobile without the trunk zero (`1000000000`).
  else if (c.length === 10 && c.startsWith("1")) c = "20" + c;
  return c;
}

type SupplierIdentity = { id: number; name: string; phone: string | null };

/**
 * Resolve the supplier behind a phone number.
 *
 * Order matters: an operator's decision about a number outranks the number as
 * typed in a supplier row, because a supplier often writes down the line of the
 * person who answers rather than the company's WhatsApp line.
 *
 * The number is compared against EVERY number in the supplier's phone fields
 * (`whatsapp_supplier_numbers` splits «a / b» apart). The previous comparison
 * took the field as one string, so a supplier whose field held two numbers never
 * matched either of them — which is how inbound messages from suppliers we know
 * arrived with no supplier attached.
 */
export async function supplierByPhone(phone: string): Promise<SupplierIdentity | null> {
  const target = canonicalPhone(phone);
  if (!target) return null;

  try {
    const [decision] = await db
      .select({
        supplierId: whatsappPhoneLinksTable.supplierId,
        status: whatsappPhoneLinksTable.status,
      })
      .from(whatsappPhoneLinksTable)
      .where(eq(whatsappPhoneLinksTable.phone, target))
      .limit(1);
    if (decision?.status === "dismissed") return null;
    if (decision?.supplierId != null) {
      const [supplier] = await db
        .select({ id: suppliersTable.id, name: suppliersTable.name, phone: suppliersTable.phone })
        .from(suppliersTable)
        .where(eq(suppliersTable.id, decision.supplierId))
        .limit(1);
      if (supplier) return supplier;
    }
  } catch (err) {
    logger.warn({ err, phone }, "WhatsApp phone-link lookup failed");
  }

  try {
    const owned = await db.execute(
      sql`SELECT supplier_id FROM whatsapp_supplier_numbers WHERE phone = ${target} LIMIT 1`,
    );
    const supplierId = (owned.rows[0] as { supplier_id?: number } | undefined)?.supplier_id;
    if (supplierId != null) {
      const [supplier] = await db
        .select({ id: suppliersTable.id, name: suppliersTable.name, phone: suppliersTable.phone })
        .from(suppliersTable)
        .where(eq(suppliersTable.id, supplierId))
        .limit(1);
      if (supplier) return supplier;
    }
  } catch (err) {
    logger.warn({ err, phone }, "WhatsApp supplier-number lookup failed");
  }

  // Last resort for a row written before the view existed (or if it failed to
  // build): the old whole-field comparison, kept so a known number is still
  // recognised rather than landing unlinked.
  const tail = target.slice(-9);
  try {
    const rows = await db
      .select({ id: suppliersTable.id, name: suppliersTable.name, phone: suppliersTable.phone })
      .from(suppliersTable)
      .where(ilike(suppliersTable.phone, `%${tail}%`))
      .limit(5);
    return rows.find((r) => canonicalPhone(r.phone ?? "") === target) ?? null;
  } catch (err) {
    logger.warn({ err, phone }, "Supplier lookup by phone failed");
    return null;
  }
}
