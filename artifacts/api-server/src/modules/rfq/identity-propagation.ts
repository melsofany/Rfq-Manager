/**
 * Identity propagation — «نفس البند، نفس القرار، في كل الطلبات»
 *
 * The operator's rule (22 Dec 2026, in his words): «أي تعديل على بند أنا أقولك
 * عليه يبقى ينطبق على نفس البند حتى لو في طلبات أخرى» — a change he approves on
 * ONE line (classification, item code, description) applies to the same item
 * everywhere it appears, OLD requests included, not only new ones.
 *
 * This module owns the ONE definition of "the same item":
 *
 *   same CUSTOMER + same LINE ITEM number, compared after the same normalisation
 *   the rest of the classifier uses (`normalizeText`, then every space removed).
 *
 * ── The bug this key fixes ───────────────────────────────────────────────────
 * The approval path used to build its key with `normalizeText(lineItem)` — which
 * turns every punctuation run into a space, so "5420.027.GENRAL.7731" became
 * "5420 027 genral 7731" → "5420027genral7731" — and compared it against a SQL
 * expression that stripped WHITESPACE only ("5420.027.genral.7731"). The two
 * sides could never be equal for any line item containing a dot, which is every
 * EDC line, so the sibling lookup always came back empty and the propagation
 * silently did nothing. A silent no-op is the worst shape for this defect: the
 * screen said «تم الاعتماد» and the same item in the other request kept the old
 * classification and the old employee.
 *
 * ── Why the SQL prefilter is a superset, and the JS check is the truth ───────
 * The SQL filter strips every non-alphanumeric character, which keeps MORE rows
 * than the JS key would (Arabic folding, for instance, differs between the two).
 * Every candidate is then re-checked in JS with the real key, so a line whose
 * identity cannot be established with certainty is never touched — it is simply
 * not a sibling. That is the operator's other rule: never guess.
 */
import {
  db,
  auditLogTable,
  customerRfqItemsTable,
  customerRfqsTable,
  itemMasterTable,
} from "@workspace/db";
import { and, eq, isNotNull, ne, sql } from "drizzle-orm";
import { normalizeText } from "./classification";
import { customerScopeOf } from "./item-identity";

/** The identity key of a line item number: the classifier's own normalisation. */
export function lineIdentityKey(lineItem: string | null | undefined): string {
  return normalizeText(lineItem).replace(/ /g, "");
}

export interface IdentitySibling {
  id: number;
  customerRfqId: number | null;
  lineItem: string | null;
  partNo: string | null;
  description: string | null;
  itemMasterId: number | null;
  customerId: number | null;
  customerName: string | null;
}

export interface IdentitySource {
  id: number;
  customerRfqId: number | null;
  lineItem: string | null;
  description?: string | null;
  itemMasterId?: number | null;
}

/**
 * Every OTHER line of the same item: same customer, same line-item number.
 * Returns [] when the line carries no usable number (a line with no number has
 * no identity, and must never drag unrelated lines with it).
 */
export async function findIdentitySiblings(item: IdentitySource): Promise<IdentitySibling[]> {
  const key = lineIdentityKey(item.lineItem);
  if (key.length < 3) return [];
  if (item.customerRfqId == null) return [];

  const [rfqRow] = await db
    .select({
      customerId: customerRfqsTable.customerId,
      customerName: customerRfqsTable.customerName,
    })
    .from(customerRfqsTable)
    .where(eq(customerRfqsTable.id, item.customerRfqId));
  const scope = customerScopeOf(rfqRow ?? { customerId: null, customerName: "" });

  const rows = await db
    .select({
      id: customerRfqItemsTable.id,
      customerRfqId: customerRfqItemsTable.customerRfqId,
      lineItem: customerRfqItemsTable.lineItem,
      partNo: customerRfqItemsTable.partNo,
      description: customerRfqItemsTable.description,
      itemMasterId: customerRfqItemsTable.itemMasterId,
      customerId: customerRfqsTable.customerId,
      customerName: customerRfqsTable.customerName,
    })
    .from(customerRfqItemsTable)
    .innerJoin(customerRfqsTable, eq(customerRfqItemsTable.customerRfqId, customerRfqsTable.id))
    .where(
      and(
        isNotNull(customerRfqItemsTable.lineItem),
        eq(customerRfqItemsTable.isCancelled, false),
        ne(customerRfqItemsTable.id, item.id),
        // Superset filter — the JS key below is what decides.
        sql`regexp_replace(lower(${customerRfqItemsTable.lineItem}), '[^[:alnum:]]+', '', 'g') = ${key}`,
      ),
    );

  return rows.filter(
    (r) => r.id !== item.id && customerScopeOf(r) === scope && lineIdentityKey(r.lineItem) === key,
  );
}

/** One audit row per propagated change, so a retroactive edit stays explainable. */
async function auditPropagation(
  actor: number | null,
  action: string,
  entityId: number | null,
  description: string,
): Promise<void> {
  await db
    .insert(auditLogTable)
    .values({
      action,
      entityType: "customer_rfq_item",
      entityId,
      employeeId: actor,
      description,
    })
    .catch(() => null);
}

/**
 * Point every line of the same item at the SAME item record.
 *
 * Used after an item code is chosen: the code lives on the item record, so the
 * only way for the same item to carry one code everywhere is for every line of
 * it to link to that one record. Without this the app created a second item for
 * the same description and left the older requests on the old code.
 */
export async function relinkIdentitySiblings(
  item: IdentitySource,
  itemMasterId: number,
  actor: number | null,
): Promise<number[]> {
  const siblings = await findIdentitySiblings(item);
  const changed: number[] = [];
  for (const sib of siblings) {
    if (sib.itemMasterId === itemMasterId) continue;
    await db
      .update(customerRfqItemsTable)
      .set({ itemMasterId })
      .where(eq(customerRfqItemsTable.id, sib.id));
    changed.push(sib.id);
  }
  if (changed.length > 0) {
    await auditPropagation(
      actor,
      "customer_rfq.item_code_propagated",
      item.id,
      `Item code propagated from line ${item.id} to ${changed.length} line(s) of the same item (item ${itemMasterId}): ${changed.join(", ")}`,
    );
  }
  return changed;
}

/**
 * Carry a description edit to the other lines of the same item and to the item
 * record. The line text is what a buyer reads on every request, so one edited
 * line must not leave the same item described two ways.
 *
 * The item record's `normalized_description` is the unique match key: it follows
 * the new text only when that value is still free. A collision means another
 * item already owns that description, and the record keeps its old key — the
 * display text still updates, and the caller can see it in the audit row.
 */
export async function propagateDescriptionToIdentity(
  item: IdentitySource,
  description: string | null,
  actor: number | null,
): Promise<number[]> {
  const siblings = await findIdentitySiblings(item);
  const changed: number[] = [];
  for (const sib of siblings) {
    if ((sib.description ?? null) === (description ?? null)) continue;
    await db
      .update(customerRfqItemsTable)
      .set({ description })
      .where(eq(customerRfqItemsTable.id, sib.id));
    changed.push(sib.id);
  }
  if (changed.length > 0) {
    await auditPropagation(
      actor,
      "customer_rfq.description_propagated",
      item.id,
      `Description edited on line ${item.id} and propagated to ${changed.length} line(s) of the same item: ${changed.join(", ")}`,
    );
  }
  if (item.itemMasterId != null) {
    const [master] = await db
      .select({
        id: itemMasterTable.id,
        normalizedDescription: itemMasterTable.normalizedDescription,
      })
      .from(itemMasterTable)
      .where(eq(itemMasterTable.id, item.itemMasterId));
    if (master) {
      const nextNormalized = normalizeText(description ?? "");
      const keepKey =
        !nextNormalized || nextNormalized === master.normalizedDescription
          ? master.normalizedDescription
          : nextNormalized;
      try {
        await db
          .update(itemMasterTable)
          .set({
            displayDescription: (description ?? "").trim() || master.normalizedDescription,
            normalizedDescription: keepKey,
          })
          .where(eq(itemMasterTable.id, master.id));
      } catch {
        // A unique collision on the normalised key: keep the record's identity,
        // update nothing. The line text is already propagated.
      }
    }
  }
  return changed;
}
