import { guardFor } from "../../shared/permissions";
import { Router } from "express";
import { db, customersTable } from "@workspace/db";
import { eq, ilike, or, and, ne, sql } from "drizzle-orm";
import { requireAuth } from "../../middlewares/auth";
import { isForeignKeyViolation } from "../../shared/pg-errors";
import { validateEgyptianPhone } from "../../shared/phone";

const router = Router();
router.use("/customers", guardFor("/customers"));
router.use("/customers", guardFor("/customers"));

// ─── Routes ────────────────────────────────────────────────────────────────

/**
 * A customer already holding this number, whatever spelling it was stored in.
 * Same three spellings as the supplier check: +2010…, 010…, 10….
 */
async function findCustomerByPhone(phone: string, exceptId?: number) {
  const e164 = phone.replace(/\D/g, "");
  const local = e164.replace(/^20/, "0");
  const national = e164.replace(/^20/, "");
  const rows = await db
    .select({ id: customersTable.id, name: customersTable.name })
    .from(customersTable)
    .where(
      sql`regexp_replace(coalesce(${customersTable.phone}, ''), '[^0-9]', '', 'g') IN (${e164}, ${local}, ${national})`,
    );
  return rows.find((r) => r.id !== exceptId);
}

// GET /customers — قائمة العملاء مع بحث اختياري
router.get("/customers", requireAuth, async (req, res): Promise<void> => {
  const { search, active } = req.query as Record<string, string>;

  const conditions = [];
  if (search)
    conditions.push(
      or(
        ilike(customersTable.name, `%${search}%`),
        ilike(customersTable.nickname, `%${search}%`),
        ilike(customersTable.phone, `%${search}%`),
        ilike(customersTable.customerId, `%${search}%`),
      ),
    );
  if (active === "true" || active === "false")
    conditions.push(eq(customersTable.isActive, active === "true"));

  const customers = await db
    .select()
    .from(customersTable)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(customersTable.name);

  res.json(customers.map((c) => serializeCustomer(c)));
});

// GET /customers/:id — عميل واحد
router.get("/customers/:id", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  const [customer] = await db.select().from(customersTable).where(eq(customersTable.id, id));
  if (!customer) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.json(serializeCustomer(customer));
});

// POST /customers — إضافة عميل
router.post("/customers", requireAuth, async (req, res): Promise<void> => {
  const { customerId, name, nickname, contactPerson, email, phone, address, taxId, notes } =
    req.body as Record<string, string>;

  if (!name || !phone || !address) {
    res.status(400).json({ error: "الاسم ورقم الهاتف والعنوان مطلوبة" });
    return;
  }

  // The customer form carries the same phone rule as the supplier form, so the
  // two screens cannot disagree about what a real number is.
  const phoneCheck = validateEgyptianPhone(phone, "رقم الهاتف");
  if (!phoneCheck.ok) {
    res.status(400).json({ error: phoneCheck.error, field: "phone" });
    return;
  }

  if (email && email.trim()) {
    const [existing] = await db
      .select()
      .from(customersTable)
      .where(ilike(customersTable.email, email.trim()))
      .limit(1);
    if (existing) {
      res.status(409).json({ error: `هذا البريد الإلكتروني مسجل بالفعل للعميل: ${existing.name}` });
      return;
    }
  }

  if (phoneCheck.value) {
    const existing = await findCustomerByPhone(phoneCheck.value);
    if (existing) {
      res.status(409).json({
        error: `رقم الهاتف مسجل بالفعل للعميل: ${existing.name}`,
        field: "phone",
      });
      return;
    }
  }

  const [customer] = await db
    .insert(customersTable)
    .values({
      customerId,
      name,
      nickname,
      contactPerson,
      email,
      phone: phoneCheck.value,
      address,
      taxId,
      notes,
    })
    .returning();
  res.status(201).json(serializeCustomer(customer));
});

// PATCH /customers/:id — تعديل عميل
router.patch("/customers/:id", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  const updates: Record<string, unknown> = {};
  const allowed = [
    "customerId",
    "name",
    "nickname",
    "contactPerson",
    "email",
    "phone",
    "address",
    "taxId",
    "notes",
    "isActive",
  ];
  for (const key of allowed) {
    if (req.body[key] !== undefined) updates[key] = req.body[key];
  }

  if (updates.email && String(updates.email).trim()) {
    const emailVal = String(updates.email).trim();
    const [existing] = await db
      .select()
      .from(customersTable)
      .where(and(ilike(customersTable.email, emailVal), ne(customersTable.id, id)))
      .limit(1);
    if (existing) {
      res.status(409).json({ error: `هذا البريد الإلكتروني مسجل بالفعل للعميل: ${existing.name}` });
      return;
    }
  }

  if (updates.phone !== undefined) {
    const check = validateEgyptianPhone(updates.phone, "رقم الهاتف");
    if (!check.ok) {
      res.status(400).json({ error: check.error, field: "phone" });
      return;
    }
    updates.phone = check.value || null;
    if (check.value) {
      const existing = await findCustomerByPhone(check.value, id);
      if (existing) {
        res.status(409).json({
          error: `رقم الهاتف مسجل بالفعل للعميل: ${existing.name}`,
          field: "phone",
        });
        return;
      }
    }
  }

  const [customer] = await db
    .update(customersTable)
    .set(updates)
    .where(eq(customersTable.id, id))
    .returning();
  if (!customer) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.json(serializeCustomer(customer));
});

// DELETE /customers/:id — حذف عميل (admin/manager فقط)
router.delete("/customers/:id", async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  try {
    const [deleted] = await db.delete(customersTable).where(eq(customersTable.id, id)).returning();
    if (!deleted) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.status(204).end();
  } catch (err: unknown) {
    // Drizzle hides the Postgres error text in `err.cause`, so a
    // `message.includes(...)` check never fires — see shared/pg-errors.ts.
    if (isForeignKeyViolation(err)) {
      res.status(409).json({
        error:
          "لا يمكن حذف هذا العميل لوجود طلبات تسعير أو أوامر شراء مرتبطة به. يمكنك تعطيله بدلاً من حذفه.",
      });
      return;
    }
    throw err;
  }
});

function serializeCustomer(c: typeof customersTable.$inferSelect) {
  return {
    id: c.id,
    customerId: c.customerId,
    name: c.name,
    nickname: c.nickname,
    contactPerson: c.contactPerson,
    email: c.email,
    phone: c.phone,
    address: c.address,
    taxId: c.taxId,
    notes: c.notes,
    isActive: c.isActive,
    createdAt: c.createdAt.toISOString(),
  };
}

export default router;
