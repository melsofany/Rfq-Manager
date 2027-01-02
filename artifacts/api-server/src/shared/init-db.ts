import { pool } from "@workspace/db";
import bcrypt from "bcryptjs";
import { logger } from "./logger";
import { seedKeywords } from "../modules/rfq/classification";
import {
  CATEGORY_REFERENCES,
  CATEGORY_UNIQUE_EXPR,
  categoryKeyExpr,
  CATEGORY_UNIQUE_EXPR_WITH_PARENT,
  categoryDedupeSql,
  planCategoryDedupe,
  refCountExpr,
  type CategoryRow,
} from "./category-dedupe";

/**
 * ONE row for a category NAME, as a scalar SQL expression.
 *
 * Every statement in the ELEC / «إضاءة» unification resolves a category by name,
 * and a name is NOT unique in `item_categories`. The unique index is partial
 * (`WHERE deleted_at IS NULL`), so a retired row and a live row can carry the
 * same name, and a soft-deleted row can be re-created beside it. Measured live on
 * 2026-12-19: two rows named «كهرباء» (5702, retired 18:33; 5724, created and
 * retired by the 18:25 tree rebuild). A scalar subquery keyed on that name then
 * returns two rows, Postgres raises 21000 («more than one row returned by a
 * subquery used as an expression»), and `initDb` aborts. That is how the 20:40
 * boot stopped every migration after it, and the WhatsApp template provisioning
 * with them.
 *
 * This expression is ONE row by construction:
 *   - a live, active row wins, so a merge never re-points live data at a retired
 *     category;
 *   - otherwise the oldest row, the canonical spelling of the name;
 *   - `LIMIT 1`, so a duplicate name can never raise 21000 again.
 *
 * It is deliberately NOT `min(id)` on its own: that picks the retired row even
 * when a live one exists, and quietly re-parents live categories onto it. It is
 * deliberately not a try/catch around the statement: a swallowed 21000 leaves
 * the merge half-applied and hides the duplicate that caused it.
 */
function categoryIdByName(name: string): string {
  return `(SELECT ic.id FROM item_categories ic WHERE ic.name = '${name}' ORDER BY (ic.deleted_at IS NULL AND ic.is_active) DESC, ic.id ASC LIMIT 1)`;
}

export async function initDb(): Promise<void> {
  logger.info("initDb: connecting to database...");
  const client = await pool.connect();
  logger.info("initDb: connected successfully");
  // The pool caps every statement at 20s (`lib/db/src/index.ts`, meant for page
  // requests). A migration is not a page request: an ALTER or CREATE INDEX that
  // waits behind the previous instance's traffic can exceed that budget without
  // being slow at all, and on 2026-12-19 the boot died on 57014 («canceling
  // statement due to statement timeout») inside this chain while every one of
  // these statements replayed here in under 3s. Give THIS session a migration
  // budget; the request path keeps its 20s guard.
  await client.query(`SET statement_timeout = 300000`); // 5 minutes
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS "user_sessions" (
        "sid" varchar NOT NULL COLLATE "default",
        "sess" json NOT NULL,
        "expire" timestamp(6) NOT NULL,
        CONSTRAINT "user_sessions_pkey" PRIMARY KEY ("sid")
      );
      CREATE INDEX IF NOT EXISTS "IDX_user_sessions_expire" ON "user_sessions" ("expire");
      CREATE TABLE IF NOT EXISTS representatives (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        phone TEXT NOT NULL UNIQUE,
        is_active BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS employees (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'purchasing',
        phone TEXT,
        is_active BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS suppliers (
        id SERIAL PRIMARY KEY,
        supplier_id TEXT,
        name TEXT NOT NULL,
        contact_person TEXT,
        email TEXT,
        phone TEXT,
        address TEXT,
        commercial_register TEXT,
        tax_registration TEXT,
        bank_name TEXT,
        bank_account_holder TEXT,
        bank_account_number TEXT,
        iban TEXT,
        swift_code TEXT,
        bank_branch TEXT,
        category TEXT NOT NULL DEFAULT 'general',
        is_active BOOLEAN NOT NULL DEFAULT true,
        -- الترحيب بالمورد: the contact we last addressed him on (see the ALTERs
        -- below — those are what add these to an existing table).
        greeted_phone TEXT,
        greeted_email TEXT,
        greeted_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS supplier_categories (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        parent_id INTEGER REFERENCES supplier_categories(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS supplier_category_links (
        id SERIAL PRIMARY KEY,
        supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
        category_id INTEGER NOT NULL REFERENCES supplier_categories(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS supplier_category_links_unique
        ON supplier_category_links (supplier_id, category_id);
      CREATE INDEX IF NOT EXISTS idx_supplier_category_links_category
        ON supplier_category_links (category_id);
      CREATE TABLE IF NOT EXISTS customers (
        id SERIAL PRIMARY KEY,
        customer_id TEXT,
        name TEXT NOT NULL,
        nickname TEXT,
        contact_person TEXT,
        email TEXT,
        phone TEXT,
        address TEXT,
        tax_id TEXT,
        notes TEXT,
        is_active BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS customer_rfqs (
        id SERIAL PRIMARY KEY,
        internal_no TEXT NOT NULL UNIQUE,
        customer_id INTEGER REFERENCES customers(id),
        customer_name TEXT NOT NULL,
        customer_rfq_no TEXT NOT NULL,
        number_auto_generated BOOLEAN NOT NULL DEFAULT false,
        entry_date TEXT,
        expiry_date TEXT,
        buyer_name TEXT,
        status TEXT NOT NULL DEFAULT 'draft',
        notes TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS customer_rfq_items (
        id SERIAL PRIMARY KEY,
        customer_rfq_id INTEGER NOT NULL REFERENCES customer_rfqs(id) ON DELETE CASCADE,
        part_no TEXT,
        line_item TEXT,
        description TEXT,
        uom TEXT,
        qty NUMERIC(15,4),
        unit_price NUMERIC(15,4),
        category_id INTEGER,
        is_cancelled BOOLEAN NOT NULL DEFAULT false,
        attribution_first_po_at TIMESTAMPTZ,
        attribution_employee_id INTEGER,
        attribution_employee_name TEXT,
        attribution_event TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS rfq (
        id SERIAL PRIMARY KEY,
        internal_rfq_no TEXT NOT NULL UNIQUE,
        customer_rfq_no TEXT NOT NULL,
        customer_rfq_date TEXT,
        required_response_date TEXT,
        status TEXT NOT NULL DEFAULT 'DRAFT',
        employee_id INTEGER REFERENCES employees(id),
        notes TEXT,
        expires_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS rfq_items (
        id SERIAL PRIMARY KEY,
        rfq_id INTEGER NOT NULL REFERENCES rfq(id) ON DELETE CASCADE,
        item_id TEXT,
        line_item TEXT,
        part_no TEXT,
        description TEXT NOT NULL,
        uom TEXT,
        qty NUMERIC(15,4),
        reference_price NUMERIC(15,4),
        customer_rfq_item_id INTEGER REFERENCES customer_rfq_items(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS sent_log (
        id SERIAL PRIMARY KEY,
        rfq_id INTEGER NOT NULL REFERENCES rfq(id) ON DELETE CASCADE,
        supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
        employee_id INTEGER REFERENCES employees(id),
        token TEXT NOT NULL UNIQUE,
        close_date TEXT,
        link_opened BOOLEAN NOT NULL DEFAULT false,
        open_count INTEGER NOT NULL DEFAULT 0,
        first_opened_at TIMESTAMPTZ,
        last_opened_at TIMESTAMPTZ,
        offer_submitted BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS sent_log_items (
        id SERIAL PRIMARY KEY,
        sent_log_id INTEGER NOT NULL REFERENCES sent_log(id) ON DELETE CASCADE,
        rfq_item_id INTEGER NOT NULL REFERENCES rfq_items(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (sent_log_id, rfq_item_id)
      );
      CREATE TABLE IF NOT EXISTS offers (
        id SERIAL PRIMARY KEY,
        rfq_id INTEGER NOT NULL REFERENCES rfq(id) ON DELETE CASCADE,
        supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
        sent_log_id INTEGER REFERENCES sent_log(id),
        employee_id INTEGER REFERENCES employees(id),
        total_price NUMERIC(15,4),
        general_notes TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS offer_items (
        id SERIAL PRIMARY KEY,
        offer_id INTEGER NOT NULL REFERENCES offers(id) ON DELETE CASCADE,
        rfq_item_id INTEGER NOT NULL REFERENCES rfq_items(id),
        price NUMERIC(15,4) NOT NULL,
        tax_included BOOLEAN NOT NULL DEFAULT false,
        is_approved BOOLEAN NOT NULL DEFAULT false,
        delivery_days INTEGER,
        notes TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS audit_log (
        id SERIAL PRIMARY KEY,
        action TEXT NOT NULL,
        entity_type TEXT,
        entity_id INTEGER,
        employee_id INTEGER REFERENCES employees(id),
        description TEXT NOT NULL,
        ip_address TEXT,
        user_agent TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS whatsapp_chats (
        id SERIAL PRIMARY KEY,
        wa_message_id TEXT UNIQUE,
        direction TEXT NOT NULL,
        phone TEXT NOT NULL,
        supplier_id INTEGER REFERENCES suppliers(id),
        body TEXT NOT NULL,
        is_read BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS whatsapp_reactions (
        id SERIAL PRIMARY KEY,
        wa_message_id TEXT NOT NULL,
        reactor_phone TEXT NOT NULL,
        emoji TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT uniq_wa_reaction UNIQUE (wa_message_id, reactor_phone)
      );
      CREATE INDEX IF NOT EXISTS idx_wa_reactions_msg_id ON whatsapp_reactions (wa_message_id);
      CREATE TABLE IF NOT EXISTS whatsapp_media (
        wa_media_id TEXT PRIMARY KEY,
        data BYTEA NOT NULL,
        mime_type TEXT NOT NULL,
        filename TEXT,
        stored_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS rfq_attachments (
        id SERIAL PRIMARY KEY,
        rfq_id INTEGER NOT NULL REFERENCES rfq(id) ON DELETE CASCADE,
        original_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        content TEXT NOT NULL,
        uploaded_by INTEGER REFERENCES employees(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS offer_attachments (
        id SERIAL PRIMARY KEY,
        offer_id INTEGER NOT NULL REFERENCES offers(id) ON DELETE CASCADE,
        original_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        content TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS purchase_orders (
        id SERIAL PRIMARY KEY,
        internal_po_no TEXT NOT NULL UNIQUE,
        sheet_po_no TEXT NOT NULL,
        receiver_name TEXT,
        receiver_phone TEXT,
        status TEXT NOT NULL DEFAULT 'draft',
        employee_id INTEGER REFERENCES employees(id),
        rfq_id INTEGER REFERENCES rfq(id),
        notes TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS purchase_order_items (
        id SERIAL PRIMARY KEY,
        po_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
        item_id TEXT,
        line_item TEXT,
        part_no TEXT,
        description TEXT NOT NULL,
        uom TEXT,
        qty NUMERIC(15,4),
        reference_price NUMERIC(15,4),
        tax_included BOOLEAN NOT NULL DEFAULT false,
        supplier_id INTEGER REFERENCES suppliers(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS work_order_assignments (
        id SERIAL PRIMARY KEY,
        po_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
        representative_id INTEGER REFERENCES representatives(id),
        representative_name TEXT NOT NULL,
        representative_phone TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'sent',
        pending_action TEXT,
        wa_message_id TEXT,
        rejection_reason TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS customer_pos (
        id SERIAL PRIMARY KEY,
        internal_po_no TEXT NOT NULL UNIQUE,
        customer_po_no TEXT NOT NULL,
        customer_id INTEGER REFERENCES customers(id),
        customer_name TEXT,
        po_date TEXT,
        buyer_name TEXT,
        status TEXT NOT NULL DEFAULT 'draft',
        employee_id INTEGER REFERENCES employees(id),
        employee_name TEXT,
        notes TEXT,
        status_before_cancel TEXT,
        cancelled_at TIMESTAMPTZ,
        cancelled_by_employee_id INTEGER REFERENCES employees(id),
        cancelled_by_name TEXT,
        cancel_reason TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS customer_po_items (
        id SERIAL PRIMARY KEY,
        customer_po_id INTEGER NOT NULL REFERENCES customer_pos(id) ON DELETE CASCADE,
        customer_rfq_id INTEGER REFERENCES customer_rfqs(id),
        customer_rfq_item_id INTEGER REFERENCES customer_rfq_items(id) ON DELETE SET NULL,
        part_no TEXT,
        line_item TEXT,
        description TEXT,
        uom TEXT,
        qty NUMERIC(15,4),
        unit_price NUMERIC(15,4),
        delivery_date TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    // ── Permanent document numbering ─────────────────────────────────────────
    // One counter per document series per year, never decremented: a number is
    // never reused after a delete (CPO-2026-000496 was handed to a second order
    // the same day the first one was deleted) and a restart cannot reset the
    // series. Allocation is ONE atomic statement (INSERT ... ON CONFLICT DO
    // UPDATE ... RETURNING, shared/number-sequence.ts) that seeds itself from
    // the highest number already in customer_pos/customer_rfqs.
    await client.query(`
      CREATE TABLE IF NOT EXISTS document_number_sequences (
        series TEXT NOT NULL,
        year INTEGER NOT NULL,
        last_value BIGINT NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (series, year)
      );
    `);

    // Add tax_included to purchase_order_items (safe migration — skipped if already present)
    await client.query(`
      ALTER TABLE purchase_order_items
        ADD COLUMN IF NOT EXISTS tax_included BOOLEAN NOT NULL DEFAULT false;
    `);

    // Rejection of a supplier price, with its reason. Each column in its own
    // statement: a sibling failure inside one query must not roll the others back.
    await client.query(`ALTER TABLE offer_items ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE offer_items ADD COLUMN IF NOT EXISTS rejected_by INTEGER`);
    await client.query(`ALTER TABLE offer_items ADD COLUMN IF NOT EXISTS rejection_reason TEXT`);

    // Add description to customer_rfq_items (safe migration — skipped if already present)
    await client.query(`
      ALTER TABLE customer_rfq_items ADD COLUMN IF NOT EXISTS description TEXT;
      ALTER TABLE customer_rfq_items ADD COLUMN IF NOT EXISTS unit_price NUMERIC(15,4);
    `);

    // ── Responsibility tables (EARLY — must precede any data-dependent DDL) ──
    // These CREATEs are ordered BEFORE the migrations that rewrite existing rows
    // (phone canonicalization, RFQ/PO backfills). Those rewrites touch real data
    // and can fail on a conflict; because initDb() aborts at the first failing
    // statement, a later failure would skip every statement after it — which is
    // exactly how the item_categories table ended up missing in production while
    // the server kept serving. Creating these tables early makes their existence
    // independent of any data-dependent migration below.
    // ── Item categories + employee ownership + per-item assignment ───────────
    // DDL lives here (NOT drizzle-kit push). Each statement is its own
    // client.query: statements share an implicit transaction, so a sibling
    // failure would otherwise roll a CREATE back silently.
    await client.query(`
      CREATE TABLE IF NOT EXISTS item_categories (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        code TEXT,
        is_active BOOLEAN NOT NULL DEFAULT true,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS employee_categories (
        id SERIAL PRIMARY KEY,
        employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
        category_id INTEGER NOT NULL REFERENCES item_categories(id) ON DELETE CASCADE,
        is_primary BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS employee_categories_employee_category_uq
        ON employee_categories (employee_id, category_id);
    `);

    // At most ONE primary owner per category, enforced by the database. The
    // API guard on /item-categories/:id/owners only covered one write path, so
    // /employees/:id/categories could still insert a second primary — which made
    // the responsible employee non-deterministic. The index below would reject
    // existing violations, so demote every extra primary FIRST (keeping the
    // lowest id, the same tie-break `pickOwner` uses) in its own statement.
    await client.query(`
      UPDATE employee_categories ec
      SET is_primary = false
      WHERE ec.is_primary
        AND ec.id <> (
          SELECT min(ec2.id)
          FROM employee_categories ec2
          WHERE ec2.category_id = ec.category_id AND ec2.is_primary
        );
    `);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS employee_categories_one_primary_uq
        ON employee_categories (category_id)
        WHERE is_primary;
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS rfq_item_assignments (
        id SERIAL PRIMARY KEY,
        rfq_item_id INTEGER NOT NULL REFERENCES rfq_items(id) ON DELETE CASCADE,
        customer_rfq_item_id INTEGER REFERENCES customer_rfq_items(id) ON DELETE SET NULL,
        category_id INTEGER REFERENCES item_categories(id) ON DELETE SET NULL,
        employee_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
        source TEXT NOT NULL DEFAULT 'auto',
        confidence NUMERIC(5,2),
        assigned_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
        assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS rfq_item_assignments_item_uq
        ON rfq_item_assignments (rfq_item_id);
      CREATE INDEX IF NOT EXISTS idx_rfq_item_assignments_employee
        ON rfq_item_assignments (employee_id);
      CREATE INDEX IF NOT EXISTS idx_rfq_item_assignments_category
        ON rfq_item_assignments (category_id);
    `);

    // ── Responsibility source of truth (customer items) ─────────────────────
    // New assignment table keyed on the CUSTOMER item. DDL in its own statement.
    await client.query(`
      CREATE TABLE IF NOT EXISTS customer_rfq_item_assignments (
        id SERIAL PRIMARY KEY,
        customer_rfq_item_id INTEGER NOT NULL REFERENCES customer_rfq_items(id) ON DELETE RESTRICT,
        category_id INTEGER REFERENCES item_categories(id) ON DELETE SET NULL,
        employee_id INTEGER REFERENCES employees(id) ON DELETE RESTRICT,
        source TEXT NOT NULL DEFAULT 'auto',
        confidence NUMERIC(5,2),
        assigned_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
        assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        valid_from TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
        valid_to TIMESTAMPTZ
      );
      -- At most ONE open period per item. Closed-period overlap is prevented by
      -- the gist EXCLUDE constraint added in the migration block below.
      CREATE UNIQUE INDEX IF NOT EXISTS customer_rfq_item_assignments_open_uq
        ON customer_rfq_item_assignments (customer_rfq_item_id) WHERE valid_to IS NULL;
      CREATE INDEX IF NOT EXISTS idx_customer_rfq_item_assignments_employee
        ON customer_rfq_item_assignments (employee_id);
      CREATE INDEX IF NOT EXISTS idx_customer_rfq_item_assignments_category
        ON customer_rfq_item_assignments (category_id);
    `);

    // Per-change audit of responsibility / category (old→new, actor, reason).
    await client.query(`
      CREATE TABLE IF NOT EXISTS item_assignment_audit (
        id SERIAL PRIMARY KEY,
        scope TEXT NOT NULL,
        customer_rfq_item_id INTEGER,
        rfq_item_id INTEGER,
        category_id_old INTEGER,
        category_id_new INTEGER,
        employee_id_old INTEGER,
        employee_id_new INTEGER,
        changed_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
        reason TEXT,
        changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_item_assignment_audit_customer_item
        ON item_assignment_audit (customer_rfq_item_id);
      CREATE INDEX IF NOT EXISTS idx_item_assignment_audit_rfq_item
        ON item_assignment_audit (rfq_item_id);
    `);

    // تصنيفات البند المتعددة — one item may belong to several categories. The
    // primary category stays on customer_rfq_items.category_id; this junction
    // records the extra ones a manager attaches. Kept in its OWN statement so a
    // sibling failure can never roll the CREATE back silently.
    await client.query(`
      CREATE TABLE IF NOT EXISTS customer_rfq_item_categories (
        id SERIAL PRIMARY KEY,
        customer_rfq_item_id INTEGER NOT NULL REFERENCES customer_rfq_items(id) ON DELETE CASCADE,
        category_id INTEGER NOT NULL REFERENCES item_categories(id) ON DELETE CASCADE,
        employee_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
        added_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS customer_rfq_item_categories_uq
        ON customer_rfq_item_categories (customer_rfq_item_id, category_id);
      CREATE INDEX IF NOT EXISTS idx_customer_rfq_item_categories_item
        ON customer_rfq_item_categories (customer_rfq_item_id);
    `);

    // ذاكرة تصنيف هوية البند — permanent, admin-authoritative classification
    // memory. The recorded defect: the SAME item (same Line Item / Part No /
    // description) got DIFFERENT categories across RFQs. This table is the shared
    // memory that stops it. Kept in its OWN statement: statements share an
    // implicit transaction, so a sibling failure would roll this CREATE back
    // silently (the exact class of bug that left item_categories missing).
    await client.query(`
      CREATE TABLE IF NOT EXISTS item_classification_identity (
        id SERIAL PRIMARY KEY,
        identity_key TEXT NOT NULL,
        part_no TEXT,
        description_sig TEXT,
        category_id INTEGER REFERENCES item_categories(id) ON DELETE SET NULL,
        subcategory_ids TEXT,
        brand_id INTEGER,
        source TEXT NOT NULL DEFAULT 'auto',
        confidence NUMERIC(5,2),
        decided_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
        times_seen INTEGER NOT NULL DEFAULT 1,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS item_classification_identity_key_uq
        ON item_classification_identity (identity_key);
      CREATE INDEX IF NOT EXISTS idx_item_classification_identity_category
        ON item_classification_identity (category_id);
    `);

    // Add reactivated_at to suppliers — used by the auto-deactivate sweep so a
    // manual reactivation resets the no-reply counter (needs 10 MORE unanswered
    // sends to auto-deactivate again).
    await client.query(`
      ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS reactivated_at TIMESTAMPTZ;
    `);

    // Add invoice_has_vat to suppliers — marks suppliers that DO NOT issue VAT
    // invoices (غير مُسجَّلin VAT). Purchases from them carry no deductible
    // input VAT; the full amount becomes cost/expense, enabling the company to
    // measure the VAT deficit (عجز ض.ق.م.) caused by those deals.
    await client.query(`
      ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS invoice_has_vat BOOLEAN NOT NULL DEFAULT true;
    `);

    // بيانات السجل التجاري والتسجيل الضريبي والبيانات البنكية للمورد
    await client.query(`
      ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS phone2 TEXT;
      ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS whatsapp_verified TEXT;
      ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS whatsapp_verified_at TIMESTAMPTZ;
      CREATE TABLE IF NOT EXISTS supplier_whatsapp_welcomes (
        id SERIAL PRIMARY KEY,
        supplier_id INTEGER,
        phone TEXT NOT NULL,
        template_name TEXT NOT NULL,
        wa_message_id TEXT,
        status TEXT NOT NULL,
        error_code TEXT,
        error_detail TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS supplier_whatsapp_welcomes_phone_idx
        ON supplier_whatsapp_welcomes (phone);
      CREATE INDEX IF NOT EXISTS supplier_whatsapp_welcomes_wamid_idx
        ON supplier_whatsapp_welcomes (wa_message_id);
      ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS commercial_register TEXT;
      ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS tax_registration TEXT;
      ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS bank_name TEXT;
      ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS bank_account_holder TEXT;
      ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS bank_account_number TEXT;
      ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS iban TEXT;
      ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS swift_code TEXT;
      ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS bank_branch TEXT;
    `);

    await client.query(`
      ALTER TABLE supplier_categories ADD COLUMN IF NOT EXISTS parent_id INTEGER REFERENCES supplier_categories(id) ON DELETE SET NULL;
    `);

    // What the supplier trades in, captured by the supplier portal's public form.
    // «البنود» and «العلامات التجارية» are free text the category catalogue
    // cannot hold, and they are the applicant's own words — the reviewer checks
    // them against the uploaded invoices. Kept as JSON arrays so a supplier with
    // 40 items does not need 40 columns. Their own statement so a failure here
    // cannot roll back the columns above.
    await client.query(`
      ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS supplied_items JSONB NOT NULL DEFAULT '[]'::jsonb;
    `);
    await client.query(`
      ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS brand_names JSONB NOT NULL DEFAULT '[]'::jsonb;
    `);
    // Which portal application produced this supplier — the trace from a
    // supplier row back to the form and its uploaded documents.
    await client.query(`
      ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS portal_application_id INTEGER;
    `);

    // Employees allowed to READ a company mailbox in the app (read-only grant).
    await client.query(`
      CREATE TABLE IF NOT EXISTS mailbox_access (
        id SERIAL PRIMARY KEY,
        mailbox TEXT NOT NULL,
        employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS mailbox_access_unique ON mailbox_access (mailbox, employee_id);
    `);

    // استكمال بيانات المورد — the stamp left when the SUPPLIER himself confirmed
    // his data through the one-time registration link. Its own statement: a
    // sibling failure in a shared literal would roll this ALTER back silently.
    await client.query(
      `ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS registration_verified_at TIMESTAMPTZ`,
    );

    // الترحيب بالمورد — the contact we last addressed the supplier on. Its own
    // statement for the same reason as above: a CREATE TABLE IF NOT EXISTS is a
    // no-op on an existing table, so these ALTERs are the only thing that adds
    // the columns on a database that already has `suppliers`.
    await client.query(`
      ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS greeted_phone TEXT;
      ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS greeted_email TEXT;
      ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS greeted_at TIMESTAMPTZ;
    `);

    // طلبات استكمال بيانات المورد — one row per registration link sent to a
    // supplier who has no bank data (a PO cannot be paid without it, so it is
    // not dispatched until the supplier fills this in).
    await client.query(`
      CREATE TABLE IF NOT EXISTS supplier_registration_requests (
        id SERIAL PRIMARY KEY,
        supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
        token TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'pending',
        held_data JSONB,
        requested_fields JSONB,
        submitted_data JSONB,
        confirmed_data JSONB,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_mismatch_at TIMESTAMPTZ,
        last_mismatch_fields JSONB,
        po_id INTEGER REFERENCES purchase_orders(id) ON DELETE SET NULL,
        created_by_employee_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        completed_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(
      `CREATE INDEX IF NOT EXISTS supplier_registration_requests_supplier_idx ON supplier_registration_requests (supplier_id, status)`,
    );

    // Add owning customer to customer_pos (safe migration — skipped if already present)
    await client.query(`
      ALTER TABLE customer_pos ADD COLUMN IF NOT EXISTS customer_id INTEGER REFERENCES customers(id);
      ALTER TABLE customer_pos ADD COLUMN IF NOT EXISTS customer_name TEXT;
    `);

    // Cancelled state for customer POs (ملغي). A customer cancels an order after
    // it was entered; the record keeps its history, its lines are zeroed, and the
    // who/when/why is stored beside it. Safe migration — skipped if present.
    await client.query(`
      ALTER TABLE customer_pos ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
      ALTER TABLE customer_pos ADD COLUMN IF NOT EXISTS cancelled_by_employee_id INTEGER REFERENCES employees(id);
      ALTER TABLE customer_pos ADD COLUMN IF NOT EXISTS cancelled_by_name TEXT;
      ALTER TABLE customer_pos ADD COLUMN IF NOT EXISTS cancel_reason TEXT;
      ALTER TABLE customer_pos ADD COLUMN IF NOT EXISTS status_before_cancel TEXT;
    `);

    // Add delivery_days and notes to offer_items (safe migration — skipped if already present)
    await client.query(`
      ALTER TABLE offer_items ADD COLUMN IF NOT EXISTS delivery_days INTEGER;
      ALTER TABLE offer_items ADD COLUMN IF NOT EXISTS notes TEXT;
      ALTER TABLE offer_items ADD COLUMN IF NOT EXISTS is_approved BOOLEAN NOT NULL DEFAULT false;
    `);

    // Link supplier RFQ items back to the originating customer RFQ item for
    // exact margin checks. Nullable for legacy/sheet-only supplier RFQs.
    await client.query(`
      ALTER TABLE rfq_items ADD COLUMN IF NOT EXISTS customer_rfq_item_id INTEGER REFERENCES customer_rfq_items(id) ON DELETE SET NULL;
    `);

    // Record the employee who entered each customer RFQ (auto from session).
    await client.query(`
      ALTER TABLE customer_rfqs ADD COLUMN IF NOT EXISTS employee_id INTEGER REFERENCES employees(id);
      ALTER TABLE customer_rfqs ADD COLUMN IF NOT EXISTS employee_name TEXT;
    `);

    // Add media columns to whatsapp_chats (safe migration — skipped if already present)
    await client.query(`
        ALTER TABLE whatsapp_chats ADD COLUMN IF NOT EXISTS media_id TEXT;
        ALTER TABLE whatsapp_chats ADD COLUMN IF NOT EXISTS media_type TEXT;
        ALTER TABLE whatsapp_chats ADD COLUMN IF NOT EXISTS mime_type TEXT;
        ALTER TABLE whatsapp_chats ADD COLUMN IF NOT EXISTS filename TEXT;
        ALTER TABLE whatsapp_chats ADD COLUMN IF NOT EXISTS reply_to_message_id TEXT;
      `);

    // Historical rows written by the old fallback carry our own diagnostic token
    // as the message body — «[رسالة من نوع: system]» — which reached the operator
    // as literal enum text and prompted «الرساله مش واضحه؟». The type is still in
    // the text, so the mapping is exact; rewriting makes the old rows readable
    // instead of leaving 24 unreadable messages in the inbox forever.
    await client.query(`
      UPDATE whatsapp_chats
         SET body = CASE
           WHEN body LIKE '%: system]%' THEN 'ℹ️ رسالة نظام من واتساب'
           WHEN body LIKE '%: reaction]%' THEN '↩️ تفاعل على رسالة'
           WHEN body LIKE '%: unsupported]%' THEN '⚠️ نوع رسالة غير مدعوم من واتساب (لم يُقرأ محتواها)'
           ELSE '⚠️ رسالة غير مفهومة — أرسل نصًا أو مرفقًا'
         END
       WHERE body LIKE '[رسالة من نوع: %]';
    `);

    // Add the WhatsApp profile name column (safe migration — skipped if present)
    await client.query(`
        ALTER TABLE whatsapp_chats ADD COLUMN IF NOT EXISTS contact_name TEXT;
      `);

    // Add filename column to whatsapp_media (safe migration — skipped if already present)
    await client.query(`
        ALTER TABLE whatsapp_media ADD COLUMN IF NOT EXISTS filename TEXT;
      `);

    // Migrate old RFQ status values to new unified status workflow (idempotent)
    await client.query(`
        UPDATE rfq SET status = 'DRAFT' WHERE status = 'draft';
        UPDATE rfq SET status = 'SENT' WHERE status = 'sent';
        UPDATE rfq SET status = 'QUOTED' WHERE status IN ('partial', 'completed');
        UPDATE rfq SET status = 'FAILED' WHERE status IN ('closed', 'cancelled');
        ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS rfq_id INTEGER REFERENCES rfq(id);
      `);

    // Backfill historical data: SENT RFQs that already have offers → QUOTED
    await client.query(`
        UPDATE rfq
        SET status = 'QUOTED'
        WHERE status = 'SENT'
          AND id IN (SELECT DISTINCT rfq_id FROM offers);
      `);

    // Backfill historical data: SENT/QUOTED RFQs linked to a purchase order → SUCCESS
    await client.query(`
        UPDATE rfq
        SET status = 'SUCCESS'
        WHERE status IN ('SENT', 'QUOTED')
          AND id IN (SELECT DISTINCT rfq_id FROM purchase_orders WHERE rfq_id IS NOT NULL);
      `);

    // ── Goods receipt / customer delivery tracking (line-item level) ───────
    // New columns on existing tables (safe migration — skipped if present).
    await client.query(`
      ALTER TABLE purchase_order_items
        ADD COLUMN IF NOT EXISTS customer_po_item_id INTEGER REFERENCES customer_po_items(id) ON DELETE SET NULL;
      ALTER TABLE purchase_order_items
        ADD COLUMN IF NOT EXISTS promised_delivery_date TEXT;
      ALTER TABLE purchase_order_items
        ADD COLUMN IF NOT EXISTS total_received_qty NUMERIC(15,4);
      ALTER TABLE purchase_order_items
        ADD COLUMN IF NOT EXISTS total_accepted_qty NUMERIC(15,4);
      ALTER TABLE purchase_order_items
        ADD COLUMN IF NOT EXISTS total_rejected_qty NUMERIC(15,4);
      ALTER TABLE purchase_order_items
        ADD COLUMN IF NOT EXISTS final_actual_cost NUMERIC(15,4);
      ALTER TABLE purchase_order_items
        ADD COLUMN IF NOT EXISTS line_status TEXT NOT NULL DEFAULT 'pending';

      -- RFQ ↔ PO line allocations (internal only; never sent to suppliers).
      CREATE TABLE IF NOT EXISTS rfq_po_allocations (
        id SERIAL PRIMARY KEY,
        rfq_item_id INTEGER NOT NULL REFERENCES rfq_items(id) ON DELETE CASCADE,
        po_item_id INTEGER NOT NULL REFERENCES purchase_order_items(id) ON DELETE CASCADE,
        allocated_qty NUMERIC(15,4) NOT NULL,
        match_basis TEXT NOT NULL,
        confidence TEXT NOT NULL DEFAULT 'auto',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS rfq_po_alloc_rfq_item_idx ON rfq_po_allocations(rfq_item_id);
      CREATE UNIQUE INDEX IF NOT EXISTS rfq_po_alloc_pair_uidx ON rfq_po_allocations(rfq_item_id, po_item_id);

      ALTER TABLE customer_po_items
        ADD COLUMN IF NOT EXISTS total_delivered_qty NUMERIC(15,4);
      ALTER TABLE customer_po_items
        ADD COLUMN IF NOT EXISTS total_rejected_by_customer_qty NUMERIC(15,4);
      ALTER TABLE customer_po_items
        ADD COLUMN IF NOT EXISTS delivery_status TEXT NOT NULL DEFAULT 'pending';
      ALTER TABLE customer_po_items
        ADD COLUMN IF NOT EXISTS highlight_color TEXT;
      ALTER TABLE customer_po_items
        ADD COLUMN IF NOT EXISTS highlight_note TEXT;

      ALTER TABLE work_order_assignments
        ADD COLUMN IF NOT EXISTS po_item_id INTEGER REFERENCES purchase_order_items(id) ON DELETE SET NULL;
      ALTER TABLE work_order_assignments
        ADD COLUMN IF NOT EXISTS customer_po_id INTEGER REFERENCES customer_pos(id) ON DELETE CASCADE;
      ALTER TABLE work_order_assignments
        ADD COLUMN IF NOT EXISTS customer_po_item_id INTEGER REFERENCES customer_po_items(id) ON DELETE SET NULL;
      ALTER TABLE work_order_assignments
        ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'receipt';
    `);

    // Removed-from-PO items are kept as detached cancelled rows (for the items
    // sheet view), so the owning-PO link must allow NULL. Runs as its OWN
    // statement: statements inside one multi-statement client.query share an
    // implicit transaction, so a failure in any sibling rolls this back too.
    // (A stray JS-style "//" comment here previously made the whole block a
    // syntax error, silently leaving the column NOT NULL and breaking every
    // soft-cancel with a not-null violation.)
    await client.query(`
      ALTER TABLE customer_po_items
        ALTER COLUMN customer_po_id DROP NOT NULL;
    `);

    // Normalize stored representative / work-order-assignment phones to the
    // canonical digits-only international form (no "+", no leading "00",
    // Egyptian local "01…" → "201…"). The WhatsApp rep-bot lookups compare
    // canonical forms, so rows stored historically with a leading "+" would
    // otherwise never match an incoming Meta wa_id ("20…") and the rep bot
    // would not engage. Idempotent — rows already canonical are unchanged.
    //
    // COLLISION-SAFE. representatives.phone is UNIQUE, and two rows that
    // canonicalize to the same value (e.g. "+2010…" and "2010…") used to abort
    // this statement with a duplicate-key violation on representatives_phone_key.
    // Because initDb() stops at the first failing statement, that single
    // duplicate skipped every later migration — which is how item_categories
    // ended up missing in production while the server kept serving. The UPDATE
    // now canonicalizes ONLY rows whose canonical value is unique across the
    // table; colliding rows are left untouched (no data loss, no deactivation)
    // instead of crashing the whole boot.
    await client.query(`
      WITH canon AS (
        SELECT id,
               CASE WHEN phone ~ '[^0-9]'
                    THEN regexp_replace(phone, '[^0-9]', '', 'g')
                    ELSE phone END AS digits
        FROM representatives
      ),
      norm AS (
        SELECT id,
               CASE
                 WHEN digits LIKE '00%' THEN substr(digits, 3)
                 WHEN length(digits) = 11 AND digits LIKE '0%' THEN '2' || substr(digits, 2)
                 WHEN length(digits) = 10 AND digits LIKE '1%' THEN '20' || digits
                 ELSE digits
               END AS canonical
        FROM canon
      ),
      uniq AS (
        SELECT canonical FROM norm GROUP BY canonical HAVING count(*) = 1
      )
      UPDATE representatives r
         SET phone = n.canonical
        FROM norm n
        JOIN uniq u ON u.canonical = n.canonical
       WHERE r.id = n.id
         AND r.phone IS DISTINCT FROM n.canonical;
    `);

    // Work-order assignments have no UNIQUE constraint on the phone, so the
    // simple form is safe and keeps every row canonical.
    await client.query(`
      UPDATE work_order_assignments
        SET representative_phone = regexp_replace(representative_phone, '[^0-9]', '', 'g')
        WHERE representative_phone ~ '[^0-9]';
      UPDATE work_order_assignments
        SET representative_phone = substr(representative_phone, 3)
        WHERE representative_phone LIKE '00%';
      UPDATE work_order_assignments
        SET representative_phone = '2' || substr(representative_phone, 2)
        WHERE length(representative_phone) = 11 AND representative_phone LIKE '0%';
      UPDATE work_order_assignments
        SET representative_phone = '20' || representative_phone
        WHERE length(representative_phone) = 10 AND representative_phone LIKE '1%';
    `);

    // Per-line supplier PO receipt log. A purchase_order_item may have several
    // rows (partial shipments); the aggregated totals mirror onto
    // purchase_order_items, but these rows are the source of truth.
    await client.query(`
      CREATE TABLE IF NOT EXISTS po_item_receipts (
        id SERIAL PRIMARY KEY,
        po_item_id INTEGER NOT NULL REFERENCES purchase_order_items(id) ON DELETE CASCADE,
        po_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
        assignment_id INTEGER REFERENCES work_order_assignments(id) ON DELETE SET NULL,
        received_qty NUMERIC(15,4),
        accepted_qty NUMERIC(15,4),
        rejected_qty NUMERIC(15,4),
        rejection_reason TEXT,
        actual_cost NUMERIC(15,4),
        receipt_status TEXT NOT NULL DEFAULT 'received',
        received_by TEXT,
        received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // Per-line customer delivery log. Delivered qty is guarded in the API
    // against the accepted qty received from the supplier (via customerPoItemId).
    //
    // The CREATE is kept separate from the idempotency INDEXES on purpose: this
    // table predates the idempotency columns, so on an existing database the
    // `CREATE TABLE IF NOT EXISTS` is a no-op and the columns are still absent —
    // creating `..._operation_uq ON (operation_key, ...)` in the same block then
    // failed with `column "operation_key" does not exist`, which stopped initDb
    // and silently skipped every later migration (the missing `category_id`
    // columns on `rfq_items`). The columns are added below, BEFORE the indexes.
    await client.query(`
      CREATE TABLE IF NOT EXISTS customer_po_item_deliveries (
        id SERIAL PRIMARY KEY,
        customer_po_item_id INTEGER NOT NULL REFERENCES customer_po_items(id) ON DELETE CASCADE,
        customer_po_id INTEGER NOT NULL REFERENCES customer_pos(id) ON DELETE CASCADE,
        delivered_qty NUMERIC(15,4),
        rejected_by_customer_qty NUMERIC(15,4),
        rejection_reason TEXT,
        delivery_status TEXT NOT NULL DEFAULT 'delivered',
        delivered_by TEXT,
        delivered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        idempotency_key TEXT,
        operation_key TEXT,
        payload_hash TEXT,
        wa_message_id TEXT,
        voided BOOLEAN NOT NULL DEFAULT false,
        voided_at TIMESTAMPTZ,
        voided_by INTEGER,
        voided_by_name TEXT,
        void_reason TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    // Idempotency columns on a table that may predate them. Own statement: the
    // indexes below reference these columns, so they must exist first.
    await client.query(`
      ALTER TABLE customer_po_item_deliveries ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
      ALTER TABLE customer_po_item_deliveries ADD COLUMN IF NOT EXISTS operation_key TEXT;
      ALTER TABLE customer_po_item_deliveries ADD COLUMN IF NOT EXISTS payload_hash TEXT;
      ALTER TABLE customer_po_item_deliveries ADD COLUMN IF NOT EXISTS wa_message_id TEXT;
      ALTER TABLE customer_po_item_deliveries ADD COLUMN IF NOT EXISTS voided BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE customer_po_item_deliveries ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ;
      ALTER TABLE customer_po_item_deliveries ADD COLUMN IF NOT EXISTS voided_by INTEGER;
      ALTER TABLE customer_po_item_deliveries ADD COLUMN IF NOT EXISTS voided_by_name TEXT;
      ALTER TABLE customer_po_item_deliveries ADD COLUMN IF NOT EXISTS void_reason TEXT;
    `);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS customer_po_item_deliveries_operation_uq
        ON customer_po_item_deliveries (operation_key, customer_po_item_id);
      CREATE UNIQUE INDEX IF NOT EXISTS customer_po_item_deliveries_idem_uq
        ON customer_po_item_deliveries (customer_po_item_id, idempotency_key)
        WHERE idempotency_key IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS customer_po_item_deliveries_wa_uq
        ON customer_po_item_deliveries (wa_message_id)
        WHERE wa_message_id IS NOT NULL;
    `);
    logger.info("initDb: all tables created");

    // ── Egyptian tax-compliance settings (single row, keyed 'default') ───────
    // Defaults follow the Egyptian VAT Law (No. 67 of 2016) and the withholding
    // schedule (خصم تحت حساب المورد): 14% VAT, 3% services withholding, 1%
    // purchases withholding. Rates are editable via the /accounts settings tab
    // so the company can track future amendments without a redeploy.
    await client.query(`
      CREATE TABLE IF NOT EXISTS tax_settings (
        id                        SERIAL PRIMARY KEY,
        key                       TEXT NOT NULL UNIQUE DEFAULT 'default',
        company_name              TEXT,
        company_tax_id            TEXT,
        company_address           TEXT,
        company_phone             TEXT,
        vat_rate                  NUMERIC(6,4) NOT NULL DEFAULT 14,
        withholding_rate          NUMERIC(6,4) NOT NULL DEFAULT 3,
        withholding_rate_services NUMERIC(6,4) NOT NULL DEFAULT 5,
        withholding_rate_purchases NUMERIC(6,4) NOT NULL DEFAULT 1,
        created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`
      INSERT INTO tax_settings (key)
      VALUES ('default')
      ON CONFLICT (key) DO NOTHING;
    `);

    // ── PO line-item charges (مصاريف مرتبطة ببند أمر الشراء) ───────────────
    // Charges attached to a single supplier PO line (نقل/شحن/جمارك/تحميل/…)
    // so the true cost of each line is known. Summed into the realized cost in
    // the accounts margin computation.
    await client.query(`
      CREATE TABLE IF NOT EXISTS po_item_charges (
        id          SERIAL PRIMARY KEY,
        po_item_id  INTEGER NOT NULL REFERENCES purchase_order_items(id) ON DELETE CASCADE,
        po_id       INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
        charge_type TEXT NOT NULL,
        description TEXT,
        amount      NUMERIC(15,4) NOT NULL,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // ── Company operating expenses (مصروفات الشركة التشغيلية) ──────────────
    await client.query(`
      CREATE TABLE IF NOT EXISTS operating_expenses (
        id            SERIAL PRIMARY KEY,
        category      TEXT NOT NULL,
        description   TEXT,
        expense_date  TEXT NOT NULL,
        amount        NUMERIC(15,4) NOT NULL,
        notes         TEXT,
        employee_id   INTEGER REFERENCES employees(id),
        employee_name TEXT,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS expense_attachments (
        id            SERIAL PRIMARY KEY,
        expense_id    INTEGER NOT NULL REFERENCES operating_expenses(id) ON DELETE CASCADE,
        original_name TEXT NOT NULL,
        mime_type     TEXT NOT NULL,
        size          INTEGER NOT NULL,
        content       TEXT NOT NULL,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // ── Customer collection tracking (تحصيل مستحقات العملاء) ──────────────
    // 1:1 terms record per customer PO + a payments ledger.
    await client.query(`
      CREATE TABLE IF NOT EXISTS customer_po_collections (
        id                    SERIAL PRIMARY KEY,
        customer_po_id        INTEGER NOT NULL REFERENCES customer_pos(id) ON DELETE CASCADE,
        collection_start_date TEXT,
        collection_days       INTEGER NOT NULL DEFAULT 30,
        due_date              TEXT,
        notes                 TEXT,
        created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS customer_po_collections_customer_po_id_uniq
        ON customer_po_collections (customer_po_id);
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS customer_po_payments (
        id              SERIAL PRIMARY KEY,
        customer_po_id  INTEGER NOT NULL REFERENCES customer_pos(id) ON DELETE CASCADE,
        payment_date    TEXT NOT NULL,
        amount          NUMERIC(15,4) NOT NULL,
        method          TEXT,
        reference       TEXT,
        notes           TEXT,
        employee_id     INTEGER REFERENCES employees(id),
        employee_name   TEXT,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // ── ERP Integrations table ─────────────────────────────────────────────
    await client.query(`
      CREATE TABLE IF NOT EXISTS erp_integrations (
        id               SERIAL PRIMARY KEY,
        name             TEXT NOT NULL,
        type             TEXT NOT NULL,
        config           JSONB NOT NULL DEFAULT '{}',
        is_active        BOOLEAN NOT NULL DEFAULT true,
        last_sync_at     TIMESTAMPTZ,
        last_sync_status TEXT,
        last_sync_error  TEXT,
        last_sync_stats  JSONB,
        created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // Seed initial accounts ONLY if the employees table is empty.
    // Passwords are read exclusively from env vars — no fallback defaults.
    // ON CONFLICT DO NOTHING guarantees existing records (and passwords) are
    // never overwritten on restart or redeploy.
    // ── Idempotent column additions (safe on existing DBs) ──────────────────
    await client.query(`
      ALTER TABLE rfq        ADD COLUMN IF NOT EXISTS expires_at   TIMESTAMPTZ;
      ALTER TABLE sent_log   ADD COLUMN IF NOT EXISTS close_date   TEXT;
      ALTER TABLE rfq_items  ADD COLUMN IF NOT EXISTS item_id      TEXT;
      ALTER TABLE rfq_items  ADD COLUMN IF NOT EXISTS line_item    TEXT;
      ALTER TABLE rfq_items  ADD COLUMN IF NOT EXISTS part_no      TEXT;
      ALTER TABLE rfq_items  ADD COLUMN IF NOT EXISTS uom          TEXT;
      ALTER TABLE rfq_items  ADD COLUMN IF NOT EXISTS qty          NUMERIC(15,4);
      ALTER TABLE rfq_items  ADD COLUMN IF NOT EXISTS reference_price NUMERIC(15,4);
      ALTER TABLE rfq_items  ADD COLUMN IF NOT EXISTS notes         TEXT;

      ALTER TABLE employees ADD COLUMN IF NOT EXISTS permissions JSONB;
    `);

    // ── Link repair: customer PO lines orphaned by the old save path ─────────
    // Saving a customer RFQ used to delete + re-insert its items, and
    // customer_po_items.customer_rfq_item_id is ON DELETE SET NULL — so every
    // customer-PO line pointing at a recreated RFQ item lost its link and
    // disappeared from the items sheet view. Re-attach such lines to the RFQ
    // item that carries the same part number (else the same line item) within
    // the same customer RFQ. Idempotent: only rows whose link is NULL and that
    // have an unambiguous match are touched.
    await client.query(`
      UPDATE customer_po_items cpi
         SET customer_rfq_item_id = (
               SELECT cri.id
                 FROM customer_rfq_items cri
                WHERE cri.customer_rfq_id = cpi.customer_rfq_id
                  AND (
                    (cpi.part_no IS NOT NULL AND btrim(cri.part_no) = btrim(cpi.part_no))
                    OR (cpi.line_item IS NOT NULL AND btrim(cri.line_item) = btrim(cpi.line_item))
                  )
                ORDER BY (btrim(cri.part_no) = btrim(cpi.part_no)) DESC NULLS LAST, cri.id
                LIMIT 1
             )
       WHERE cpi.customer_rfq_item_id IS NULL
         AND cpi.customer_rfq_id IS NOT NULL
         AND (cpi.part_no IS NOT NULL OR cpi.line_item IS NOT NULL)
         AND EXISTS (
               SELECT 1
                 FROM customer_rfq_items cri
                WHERE cri.customer_rfq_id = cpi.customer_rfq_id
                  AND (
                    (cpi.part_no IS NOT NULL AND btrim(cri.part_no) = btrim(cpi.part_no))
                    OR (cpi.line_item IS NOT NULL AND btrim(cri.line_item) = btrim(cpi.line_item))
                  )
             );
    `);

    // ── Link repair: supplier PO lines never linked to a customer PO line ────
    // purchase_order_items.customer_po_item_id is NULL for every line created
    // from a Google-Sheets lookup or entered free-hand — the common case. Cost,
    // receipts and delivery then cannot be attributed, and the accounts registry
    // rejected the REALIZED cost of goods already received (it fell back to a
    // «تقديري» price instead). Re-attach such lines to the customer-PO line they
    // fulfil: the supplier PO's sheet_po_no must equal a customer PO's
    // customer_po_no, and the line is matched by line_item, else part_no, else
    // description. Idempotent, and only an UNAMBIGUOUS match (exactly one
    // candidate) is written — guessing would attach a receipt to the wrong line.
    await client.query(`
      WITH sup AS (
        SELECT poi.id AS poi_id, poi.line_item, poi.part_no, poi.description,
               lower(btrim(po.sheet_po_no)) AS po_key
          FROM purchase_order_items poi
          JOIN purchase_orders po ON po.id = poi.po_id
         WHERE poi.customer_po_item_id IS NULL
           AND po.sheet_po_no IS NOT NULL
           AND btrim(po.sheet_po_no) <> ''
      ),
      cand AS (
        SELECT s.poi_id,
               cpi.id AS cpi_id,
               count(*) OVER (PARTITION BY s.poi_id) AS n,
               row_number() OVER (
                 PARTITION BY s.poi_id
                 ORDER BY (btrim(cpi.line_item) = btrim(s.line_item)) DESC NULLS LAST, cpi.id
               ) AS rn
          FROM sup s
          JOIN customer_pos cpo ON lower(btrim(cpo.customer_po_no)) = s.po_key
          JOIN customer_po_items cpi ON cpi.customer_po_id = cpo.id
         WHERE (
               (NULLIF(btrim(s.line_item), '') IS NOT NULL
                AND btrim(cpi.line_item) = btrim(s.line_item))
               OR (NULLIF(btrim(s.part_no), '') IS NOT NULL
                   AND btrim(cpi.part_no) = btrim(s.part_no))
               OR (NULLIF(btrim(s.description), '') IS NOT NULL
                   AND btrim(cpi.description) = btrim(s.description))
         )
      )
      UPDATE purchase_order_items poi
         SET customer_po_item_id = cand.cpi_id
        FROM cand
       WHERE poi.id = cand.poi_id
         AND cand.rn = 1
         AND cand.n = 1;
    `);

    // ══════════════════════════════════════════════════════════════════════
    // Accounting — القيد المزدوج ودليل الحسابات
    // ══════════════════════════════════════════════════════════════════════
    // All DDL lives here (CREATE TABLE IF NOT EXISTS) so Render picks it up
    // on next startup — the drizzle-kit prebuild push is NOT relied upon.
    await client.query(`
      CREATE TABLE IF NOT EXISTS chart_of_accounts (
        id          SERIAL PRIMARY KEY,
        code        TEXT NOT NULL UNIQUE,
        name_ar     TEXT NOT NULL,
        name_en     TEXT,
        type         TEXT NOT NULL,
        parent_id   INTEGER,
        is_control  BOOLEAN NOT NULL DEFAULT false,
        is_active   BOOLEAN NOT NULL DEFAULT true,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS journal_entries (
        id                SERIAL PRIMARY KEY,
        entry_no          TEXT NOT NULL UNIQUE,
        entry_date        TEXT NOT NULL,
        description       TEXT NOT NULL,
        source            TEXT,
        source_ref_id     INTEGER,
        status            TEXT NOT NULL DEFAULT 'draft',
        total_debit       NUMERIC(18,4) NOT NULL DEFAULT 0,
        total_credit      NUMERIC(18,4) NOT NULL DEFAULT 0,
        employee_id       INTEGER REFERENCES employees(id),
        employee_name     TEXT,
        reviewed_by       INTEGER REFERENCES employees(id),
        reviewed_by_name  TEXT,
        reviewed_at       TIMESTAMPTZ,
        posted_at         TIMESTAMPTZ,
        created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS journal_lines (
        id            SERIAL PRIMARY KEY,
        entry_id      INTEGER NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
        account_code  TEXT NOT NULL,
        line_no       INTEGER NOT NULL DEFAULT 1,
        description   TEXT,
        debit         NUMERIC(18,4) NOT NULL DEFAULT 0,
        credit        NUMERIC(18,4) NOT NULL DEFAULT 0,
        party_type    TEXT,
        party_id      INTEGER,
        party_name    TEXT,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS journal_lines_entry_id_idx ON journal_lines(entry_id);
      CREATE INDEX IF NOT EXISTS journal_lines_account_code_idx ON journal_lines(account_code);
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS supplier_invoices (
        id                    SERIAL PRIMARY KEY,
        invoice_no            TEXT NOT NULL UNIQUE,
        supplier_invoice_no   TEXT,
        supplier_id           INTEGER REFERENCES suppliers(id),
        supplier_name         TEXT NOT NULL,
        po_id                 INTEGER REFERENCES purchase_orders(id) ON DELETE SET NULL,
        po_no                 TEXT,
        invoice_date          TEXT NOT NULL,
        due_date              TEXT,
        net_amount            NUMERIC(15,4) NOT NULL DEFAULT 0,
        vat_amount            NUMERIC(15,4) NOT NULL DEFAULT 0,
        has_vat              BOOLEAN NOT NULL DEFAULT true,
        withholding_rate      NUMERIC(6,4) NOT NULL DEFAULT 0,
        withholding_amount    NUMERIC(15,4) NOT NULL DEFAULT 0,
        gross_amount          NUMERIC(15,4) NOT NULL DEFAULT 0,
        paid_amount           NUMERIC(15,4) NOT NULL DEFAULT 0,
        balance               NUMERIC(15,4) NOT NULL DEFAULT 0,
        status                TEXT NOT NULL DEFAULT 'draft',
        journal_entry_id      INTEGER,
        notes                 TEXT,
        employee_id           INTEGER REFERENCES employees(id),
        employee_name         TEXT,
        reviewed_by           INTEGER REFERENCES employees(id),
        reviewed_by_name      TEXT,
        reviewed_at           TIMESTAMPTZ,
        posted_at             TIMESTAMPTZ,
        created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS supplier_payments (
        id                  SERIAL PRIMARY KEY,
        payment_no          TEXT NOT NULL UNIQUE,
        supplier_id         INTEGER REFERENCES suppliers(id),
        supplier_name       TEXT NOT NULL,
        po_id               INTEGER REFERENCES purchase_orders(id) ON DELETE SET NULL,
        po_no               TEXT,
        payment_date        TEXT NOT NULL,
        method              TEXT NOT NULL,
        reference           TEXT,
        amount              NUMERIC(15,4) NOT NULL,
        bank_charges        NUMERIC(15,4) NOT NULL DEFAULT 0,
        cash_account_code   TEXT NOT NULL DEFAULT '1001',
        status              TEXT NOT NULL DEFAULT 'posted',
        journal_entry_id    INTEGER,
        notes               TEXT,
        employee_id         INTEGER REFERENCES employees(id),
        employee_name       TEXT,
        created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS supplier_payment_applications (
        id          SERIAL PRIMARY KEY,
        payment_id  INTEGER NOT NULL REFERENCES supplier_payments(id) ON DELETE CASCADE,
        invoice_id  INTEGER NOT NULL REFERENCES supplier_invoices(id) ON DELETE CASCADE,
        amount      NUMERIC(15,4) NOT NULL,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS sales_invoices (
        id                SERIAL PRIMARY KEY,
        invoice_no        TEXT NOT NULL UNIQUE,
        customer_po_id    INTEGER REFERENCES customer_pos(id) ON DELETE SET NULL,
        customer_po_no    TEXT,
        customer_rfq_id   INTEGER REFERENCES customer_rfqs(id) ON DELETE SET NULL,
        customer_id       INTEGER REFERENCES customers(id),
        customer_name     TEXT NOT NULL,
        invoice_date      TEXT NOT NULL,
        due_date          TEXT,
        net_amount        NUMERIC(15,4) NOT NULL DEFAULT 0,
        vat_amount        NUMERIC(15,4) NOT NULL DEFAULT 0,
        gross_amount      NUMERIC(15,4) NOT NULL DEFAULT 0,
        cogs_amount       NUMERIC(15,4) NOT NULL DEFAULT 0,
        collected_amount  NUMERIC(15,4) NOT NULL DEFAULT 0,
        balance           NUMERIC(15,4) NOT NULL DEFAULT 0,
        status            TEXT NOT NULL DEFAULT 'draft',
        journal_entry_id  INTEGER,
        notes             TEXT,
        employee_id       INTEGER REFERENCES employees(id),
        employee_name     TEXT,
        reviewed_by       INTEGER REFERENCES employees(id),
        reviewed_by_name  TEXT,
        reviewed_at       TIMESTAMPTZ,
        posted_at         TIMESTAMPTZ,
        created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS sales_invoice_items (
        id                  SERIAL PRIMARY KEY,
        invoice_id          INTEGER NOT NULL REFERENCES sales_invoices(id) ON DELETE CASCADE,
        customer_po_item_id INTEGER,
        line_item           TEXT,
        part_no             TEXT,
        description         TEXT NOT NULL,
        uom                 TEXT,
        qty                 NUMERIC(15,4),
        unit_price          NUMERIC(15,4),
        total               NUMERIC(15,4),
        created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // Idempotent column additions for the accounting tables (safe on existing DBs).
    await client.query(`
      ALTER TABLE supplier_invoices ADD COLUMN IF NOT EXISTS has_vat BOOLEAN NOT NULL DEFAULT true;
    `);

    // Monthly closing lock — الإقفال الشهري (one row per YYYY-MM; journal
    // entries may not be created/posted/voided/reviewed for a locked month).
    await client.query(`
      CREATE TABLE IF NOT EXISTS accounting_closings (
        id               SERIAL PRIMARY KEY,
        period           TEXT NOT NULL UNIQUE,
        closed_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        closed_by        INTEGER REFERENCES employees(id),
        closed_by_name   TEXT,
        notes            TEXT
      );
    `);

    // ── data_entry_sessions ──────────────────────────────────────────────
    // Tracks the time an operator spent filling a "new" form (RFQ / PO)
    // from form-open (startedAt) to successful save (endedAt), so we can
    // measure real data-entry time per employee (weekly/monthly).
    await client.query(`
      CREATE TABLE IF NOT EXISTS data_entry_sessions (
        id                  SERIAL PRIMARY KEY,
        employee_id         INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
        type                TEXT NOT NULL,
        started_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        ended_at            TIMESTAMPTZ,
        rfq_id              INTEGER REFERENCES rfq(id) ON DELETE SET NULL,
        purchase_order_id   INTEGER REFERENCES purchase_orders(id) ON DELETE SET NULL,
        customer_rfq_id     INTEGER REFERENCES customer_rfqs(id) ON DELETE SET NULL,
        customer_po_id      INTEGER REFERENCES customer_pos(id) ON DELETE SET NULL,
        abandoned           BOOLEAN NOT NULL DEFAULT FALSE,
        created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(
      `CREATE INDEX IF NOT EXISTS data_entry_sessions_employee_started_idx
       ON data_entry_sessions (employee_id, started_at)`,
    );

    // ── Seed the default Egyptian chart of accounts (idempotent) ───────────
    // Mirrors ACCOUNT_CODES in lib/db/src/schema/accounting.ts.
    const coaSeed: Array<[string, string, string, boolean]> = [
      // Assets (1xxx)
      ["1001", "النقدية بالخزينة", "asset", true],
      ["1010", "البنوك", "asset", true],
      ["1200", "ذمم العملاء (المدينون)", "asset", true],
      ["1300", "المخزون", "asset", true],
      ["1401", "ضريبة القيمة المضافة على المشتريات (المدخلات)", "asset", true],
      ["1410", "الخصم تحت حساب المورد (مسترد)", "asset", false],
      ["1500", "دفعات مقدمة للموردين", "asset", false],
      // Liabilities (2xxx)
      ["2100", "ذمم الموردين (الدائنون)", "liability", true],
      ["2401", "ضريبة القيمة المضافة على المبيعات (المخرجات)", "liability", true],
      ["2402", "الخصم تحت حساب الضريبة المستحقة للمالية", "liability", true],
      ["2500", "مصروفات مستحقة", "liability", false],
      // Equity (3xxx)
      ["3100", "رأس المال", "equity", false],
      ["3200", "أرباح مرحّلة", "equity", false],
      // Revenue (4xxx)
      ["4100", "إيرادات المبيعات", "revenue", false],
      ["4101", "مردود المبيعات", "revenue", false],
      ["4900", "إيرادات أخرى", "revenue", false],
      // Expenses (5xxx)
      ["5100", "تكلفة البضاعة المباعة", "expense", false],
      ["5110", "خصم مشتريات", "expense", false],
      ["5200", "رواتب وأجور", "expense", false],
      ["5300", "إيجارات", "expense", false],
      ["5400", "كهرباء ومياه", "expense", false],
      ["5401", "كهرباء", "expense", false],
      ["5402", "مياه", "expense", false],
      ["5410", "اتصالات", "expense", false],
      ["5412", "انترنت", "expense", false],
      ["5500", "صيانة", "expense", false],
      ["5600", "مصروفات إدارية", "expense", false],
      ["5700", "خدمات تقنية واستضافة", "expense", false],
      ["5750", "اشتراكات ودعم فني", "expense", false],
      ["5800", "مصاريف نقل وشحن", "expense", false],
      ["5805", "نقل وتنقل", "expense", false],
      ["5810", "مصاريف جمارك", "expense", false],
      ["5900", "عمولات ومصاريف بنكية", "expense", false],
      ["5990", "نثريات", "expense", false],
    ];
    for (const [code, nameAr, type, isControl] of coaSeed) {
      await client.query(
        `INSERT INTO chart_of_accounts (code, name_ar, type, is_control)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (code) DO NOTHING`,
        [code, nameAr, type, isControl],
      );
    }
    logger.info({ count: coaSeed.length }, "initDb: chart of accounts seeded");

    const existingCount = await client.query("SELECT COUNT(*) FROM employees");
    const isEmpty = parseInt(existingCount.rows[0].count, 10) === 0;
    if (isEmpty) {
      const seedAccounts = [
        {
          name: "Admin",
          email: "admin@cortoba-supplies.com",
          pass: process.env.SEED_ADMIN_PASS,
          role: "admin",
        },
        {
          name: "Khalid Al-Manager",
          email: "khalid@cortoba-supplies.com",
          pass: process.env.SEED_MANAGER_PASS,
          role: "manager",
        },
        {
          name: "Sara",
          email: "sara@cortoba-supplies.com",
          pass: process.env.SEED_STAFF_PASS,
          role: "purchasing",
        },
      ];
      for (const acc of seedAccounts) {
        if (!acc.pass) {
          logger.warn(
            { email: acc.email },
            "initDb: env var for seed password not set — skipping account",
          );
          continue;
        }
        const hash = await bcrypt.hash(acc.pass, 12);
        await client.query(
          `INSERT INTO employees (name, email, password_hash, role, is_active)
           VALUES ($1, $2, $3, $4, true)
           ON CONFLICT (email) DO NOTHING`,
          [acc.name, acc.email, hash, acc.role],
        );
        logger.info({ email: acc.email }, "initDb: seeded initial account");
      }
    } else {
      logger.info("initDb: employees table not empty — skipping user seed");
    }
    // ── Seed supplier categories ──────────────────────────────────────────────
    const categories = ["الميكانيكا", "معدات البترول"];
    for (const cat of categories) {
      await client.query(
        `INSERT INTO supplier_categories (name)
         SELECT $1 WHERE NOT EXISTS (SELECT 1 FROM supplier_categories WHERE name = $1)
         ON CONFLICT DO NOTHING`,
        [cat],
      );
    }

    // ── Seed suppliers ────────────────────────────────────────────────────────
    const suppliers = [
      {
        name: "DK-LOK Egypt",
        contact: "م. إبراهيم حسونة",
        email: "dklokegypt@andalos-group.com",
        phone: "01066033398",
        address: "9أ شارع رفاعة، مصر الجديدة، القاهرة",
        category: "الميكانيكا",
      },
      {
        name: "الفتح للهيدروليك",
        contact: null,
        email: "info@elfath-egypt.com",
        phone: "01091893963",
        address: "71 عمارات السعودية، السواح، حدائق القبة، القاهرة",
        category: "الميكانيكا",
      },
      {
        name: "إيتا للهندسة (ETA)",
        contact: null,
        email: "info@eta-egypt.com",
        phone: "01000829882",
        address: "7 شارع الجزائر، المعادي الجديدة، القاهرة",
        category: "الميكانيكا",
      },
      {
        name: "أدماسكو (Admasco)",
        contact: null,
        email: "admasco@admasco-eg.com",
        phone: "0227025224",
        address: "28 ش 270، الشطر الرابع، المعادي الجديدة، القاهرة",
        category: "معدات البترول",
      },
      {
        name: "بتروتك (Petrotech)",
        contact: null,
        email: "info@petrotechegypt.com",
        phone: "01001650215",
        address: "19 شارع أحمد كامل، المعادي الجديدة، القاهرة",
        category: "معدات البترول",
      },
      {
        name: "الدلتا للهيدروليك",
        contact: "م. مجدي سعيد",
        email: "info@deltahydrauliceng.net",
        phone: "01223456395",
        address: "100 شارع السبتية (فرع جسر السويس)، القاهرة",
        category: "الميكانيكا",
      },
      {
        name: "النيل للمعدات البترولية",
        contact: null,
        email: "sales1@nile-trade.com",
        phone: "01000829882",
        address: "2 أبراج أغاخان، كورنيش النيل، المظلات، القاهرة",
        category: "معدات البترول",
      },
      {
        name: "هانز هيدروليك",
        contact: null,
        email: "hans_hydraulic@yahoo.com",
        phone: "01017851376",
        address: "129 شارع السبتية، أمام سوق العصر، القاهرة",
        category: "الميكانيكا",
      },
      {
        name: "الهندسية للتوريدات",
        contact: null,
        email: "info@engineeringco-eg.com",
        phone: "01100170007",
        address: "100 شارع السبتية، وسط البلد، القاهرة",
        category: "الميكانيكا",
      },
      {
        name: "الدولية للهيدروليك",
        contact: "م. عليوة أبو غرام",
        email: "info@eldawlya-hydraulic.com",
        phone: "01016888666",
        address: "شارع فتحي مرعي، مدينة السلام، القاهرة",
        category: "الميكانيكا",
      },
    ];
    for (const s of suppliers) {
      await client.query(
        `INSERT INTO suppliers (name, contact_person, email, phone, address, category, is_active)
         SELECT $1, $2, $3, $4, $5, $6, true
         WHERE NOT EXISTS (SELECT 1 FROM suppliers WHERE name = $1)`,
        [s.name, s.contact, s.email, s.phone, s.address, s.category],
      );
    }

    // ─── AI assistant (admin/manager WhatsApp agent) ──────────────────────
    await client.query(`
      CREATE TABLE IF NOT EXISTS ai_assistant_users (
        id SERIAL PRIMARY KEY,
        phone TEXT NOT NULL UNIQUE,
        name TEXT,
        employee_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
        role TEXT NOT NULL DEFAULT 'manager',
        is_active BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS ai_assistant_messages (
        id SERIAL PRIMARY KEY,
        phone TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        tool_calls JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_ai_assistant_messages_phone
        ON ai_assistant_messages (phone, created_at DESC);
      CREATE TABLE IF NOT EXISTS ai_assistant_settings (
        id SERIAL PRIMARY KEY,
        key TEXT NOT NULL UNIQUE DEFAULT 'default',
        enabled BOOLEAN NOT NULL DEFAULT true,
        model TEXT NOT NULL DEFAULT 'deepseek-v4-pro',
        base_url TEXT,
        system_prompt TEXT,
        language TEXT NOT NULL DEFAULT 'ar',
        allow_email BOOLEAN NOT NULL DEFAULT true,
        allow_database BOOLEAN NOT NULL DEFAULT true,
        allow_read_only_sql BOOLEAN NOT NULL DEFAULT true,
        allow_pdf BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      INSERT INTO ai_assistant_settings (key) VALUES ('default')
        ON CONFLICT (key) DO NOTHING;
    `);

    // Pin the seeded row to the model the code actually defaults to.
    //
    // Two things had drifted apart: `DEFAULT_MODEL` is `gemini-3.6-flash`, while
    // this DDL and the seed migration below both said `gemini-3.8-flash`. Because
    // `loadSettings()` prefers the DB value, the code default was never reached in
    // production — the deployed assistant ran the model measured as overloaded
    // (answering 1 of 5 probes with the real tool schema), spending its per-model
    // budget on 503s and starving the healthy fallbacks.
    //
    // The primary provider is now DEEPSEEK. Gemini's free tier caps every model at
    // 20 requests/day, which is what made the assistant go quiet and fail tasks
    // mid-run; the operator's own DeepSeek key has no such cap and answered tool
    // calls reliably. This migration moves the deployed row across, because
    // `loadSettings()` reads the DB value first — leaving it at a Gemini id would
    // silently pin production to the exact provider being replaced.
    //
    // The predicate is the GEMINI FAMILY (`ILIKE 'gemini%'`), not a list of
    // retired ids. The deployed row held `gemini-3.5-flash-lite`, which is a
    // perfectly live Gemini id and therefore was NOT in the earlier retired-only
    // list — so the provider switch would have been silently inert in production
    // while every unit test passed. An admin who deliberately wants Gemini can
    // re-pick it in the settings UI; the default must be the un-capped provider.
    //
    // Its own statement so a sibling failure can never roll it back.
    await client.query(`
      UPDATE ai_assistant_settings
         SET model = 'deepseek-v4-pro', updated_at = NOW()
       WHERE key = 'default'
         AND (model ILIKE 'gemini%' OR model ILIKE 'gpt-%' OR model = '');
    `);

    // Read-only-SQL flag on an EXISTING settings row. Its own statement, so a
    // sibling failure cannot roll it back into a missing column (the class of
    // silent migration loss this file has already been bitten by).
    await client.query(`
      ALTER TABLE ai_assistant_settings
        ADD COLUMN IF NOT EXISTS allow_read_only_sql BOOLEAN NOT NULL DEFAULT true;
    `);

    // ─── AI assistant long-term memory ────────────────────────────────────
    // Keep this its own statement: statements in one client.query share an
    // implicit transaction, so a failure anywhere in a combined block rolls the
    // whole thing back and the table silently never exists on Render.
    await client.query(`
      CREATE TABLE IF NOT EXISTS ai_assistant_memories (
        id SERIAL PRIMARY KEY,
        phone TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT 'fact',
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        importance INTEGER NOT NULL DEFAULT 50,
        source TEXT NOT NULL DEFAULT 'user',
        pinned BOOLEAN NOT NULL DEFAULT false,
        valid_from TIMESTAMPTZ,
        valid_until TIMESTAMPTZ,
        use_count INTEGER NOT NULL DEFAULT 0,
        last_used_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_memories_scope_key
        ON ai_assistant_memories (phone, category, key);
      CREATE INDEX IF NOT EXISTS idx_ai_memories_phone
        ON ai_assistant_memories (phone, updated_at DESC);
    `);

    // Incidents: replies that failed or needed correcting. Own statement, like the
    // tables around it, so one failure cannot roll the others back.
    await client.query(`
      CREATE TABLE IF NOT EXISTS ai_assistant_incidents (
        id SERIAL PRIMARY KEY,
        phone TEXT NOT NULL,
        question TEXT NOT NULL,
        reply TEXT NOT NULL DEFAULT '',
        kinds JSONB NOT NULL,
        detail JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_ai_incidents_created
        ON ai_assistant_incidents (created_at DESC);
    `);

    // Conversation state (one row per phone). Its own statement — see the note
    // above on implicit transactions.
    await client.query(`
      CREATE TABLE IF NOT EXISTS ai_assistant_state (
        id SERIAL PRIMARY KEY,
        phone TEXT NOT NULL UNIQUE,
        last_document_type TEXT,
        last_document_number TEXT,
        last_supplier TEXT,
        last_customer TEXT,
        last_part_no TEXT,
        last_period TEXT,
        last_job_id INTEGER,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // Task lanes: one row per task the operator has going in the same WhatsApp
    // thread, each with its OWN entity memory, so two tasks cannot resolve each
    // other's pronouns or quote each other's figures (`ai-assistant/lanes.ts`).
    // Own statement, per the rule above: a sibling failure must not roll this
    // CREATE back silently and leave lane writes hitting a missing table.
    await client.query(`
      CREATE TABLE IF NOT EXISTS ai_assistant_topics (
        id SERIAL PRIMARY KEY,
        phone TEXT NOT NULL,
        topic_id TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        last_document_type TEXT,
        last_document_number TEXT,
        last_supplier TEXT,
        last_customer TEXT,
        last_part_no TEXT,
        last_period TEXT,
        last_job_id INTEGER,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_activity_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (phone, topic_id)
      );
      CREATE INDEX IF NOT EXISTS idx_ai_topics_open
        ON ai_assistant_topics (phone, status, last_activity_at DESC);
    `);

    // The lane a turn belongs to. Nullable: rows written before lanes existed,
    // and a turn whose lane could not be resolved, both fall back to the legacy
    // per-phone history rather than losing their context.
    await client.query(`ALTER TABLE ai_assistant_messages ADD COLUMN IF NOT EXISTS topic_id TEXT`);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_ai_messages_topic
        ON ai_assistant_messages (phone, topic_id, id DESC)
    `);

    // Tappable questions get their own switch. `read_only_mode` is the trial
    // assurance that the assistant changes nothing; it was ALSO gating
    // interactive messages, so the trial silently downgraded every question to
    // numbered plain text. Sending a tappable prompt changes nothing, so it
    // needs its own flag (default on).
    await client.query(
      `ALTER TABLE ai_assistant_settings ADD COLUMN IF NOT EXISTS interactive_choices BOOLEAN NOT NULL DEFAULT TRUE`,
    );

    // Async jobs (P4/P6). Indexed by phone + created_at for the job list, and a
    // partial-ish lookup on (job_key, status) for idempotent re-issue.
    await client.query(`
      CREATE TABLE IF NOT EXISTS ai_assistant_jobs (
        id SERIAL PRIMARY KEY,
        phone TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        question TEXT,
        params JSONB,
        progress JSONB,
        result JSONB,
        error TEXT,
        job_key TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        started_at TIMESTAMPTZ,
        finished_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_ai_jobs_phone
        ON ai_assistant_jobs (phone, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_ai_jobs_key
        ON ai_assistant_jobs (job_key, status);
    `);

    // Existing job tables lack `attempts` (added with the quota-requeue work).
    // Own statement: statements share an implicit transaction, so a sibling
    // failure could roll this ALTER back silently and leave the requeue path
    // writing to a column that does not exist.
    await client.query(
      `ALTER TABLE ai_assistant_jobs ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0`,
    );

    // Which TASK a job belongs to. The job list and the census's scan key are
    // scoped by it, so a census started in one conversation cannot be reported,
    // resumed or cancelled from another. Own statement for the same reason as
    // the ALTER above.
    await client.query(`ALTER TABLE ai_assistant_jobs ADD COLUMN IF NOT EXISTS topic_id TEXT`);
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_ai_jobs_phone_topic ON ai_assistant_jobs (phone, topic_id, created_at DESC)`,
    );

    // Persisted scan sessions. The resumable email/item census keeps its cursor
    // and parsed rows here, so a restart resumes instead of re-reading a
    // multi-minute scan. Own statement: statements share an implicit transaction,
    // so a sibling failure could otherwise roll this CREATE back silently.
    await client.query(`
      CREATE TABLE IF NOT EXISTS ai_assistant_scan_sessions (
        key TEXT PRIMARY KEY,
        session JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_ai_scan_sessions_updated
        ON ai_assistant_scan_sessions (updated_at DESC);
    `);

    // Organization profiles — what the assistant learned about a counterparty
    // (aliases, mail domains, document-number formats). Own statement: statements
    // share an implicit transaction, so a sibling failure could roll this CREATE
    // back silently and the learned knowledge would never persist.
    await client.query(`
      CREATE TABLE IF NOT EXISTS ai_assistant_org_profiles (
        id SERIAL PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name_ar TEXT,
        name_en TEXT,
        aliases JSONB NOT NULL DEFAULT '[]'::jsonb,
        domains JSONB NOT NULL DEFAULT '[]'::jsonb,
        mailboxes JSONB NOT NULL DEFAULT '[]'::jsonb,
        document_formats JSONB NOT NULL DEFAULT '[]'::jsonb,
        notes TEXT,
        confidence INTEGER NOT NULL DEFAULT 0,
        evidence_count INTEGER NOT NULL DEFAULT 0,
        sources JSONB NOT NULL DEFAULT '[]'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_ai_org_profiles_updated
        ON ai_assistant_org_profiles (updated_at DESC);
    `);

    // The agent's durable task log: plan, steps, tools, errors and cost of every
    // run. Its OWN statement — statements in one client.query share an implicit
    // transaction, so a sibling failure would roll this CREATE back and the
    // table would silently not exist.
    await client.query(`
      CREATE TABLE IF NOT EXISTS ai_assistant_task_log (
        id SERIAL PRIMARY KEY,
        phone TEXT NOT NULL,
        goal TEXT NOT NULL,
        outcome TEXT NOT NULL,
        plan JSONB,
        steps JSONB,
        tools_used JSONB,
        model_calls INTEGER NOT NULL DEFAULT 0,
        tool_calls INTEGER NOT NULL DEFAULT 0,
        errors JSONB,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ai_task_log_created
        ON ai_assistant_task_log (created_at DESC);
    `);

    // Questions asked with tappable WhatsApp options, waiting for an answer.
    // Its OWN statement (statements in one client.query share an implicit
    // transaction, so a sibling failure would roll this CREATE back silently).
    // The answer arrives as a separate webhook — possibly after a restart — so
    // the question must outlive the process that asked it.
    await client.query(`
      CREATE TABLE IF NOT EXISTS ai_assistant_pending_questions (
        id TEXT PRIMARY KEY,
        phone TEXT NOT NULL,
        body TEXT NOT NULL,
        options JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        expires_at TIMESTAMPTZ NOT NULL,
        used_at TIMESTAMPTZ
      );
    `);
    // The index is its OWN statement: a failure here must not roll back the
    // CREATE above (statements inside one client.query share a transaction).
    await client.query(`
      CREATE INDEX IF NOT EXISTS ai_assistant_pending_questions_phone_idx
        ON ai_assistant_pending_questions (phone, created_at);
    `);

    // Whether a pending row is a QUESTION (the reply depends on the answer) or a
    // SUGGESTION (the reply stands; a tap is the next request). Own statement so
    // a sibling failure cannot roll it back silently.
    await client.query(
      `ALTER TABLE ai_assistant_pending_questions ADD COLUMN IF NOT EXISTS kind TEXT`,
    );

    // The trial-run assurance: the agent reads and changes nothing. Its own
    // statement (a sibling failure would roll an ALTER back silently), and an
    // ADD COLUMN IF NOT EXISTS because the table already exists in production —
    // a CREATE TABLE IF NOT EXISTS there is a no-op that would leave the column
    // missing.
    await client.query(
      `ALTER TABLE ai_assistant_settings ADD COLUMN IF NOT EXISTS read_only_mode BOOLEAN NOT NULL DEFAULT TRUE`,
    );

    // ── Search / document-number indexes (P12) ──────────────────────────────
    // The assistant resolves documents by number and suppliers/customers by name
    // with ILIKE '%term%'. Without indexes those become sequential scans as the
    // tables grow. pg_trgm makes a leading-wildcard ILIKE indexable; it is a
    // standard Postgres extension and may be unavailable on a restricted server,
    // so each extension/index is attempted independently and a failure is logged
    // rather than aborting the whole init (which would stop the app booting).
    for (const stmt of [
      `CREATE EXTENSION IF NOT EXISTS pg_trgm`,
      `CREATE INDEX IF NOT EXISTS idx_po_internal_no ON purchase_orders (internal_po_no)`,
      `CREATE INDEX IF NOT EXISTS idx_po_sheet_no ON purchase_orders (sheet_po_no)`,
      `CREATE INDEX IF NOT EXISTS idx_po_status ON purchase_orders (status)`,
      `CREATE INDEX IF NOT EXISTS idx_po_created ON purchase_orders (created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_po_items_supplier ON purchase_order_items (supplier_id)`,
      `CREATE INDEX IF NOT EXISTS idx_po_items_line_status ON purchase_order_items (line_status)`,
      `CREATE INDEX IF NOT EXISTS idx_customer_rfq_no ON customer_rfqs (customer_rfq_no)`,
      `CREATE INDEX IF NOT EXISTS idx_supplier_invoices_no ON supplier_invoices (invoice_no)`,
      `CREATE INDEX IF NOT EXISTS idx_sales_invoices_no ON sales_invoices (invoice_no)`,
      `CREATE INDEX IF NOT EXISTS idx_suppliers_name_trgm ON suppliers USING gin (name gin_trgm_ops)`,
      `CREATE INDEX IF NOT EXISTS idx_customers_name_trgm ON customers USING gin (name gin_trgm_ops)`,
      `CREATE INDEX IF NOT EXISTS idx_po_items_description_trgm ON purchase_order_items USING gin (description gin_trgm_ops)`,
      // Part-number lookups (the assistant's item queries and the alias-aware
      // contains filter) hit these columns with a leading-wildcard ILIKE too.
      `CREATE INDEX IF NOT EXISTS idx_po_items_part_no_trgm ON purchase_order_items USING gin (part_no gin_trgm_ops)`,
      `CREATE INDEX IF NOT EXISTS idx_customer_rfq_items_part_no_trgm ON customer_rfq_items USING gin (part_no gin_trgm_ops)`,
      `CREATE INDEX IF NOT EXISTS idx_customer_rfq_items_line_item_trgm ON customer_rfq_items USING gin (line_item gin_trgm_ops)`,
      // Customer-PO numbers are matched against supplier-PO sheet numbers by
      // number, so both sides need an index for that join-ish lookup to scale.
      `CREATE INDEX IF NOT EXISTS idx_customer_pos_po_no ON customer_pos (customer_po_no)`,
      `CREATE INDEX IF NOT EXISTS idx_customer_po_items_rfq_item ON customer_po_items (customer_rfq_item_id)`,
      `CREATE INDEX IF NOT EXISTS idx_po_items_customer_po_item ON purchase_order_items (customer_po_item_id)`,
      `CREATE INDEX IF NOT EXISTS idx_offers_rfq ON offers (rfq_id)`,
      `CREATE INDEX IF NOT EXISTS idx_offer_items_offer ON offer_items (offer_id)`,
      `CREATE INDEX IF NOT EXISTS idx_offer_items_rfq_item ON offer_items (rfq_item_id)`,
    ]) {
      try {
        await client.query(stmt);
      } catch (err) {
        logger.warn({ err, stmt }, "initDb: optional index/extension skipped");
      }
    }

    // ── Missing foreign-key + list/order indexes (page-load latency) ────────
    //
    // The operator reported that every screen takes seconds to show data. The
    // cause is not the app: an audit of production found 107 of 150
    // foreign-key columns have no index, so Postgres sequentially scans the
    // whole child table for every parent lookup. Measured on live data:
    // customer_rfq_items (18,406 rows) is scanned on every customer-RFQ page
    // load, audit_log (4,544) on every activity feed, whatsapp_chats
    // (8,067) on every inbox open. A list route loads a page of parents and then
    // fans out to their children, so the cost repeats per parent.
    //
    // The created_at DESC indexes cover the ORDER BY nearly every list issues;
    // the leading-wildcard ILIKE columns get a trigram index because a btree
    // cannot serve them (measured 144ms → 2ms for a name search).
    //
    // Each statement is attempted independently: a failure is logged, never
    // aborts the boot (same contract as the block above). CREATE INDEX IF NOT
    // EXISTS makes the whole block idempotent, so it is safe on every startup.
    for (const stmt of [
      // FK columns scanned on the hot list paths, largest tables first.
      `CREATE INDEX IF NOT EXISTS idx_customer_rfq_items_rfq ON customer_rfq_items (customer_rfq_id)`,
      `CREATE INDEX IF NOT EXISTS idx_whatsapp_chats_supplier ON whatsapp_chats (supplier_id)`,
      `CREATE INDEX IF NOT EXISTS idx_customer_rfqs_customer ON customer_rfqs (customer_id)`,
      `CREATE INDEX IF NOT EXISTS idx_customer_rfqs_employee ON customer_rfqs (employee_id)`,
      `CREATE INDEX IF NOT EXISTS idx_audit_log_employee ON audit_log (employee_id)`,
      `CREATE INDEX IF NOT EXISTS idx_sent_log_rfq ON sent_log (rfq_id)`,
      `CREATE INDEX IF NOT EXISTS idx_sent_log_supplier ON sent_log (supplier_id)`,
      `CREATE INDEX IF NOT EXISTS idx_sent_log_employee ON sent_log (employee_id)`,
      `CREATE INDEX IF NOT EXISTS idx_sent_log_items_sent ON sent_log_items (sent_log_id)`,
      `CREATE INDEX IF NOT EXISTS idx_customer_po_items_po ON customer_po_items (customer_po_id)`,
      `CREATE INDEX IF NOT EXISTS idx_customer_po_items_rfq ON customer_po_items (customer_rfq_id)`,
      `CREATE INDEX IF NOT EXISTS idx_rfq_items_rfq ON rfq_items (rfq_id)`,
      `CREATE INDEX IF NOT EXISTS idx_rfq_items_customer_item ON rfq_items (customer_rfq_item_id)`,
      `CREATE INDEX IF NOT EXISTS idx_customer_pos_customer ON customer_pos (customer_id)`,
      `CREATE INDEX IF NOT EXISTS idx_customer_pos_employee ON customer_pos (employee_id)`,
      `CREATE INDEX IF NOT EXISTS idx_offers_supplier ON offers (supplier_id)`,
      `CREATE INDEX IF NOT EXISTS idx_offers_employee ON offers (employee_id)`,
      `CREATE INDEX IF NOT EXISTS idx_offers_sent_log ON offers (sent_log_id)`,
      `CREATE INDEX IF NOT EXISTS idx_rfq_employee ON rfq (employee_id)`,
      `CREATE INDEX IF NOT EXISTS idx_po_items_po ON purchase_order_items (po_id)`,
      `CREATE INDEX IF NOT EXISTS idx_purchase_orders_rfq ON purchase_orders (rfq_id)`,
      `CREATE INDEX IF NOT EXISTS idx_purchase_orders_employee ON purchase_orders (employee_id)`,
      `CREATE INDEX IF NOT EXISTS idx_work_order_assignments_po ON work_order_assignments (po_id)`,
      `CREATE INDEX IF NOT EXISTS idx_work_order_assignments_po_item ON work_order_assignments (po_item_id)`,
      `CREATE INDEX IF NOT EXISTS idx_work_order_assignments_customer_po ON work_order_assignments (customer_po_id)`,
      `CREATE INDEX IF NOT EXISTS idx_work_order_assignments_customer_po_item ON work_order_assignments (customer_po_item_id)`,
      `CREATE INDEX IF NOT EXISTS idx_work_order_assignments_rep ON work_order_assignments (representative_id)`,
      `CREATE INDEX IF NOT EXISTS idx_po_item_receipts_po ON po_item_receipts (po_id)`,
      `CREATE INDEX IF NOT EXISTS idx_po_item_receipts_po_item ON po_item_receipts (po_item_id)`,
      `CREATE INDEX IF NOT EXISTS idx_po_item_receipts_assignment ON po_item_receipts (assignment_id)`,
      `CREATE INDEX IF NOT EXISTS idx_cpo_deliveries_po ON customer_po_item_deliveries (customer_po_id)`,
      `CREATE INDEX IF NOT EXISTS idx_data_entry_sessions_customer_rfq ON data_entry_sessions (customer_rfq_id)`,
      `CREATE INDEX IF NOT EXISTS idx_data_entry_sessions_customer_po ON data_entry_sessions (customer_po_id)`,
      `CREATE INDEX IF NOT EXISTS idx_data_entry_sessions_purchase_order ON data_entry_sessions (purchase_order_id)`,
      `CREATE INDEX IF NOT EXISTS idx_data_entry_sessions_rfq ON data_entry_sessions (rfq_id)`,
      `CREATE INDEX IF NOT EXISTS idx_crfa_assigned_by ON customer_rfq_item_assignments (assigned_by)`,
      `CREATE INDEX IF NOT EXISTS idx_offer_attachments_offer ON offer_attachments (offer_id)`,
      `CREATE INDEX IF NOT EXISTS idx_finance_payment_allocations_payment ON finance_payment_allocations (payment_id)`,
      // The ORDER BY created_at DESC issued by nearly every list endpoint.
      `CREATE INDEX IF NOT EXISTS idx_customer_rfqs_created ON customer_rfqs (created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_customer_rfq_items_created ON customer_rfq_items (created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_customer_pos_created ON customer_pos (created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_customer_po_items_created ON customer_po_items (created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_rfq_created ON rfq (created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_offers_created ON offers (created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_audit_log_created ON audit_log (created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_whatsapp_chats_created ON whatsapp_chats (created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_whatsapp_chats_phone_created ON whatsapp_chats (phone, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_sent_log_created ON sent_log (created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_suppliers_created ON suppliers (created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_customers_created ON customers (created_at DESC)`,
      // Leading-wildcard ILIKE search columns. customer_name is the field the
      // operator types into on the customer-RFQ search box.
      `CREATE INDEX IF NOT EXISTS idx_customer_rfqs_name_trgm ON customer_rfqs USING gin (customer_name gin_trgm_ops)`,
      `CREATE INDEX IF NOT EXISTS idx_customer_rfqs_internal_trgm ON customer_rfqs USING gin (internal_no gin_trgm_ops)`,
      `CREATE INDEX IF NOT EXISTS idx_customer_rfqs_no_trgm ON customer_rfqs USING gin (customer_rfq_no gin_trgm_ops)`,
      `CREATE INDEX IF NOT EXISTS idx_rfq_internal_trgm ON rfq USING gin (internal_rfq_no gin_trgm_ops)`,
      `CREATE INDEX IF NOT EXISTS idx_rfq_customer_no_trgm ON rfq USING gin (customer_rfq_no gin_trgm_ops)`,
      `CREATE INDEX IF NOT EXISTS idx_customer_pos_no_trgm ON customer_pos USING gin (customer_po_no gin_trgm_ops)`,
      `CREATE INDEX IF NOT EXISTS idx_purchase_orders_internal_trgm ON purchase_orders USING gin (internal_po_no gin_trgm_ops)`,
      `CREATE INDEX IF NOT EXISTS idx_purchase_orders_sheet_trgm ON purchase_orders USING gin (sheet_po_no gin_trgm_ops)`,
      `CREATE INDEX IF NOT EXISTS idx_suppliers_contact_trgm ON suppliers USING gin (contact_person gin_trgm_ops)`,
      `CREATE INDEX IF NOT EXISTS idx_suppliers_email_trgm ON suppliers USING gin (email gin_trgm_ops)`,
      `CREATE INDEX IF NOT EXISTS idx_customers_email_trgm ON customers USING gin (email gin_trgm_ops)`,
      `CREATE INDEX IF NOT EXISTS idx_customer_rfq_items_desc_trgm ON customer_rfq_items USING gin (description gin_trgm_ops)`,
      // Status columns filtered by the list endpoints.
      `CREATE INDEX IF NOT EXISTS idx_customer_rfqs_status ON customer_rfqs (status)`,
      `CREATE INDEX IF NOT EXISTS idx_customer_pos_status ON customer_pos (status)`,
      `CREATE INDEX IF NOT EXISTS idx_rfq_status ON rfq (status)`,
      `CREATE INDEX IF NOT EXISTS idx_purchase_orders_status ON purchase_orders (status)`,
      `CREATE INDEX IF NOT EXISTS idx_purchase_order_items_line_status ON purchase_order_items (line_status)`,
      `CREATE INDEX IF NOT EXISTS idx_customer_po_items_delivery_status ON customer_po_items (delivery_status)`,
      `CREATE INDEX IF NOT EXISTS idx_ai_jobs_status ON ai_assistant_jobs (status)`,
      `CREATE INDEX IF NOT EXISTS idx_hr_attendance_created ON hr_attendance_punches (created_at DESC)`,
      // created_at DESC on the remaining tables the activity/report screens read.
      `CREATE INDEX IF NOT EXISTS idx_offer_items_created ON offer_items (created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_rfq_items_created ON rfq_items (created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_purchase_order_items_created ON purchase_order_items (created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_work_order_assignments_created ON work_order_assignments (created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_data_entry_sessions_created ON data_entry_sessions (created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_ai_messages_created ON ai_assistant_messages (created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_ai_jobs_created ON ai_assistant_jobs (created_at DESC)`,
    ]) {
      try {
        await client.query(stmt);
      } catch (err) {
        logger.warn({ err, stmt }, "initDb: optional index/extension skipped");
      }
    }

    // ── Idempotent migration: legacy rfq_item_assignments → customer items ──
    // Only rows whose rfq_item carries a customer_rfq_item_id are migrated. When
    // several supplier lines point at the SAME customer item (one item sent to N
    // suppliers), the deterministic winner is: manual over auto, then the
    // smallest id — so a re-run always produces the same single row. ON CONFLICT
    // DO NOTHING makes the whole statement re-runnable without duplication.
    await client.query(`
      INSERT INTO customer_rfq_item_assignments
        (customer_rfq_item_id, category_id, employee_id, source, confidence, assigned_by)
      SELECT DISTINCT ON (ri.customer_rfq_item_id)
        ri.customer_rfq_item_id,
        a.category_id,
        a.employee_id,
        'inherited',
        a.confidence,
        a.assigned_by
      FROM rfq_item_assignments a
      JOIN rfq_items ri ON ri.id = a.rfq_item_id
      WHERE ri.customer_rfq_item_id IS NOT NULL
      ORDER BY ri.customer_rfq_item_id,
        CASE a.source WHEN 'manual' THEN 0 ELSE 1 END,
        a.id
      ON CONFLICT (customer_rfq_item_id) WHERE valid_to IS NULL DO NOTHING;
    `);

    // ── category_id columns on the existing item tables ─────────────────────
    // A critical migration in its OWN statement: an ALTER in a shared literal
    // can be rolled back by a sibling failure and never applied.
    await client.query(`
      ALTER TABLE customer_rfq_items ADD COLUMN IF NOT EXISTS category_id INTEGER;
    `);
    await client.query(`
      ALTER TABLE rfq_items ADD COLUMN IF NOT EXISTS category_id INTEGER;
    `);
    await client.query(`
      ALTER TABLE purchase_order_items ADD COLUMN IF NOT EXISTS category_id INTEGER;
    `);

    // ── Classification model: kind / parent on item_categories ──────────────
    // A category is one of: functional (a MAIN domain that owns responsibility),
    // subcategory (a specialisation inside a domain) or brand (a manufacturer,
    // metadata only). Each ALTER is its OWN statement: statements in one
    // client.query share an implicit transaction, so a sibling failure would
    // otherwise roll a critical migration back silently.
    await client.query(`
      ALTER TABLE item_categories ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'functional';
    `);
    await client.query(`
      ALTER TABLE item_categories ADD COLUMN IF NOT EXISTS parent_id INTEGER;
    `);
    // Backfill safety: a row created before this column existed keeps
    // 'functional', which is exactly the previous behaviour.
    await client.query(`
      UPDATE item_categories SET kind = 'functional' WHERE kind IS NULL OR kind = '';
    `);

    // ── AI classification analysis on customer_rfq_items ────────────────────
    // The classifier's multi-dimensional suggestion, stored so the manager can
    // review it beside the decision. `category_id` stays the authoritative
    // PRIMARY functional domain; the rest never affect responsibility.
    await client.query(`
      ALTER TABLE customer_rfq_items ADD COLUMN IF NOT EXISTS brand_id INTEGER;
    `);
    await client.query(`
      ALTER TABLE customer_rfq_items ADD COLUMN IF NOT EXISTS subcategory_ids TEXT;
    `);
    await client.query(`
      ALTER TABLE customer_rfq_items ADD COLUMN IF NOT EXISTS technical_attributes TEXT;
    `);
    await client.query(`
      ALTER TABLE customer_rfq_items ADD COLUMN IF NOT EXISTS classify_confidence NUMERIC(5,2);
    `);
    await client.query(`
      ALTER TABLE customer_rfq_items ADD COLUMN IF NOT EXISTS classify_reason TEXT;
    `);
    await client.query(`
      ALTER TABLE customer_rfq_items ADD COLUMN IF NOT EXISTS suggested_category_id INTEGER;
    `);

    // ── Category aliases (ELEC / Electrical / كهرباء → one category) ─────────
    // DDL in its OWN statement so a sibling failure cannot roll the CREATE back.
    await client.query(`
      CREATE TABLE IF NOT EXISTS item_category_aliases (
        id SERIAL PRIMARY KEY,
        category_id INTEGER NOT NULL REFERENCES item_categories(id) ON DELETE CASCADE,
        alias TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS item_category_aliases_alias_uq
        ON item_category_aliases (alias);
      CREATE INDEX IF NOT EXISTS idx_item_category_aliases_category
        ON item_category_aliases (category_id);
    `);

    // ── Seed the official item categories (idempotent) ──────────────────────
    // `kind` distinguishes a MAIN functional domain (owns responsibility) from a
    // subcategory (a specialisation that inherits its domain's owner) and a
    // brand (metadata only). Seeding is INSERT-only (ON CONFLICT DO NOTHING) so
    // it never rewrites a category the operator has edited or re-typed.
    const itemCategories = [
      { name: "أجهزة", code: "equipment", sort: 10, kind: "functional", parent: null },
      { name: "قطع غيار", code: "spare_parts", sort: 20, kind: "functional", parent: null },
      { name: "كهرباء", code: "electrical", sort: 30, kind: "functional", parent: null },
      { name: "مقاومة حريق", code: "fire_resistance", sort: 50, kind: "functional", parent: null },
      // Added 18 Dec on the operator's word, after the offer evidence showed 369
      // RFQ lines whose UNSPSC family had no home in the tree. Roots on purpose:
      // each is a trade the company buys, not a specialisation of another.
      { name: "فلاتر", code: "filters", sort: 60, kind: "functional", parent: null },
      {
        name: "قطع غيار معدات الحفر",
        code: "drilling_spares",
        sort: 61,
        kind: "functional",
        parent: null,
      },
      { name: "مكافحة حشرات", code: "pest_control", sort: 62, kind: "functional", parent: null },
      {
        name: "سجاد وأرضيات وأسقف",
        code: "flooring_ceiling",
        sort: 63,
        kind: "functional",
        parent: null,
      },
      { name: "أدوات لحام", code: "welding", sort: 64, kind: "functional", parent: null },
      { name: "خشب و MDF", code: "wood_mdf", sort: 65, kind: "functional", parent: null },
    ];
    for (const c of itemCategories) {
      await client.query(
        `INSERT INTO item_categories (name, code, sort_order, kind)
         SELECT $1, $2, $3, $4
         WHERE NOT EXISTS (SELECT 1 FROM item_categories WHERE name = $1)
         ON CONFLICT DO NOTHING`,
        [c.name, c.code, c.sort, c.kind],
      );
    }
    // Resolve subcategory parents (idempotent, only when unset so an operator's
    // own re-parenting is never overwritten). Kept as its OWN statement.
    await client.query(`
      UPDATE item_categories child
      SET parent_id = parent.id
      FROM item_categories parent
      WHERE child.parent_id IS NULL
        AND child.kind = 'subcategory'
        AND child.name = 'قواطع'
        AND parent.name = 'كهرباء';
    `);
    // The classifier's own subcategory vocabulary (PLC / Encoders / contactors…)
    // is seeded with its domain so the AI has a real list to choose from.
    const itemSubcategories = [
      // قواطع is a SPECIALISATION inside كهرباء, not a domain of its own: it must
      // never create an independent responsibility, so it points at كهرباء.
      { name: "قواطع", code: "breakers", parent: "كهرباء", sort: 40 },
      { name: "كونتاكتورات", code: "contactors", parent: "كهرباء", sort: 41 },
      { name: "كابلات", code: "cables", parent: "كهرباء", sort: 42 },
      { name: "لوحات كهربائية", code: "panels", parent: "كهرباء", sort: 43 },
      // PLC / Encoders / Control Systems are AUTOMATION instruments, so they sit
      // under the «Automation» subcategory rather than directly under «كهرباء»
      // (nested: كهرباء ← Automation ← Encoders). Responsibility still resolves
      // to the functional domain كهرباء via the full parent chain.
      { name: "Automation", code: "automation", parent: "كهرباء", sort: 45 },
      { name: "PLC", code: "plc", parent: "Automation", sort: 44 },
      { name: "Encoders", code: "encoders", parent: "Automation", sort: 46 },
      { name: "Control Systems", code: "control_systems", parent: "Automation", sort: 47 },
      { name: "Electrical Instruments", code: "instruments", parent: "كهرباء", sort: 48 },
    ];
    for (const s of itemSubcategories) {
      // Guarded by NAME, not by a conflict target: uniqueness is scoped to the
      // PARENT, and this row is inserted before its parent is resolved, so a
      // re-run would see no conflict against the already-parented row and insert
      // a SECOND copy — which the re-parent UPDATE below then collides with
      // (`duplicate key ... item_categories_parent_name_uq`). A subcategory name
      // in this seed list is unique, so its presence is the whole test.
      await client.query(
        `INSERT INTO item_categories (name, code, sort_order, kind)
         SELECT $1, $2, $3, 'subcategory'
         WHERE NOT EXISTS (SELECT 1 FROM item_categories WHERE name = $1)
         ON CONFLICT DO NOTHING`,
        [s.name, s.code, s.sort],
      );
      await client.query(
        `UPDATE item_categories child
         SET parent_id = parent.id
         FROM item_categories parent
         WHERE child.name = $1 AND child.parent_id IS NULL AND parent.name = $2`,
        [s.name, s.parent],
      );
    }

    // The reconciliation below tells a RETIRED category from a live one by
    // reading `is_active` and `deleted_at`. On an existing database those columns
    // were added long ago, but a FRESH database creates `supplier_categories`
    // without them — the ALTERs for both run further down this function. Adding
    // them here first (idempotent) is load-bearing: without it the guards below
    // fail with "column ... does not exist", init-db aborts, and every later DDL
    // in this function is skipped. Measured on a fresh container: the Field Ops
    // E2E seed then found no `mobile_attachments`.
    await client.query(
      `ALTER TABLE supplier_categories ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT true;`,
    );
    await client.query(
      `ALTER TABLE supplier_categories ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;`,
    );

    // ── Reconcile the item catalogue with the supplier catalogue ────────────
    // The operator's rule: «تبويب تصنيفات البنود يجب ألا تزيد أو تنقص عن تصنيفات
    // الموردين». The two lists drifted because the mirror below was one-way and
    // SCOPED to names that already carried a seed code — so a supplier category
    // like «مشروبات ومواد غذائية» never appeared on the item side, and a
    // functional item category like «أجهزة» never appeared on the supplier side.
    //
    // ORDER IS LOAD-BEARING, and the first cut got it wrong (caught live):
    //   1. register every TRADE item domain as a supplier category FIRST, so the
    //      specialisation test below can see the supplier side it must consult —
    //      and so the orphan cleanup (which runs later) sees these names as
    //      supplier-declared and mirrors them instead of deleting them;
    //   2. demote the declared specialisations;
    //   3. promote «إضاءة»;
    //   4. mirror every supplier category INTO the item catalogue LAST.
    // Mirroring last also means a name the demotion just hid cannot be re-added
    // as a trade domain by step 4 (the demotion runs on the pre-existing row).
    //
    // Every statement is its OWN client.query call: statements in one literal
    // share an implicit transaction, so a sibling failure would roll the whole
    // block back silently (the outage class recorded in AGENTS.md). Comments use
    // SQL --, never a JS // inside a SQL literal. Do not put backticks in these
    // comments either — the guard scans for backtick-delimited SQL bodies, and a
    // stray backtick shifts every pairing after it.
    //
    // 1) Every ACTIVE functional item category is registered as a supplier
    //    category, so a domain only the item side knows («أجهزة», «قطع غيار»,
    //    «مقاومة حريق») becomes selectable on /suppliers too. A DECLARED
    //    specialisation is excluded: it is not a trade category, and registering
    //    it would make step 2's test see it on the supplier side and refuse to
    //    demote it.
    // The name lookups below read `deleted_at`, which an older database only
    // gains further down this file. On a FRESH database the column would not
    // exist yet and the lookup would abort the whole chain with 42703 — found by
    // the Field Ops E2E, not by production, where the column has existed for
    // months. IF NOT EXISTS, so this is a no-op everywhere else.
    await client.query(
      `ALTER TABLE item_categories ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ`,
    );
    await client.query(`
      INSERT INTO supplier_categories (name)
      SELECT ic.name FROM item_categories ic
      WHERE ic.is_active = true
        AND COALESCE(ic.kind, 'functional') = 'functional'
        AND ic.name NOT IN ('قواطع', 'كونتاكتورات', 'كابلات', 'لوحات كهربائية',
                            'Automation', 'PLC', 'Encoders', 'Control Systems',
                            'Electrical Instruments')
        AND NOT EXISTS (
          SELECT 1 FROM supplier_categories sc
          WHERE ${categoryKeyExpr("sc.name")} = ${categoryKeyExpr("ic.name")}
        )
      ON CONFLICT DO NOTHING;
    `);
    // 2) A specialisation is NOT a trade category. First drop a declared
    //    specialisation row that leaked into `supplier_categories` from an
    //    earlier deploy — but ONLY when no supplier links to it, since a linked
    //    category is a real trade the operator uses and must never vanish.
    await client.query(`
      DELETE FROM supplier_categories sc
      WHERE sc.name IN ('قواطع', 'كونتاكتورات', 'كابلات', 'لوحات كهربائية',
                        'Automation', 'PLC', 'Encoders', 'Control Systems',
                        'Electrical Instruments')
        AND NOT EXISTS (SELECT 1 FROM supplier_category_links l WHERE l.category_id = sc.id);
    `);
    // 2b) Then demote the declared specialisations so they disappear from both
    //     trade lists while their items keep their category and their owner
    //     resolves to the functional domain. A subcategory the supplier side DOES
    //     declare stays functional (it is a real trade there).
    await client.query(`
      UPDATE item_categories child
      SET kind = 'subcategory',
          parent_id = COALESCE(child.parent_id, ${categoryIdByName("كهرباء")})
      WHERE child.name IN ('قواطع', 'كونتاكتورات', 'كابلات', 'لوحات كهربائية',
                           'Automation', 'PLC', 'Encoders', 'Control Systems',
                           'Electrical Instruments')
        AND COALESCE(child.kind, 'functional') <> 'subcategory'
        AND NOT EXISTS (SELECT 1 FROM supplier_categories sc WHERE sc.name = child.name);
    `);
    // 3) «إضاءة» is an INDEPENDENT trade domain (the operator's decision «أ١»):
    //    14 suppliers filter by it, so it must appear on BOTH screens. It is
    //    promoted out of the كهرباء specialisation it was folded into.
    await client.query(`
      UPDATE item_categories
      SET kind = 'functional', parent_id = NULL, is_active = true
      WHERE name = 'إضاءة'
        AND (COALESCE(kind, 'functional') <> 'functional' OR parent_id IS NOT NULL OR is_active = false);
    `);
    await client.query(`
      INSERT INTO supplier_categories (name)
      SELECT 'إضاءة'
      WHERE EXISTS (SELECT 1 FROM item_categories WHERE name = 'إضاءة')
        AND NOT EXISTS (
          SELECT 1 FROM supplier_categories sc
          WHERE ${categoryKeyExpr("sc.name")} = ${categoryKeyExpr("'إضاءة'")}
        )
      ON CONFLICT DO NOTHING;
    `);
    // 4) Mirror every supplier category INTO the item catalogue as a functional
    //    trade domain — LAST, so the demotion above is not undone and the orphan
    //    cleanup below sees these names as supplier-declared.
    await client.query(`
      INSERT INTO item_categories (name, sort_order, kind)
      SELECT sc.name, 100, 'functional' FROM supplier_categories sc
      WHERE sc.deleted_at IS NULL
        AND sc.is_active
        AND NOT EXISTS (
          SELECT 1 FROM item_categories ic
          WHERE ${categoryKeyExpr("ic.name")} = ${categoryKeyExpr("sc.name")}
        )
      ON CONFLICT DO NOTHING;
    `);

    // ── Item classification keywords (admin-managed) ────────────────────────
    // The classifier terms move out of code into this table. DDL in its own
    // statement (a sibling failure must not roll the CREATE back).
    await client.query(`
      CREATE TABLE IF NOT EXISTS item_category_keywords (
        id SERIAL PRIMARY KEY,
        category_id INTEGER NOT NULL REFERENCES item_categories(id) ON DELETE CASCADE,
        keyword TEXT NOT NULL,
        weight INTEGER NOT NULL DEFAULT 0,
        language TEXT,
        enabled BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS item_category_keywords_category_keyword_uq
        ON item_category_keywords (category_id, keyword);
      CREATE INDEX IF NOT EXISTS idx_item_category_keywords_category
        ON item_category_keywords (category_id);
    `);

    // Seed the vocabulary from the classifier's own constant, so moving the
    // terms into the DB cannot silently drop one. Idempotent: an existing
    // (category, keyword) row is left untouched — an admin edit is never
    // overwritten by a re-seed.
    const seed = seedKeywords();
    if (seed.length > 0) {
      const codes = [...new Set(seed.map((s) => s.code))];
      const catRows = await client.query(
        `SELECT id, code FROM item_categories WHERE code = ANY($1::text[])`,
        [codes],
      );
      const idByCode = new Map<string, number>(
        catRows.rows.map((r: { id: number; code: string }) => [r.code, r.id]),
      );
      for (const s of seed) {
        const categoryId = idByCode.get(s.code);
        if (categoryId == null) continue;
        await client.query(
          `INSERT INTO item_category_keywords (category_id, keyword, weight)
           VALUES ($1, $2, $3)
           ON CONFLICT (category_id, keyword) DO NOTHING`,
          [categoryId, s.keyword, s.weight],
        );
      }
    }

    // ── Unify ELEC / Electrical into the one «كهرباء» domain (idempotent) ────
    // A supplier category named ELEC was mirrored in as its OWN item category,
    // so the SAME real domain existed twice (كهرباء + ELEC) and an item could be
    // filed under either. The operator's rule: ELEC is an ALIAS, not a separate
    // category. We never DELETE the duplicate (its historical audit rows must
    // survive) — every RELATION is moved to the canonical category and the
    // duplicate is left dormant, reachable only through the alias table.
    // Every statement is its OWN client.query: a sibling failure must not roll
    // one of these data migrations back silently.
    await client.query(`
      UPDATE customer_rfq_items SET category_id = COALESCE(${categoryIdByName("كهرباء")}, category_id)
      WHERE category_id IN (
        SELECT id FROM item_categories
        WHERE name <> 'كهرباء' AND lower(trim(name)) IN ('elec','electrical','electric')
      );
    `);
    await client.query(`
      UPDATE rfq_items SET category_id = COALESCE(${categoryIdByName("كهرباء")}, category_id)
      WHERE category_id IN (
        SELECT id FROM item_categories
        WHERE name <> 'كهرباء' AND lower(trim(name)) IN ('elec','electrical','electric')
      );
    `);
    await client.query(`
      UPDATE purchase_order_items SET category_id = COALESCE(${categoryIdByName("كهرباء")}, category_id)
      WHERE category_id IN (
        SELECT id FROM item_categories
        WHERE name <> 'كهرباء' AND lower(trim(name)) IN ('elec','electrical','electric')
      );
    `);
    await client.query(`
      UPDATE customer_rfq_item_assignments SET category_id = COALESCE(${categoryIdByName("كهرباء")}, category_id)
      WHERE category_id IN (
        SELECT id FROM item_categories
        WHERE name <> 'كهرباء' AND lower(trim(name)) IN ('elec','electrical','electric')
      );
    `);
    await client.query(`
      UPDATE rfq_item_assignments SET category_id = COALESCE(${categoryIdByName("كهرباء")}, category_id)
      WHERE category_id IN (
        SELECT id FROM item_categories
        WHERE name <> 'كهرباء' AND lower(trim(name)) IN ('elec','electrical','electric')
      );
    `);
    // Junction rows: add the canonical row first, then drop the duplicate.
    await client.query(`
      INSERT INTO customer_rfq_item_categories (customer_rfq_item_id, category_id, employee_id, added_by, created_at)
      SELECT customer_rfq_item_id, ${categoryIdByName("كهرباء")}, employee_id, added_by, created_at
      FROM customer_rfq_item_categories
      WHERE category_id IN (
        SELECT id FROM item_categories
        WHERE name <> 'كهرباء' AND lower(trim(name)) IN ('elec','electrical','electric')
      )
      ON CONFLICT (customer_rfq_item_id, category_id) DO NOTHING;
    `);
    await client.query(`
      DELETE FROM customer_rfq_item_categories
      WHERE category_id IN (
        SELECT id FROM item_categories
        WHERE name <> 'كهرباء' AND lower(trim(name)) IN ('elec','electrical','electric')
      );
    `);
    // Employee ownership: copy the owners onto the canonical category, then drop
    // the duplicate rows. Inserted as NON-primary first (the partial unique index
    // allows one primary per category); a later statement promotes one if the
    // canonical category has no primary yet — so coverage is never lost and the
    // constraint is never violated.
    await client.query(`
      INSERT INTO employee_categories (employee_id, category_id, is_primary)
      SELECT employee_id, ${categoryIdByName("كهرباء")}, false
      FROM employee_categories
      WHERE category_id IN (
        SELECT id FROM item_categories
        WHERE name <> 'كهرباء' AND lower(trim(name)) IN ('elec','electrical','electric')
      )
      ON CONFLICT (employee_id, category_id) DO NOTHING;
    `);
    await client.query(`
      UPDATE employee_categories SET is_primary = true
      WHERE category_id = ${categoryIdByName("كهرباء")}
        AND is_primary = false
        AND NOT EXISTS (
          SELECT 1 FROM employee_categories ec2
          WHERE ec2.category_id = ${categoryIdByName("كهرباء")} AND ec2.is_primary
        )
        AND employee_id = (
          SELECT min(employee_id) FROM employee_categories
          WHERE category_id = ${categoryIdByName("كهرباء")}
        );
    `);
    await client.query(`
      DELETE FROM employee_categories
      WHERE category_id IN (
        SELECT id FROM item_categories
        WHERE name <> 'كهرباء' AND lower(trim(name)) IN ('elec','electrical','electric')
      );
    `);
    // Classifier keywords: merge them onto the canonical category.
    await client.query(`
      INSERT INTO item_category_keywords (category_id, keyword, weight, language, enabled)
      SELECT ${categoryIdByName("كهرباء")}, keyword, weight, language, enabled
      FROM item_category_keywords
      WHERE category_id IN (
        SELECT id FROM item_categories
        WHERE name <> 'كهرباء' AND lower(trim(name)) IN ('elec','electrical','electric')
      )
      ON CONFLICT (category_id, keyword) DO NOTHING;
    `);
    await client.query(`
      DELETE FROM item_category_keywords
      WHERE category_id IN (
        SELECT id FROM item_categories
        WHERE name <> 'كهرباء' AND lower(trim(name)) IN ('elec','electrical','electric')
      );
    `);
    // Finally, register the aliases so the SAME domain is never re-created under
    // another spelling. Stored normalised (lowercase for Latin) and idempotent.
    await client.query(`
      INSERT INTO item_category_aliases (category_id, alias)
      SELECT ${categoryIdByName("كهرباء")}, a.alias
      FROM (VALUES ('elec'), ('electrical'), ('electric'), ('كهرباء')) AS a(alias)
      WHERE EXISTS (SELECT 1 FROM item_categories WHERE name = 'كهرباء')
      ON CONFLICT (alias) DO NOTHING;
    `);
    // The alias ROW itself must stop being a trade category: «ELEC» is a spelling
    // of «كهرباء», so leaving it active would keep it in the «تصنيفات البنود»
    // list and break the equality with /suppliers. Deactivated, never deleted —
    // its historical audit rows must survive and the alias table above keeps the
    // spelling resolvable to «كهرباء».
    await client.query(`
      UPDATE item_categories
      SET is_active = false
      WHERE lower(trim(name)) IN ('elec','electrical','electric')
        AND name <> 'كهرباء'
        AND is_active = true;
    `);

    // ── Reparent automation instruments under «Automation» (idempotent) ──────
    // PLC / Encoders / Control Systems are AUTOMATION instruments, so they belong
    // under the Automation subcategory (nested: كهرباء ← Automation ← Encoders),
    // not directly under كهرباء. The subcategory seed above only sets a parent
    // when it is NULL, so an existing row parented to كهرباء is reparented HERE.
    // Every statement is its OWN client.query (a sibling failure must not roll it
    // back). Responsibility still resolves to the functional domain كهرباء via the
    // full parent chain, so this changes grouping only — never ownership.
    await client.query(`
      UPDATE item_categories child
      SET parent_id = parent.id
      FROM item_categories parent
      WHERE child.kind = 'subcategory'
        AND child.name IN ('PLC','Encoders','Control Systems')
        AND parent.name = 'Automation'
        AND child.parent_id IS DISTINCT FROM parent.id;
    `);

    // ── Unify «الإضاءة» into ONE subcategory of «كهرباء» (idempotent) ────────
    // The operator's rule: «الإضاءة تخصص فرعي داخل الكهرباء وليست مجالًا وظيفيًا
    // مستقلًا». A standalone «اضاءة» category created from the UI (often as a
    // functional domain) is folded onto the canonical «إضاءة» subcategory: every
    // RELATION moves, then the duplicate is left dormant (never deleted — its
    // historical audit rows must survive). Its keywords are NOT carried over,
    // because the canonical lighting vocabulary is seeded in code and carrying a
    // stray term (e.g. a generic word) could mis-classify.
    await client.query(`
      UPDATE customer_rfq_items SET category_id = COALESCE(${categoryIdByName("إضاءة")}, category_id)
      WHERE category_id IN (
        SELECT id FROM item_categories
        WHERE name <> 'إضاءة' AND lower(trim(name)) IN ('اضاءة','اضاءه','lighting','light')
      );
    `);
    await client.query(`
      UPDATE rfq_items SET category_id = COALESCE(${categoryIdByName("إضاءة")}, category_id)
      WHERE category_id IN (
        SELECT id FROM item_categories
        WHERE name <> 'إضاءة' AND lower(trim(name)) IN ('اضاءة','اضاءه','lighting','light')
      );
    `);
    await client.query(`
      UPDATE purchase_order_items SET category_id = COALESCE(${categoryIdByName("إضاءة")}, category_id)
      WHERE category_id IN (
        SELECT id FROM item_categories
        WHERE name <> 'إضاءة' AND lower(trim(name)) IN ('اضاءة','اضاءه','lighting','light')
      );
    `);
    await client.query(`
      UPDATE customer_rfq_item_assignments SET category_id = COALESCE(${categoryIdByName("إضاءة")}, category_id)
      WHERE category_id IN (
        SELECT id FROM item_categories
        WHERE name <> 'إضاءة' AND lower(trim(name)) IN ('اضاءة','اضاءه','lighting','light')
      );
    `);
    // «إضاءة» is NOT demoted here: the operator's decision «أ١» makes it an
    // INDEPENDENT trade domain (14 suppliers filter by it), promoted above. The
    // relation moves below only merge the stray spellings INTO it.
    // Deactivate (never delete) the folded duplicates so they stop appearing as
    // independent domains in the admin list while their history survives.
    await client.query(`
      UPDATE item_categories
      SET is_active = false
      WHERE name <> 'إضاءة' AND lower(trim(name)) IN ('اضاءة','اضاءه','lighting','light');
    `);
    // Supplier categories mirror into item categories, so a supplier «اضاءة» would
    // otherwise re-appear on the next boot. Rename it to the canonical name
    // (idempotent), matching how the ELEC alias is consolidated above.
    await client.query(`
      DELETE FROM supplier_categories sc
      WHERE lower(trim(sc.name)) IN ('اضاءة','اضاءه','lighting','light')
        AND EXISTS (SELECT 1 FROM supplier_categories WHERE name = 'إضاءة')
        AND NOT EXISTS (SELECT 1 FROM supplier_category_links l WHERE l.category_id = sc.id);
    `);
    await client.query(`
      UPDATE supplier_categories
      SET name = 'إضاءة'
      WHERE lower(trim(name)) IN ('اضاءة','اضاءه','lighting','light');
    `);

    // ── Consolidate the alias spelling in `supplier_categories` (idempotent) ──
    // The item-category side is folded above, but `supplier_categories` is a
    // SEPARATE name list and would keep re-mirroring an «elec» item category on
    // every boot (and show a duplicate option in the supplier dialog). ELEC is
    // an ALIAS, so when the canonical «كهرباء» exists the alias-named rows are
    // removed; otherwise ONE alias row is kept and RENAMED to the canonical (the
    // rest deleted first, so the UNIQUE name index is never violated). No
    // supplier is ever left dangling: `suppliers.category` is rewritten next.
    await client.query(`
      DELETE FROM supplier_categories sc
      WHERE lower(trim(sc.name)) IN ('elec','electrical','electric')
        AND EXISTS (SELECT 1 FROM supplier_categories WHERE name = 'كهرباء')
        AND NOT EXISTS (SELECT 1 FROM supplier_category_links l WHERE l.category_id = sc.id);
    `);
    await client.query(`
      DELETE FROM supplier_categories sc
      WHERE lower(trim(sc.name)) IN ('elec','electrical','electric')
        AND NOT EXISTS (SELECT 1 FROM supplier_category_links l WHERE l.category_id = sc.id)
        AND sc.id <> (
          SELECT min(id) FROM supplier_categories
          WHERE lower(trim(name)) IN ('elec','electrical','electric')
        );
    `);
    await client.query(`
      UPDATE supplier_categories
      SET name = 'كهرباء'
      WHERE lower(trim(name)) IN ('elec','electrical','electric');
    `);

    // ── Rewrite `suppliers.category` for the merged spellings (idempotent) ────
    // `suppliers.category` is FREE TEXT (comma-separated category NAMES), not a
    // FK — so the relation moves above never touch it, and a supplier that was
    // filed under ELEC keeps the old spelling while the category list now says
    // «كهرباء». The supplier-list filter matches on the NAME, so it then finds
    // no supplier under «كهرباء» and the ELEC-named one is invisible under the
    // new name. Rewrite the text in place, preserving any other category in a
    // comma-joined value and only for suppliers that actually carry a spelling.
    await client.query(`
      UPDATE suppliers
      SET category = (
        SELECT string_agg(
          CASE
            WHEN lower(trim(elem)) IN ('elec','electrical','electric') THEN 'كهرباء'
            ELSE elem
          END,
          ','
        )
        FROM unnest(string_to_array(category, ',')) AS elem
      )
      WHERE category IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM unnest(string_to_array(category, ',')) AS elem
          WHERE lower(trim(elem)) IN ('elec','electrical','electric')
        );
    `);

    // ── Backfill the supplier↔category LINK table (idempotent) ───────────────
    // `supplier_category_links` is now the SOURCE OF TRUTH, seeded from the
    // legacy free-text `suppliers.category`. Two steps, each its own statement:
    //  1. reconcile — any name in the text with no `supplier_categories` row is
    //     created, so no category is silently lost on migration.
    //  2. link — one row per (supplier, category) pair, matched by trimmed name.
    // A name that no longer resolves to a category is skipped (the old text may
    // carry a stale spelling) rather than inserting a dangling link.
    //
    // LEAF-ONLY, the same rule the supplier write paths enforce: a supplier is
    // filed on a trade LEAF, never on a grouping parent, so the boot backfill
    // must not rebuild a parent link from a legacy text that happens to name
    // one. Before this filter the queue rebuilt itself on every deploy: each
    // boot re-attached the parent links (and the «يحتاج للمراجعة» placeholder)
    // that had just been cleaned, so the work looked undone within minutes.
    await client.query(`
      INSERT INTO supplier_categories (name)
      SELECT DISTINCT trim(elem)
      FROM suppliers, unnest(string_to_array(category, ',')) AS elem
      WHERE category IS NOT NULL
        AND trim(elem) <> ''
        AND NOT EXISTS (
          SELECT 1 FROM supplier_categories sc
          WHERE ${categoryKeyExpr("sc.name")} = ${categoryKeyExpr("trim(elem)")}
        )
      ON CONFLICT DO NOTHING;
    `);
    await client.query(`
      INSERT INTO supplier_category_links (supplier_id, category_id)
      SELECT DISTINCT s.id, c.id
      FROM suppliers s
      CROSS JOIN LATERAL unnest(string_to_array(s.category, ',')) AS elem
      JOIN supplier_categories c ON c.id = (
        SELECT min(x.id) FROM supplier_categories x
        WHERE x.deleted_at IS NULL
          AND x.is_active
          -- a LEAF: nothing live hangs under it. A «يحتاج للمراجعة» child is a
          -- working state, not a sub-trade, so it does not make a leaf a parent
          -- (the write paths apply the same rule).
          AND NOT EXISTS (
            SELECT 1 FROM supplier_categories ch
            WHERE ch.parent_id = x.id AND ch.deleted_at IS NULL
              AND ${categoryKeyExpr("ch.name")} <> ${categoryKeyExpr("'يحتاج للمراجعة'")}
          )
          -- the placeholder is a working state, not a trade
          AND ${categoryKeyExpr("x.name")} <> ${categoryKeyExpr("'يحتاج للمراجعة'")}
          AND ${categoryKeyExpr("x.name")} = ${categoryKeyExpr("trim(elem)")}
      )
      WHERE s.category IS NOT NULL
        AND trim(elem) <> ''
      ON CONFLICT (supplier_id, category_id) DO NOTHING;
    `);

    // ── Soft-delete + ordering on the category tables (idempotent) ───────────
    // A deleted category is HIDDEN, never removed, so its links, keywords and
    // history survive and `restore` is exact. `deleted_at` also records WHEN,
    // which the cleanup report and the audit trail read. Each ALTER is its OWN
    // statement (statements in one literal share an implicit transaction, so a
    // sibling failure would roll the whole block back silently).
    await client.query(`
      ALTER TABLE supplier_categories ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT true;
    `);
    await client.query(`
      ALTER TABLE supplier_categories ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
    `);
    await client.query(`
      ALTER TABLE supplier_categories ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 0;
    `);
    await client.query(`
      ALTER TABLE item_categories ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
    `);

    // ── Supplier ↔ ITEM-category links (idempotent) ──────────────────────────
    // «المورد ده بيورّد إيه» — distinct from the supplier's TRADE categories.
    // DDL in its OWN statement so a sibling failure cannot roll the CREATE back.
    await client.query(`
      CREATE TABLE IF NOT EXISTS supplier_item_category_links (
        id SERIAL PRIMARY KEY,
        supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
        category_id INTEGER NOT NULL REFERENCES item_categories(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS supplier_item_category_links_unique
        ON supplier_item_category_links (supplier_id, category_id);
      CREATE INDEX IF NOT EXISTS idx_supplier_item_category_links_category
        ON supplier_item_category_links (category_id);
    `);

    // ── De-duplicate category names (idempotent data repair) ─────────────────
    // The live defect: a name is the UNIQUE key, so a stray space created a
    // SECOND row for the same trade — «معدات  فندقيه» beside «معدات فندقيه» — in
    // `supplier_categories` AND in `item_categories` (the supplier mirror copied
    // every variant across). Measured live: 8 duplicate groups in each table,
    // every pair differing ONLY by whitespace, so this is a formatting repair
    // and NOT the name-similarity merge the operator reserved for confirmation.
    //
    // The previous repair never fixed anything: it renamed the spaced row only
    // when the collapsed name was FREE, and in every real duplicate that name
    // was already taken — so the guard skipped it and the duplicate survived
    // every deploy. `categoryDedupeSql` RESOLVES the group instead: every
    // reference moves onto the most-referenced (usually the ONLY referenced)
    // row, children follow their parent, and the empties are soft-deleted so
    // their history survives. Each statement is independent — a sibling failure
    // must not roll the others back (statements in one `client.query` share an
    // implicit transaction).
    //
    // Prevention is the unique index further down: with it in place a spaced
    // variant cannot be inserted at all, so this repair runs on a shrinking set.
    // The RAW-name UNIQUE constraints must go FIRST: the repair below renames the
    // surviving row to its normalised spelling, and while the raw constraint is
    // still present that rename collides with the retired twin that keeps the
    // canonical spelling — measured on a real Postgres as
    // `duplicate key value violates unique constraint "supplier_categories_name_key"`.
    // The functional indexes that replace them are created AFTER the repair.
    await client.query(
      `ALTER TABLE supplier_categories DROP CONSTRAINT IF EXISTS supplier_categories_name_key;`,
    );
    await client.query(
      `ALTER TABLE item_categories DROP CONSTRAINT IF EXISTS item_categories_name_key;`,
    );

    for (const [table, refs, parent] of [
      ["supplier_categories", CATEGORY_REFERENCES.supplier, true],
      ["item_categories", CATEGORY_REFERENCES.item, true],
    ] as const) {
      // The survivor is chosen by the SAME pure ranking the tests exercise, from
      // the real rows — the SQL is generated from that plan, never re-derived.
      const { rows } = await client.query(
        `SELECT id, name, parent_id, is_active, (${refCountExpr(table, [...refs])}) AS ref_count
         FROM ${table} cat`,
      );
      const plan = planCategoryDedupe(
        (rows as Array<Record<string, unknown>>).map((r): CategoryRow => ({
          id: Number(r.id),
          name: String(r.name),
          parentId: r.parent_id == null ? null : Number(r.parent_id),
          isActive: r.is_active as boolean,
          refCount: Number(r.ref_count ?? 0),
        })),
      );
      for (const stmt of categoryDedupeSql(table, [...refs], plan, { parentColumn: parent })) {
        await client.query(stmt);
      }
    }

    // ── PREVENT the duplicate from coming back ───────────────────────────────
    // Uniqueness was on the RAW name, so `معدات فندقيه` and `معدات  فندقيه` were
    // two rows. The index is now on the NORMALISED name, matching
    // `categoryUniqueKey` exactly, so the repair above cannot be undone by the
    // next insert. A partial index (only ACTIVE rows) keeps a soft-deleted row
    // restorable: restoring it must not be blocked by the row that replaced it.
    // The old raw-name UNIQUE constraint is dropped, or it would still reject a
    // legitimate re-spelling of a retired name.
    //
    // Uniqueness is scoped to the PARENT (`COALESCE(parent_id, 0)`), because a
    // name is unique WITHIN its branch, not across the whole tree: every domain
    // holds its own «يحتاج للمراجعة» placeholder, and a brand may trade in two
    // domains. The old GLOBAL index must be dropped first, or it would keep
    // rejecting the second placeholder.
    await client.query(`DROP INDEX IF EXISTS supplier_categories_name_uq;`);
    await client.query(`DROP INDEX IF EXISTS item_categories_name_uq;`);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS supplier_categories_parent_name_uq
        ON supplier_categories (${CATEGORY_UNIQUE_EXPR_WITH_PARENT}) WHERE deleted_at IS NULL;
    `);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS item_categories_parent_name_uq
        ON item_categories (${CATEGORY_UNIQUE_EXPR_WITH_PARENT}) WHERE deleted_at IS NULL;
    `);

    // ── Remove ORPHAN item categories (idempotent, safety-guarded) ───────────
    // The operator's report: a list of categories that «احنا مش عاملينها اصلا ولا
    // ضيفنا فيها موردين جت من فين» — junk functional domains mirrored in from
    // free-text supplier-category names. Nothing is deleted by NAME here: a row
    // is removed ONLY when it is provably unused — it carries NO code (never a
    // canonical seed), and every relation below is empty:
    //   • no item references it (rfq_items / customer_rfq_items /
    //     purchase_order_items / the item-category junction),
    //   • NO employee owns it, and NO item responsibility is assigned to it,
    //   • it is neither a parent of another category nor an alias target,
    //   • it is not a declared specialisation (no parent of its own),
    //   • it has no classifier keywords,
    //   • and NO supplier category declares it.
    //
    // That last guard is the one the reconciliation made load-bearing, and the
    // first cut had it INVERTED (`EXISTS … supplier_categories`): it deleted
    // exactly the names the reconciliation had just mirrored in — the two live
    // supplier-only categories «مشروبات ومواد غذائية» / «كاوتش معدات ثقيلة»
    // were removed on the same boot, which is how the operator's rule was still
    // broken after the fix. A name `/suppliers` shows must be KEPT here; only a
    // row that neither the seed nor the supplier catalogue declares is junk.
    //
    // A category with even ONE item is KEPT (it may be mis-classified, which the
    // conflict/repair flow fixes) — so no incompatible reference can ever fail
    // this DELETE. Own array-wrapped literal, so a sibling failure cannot roll
    // it back; comments use SQL --, never JS comment.
    //
    // `deleted_at IS NULL` is load-bearing: the dedupe above RETIRES a duplicate
    // by soft-deleting it, and a retired row is frequently referenced (it was a
    // real category). Without the guard this sweep would HARD-delete exactly the
    // rows the repair just preserved for restorability — undoing the repair and
    // destroying the history the operator asked to keep.
    await client.query(`
      DELETE FROM item_categories ic
      WHERE ic.code IS NULL
        AND ic.parent_id IS NULL
        AND ic.deleted_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM supplier_categories sc WHERE sc.name = ic.name
        )
        AND NOT EXISTS (SELECT 1 FROM rfq_items x WHERE x.category_id = ic.id)
        AND NOT EXISTS (SELECT 1 FROM customer_rfq_items x WHERE x.category_id = ic.id)
        AND NOT EXISTS (SELECT 1 FROM purchase_order_items x WHERE x.category_id = ic.id)
        AND NOT EXISTS (SELECT 1 FROM customer_rfq_item_categories x WHERE x.category_id = ic.id)
        AND NOT EXISTS (SELECT 1 FROM employee_categories x WHERE x.category_id = ic.id)
        AND NOT EXISTS (SELECT 1 FROM customer_rfq_item_assignments x WHERE x.category_id = ic.id)
        AND NOT EXISTS (SELECT 1 FROM rfq_item_assignments x WHERE x.category_id = ic.id)
        AND NOT EXISTS (SELECT 1 FROM item_categories child WHERE child.parent_id = ic.id)
        AND NOT EXISTS (SELECT 1 FROM item_category_aliases a WHERE a.category_id = ic.id)
        AND NOT EXISTS (SELECT 1 FROM item_category_keywords k WHERE k.category_id = ic.id);
    `);

    // ── Public holidays as DATA (idempotent, never destructive) ──────────────
    // The leave rule, attendance and payroll all ask one working calendar, and
    // that calendar must know the real holidays. They live here as rows, not in
    // code: a lunar date moves when the sighting is announced, and a holiday in
    // code cannot be corrected without a deploy.
    //
    // Two rules this block keeps:
    //   • a boot never DELETES a holiday. A date that a later seed no longer
    //     lists is flagged `is_stale` and left in place, because a holiday
    //     silently vanishing from the calendar is worse than a stale one;
    //   • `provisional` marks the lunar rows, so nobody treats an astronomical
    //     calculation as the official announcement.
    //
    // عيد تحرير طابا (19 March) is deliberately NOT a row: it is a national
    // occasion, not one of the days the public-holiday list grants as paid
    // leave. Add it here if the operator decides to count it.
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_public_holidays (
        id SERIAL PRIMARY KEY,
        holiday_date TEXT NOT NULL UNIQUE,
        name_ar TEXT NOT NULL,
        name_en TEXT,
        year INTEGER NOT NULL,
        kind TEXT NOT NULL,
        provisional BOOLEAN NOT NULL DEFAULT false,
        is_stale BOOLEAN NOT NULL DEFAULT false,
        source TEXT,
        note TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS hr_public_holidays_year_idx ON hr_public_holidays (year);
    `);
    await client.query(`
      INSERT INTO hr_public_holidays (holiday_date, name_ar, name_en, year, kind, provisional, source, note)
      VALUES
          ('2027-01-07', 'عيد الميلاد المجيد', 'Coptic Christmas Day', 2027, 'fixed', false, 'nriag-2027', 'عيد ثابت في قائمة العطلات الرسمية.'),
          ('2027-01-25', 'عيد الثورة وعيد الشرطة', 'Revolution Day January 25', 2027, 'fixed', false, 'nriag-2027', 'عيد ثابت في قائمة العطلات الرسمية.'),
          ('2027-04-25', 'عيد تحرير سيناء', 'Sinai Liberation Day', 2027, 'fixed', false, 'nriag-2027', 'عيد ثابت في قائمة العطلات الرسمية.'),
          ('2027-05-01', 'عيد العمال', 'Labour Day', 2027, 'fixed', false, 'nriag-2027', 'عيد ثابت في قائمة العطلات الرسمية.'),
          ('2027-05-03', 'شم النسيم', 'Sham el-Nessim', 2027, 'fixed', false, 'nriag-2027', 'يتبع عيد الفصح القبطي، لا تاريخ ثابت.'),
          ('2027-06-30', 'عيد ثورة 30 يونيو', 'June 30 Revolution', 2027, 'fixed', false, 'nriag-2027', 'عيد ثابت في قائمة العطلات الرسمية.'),
          ('2027-07-23', 'عيد ثورة 23 يوليو', 'July 23 Revolution', 2027, 'fixed', false, 'nriag-2027', 'عيد ثابت في قائمة العطلات الرسمية.'),
          ('2027-10-06', 'عيد القوات المسلحة', 'Armed Forces Day', 2027, 'fixed', false, 'nriag-2027', 'عيد ثابت في قائمة العطلات الرسمية.'),
          ('2027-03-09', 'عيد الفطر — اليوم الأول', 'Eid al-Fitr (day 1)', 2027, 'lunar', true, 'nriag-2027', 'حساب فلكي من معهد البحوث الفلكية؛ التاريخ النهائي يتبع إعلان دار الإفتاء وقد يتحرك يومًا.'),
          ('2027-03-10', 'عيد الفطر — اليوم الثاني', 'Eid al-Fitr (day 2)', 2027, 'lunar', true, 'nriag-2027', 'ثاني أيام العيد الثلاثة؛ يتبع الإعلان الرسمي.'),
          ('2027-03-11', 'عيد الفطر — اليوم الثالث', 'Eid al-Fitr (day 3)', 2027, 'lunar', true, 'nriag-2027', 'ثالث أيام العيد الثلاثة؛ يتبع الإعلان الرسمي.'),
          ('2027-05-15', 'وقفة عرفة — أول أيام عيد الأضحى', 'Arafat Day (day 1 of Eid al-Adha)', 2027, 'lunar', true, 'nriag-2027', 'وقفة عرفة هي أول الأيام الأربعة لعيد الأضحى، ولا تُحسب مرتين.'),
          ('2027-05-16', 'عيد الأضحى — اليوم الثاني', 'Eid al-Adha (day 2)', 2027, 'lunar', true, 'nriag-2027', 'يتبع الإعلان الرسمي وقد يتحرك يومًا.'),
          ('2027-05-17', 'عيد الأضحى — اليوم الثالث', 'Eid al-Adha (day 3)', 2027, 'lunar', true, 'nriag-2027', 'يتبع الإعلان الرسمي وقد يتحرك يومًا.'),
          ('2027-05-18', 'عيد الأضحى — اليوم الرابع', 'Eid al-Adha (day 4)', 2027, 'lunar', true, 'nriag-2027', 'يتبع الإعلان الرسمي وقد يتحرك يومًا.'),
          ('2027-06-06', 'رأس السنة الهجرية (1 محرم 1449)', 'Islamic New Year (1 Muharram 1449)', 2027, 'lunar', true, 'umm-al-qura-1449', 'لم يصدر بعد عن المعهد القومي للبحوث الفلكية؛ التاريخ من تقويم أم القرى ويُصحح عند صدور الإعلان.'),
          ('2027-08-14', 'المولد النبوي (12 ربيع الأول 1449)', 'Prophet Muhammad''s Birthday (12 Rabi al-Awwal 1449)', 2027, 'lunar', true, 'umm-al-qura-1449', 'لم يصدر بعد عن المعهد القومي للبحوث الفلكية؛ التاريخ من تقويم أم القرى ويُصحح عند صدور الإعلان.')
      ON CONFLICT (holiday_date) DO UPDATE SET
        name_ar = EXCLUDED.name_ar,
        name_en = EXCLUDED.name_en,
        year = EXCLUDED.year,
        kind = EXCLUDED.kind,
        provisional = EXCLUDED.provisional,
        source = EXCLUDED.source,
        note = EXCLUDED.note,
        is_stale = false;
    `);
    await client.query(`
      UPDATE hr_public_holidays
      SET is_stale = true
      WHERE source IN ('nriag-2027', 'umm-al-qura-1449')
        AND holiday_date <> ALL (ARRAY['2027-01-07', '2027-01-25', '2027-04-25', '2027-05-01', '2027-05-03', '2027-06-30', '2027-07-23', '2027-10-06', '2027-03-09', '2027-03-10', '2027-03-11', '2027-05-15', '2027-05-16', '2027-05-17', '2027-05-18', '2027-06-06', '2027-08-14']);
    `);

    // ── Procurement responsibility migration (idempotent, re-runnable) ───────
    // Periods + attribution + RESTRICT FKs + delivery idempotency. Every step
    // is guarded by a catalog check and compares the ACTUAL definition (not
    // just the name), so a partially-applied run resumes and a constraint that
    // exists with the wrong definition is corrected. No operational data is
    // ever deleted — only specific old indexes/constraints are replaced.
    await client.query(
      `ALTER TABLE customer_rfq_items ADD COLUMN IF NOT EXISTS is_cancelled BOOLEAN NOT NULL DEFAULT false`,
    );
    // Per-line note (ملاحظة البند): carried onto the supplier RFQ line when an
    // RFQ is created from this customer RFQ, so it survives to the printed PDF.
    await client.query(`ALTER TABLE customer_rfq_items ADD COLUMN IF NOT EXISTS notes TEXT`);
    await client.query(
      `ALTER TABLE customer_rfq_items ADD COLUMN IF NOT EXISTS attribution_first_po_at TIMESTAMPTZ`,
    );
    await client.query(
      `ALTER TABLE customer_rfq_items ADD COLUMN IF NOT EXISTS attribution_employee_id INTEGER`,
    );
    await client.query(
      `ALTER TABLE customer_rfq_items ADD COLUMN IF NOT EXISTS attribution_employee_name TEXT`,
    );
    await client.query(
      `ALTER TABLE customer_rfq_items ADD COLUMN IF NOT EXISTS attribution_event TEXT`,
    );
    await client.query(
      `ALTER TABLE customer_rfq_item_assignments ADD COLUMN IF NOT EXISTS valid_from TIMESTAMPTZ`,
    );
    await client.query(
      `ALTER TABLE customer_rfq_item_assignments ADD COLUMN IF NOT EXISTS valid_to TIMESTAMPTZ`,
    );
    // Review gate (see schema). Each statement is separate and idempotent.
    await client.query(
      `ALTER TABLE customer_rfq_item_assignments ADD COLUMN IF NOT EXISTS review_status TEXT NOT NULL DEFAULT 'pending'`,
    );
    await client.query(
      `ALTER TABLE customer_rfq_item_assignments ADD COLUMN IF NOT EXISTS reviewed_by INTEGER`,
    );
    await client.query(
      `ALTER TABLE customer_rfq_item_assignments ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ`,
    );
    // Backfill only untouched rows — a re-run never rewrites migrated dates.
    await client.query(
      `UPDATE customer_rfq_item_assignments SET valid_from = COALESCE(assigned_at, clock_timestamp()) WHERE valid_from IS NULL`,
    );
    await client.query(
      `ALTER TABLE customer_rfq_item_assignments ALTER COLUMN valid_from SET DEFAULT clock_timestamp()`,
    );
    await client.query(
      `ALTER TABLE customer_rfq_item_assignments ALTER COLUMN valid_from SET NOT NULL`,
    );
    // Replace the absolute unique index with a partial one (open period only).
    await client.query(`DROP INDEX IF EXISTS customer_rfq_item_assignments_item_uq`);
    await client.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS customer_rfq_item_assignments_open_uq
         ON customer_rfq_item_assignments (customer_rfq_item_id) WHERE valid_to IS NULL`,
    );
    // btree_gist is needed for `=` inside gist. Best-effort: if unavailable, the
    // application-level row lock is the fallback and the constraint is skipped.
    let hasBtreeGist = false;
    try {
      const avail = await client.query(
        `SELECT 1 FROM pg_available_extensions WHERE name = 'btree_gist'`,
      );
      if (avail.rows.length > 0) {
        await client.query(`CREATE EXTENSION IF NOT EXISTS btree_gist`);
        hasBtreeGist = true;
      }
    } catch (err) {
      logger.warn({ err }, "initDb: btree_gist unavailable — overlap guard is app-level only");
    }
    if (hasBtreeGist) {
      const expectedExclude =
        "EXCLUDE USING gist (customer_rfq_item_id WITH =, tstzrange(valid_from, COALESCE(valid_to, 'infinity'::timestamp with time zone), '[)'::text) WITH &&)";
      const excl = await client.query(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
          WHERE conname = 'customer_rfq_item_assignments_no_overlap'
            AND conrelid = 'customer_rfq_item_assignments'::regclass`,
      );
      if (excl.rows.length === 0) {
        await client.query(
          `ALTER TABLE customer_rfq_item_assignments ADD CONSTRAINT customer_rfq_item_assignments_no_overlap
             EXCLUDE USING gist (customer_rfq_item_id WITH =,
               tstzrange(valid_from, COALESCE(valid_to,'infinity'),'[)') WITH &&)`,
        );
      } else if (excl.rows[0].def !== expectedExclude) {
        await client.query(
          `ALTER TABLE customer_rfq_item_assignments DROP CONSTRAINT customer_rfq_item_assignments_no_overlap`,
        );
        await client.query(
          `ALTER TABLE customer_rfq_item_assignments ADD CONSTRAINT customer_rfq_item_assignments_no_overlap
             EXCLUDE USING gist (customer_rfq_item_id WITH =,
               tstzrange(valid_from, COALESCE(valid_to,'infinity'),'[)') WITH &&)`,
        );
      }
    }
    // FK employee_id → RESTRICT (compare referenced table + delete action).
    const empFk = await client.query(
      `SELECT c.confrelid::regclass::text AS ref, c.confdeltype AS del
         FROM pg_constraint c
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
        WHERE c.conrelid = 'customer_rfq_item_assignments'::regclass
          AND c.contype = 'f' AND a.attname = 'employee_id'`,
    );
    const empFkOk = empFk.rows.some(
      (r: { ref: string; del: string }) => r.ref === "employees" && r.del === "r",
    );
    if (!empFkOk) {
      await client.query(
        `ALTER TABLE customer_rfq_item_assignments DROP CONSTRAINT IF EXISTS customer_rfq_item_assignments_employee_id_fkey`,
      );
      await client.query(
        `ALTER TABLE customer_rfq_item_assignments ADD CONSTRAINT customer_rfq_item_assignments_employee_id_fkey
           FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE RESTRICT`,
      );
    }
    // FK customer_rfq_item_id → RESTRICT (was CASCADE: deletion would erase history).
    const itemFk = await client.query(
      `SELECT c.confrelid::regclass::text AS ref, c.confdeltype AS del
         FROM pg_constraint c
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
        WHERE c.conrelid = 'customer_rfq_item_assignments'::regclass
          AND c.contype = 'f' AND a.attname = 'customer_rfq_item_id'`,
    );
    const itemFkOk = itemFk.rows.some(
      (r: { ref: string; del: string }) => r.ref === "customer_rfq_items" && r.del === "r",
    );
    if (!itemFkOk) {
      await client.query(
        `ALTER TABLE customer_rfq_item_assignments DROP CONSTRAINT IF EXISTS customer_rfq_item_assignments_customer_rfq_item_id_fkey`,
      );
      await client.query(
        `ALTER TABLE customer_rfq_item_assignments ADD CONSTRAINT customer_rfq_item_assignments_customer_rfq_item_id_fkey
           FOREIGN KEY (customer_rfq_item_id) REFERENCES customer_rfq_items(id) ON DELETE RESTRICT`,
      );
    }
    // FK customer_po_items.customer_rfq_item_id → RESTRICT (was SET NULL).
    const poItemFk = await client.query(
      `SELECT c.confrelid::regclass::text AS ref, c.confdeltype AS del
         FROM pg_constraint c
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
        WHERE c.conrelid = 'customer_po_items'::regclass
          AND c.contype = 'f' AND a.attname = 'customer_rfq_item_id'`,
    );
    const poItemFkOk = poItemFk.rows.some(
      (r: { ref: string; del: string }) => r.ref === "customer_rfq_items" && r.del === "r",
    );
    if (!poItemFkOk) {
      await client.query(
        `ALTER TABLE customer_po_items DROP CONSTRAINT IF EXISTS customer_po_items_customer_rfq_item_id_fkey`,
      );
      await client.query(
        `ALTER TABLE customer_po_items ADD CONSTRAINT customer_po_items_customer_rfq_item_id_fkey
           FOREIGN KEY (customer_rfq_item_id) REFERENCES customer_rfq_items(id) ON DELETE RESTRICT`,
      );
    }
    // Delivery idempotency columns + indexes.
    await client.query(
      `ALTER TABLE customer_po_item_deliveries ADD COLUMN IF NOT EXISTS idempotency_key TEXT`,
    );
    await client.query(
      `ALTER TABLE customer_po_item_deliveries ADD COLUMN IF NOT EXISTS operation_key TEXT`,
    );
    await client.query(
      `ALTER TABLE customer_po_item_deliveries ADD COLUMN IF NOT EXISTS payload_hash TEXT`,
    );
    await client.query(
      `ALTER TABLE customer_po_item_deliveries ADD COLUMN IF NOT EXISTS wa_message_id TEXT`,
    );
    await client.query(
      `ALTER TABLE customer_po_item_deliveries ADD COLUMN IF NOT EXISTS voided BOOLEAN NOT NULL DEFAULT false`,
    );
    await client.query(
      `ALTER TABLE customer_po_item_deliveries ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ`,
    );
    await client.query(
      `ALTER TABLE customer_po_item_deliveries ADD COLUMN IF NOT EXISTS voided_by INTEGER`,
    );
    await client.query(
      `ALTER TABLE customer_po_item_deliveries ADD COLUMN IF NOT EXISTS voided_by_name TEXT`,
    );
    await client.query(
      `ALTER TABLE customer_po_item_deliveries ADD COLUMN IF NOT EXISTS void_reason TEXT`,
    );
    await client.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS customer_po_item_deliveries_operation_uq
         ON customer_po_item_deliveries (operation_key, customer_po_item_id)`,
    );
    await client.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS customer_po_item_deliveries_idem_uq
         ON customer_po_item_deliveries (customer_po_item_id, idempotency_key)
         WHERE idempotency_key IS NOT NULL`,
    );
    await client.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS customer_po_item_deliveries_wa_uq
         ON customer_po_item_deliveries (wa_message_id) WHERE wa_message_id IS NOT NULL`,
    );
    logger.info("initDb: responsibility migration applied");
    // ══════════════════════════════════════════════════════════════════════
    // HR — الموظفون والحضور بالبصمة (ZKTeco ADMS)
    // ══════════════════════════════════════════════════════════════════════
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_employees (
        id SERIAL PRIMARY KEY,
        employee_no TEXT NOT NULL UNIQUE,
        full_name TEXT NOT NULL,
        job_title TEXT,
        department TEXT,
        hire_date DATE,
        status TEXT NOT NULL DEFAULT 'active',
        biometric_pin TEXT UNIQUE,
        phone TEXT,
        notes TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_attendance_devices (
        sn TEXT PRIMARY KEY,
        name TEXT,
        location TEXT,
        is_active BOOLEAN NOT NULL DEFAULT false,
        last_seen_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_attendance_punches (
        id SERIAL PRIMARY KEY,
        device_sn TEXT NOT NULL,
        pin TEXT NOT NULL,
        punched_at TIMESTAMP NOT NULL,
        status TEXT,
        verify TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (device_sn, pin, punched_at)
      )
    `);
    logger.info("initDb: HR attendance tables ensured");
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_employee_profiles (
        employee_id INTEGER PRIMARY KEY,
        national_id_enc TEXT,
        national_id_last4 TEXT,
        date_of_birth DATE,
        gender TEXT,
        address TEXT,
        emergency_contact_name TEXT,
        emergency_contact_phone TEXT,
        social_insurance_no TEXT,
        health_insurance_no TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_contracts (
        id SERIAL PRIMARY KEY,
        employee_id INTEGER NOT NULL,
        contract_type TEXT NOT NULL,
        start_date DATE NOT NULL,
        end_date DATE,
        probation_end_date DATE,
        basic_salary NUMERIC(12,2) NOT NULL,
        allowances NUMERIC(12,2) NOT NULL DEFAULT 0,
        is_current BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(
      `CREATE INDEX IF NOT EXISTS hr_contracts_emp_idx ON hr_contracts (employee_id)`,
    );
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_bank_accounts (
        id SERIAL PRIMARY KEY,
        employee_id INTEGER NOT NULL,
        bank_name TEXT NOT NULL,
        account_holder TEXT NOT NULL,
        account_no_enc TEXT NOT NULL,
        account_last4 TEXT NOT NULL,
        iban_enc TEXT,
        iban_last4 TEXT,
        is_primary BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(
      `CREATE INDEX IF NOT EXISTS hr_bank_emp_idx ON hr_bank_accounts (employee_id)`,
    );
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_employee_photos (
        employee_id INTEGER PRIMARY KEY,
        mime_type TEXT NOT NULL,
        data_b64 TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_settings (
        key TEXT PRIMARY KEY,
        value JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_payroll_runs (
        id SERIAL PRIMARY KEY,
        period TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'draft',
        settings_snapshot JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        approved_at TIMESTAMPTZ
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_payslips (
        id SERIAL PRIMARY KEY,
        run_id INTEGER NOT NULL,
        employee_id INTEGER NOT NULL,
        basic_salary NUMERIC(12,2) NOT NULL,
        allowances NUMERIC(12,2) NOT NULL,
        bonuses NUMERIC(12,2) NOT NULL,
        incentives NUMERIC(12,2) NOT NULL,
        deductions NUMERIC(12,2) NOT NULL,
        absence_days INTEGER NOT NULL,
        absence_amount NUMERIC(12,2) NOT NULL,
        unpaid_leave_days INTEGER NOT NULL DEFAULT 0,
        unpaid_leave_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
        fines_applied NUMERIC(12,2) NOT NULL,
        fines_deferred NUMERIC(12,2) NOT NULL,
        social_employee NUMERIC(12,2) NOT NULL,
        health_employee NUMERIC(12,2) NOT NULL,
        income_tax NUMERIC(12,2) NOT NULL,
        gross NUMERIC(12,2) NOT NULL,
        net NUMERIC(12,2) NOT NULL
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS hr_payslips_run_idx ON hr_payslips (run_id)`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_settlements (
        id SERIAL PRIMARY KEY,
        employee_id INTEGER NOT NULL,
        exit_date DATE NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'draft',
        total NUMERIC(12,2) NOT NULL,
        details JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        approved_at TIMESTAMPTZ
      )
    `);
    await client.query(
      `CREATE INDEX IF NOT EXISTS hr_settlements_emp_idx ON hr_settlements (employee_id)`,
    );
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_disciplinary_cases (
        id SERIAL PRIMARY KEY,
        employee_id INTEGER NOT NULL,
        title TEXT NOT NULL,
        description TEXT,
        incident_date DATE NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        penalty_type TEXT,
        penalty_amount NUMERIC(12,2),
        decision TEXT,
        created_by INTEGER,
        decided_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(
      `CREATE INDEX IF NOT EXISTS hr_cases_emp_idx ON hr_disciplinary_cases (employee_id)`,
    );
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_case_notes (
        id SERIAL PRIMARY KEY,
        case_id INTEGER NOT NULL,
        kind TEXT NOT NULL DEFAULT 'note',
        body TEXT NOT NULL,
        by_employee INTEGER,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(
      `CREATE INDEX IF NOT EXISTS hr_case_notes_case_idx ON hr_case_notes (case_id)`,
    );
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_pay_adjustments (
        id SERIAL PRIMARY KEY,
        employee_id INTEGER NOT NULL,
        kind TEXT NOT NULL,
        amount NUMERIC(12,2) NOT NULL,
        period TEXT NOT NULL,
        reason TEXT,
        case_id INTEGER,
        created_by INTEGER,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(
      `CREATE INDEX IF NOT EXISTS hr_adj_emp_period_idx ON hr_pay_adjustments (employee_id, period)`,
    );
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_leave_types (
        id SERIAL PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        name_ar TEXT NOT NULL,
        name_en TEXT NOT NULL,
        annual_days INTEGER NOT NULL DEFAULT 0,
        paid BOOLEAN NOT NULL DEFAULT true,
        requires_certificate BOOLEAN NOT NULL DEFAULT false,
        is_active BOOLEAN NOT NULL DEFAULT true
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_leave_requests (
        id SERIAL PRIMARY KEY,
        employee_id INTEGER NOT NULL,
        leave_type_id INTEGER NOT NULL,
        start_date DATE NOT NULL,
        end_date DATE NOT NULL,
        days NUMERIC(6,1) NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        reason TEXT,
        certificate_note TEXT,
        decided_by INTEGER,
        decided_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(
      `CREATE INDEX IF NOT EXISTS hr_leave_requests_emp_idx ON hr_leave_requests (employee_id, start_date)`,
    );
    // Missions (مأموريات) — an approved mission excuses a day or a time window
    // from the absence calculation. Own statement: a sibling failure must not
    // roll this CREATE back.
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_missions (
        id SERIAL PRIMARY KEY,
        employee_id INTEGER NOT NULL,
        mission_date DATE NOT NULL,
        mission_type TEXT NOT NULL DEFAULT 'full_day',
        start_time TEXT,
        end_time TEXT,
        destination TEXT,
        reason TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        decided_by INTEGER,
        decided_at TIMESTAMPTZ,
        created_by INTEGER,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(
      `CREATE INDEX IF NOT EXISTS hr_missions_emp_date_idx ON hr_missions (employee_id, mission_date)`,
    );
    // Per-employee attendance exceptions (استثناءات الحضور) — a specific
    // employee may start later than the shift or be exempt from punching.
    // Own statement: a sibling failure must not roll this CREATE back.
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_attendance_exceptions (
        id SERIAL PRIMARY KEY,
        employee_id INTEGER NOT NULL UNIQUE,
        start_time TEXT,
        late_grace_minutes INTEGER,
        exempt_from_punch BOOLEAN NOT NULL DEFAULT false,
        note TEXT,
        is_active BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // Seed default leave types once (ON CONFLICT keeps any values the HR team edited).
    await client.query(`
      INSERT INTO hr_leave_types (code, name_ar, name_en, annual_days, paid, requires_certificate) VALUES
        ('annual',  'إجازة سنوية',  'Annual leave',  21, true,  false),
        ('casual',  'إجازة عارضة',  'Casual leave',   6, true,  false),
        ('sick',    'إجازة مرضية',  'Sick leave',     0, true,  true),
        ('unpaid',  'إجازة بدون أجر', 'Unpaid leave', 0, false, false)
      ON CONFLICT (code) DO NOTHING
    `);

    // Incentive on the contract and day-based bonuses (added after the first release).
    await client.query(
      `ALTER TABLE hr_contracts ADD COLUMN IF NOT EXISTS incentive NUMERIC(12,2) NOT NULL DEFAULT 0`,
    );
    await client.query(`ALTER TABLE hr_pay_adjustments ADD COLUMN IF NOT EXISTS days NUMERIC(6,2)`);
    await client.query(`ALTER TABLE hr_employees ADD COLUMN IF NOT EXISTS full_name_en TEXT`);
    await client.query(
      `ALTER TABLE hr_employees ADD COLUMN IF NOT EXISTS procurement_employee_id INTEGER`,
    );
    await client.query(
      `ALTER TABLE hr_employees ADD COLUMN IF NOT EXISTS keep_fixed_incentive BOOLEAN NOT NULL DEFAULT FALSE`,
    );
    await client.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS hr_employees_procurement_uq ON hr_employees (procurement_employee_id) WHERE procurement_employee_id IS NOT NULL`,
    );
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_production_credits (
        id SERIAL PRIMARY KEY,
        employee_id INTEGER NOT NULL,
        basis_period TEXT NOT NULL,
        run_period TEXT NOT NULL,
        assigned_count INTEGER NOT NULL,
        delivered_count INTEGER NOT NULL,
        base_amount NUMERIC(12,2) NOT NULL,
        credited_amount NUMERIC(12,2) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS hr_production_credits_emp_basis_idx ON hr_production_credits (employee_id, basis_period);
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_employee_document_fields (
        employee_id INTEGER PRIMARY KEY,
        fields JSONB NOT NULL DEFAULT '{}'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    // Payslip WhatsApp delivery tracking (added after the first release).
    await client.query(
      `ALTER TABLE hr_payslips ADD COLUMN IF NOT EXISTS delivery_status TEXT NOT NULL DEFAULT 'pending'`,
    );
    await client.query(`ALTER TABLE hr_payslips ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE hr_payslips ADD COLUMN IF NOT EXISTS delivery_error TEXT`);
    // Unpaid leave on a payslip, added after the first release. The CREATE above
    // now carries both columns, but a table that already existed never gained
    // them from it, and the payroll queries select them: such a database answered
    // 500 on GET /api/hr/payroll/runs and /api/hr/reports/payroll with
    // «column "unpaid_leave_days" does not exist». Each ALTER is its own
    // statement so one cannot roll the other back.
    await client.query(
      `ALTER TABLE hr_payslips ADD COLUMN IF NOT EXISTS unpaid_leave_days INTEGER NOT NULL DEFAULT 0`,
    );
    await client.query(
      `ALTER TABLE hr_payslips ADD COLUMN IF NOT EXISTS unpaid_leave_amount NUMERIC(12,2) NOT NULL DEFAULT 0`,
    );
    // ── Backup log + settings (each its own statement: statements in one
    // client.query share an implicit transaction, so a sibling failure would
    // roll this CREATE back silently). ──
    await client.query(`
      CREATE TABLE IF NOT EXISTS db_backup_runs (
        id SERIAL PRIMARY KEY,
        started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        finished_at TIMESTAMPTZ,
        status TEXT NOT NULL DEFAULT 'RUNNING',
        size_bytes BIGINT,
        file_name TEXT,
        drive_file_id TEXT,
        error TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        trigger TEXT NOT NULL DEFAULT 'schedule',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(
      `CREATE INDEX IF NOT EXISTS db_backup_runs_started_idx ON db_backup_runs (started_at DESC)`,
    );
    await client.query(`
      CREATE TABLE IF NOT EXISTS db_backup_settings (
        key TEXT PRIMARY KEY,
        recipients JSONB DEFAULT '[]'::jsonb,
        retention_days INTEGER NOT NULL DEFAULT 30,
        hour_utc INTEGER NOT NULL DEFAULT 3,
        alerts_enabled BOOLEAN NOT NULL DEFAULT true,
        last_alert_at TIMESTAMPTZ,
        last_alert_fingerprint TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(
      `INSERT INTO db_backup_settings (key) VALUES ('default') ON CONFLICT (key) DO NOTHING`,
    );

    // ── RFQ → Odoo bridge sync state (each its own statement: statements in one
    // client.query share an implicit transaction, so a sibling failure would
    // roll this CREATE back silently). The UNIQUE event_key is what makes the
    // bridge idempotent — see lib/db/src/schema/accounts_bridge.ts. ──
    await client.query(`
      CREATE TABLE IF NOT EXISTS accounts_bridge_sync (
        id SERIAL PRIMARY KEY,
        event_key TEXT NOT NULL,
        event_type TEXT NOT NULL,
        source_table TEXT,
        source_id INTEGER,
        odoo_model TEXT,
        odoo_id INTEGER,
        odoo_ref TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        payload JSONB,
        synced_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS accounts_bridge_sync_event_key_idx
         ON accounts_bridge_sync (event_key)`,
    );
    await client.query(
      `CREATE INDEX IF NOT EXISTS accounts_bridge_sync_status_idx ON accounts_bridge_sync (status)`,
    );
    await client.query(
      `CREATE INDEX IF NOT EXISTS accounts_bridge_sync_type_idx ON accounts_bridge_sync (event_type)`,
    );

    // Document chain: supplier RFQ → customer RFQ header, PO line → offer line.
    await client.query(
      `ALTER TABLE rfq ADD COLUMN IF NOT EXISTS customer_rfq_id INTEGER REFERENCES customer_rfqs(id) ON DELETE SET NULL`,
    );
    await client.query(
      `ALTER TABLE purchase_order_items ADD COLUMN IF NOT EXISTS offer_item_id INTEGER REFERENCES offer_items(id) ON DELETE SET NULL`,
    );
    await client.query(
      `UPDATE rfq r SET customer_rfq_id = c.id
         FROM (SELECT DISTINCT ON (customer_rfq_no) id, customer_rfq_no FROM customer_rfqs ORDER BY customer_rfq_no, id) c
        WHERE r.customer_rfq_id IS NULL AND r.customer_rfq_no = c.customer_rfq_no`,
    );
    await client.query(
      `CREATE INDEX IF NOT EXISTS rfq_customer_rfq_id_idx ON rfq (customer_rfq_id)`,
    );
    await client.query(
      `CREATE INDEX IF NOT EXISTS po_items_offer_item_id_idx ON purchase_order_items (offer_item_id)`,
    );

    // ── Finance: supplier payment requests (الماليات) ──────────────────────
    // Each CREATE / ALTER / INDEX is its OWN statement: statements inside one
    // client.query share an implicit transaction, so a sibling failure would
    // silently roll the whole block back and leave the tables missing.
    await client.query(
      `CREATE TABLE IF NOT EXISTS finance_payment_requests (
         id SERIAL PRIMARY KEY,
         po_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
         supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
         po_no TEXT,
         internal_po_no TEXT,
         supplier_name TEXT NOT NULL,
         due_amount NUMERIC(15,4) NOT NULL DEFAULT 0,
         paid_amount NUMERIC(15,4) NOT NULL DEFAULT 0,
         status TEXT NOT NULL DEFAULT 'unpaid',
         bank_name TEXT,
         bank_account_holder TEXT,
         bank_account_number TEXT,
         iban TEXT,
         swift_code TEXT,
         bank_branch TEXT,
         notes TEXT,
         selected_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
         selected_by_name TEXT,
         selected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
         paid_at TIMESTAMPTZ,
         created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
         updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
       )`,
    );
    await client.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS finance_payment_requests_po_supplier_uq
         ON finance_payment_requests (po_id, supplier_id)`,
    );
    await client.query(
      `CREATE INDEX IF NOT EXISTS finance_payment_requests_status_idx
         ON finance_payment_requests (status)`,
    );
    await client.query(
      `CREATE TABLE IF NOT EXISTS finance_payments (
         id SERIAL PRIMARY KEY,
         request_id INTEGER NOT NULL REFERENCES finance_payment_requests(id) ON DELETE CASCADE,
         payment_no TEXT,
         amount NUMERIC(15,4) NOT NULL,
         payment_date TEXT NOT NULL,
         method TEXT NOT NULL,
         reference TEXT,
         notes TEXT,
         employee_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
         employee_name TEXT,
         created_at TIMESTAMPTZ NOT NULL DEFAULT now()
       )`,
    );
    // The table already exists on any deployed database, where CREATE TABLE IF
    // NOT EXISTS is a NO-OP — so the column is added by its own ALTER. The
    // unique index below references it and MUST come after this statement.
    await client.query(`ALTER TABLE finance_payments ADD COLUMN IF NOT EXISTS payment_no TEXT`);
    await client.query(
      `CREATE INDEX IF NOT EXISTS finance_payments_request_idx
         ON finance_payments (request_id)`,
    );
    await client.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS finance_payments_no_uq
         ON finance_payments (payment_no)`,
    );
    await client.query(
      `CREATE TABLE IF NOT EXISTS finance_supplier_statements (
         id SERIAL PRIMARY KEY,
         statement_no TEXT NOT NULL,
         supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
         supplier_name TEXT NOT NULL,
         total_due NUMERIC(15,4) NOT NULL DEFAULT 0,
         total_paid NUMERIC(15,4) NOT NULL DEFAULT 0,
         remaining NUMERIC(15,4) NOT NULL DEFAULT 0,
         po_count INTEGER NOT NULL DEFAULT 0,
         generated_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
         generated_by_name TEXT,
         created_at TIMESTAMPTZ NOT NULL DEFAULT now()
       )`,
    );
    await client.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS finance_supplier_statements_no_uq
         ON finance_supplier_statements (statement_no)`,
    );
    await client.query(
      `CREATE INDEX IF NOT EXISTS finance_supplier_statements_supplier_idx
         ON finance_supplier_statements (supplier_id)`,
    );
    // أمر دفع إجمالي: ONE document settling SEVERAL orders. Each statement is
    // its own client.query — statements in one call share an implicit
    // transaction, so a sibling failure would roll the CREATE back silently.
    await client.query(
      `CREATE TABLE IF NOT EXISTS finance_bulk_payments (
         id SERIAL PRIMARY KEY,
         payment_no TEXT NOT NULL,
         supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
         supplier_name TEXT NOT NULL,
         amount NUMERIC(15,4) NOT NULL,
         payment_date TEXT NOT NULL,
         method TEXT NOT NULL,
         reference TEXT,
         notes TEXT,
         order_count INTEGER NOT NULL DEFAULT 0,
         employee_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
         employee_name TEXT,
         created_at TIMESTAMPTZ NOT NULL DEFAULT now()
       )`,
    );
    await client.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS finance_bulk_payments_no_uq
         ON finance_bulk_payments (payment_no)`,
    );
    await client.query(
      `CREATE INDEX IF NOT EXISTS finance_bulk_payments_supplier_idx
         ON finance_bulk_payments (supplier_id)`,
    );
    await client.query(
      `CREATE TABLE IF NOT EXISTS finance_payment_allocations (
         id SERIAL PRIMARY KEY,
         bulk_payment_id INTEGER NOT NULL REFERENCES finance_bulk_payments(id) ON DELETE CASCADE,
         request_id INTEGER NOT NULL REFERENCES finance_payment_requests(id) ON DELETE CASCADE,
         payment_id INTEGER REFERENCES finance_payments(id) ON DELETE CASCADE,
         amount NUMERIC(15,4) NOT NULL,
         created_at TIMESTAMPTZ NOT NULL DEFAULT now()
       )`,
    );
    await client.query(
      `CREATE INDEX IF NOT EXISTS finance_payment_allocations_bulk_idx
         ON finance_payment_allocations (bulk_payment_id)`,
    );
    await client.query(
      `CREATE INDEX IF NOT EXISTS finance_payment_allocations_request_idx
         ON finance_payment_allocations (request_id)`,
    );

    logger.info("initDb: seed complete");

    // ── Field operations (تطبيق العمليات الميدانية) ──────────────────────────
    // Everything below is additive and idempotent: new columns on existing
    // tables (mobile access on HR employees, HR linkage + actual executor on
    // assignments and receipts) plus new tables. No existing column, table or
    // relationship is renamed or dropped, so the portal and the WhatsApp rep
    // bot keep working unchanged.
    await client.query(`
      ALTER TABLE hr_employees ADD COLUMN IF NOT EXISTS mobile_access_enabled BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE hr_employees ADD COLUMN IF NOT EXISTS mobile_password_hash TEXT;
      ALTER TABLE hr_employees ADD COLUMN IF NOT EXISTS mobile_last_login_at TIMESTAMPTZ;
      ALTER TABLE hr_employees ADD COLUMN IF NOT EXISTS fcm_token TEXT;
    `);
    await client.query(`
      ALTER TABLE work_order_assignments ADD COLUMN IF NOT EXISTS hr_employee_id INTEGER;
      ALTER TABLE work_order_assignments ADD COLUMN IF NOT EXISTS performed_by_hr_employee_id INTEGER;
    `);
    await client.query(`
      ALTER TABLE po_item_receipts ADD COLUMN IF NOT EXISTS received_by_hr_employee_id INTEGER;
      ALTER TABLE po_item_receipts ADD COLUMN IF NOT EXISTS gps_lat NUMERIC(9,6);
      ALTER TABLE po_item_receipts ADD COLUMN IF NOT EXISTS gps_lng NUMERIC(9,6);
      ALTER TABLE po_item_receipts ADD COLUMN IF NOT EXISTS operation_key TEXT;
      ALTER TABLE po_item_receipts ADD COLUMN IF NOT EXISTS payload_hash TEXT;
      ALTER TABLE po_item_receipts ADD COLUMN IF NOT EXISTS client_uuid TEXT;
    `);
    await client.query(`
      ALTER TABLE customer_po_item_deliveries ADD COLUMN IF NOT EXISTS delivered_by_hr_employee_id INTEGER;
      ALTER TABLE customer_po_item_deliveries ADD COLUMN IF NOT EXISTS recipient_name TEXT;
      ALTER TABLE customer_po_item_deliveries ADD COLUMN IF NOT EXISTS gps_lat NUMERIC(9,6);
      ALTER TABLE customer_po_item_deliveries ADD COLUMN IF NOT EXISTS gps_lng NUMERIC(9,6);
    `);
    await client.query(`
      ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS representative_hr_employee_id INTEGER;
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS hr_field_assignments (
        id SERIAL PRIMARY KEY,
        employee_id INTEGER NOT NULL REFERENCES hr_employees(id) ON DELETE CASCADE,
        assignment_type TEXT NOT NULL DEFAULT 'FIELD_REPRESENTATIVE',
        status TEXT NOT NULL DEFAULT 'active',
        assigned_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
        assigned_by_name TEXT,
        assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        revoked_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
        revoked_by_name TEXT,
        revoked_at TIMESTAMPTZ,
        revoke_reason TEXT,
        notes TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    // One ACTIVE assignment per employee — enforced by the database so no write
    // path (API, script, or future import) can create a second active row.
    await client.query(`
      CREATE INDEX IF NOT EXISTS hr_field_assignments_employee_idx
        ON hr_field_assignments (employee_id);
      CREATE UNIQUE INDEX IF NOT EXISTS hr_field_assignments_one_active_uq
        ON hr_field_assignments (employee_id) WHERE status = 'active';
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS work_order_delegations (
        id SERIAL PRIMARY KEY,
        assignment_id INTEGER NOT NULL REFERENCES work_order_assignments(id) ON DELETE CASCADE,
        from_hr_employee_id INTEGER REFERENCES hr_employees(id) ON DELETE SET NULL,
        to_hr_employee_id INTEGER NOT NULL REFERENCES hr_employees(id) ON DELETE CASCADE,
        scope TEXT NOT NULL DEFAULT 'both',
        issued_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
        issued_by_name TEXT,
        reason TEXT,
        starts_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        ends_at TIMESTAMPTZ,
        status TEXT NOT NULL DEFAULT 'active',
        revoked_by INTEGER REFERENCES employees(id) ON DELETE SET NULL,
        revoked_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS work_order_delegations_assignment_idx
        ON work_order_delegations (assignment_id);
      CREATE INDEX IF NOT EXISTS work_order_delegations_to_employee_idx
        ON work_order_delegations (to_hr_employee_id);
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS mobile_notifications (
        id SERIAL PRIMARY KEY,
        hr_employee_id INTEGER NOT NULL REFERENCES hr_employees(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT,
        entity_type TEXT,
        entity_id INTEGER,
        read_at TIMESTAMPTZ,
        fcm_message_id TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS mobile_notifications_employee_idx
        ON mobile_notifications (hr_employee_id, created_at);
      CREATE INDEX IF NOT EXISTS mobile_notifications_unread_idx
        ON mobile_notifications (hr_employee_id) WHERE read_at IS NULL;
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS mobile_attachments (
        id SERIAL PRIMARY KEY,
        operation_type TEXT NOT NULL,
        operation_id INTEGER NOT NULL,
        kind TEXT NOT NULL DEFAULT 'photo',
        original_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        content TEXT NOT NULL,
        uploaded_by_hr_employee_id INTEGER REFERENCES hr_employees(id) ON DELETE SET NULL,
        client_id TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS mobile_attachments_operation_idx
        ON mobile_attachments (operation_type, operation_id);
      CREATE UNIQUE INDEX IF NOT EXISTS mobile_attachments_client_uq
        ON mobile_attachments (client_id) WHERE client_id IS NOT NULL;
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS mobile_sync_operations (
        id SERIAL PRIMARY KEY,
        hr_employee_id INTEGER NOT NULL REFERENCES hr_employees(id) ON DELETE CASCADE,
        client_uuid TEXT NOT NULL,
        operation_type TEXT NOT NULL,
        payload_hash TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        result_id INTEGER,
        error TEXT,
        request_payload JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    // A retried offline submission (same employee + same client UUID) is a
    // no-op, never a second operation.
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS mobile_sync_operations_employee_uuid_uq
        ON mobile_sync_operations (hr_employee_id, client_uuid);
      CREATE INDEX IF NOT EXISTS mobile_sync_operations_status_idx
        ON mobile_sync_operations (hr_employee_id, status);
    `);
    // Idempotency for receipts. The key is (client_uuid, po_item_id), NOT
    // client_uuid alone: one submission covers several lines and writes one row
    // per line, all sharing the same client_uuid. A uuid-only unique index
    // rejected the SECOND line of every multi-line receipt with a duplicate-key
    // 500 — which is exactly how a rep who received one line and rejected
    // another ended up unable to record either.
    await client.query(`
      DROP INDEX IF EXISTS po_item_receipts_client_uuid_uq;
      CREATE UNIQUE INDEX IF NOT EXISTS po_item_receipts_client_uuid_item_uq
        ON po_item_receipts (client_uuid, po_item_id) WHERE client_uuid IS NOT NULL;
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS mobile_sessions (
        id SERIAL PRIMARY KEY,
        hr_employee_id INTEGER NOT NULL REFERENCES hr_employees(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL,
        device_info TEXT,
        fcm_token TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at TIMESTAMPTZ NOT NULL,
        revoked_at TIMESTAMPTZ
      );
    `);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS mobile_sessions_token_uq
        ON mobile_sessions (token_hash);
      CREATE INDEX IF NOT EXISTS mobile_sessions_employee_idx
        ON mobile_sessions (hr_employee_id);
    `);

    logger.info("initDb: field operations schema ready");

    // ── WhatsApp supplier bot (interactive quoting) ──────────────────────
    // Its own statement, and each CREATE its own too: a failure in one leaves
    // the others applied. A `CREATE TABLE IF NOT EXISTS` is a NO-OP on a table
    // that already exists, so anything added later must be a separate
    // `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, never a column folded into
    // the CREATE.
    await client.query(`
      CREATE TABLE IF NOT EXISTS supplier_item_drafts (
        id SERIAL PRIMARY KEY,
        rfq_id INTEGER NOT NULL REFERENCES rfq(id) ON DELETE CASCADE,
        rfq_item_id INTEGER NOT NULL REFERENCES rfq_items(id) ON DELETE CASCADE,
        supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
        availability TEXT,
        unit_price NUMERIC(15,4),
        currency TEXT,
        delivery_days INTEGER,
        origin_country TEXT,
        brand TEXT,
        notes TEXT,
        attachment_media_id TEXT,
        attachment_name TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    // The triple is the idempotency key: a re-sent value updates the draft
    // rather than adding a row, and two concurrent Meta retries cannot
    // double-write a line.
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS supplier_item_drafts_uq
        ON supplier_item_drafts (rfq_id, rfq_item_id, supplier_id);
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS supplier_bot_sessions (
        id SERIAL PRIMARY KEY,
        phone TEXT NOT NULL,
        supplier_id INTEGER REFERENCES suppliers(id) ON DELETE CASCADE,
        rfq_id INTEGER REFERENCES rfq(id) ON DELETE CASCADE,
        rfq_item_id INTEGER REFERENCES rfq_items(id) ON DELETE CASCADE,
        step TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS supplier_bot_sessions_phone_uq
        ON supplier_bot_sessions (phone);
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS supplier_notes (
        id SERIAL PRIMARY KEY,
        supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
        po_item_id INTEGER REFERENCES purchase_order_items(id) ON DELETE SET NULL,
        reason TEXT NOT NULL,
        text TEXT,
        created_by_employee_id INTEGER,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS supplier_notes_supplier_idx ON supplier_notes (supplier_id);
    `);

    logger.info("initDb: WhatsApp supplier bot schema ready");
  } catch (err) {
    logger.error({ err }, "initDb: FAILED");
    throw err;
  } finally {
    client.release();
  }

  // ── Repair swapped day/month dates in customer_rfqs ─────────────────────
  // Measured live: 54 rows in `expiry_date` and 31 in `entry_date` hold
  // `2025-17-09` (month 17). A single such row makes EVERY `::date` query throw
  // — `date/time field value out of range` — so a report that touches these
  // columns fails instead of returning a figure. The write guard
  // (`normalizeIsoDate`) stops new ones; this repairs the existing rows,
  // because the guard alone leaves the 85 throwing.
  //
  // The swap is a REPAIR, not a guess: no year has a 17th month, and the
  // original day is a valid month, so the reading is unambiguous. Rows with no
  // valid reading are left alone rather than invented — a wrong date silently
  // mis-sorts every report, which is worse than a visible outlier.
  //
  // Its OWN statement: `client.query` statements share an implicit transaction,
  // so a failure in a sibling would roll this back silently.
  try {
    await client.query(`
      UPDATE customer_rfqs SET expiry_date =
        split_part(expiry_date,'-',1) || '-' ||
        lpad(split_part(expiry_date,'-',3), 2, '0') || '-' ||
        lpad(split_part(expiry_date,'-',2), 2, '0')
      WHERE expiry_date ~ '^[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}$'
        AND split_part(expiry_date,'-',2)::int > 12
        AND split_part(expiry_date,'-',2)::int <= 31
        AND split_part(expiry_date,'-',3)::int BETWEEN 1 AND 12
    `);
    await client.query(`
      UPDATE customer_rfqs SET entry_date =
        split_part(entry_date,'-',1) || '-' ||
        lpad(split_part(entry_date,'-',3), 2, '0') || '-' ||
        lpad(split_part(entry_date,'-',2), 2, '0')
      WHERE entry_date ~ '^[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}$'
        AND split_part(entry_date,'-',2)::int > 12
        AND split_part(entry_date,'-',2)::int <= 31
        AND split_part(entry_date,'-',3)::int BETWEEN 1 AND 12
    `);
  } catch (err) {
    // Log loudly: this repair is why a date report works at all, so a failure
    // must not look like "tables already exist".
    logger.error({ err }, "init-db: date repair FAILED — date queries will keep throwing");
  }

  // ── Supplier review centre ──────────────────────────────────────────────
  // The portal owns `supplier_applications`; we do NOT create it. These ALTERs
  // only run when it exists, and each is its OWN statement: `client.query` with
  // several statements shares one implicit transaction, so a sibling failure
  // would silently roll the whole block back.
  try {
    const exists = await client.query(
      `SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'supplier_applications'`,
    );
    if (exists.rowCount && exists.rowCount > 0) {
      const alters = [
        `ALTER TABLE supplier_applications ADD COLUMN IF NOT EXISTS assigned_employee_id INTEGER`,
        `ALTER TABLE supplier_applications ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ`,
        `ALTER TABLE supplier_applications ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ`,
        `ALTER TABLE supplier_applications ADD COLUMN IF NOT EXISTS first_reviewed_at TIMESTAMPTZ`,
        `ALTER TABLE supplier_applications ADD COLUMN IF NOT EXISTS decided_at TIMESTAMPTZ`,
        `ALTER TABLE supplier_applications ADD COLUMN IF NOT EXISTS decided_by INTEGER`,
        `ALTER TABLE supplier_applications ADD COLUMN IF NOT EXISTS due_at TIMESTAMPTZ`,
        `ALTER TABLE supplier_applications ADD COLUMN IF NOT EXISTS priority TEXT NOT NULL DEFAULT 'normal'`,
        `ALTER TABLE supplier_applications ADD COLUMN IF NOT EXISTS info_request JSONB`,
        `ALTER TABLE supplier_applications ADD COLUMN IF NOT EXISTS category_verification JSONB`,
        `ALTER TABLE supplier_applications ADD COLUMN IF NOT EXISTS ocr_results JSONB`,
      ];
      for (const stmt of alters) {
        try {
          await client.query(stmt);
        } catch (err) {
          logger.error({ err, stmt }, "init-db: supplier review migration FAILED");
        }
      }
      // The audit trail gains the structured context the console renders.
      try {
        await client.query(
          `ALTER TABLE supplier_application_events ADD COLUMN IF NOT EXISTS metadata JSONB`,
        );
      } catch (err) {
        logger.error({ err }, "init-db: audit metadata column FAILED");
      }
      // One row per uploaded file version, so a re-upload keeps its history.
      await client.query(`
        CREATE TABLE IF NOT EXISTS supplier_application_document_versions (
          id SERIAL PRIMARY KEY,
          document_id INTEGER NOT NULL,
          application_id INTEGER NOT NULL,
          slot TEXT,
          original_name TEXT,
          mime_type TEXT,
          size_bytes INTEGER,
          content TEXT,
          replaced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          replaced_by INTEGER
        )
      `);
      await client.query(
        `CREATE INDEX IF NOT EXISTS supplier_doc_versions_doc_idx
           ON supplier_application_document_versions (document_id)`,
      );
      // The reviewer's verdict per category/item — the «التحقق من النشاط» answer.
      await client.query(`
        CREATE TABLE IF NOT EXISTS supplier_application_category_verdicts (
          id SERIAL PRIMARY KEY,
          application_id INTEGER NOT NULL,
          kind TEXT NOT NULL,
          ref_id INTEGER,
          name TEXT NOT NULL,
          verdict TEXT NOT NULL,
          note TEXT,
          employee_id INTEGER,
          employee_name TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE (application_id, kind, name)
        )
      `);
    }
  } catch (err) {
    logger.error({ err }, "init-db: supplier review migration block FAILED");
  }

  // ── Item master + UNSPSC (السجل الموحّد للبنود) ───────────────────────────
  // Reference data (unspsc_code) is loaded from the official UNGM export; the
  // item code is `<unspsc>.<4-digit>` and is written ONLY on approval, so a new
  // match lands as a pending proposal first. Uniqueness is enforced here:
  // one full code per item, one row per normalised item.
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS unspsc_code (
        code TEXT PRIMARY KEY,
        segment_code TEXT,
        segment_title TEXT,
        family_code TEXT,
        family_title TEXT,
        class_code TEXT,
        class_title TEXT,
        title TEXT NOT NULL,
        definition TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS unspsc_code_title_idx ON unspsc_code (title);
      CREATE INDEX IF NOT EXISTS unspsc_code_segment_idx ON unspsc_code (segment_code);

      CREATE TABLE IF NOT EXISTS unspsc_code_seq (
        unspsc_code TEXT PRIMARY KEY,
        last_seq INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS item_master (
        id SERIAL PRIMARY KEY,
        code TEXT,
        unspsc_code TEXT,
        proposed_unspsc_code TEXT,
        normalized_description TEXT NOT NULL,
        display_description TEXT NOT NULL,
        category_id INTEGER,
        uom TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        match_source TEXT,
        match_score NUMERIC(6,3),
        shortlist TEXT,
        source_line TEXT,
        review_recommendation TEXT,
        review_unspsc_code TEXT,
        review_note TEXT,
        reviewed_by_worker_at TIMESTAMPTZ,
        approved_by INTEGER,
        approved_at TIMESTAMPTZ,
        first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        occurrences INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS item_master_code_key ON item_master (code);
      CREATE UNIQUE INDEX IF NOT EXISTS item_master_normalized_key ON item_master (normalized_description);
      CREATE INDEX IF NOT EXISTS item_master_unspsc_idx ON item_master (unspsc_code);
      CREATE INDEX IF NOT EXISTS item_master_status_idx ON item_master (status);

      CREATE TABLE IF NOT EXISTS item_master_alias (
        id SERIAL PRIMARY KEY,
        item_master_id INTEGER NOT NULL REFERENCES item_master(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        value TEXT NOT NULL,
        raw_value TEXT,
        hits INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS item_master_alias_kind_value_key ON item_master_alias (kind, value);
      CREATE INDEX IF NOT EXISTS item_master_alias_master_idx ON item_master_alias (item_master_id);

      ALTER TABLE item_master ADD COLUMN IF NOT EXISTS review_recommendation TEXT;
      ALTER TABLE item_master ADD COLUMN IF NOT EXISTS review_unspsc_code TEXT;
      ALTER TABLE item_master ADD COLUMN IF NOT EXISTS review_note TEXT;
      ALTER TABLE item_master ADD COLUMN IF NOT EXISTS reviewed_by_worker_at TIMESTAMPTZ;

      ALTER TABLE customer_rfq_items ADD COLUMN IF NOT EXISTS item_master_id INTEGER;
    `);
  } catch (err) {
    logger.error({ err }, "init-db: item master migration block FAILED");
  }

  // ── UNSPSC spine (شجرة واحدة للبنود والموردين) — phase 1 ──────────────────
  // Ahmed's restructure, phase 1 ONLY: build the four-level UNSPSC tree from
  // the portal's own reference table (`unspsc_code`, the UNGM export) and map
  // both existing trees onto it. Insert-only — no item, supplier, employee,
  // assignment, RFQ line or category row is created, moved, renamed or deleted.
  // Every statement is idempotent, so a reboot re-derives the same tree and the
  // same maps instead of duplicating them.
  //
  // The spine is `classification_node` (segment 2 → family 4 → class 6 →
  // commodity 8). `item_category_node` and `supplier_category_node` carry the
  // mapping, and a row with method = 'decision' is a human decision that these
  // statements never overwrite.
  //
  // Phase 2 (moving items and responsibility onto the nodes) is a separate,
  // reviewed migration and is deliberately NOT here.
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS classification_node (
        id SERIAL PRIMARY KEY,
        code TEXT NOT NULL,
        level TEXT NOT NULL CHECK (level IN ('segment','family','class','commodity')),
        parent_id INTEGER REFERENCES classification_node(id) ON DELETE RESTRICT,
        title_en TEXT NOT NULL,
        title_ar TEXT,
        definition TEXT,
        source TEXT NOT NULL DEFAULT 'unspsc',
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (level, code)
      );
      ALTER TABLE classification_node ADD COLUMN IF NOT EXISTS definition TEXT;
      CREATE INDEX IF NOT EXISTS classification_node_parent_idx ON classification_node (parent_id);
      CREATE INDEX IF NOT EXISTS classification_node_level_idx ON classification_node (level);

      -- The reference stores each ancestor code PADDED to eight digits
      -- (segment 10000000, family 10100000, class 10101500), and a minority of
      -- rows store the short form. The canonical UNSPSC code is the first
      -- 2/4/6 digits, which is the same thing in both shapes, so every level is
      -- derived by slicing — never by trusting the column's own width.
      INSERT INTO classification_node (code, level, parent_id, title_en)
      SELECT DISTINCT ON (s.code) s.code, 'segment'::text, NULL::integer, s.title
      FROM (
        SELECT left(btrim(segment_code), 2) AS code,
               COALESCE(NULLIF(btrim(segment_title), ''), left(btrim(segment_code), 2)) AS title
        FROM unspsc_code
        WHERE btrim(coalesce(segment_code, '')) <> ''
      ) s
      ORDER BY s.code, s.title
      ON CONFLICT (level, code) DO UPDATE
        SET title_en = EXCLUDED.title_en, updated_at = NOW()
        WHERE classification_node.title_en IS DISTINCT FROM EXCLUDED.title_en;

      INSERT INTO classification_node (code, level, parent_id, title_en)
      SELECT DISTINCT ON (f.code) f.code, 'family'::text, n.id, f.title
      FROM (
        SELECT left(btrim(family_code), 4) AS code,
               left(btrim(segment_code), 2) AS parent_code,
               COALESCE(NULLIF(btrim(family_title), ''), left(btrim(family_code), 4)) AS title
        FROM unspsc_code
        WHERE btrim(coalesce(family_code, '')) <> ''
      ) f
      JOIN classification_node n ON n.level = 'segment' AND n.code = f.parent_code
      ORDER BY f.code, f.title
      ON CONFLICT (level, code) DO UPDATE
        SET title_en = EXCLUDED.title_en, parent_id = EXCLUDED.parent_id, updated_at = NOW()
        WHERE classification_node.title_en IS DISTINCT FROM EXCLUDED.title_en
           OR classification_node.parent_id IS DISTINCT FROM EXCLUDED.parent_id;

      INSERT INTO classification_node (code, level, parent_id, title_en)
      SELECT DISTINCT ON (c.code) c.code, 'class'::text, n.id, c.title
      FROM (
        SELECT left(btrim(class_code), 6) AS code,
               left(btrim(family_code), 4) AS parent_code,
               COALESCE(NULLIF(btrim(class_title), ''), left(btrim(class_code), 6)) AS title
        FROM unspsc_code
        WHERE btrim(coalesce(class_code, '')) <> ''
      ) c
      JOIN classification_node n ON n.level = 'family' AND n.code = c.parent_code
      ORDER BY c.code, c.title
      ON CONFLICT (level, code) DO UPDATE
        SET title_en = EXCLUDED.title_en, parent_id = EXCLUDED.parent_id, updated_at = NOW()
        WHERE classification_node.title_en IS DISTINCT FROM EXCLUDED.title_en
           OR classification_node.parent_id IS DISTINCT FROM EXCLUDED.parent_id;

      -- Commodities are the reference rows themselves (eight digits); the ten
      -- one-character rows in the export are junk and are skipped.
      INSERT INTO classification_node (code, level, parent_id, title_en, definition)
      SELECT DISTINCT ON (u.code) u.code, 'commodity'::text, n.id, u.title, u.definition
      FROM (
        SELECT btrim(code) AS code,
               left(btrim(class_code), 6) AS parent_code,
               btrim(title) AS title,
               definition
        FROM unspsc_code
        WHERE length(btrim(code)) >= 6 AND btrim(coalesce(title, '')) <> ''
      ) u
      JOIN classification_node n ON n.level = 'class' AND n.code = u.parent_code
      ORDER BY u.code, u.title
      ON CONFLICT (level, code) DO UPDATE
        SET title_en = EXCLUDED.title_en, parent_id = EXCLUDED.parent_id,
            definition = EXCLUDED.definition, updated_at = NOW()
        WHERE classification_node.title_en IS DISTINCT FROM EXCLUDED.title_en
           OR classification_node.parent_id IS DISTINCT FROM EXCLUDED.parent_id
           OR classification_node.definition IS DISTINCT FROM EXCLUDED.definition;

      -- ── Map the ITEM tree onto the spine ──────────────────────────────────
      CREATE TABLE IF NOT EXISTS item_category_node (
        category_id INTEGER PRIMARY KEY REFERENCES item_categories(id) ON DELETE CASCADE,
        node_id INTEGER NOT NULL REFERENCES classification_node(id) ON DELETE RESTRICT,
        method TEXT NOT NULL,
        note TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS item_category_node_node_idx ON item_category_node (node_id);

      -- A segment category carries 'seg-XX'.
      INSERT INTO item_category_node (category_id, node_id, method)
      SELECT c.id, n.id, 'segment-code'
      FROM item_categories c
      JOIN classification_node n
        ON n.level = 'segment' AND n.code = split_part(btrim(c.code), '-', 2)
      WHERE c.deleted_at IS NULL AND c.code LIKE 'seg-%'
      ON CONFLICT (category_id) DO UPDATE
        SET node_id = EXCLUDED.node_id, method = EXCLUDED.method
        WHERE item_category_node.method <> 'decision';

      -- A branch category carries the 6-digit UNSPSC class code.
      INSERT INTO item_category_node (category_id, node_id, method)
      SELECT c.id, n.id, 'class-code'
      FROM item_categories c
      JOIN classification_node n
        ON n.level = 'class' AND n.code = btrim(c.code)
      WHERE c.deleted_at IS NULL AND c.code IS NOT NULL
        AND btrim(c.code) <> '' AND c.code NOT LIKE 'seg-%'
      ON CONFLICT (category_id) DO UPDATE
        SET node_id = EXCLUDED.node_id, method = EXCLUDED.method
        WHERE item_category_node.method <> 'decision';

      -- A family carries no code of its own: it inherits the family of any
      -- coded branch beneath it, and only when it has no mapping yet.
      INSERT INTO item_category_node (category_id, node_id, method)
      SELECT DISTINCT ON (f.id) f.id, n.id, 'family-derived'
      FROM item_categories f
      JOIN item_categories c
        ON c.parent_id = f.id AND c.deleted_at IS NULL
       AND c.code IS NOT NULL AND btrim(c.code) <> '' AND c.code NOT LIKE 'seg-%'
      JOIN classification_node n
        ON n.level = 'family' AND n.code = left(btrim(c.code), 4)
      WHERE f.deleted_at IS NULL
        AND f.id NOT IN (SELECT category_id FROM item_category_node)
      ORDER BY f.id, c.id
      ON CONFLICT (category_id) DO NOTHING;

      -- ── Arabic names, taken from the tree that is already in use ──────────
      -- Only fills a node that has no Arabic name yet, so a name a person
      -- curates later is never overwritten by a reboot.
      UPDATE classification_node n
      SET title_ar = c.name, updated_at = NOW()
      FROM item_categories c
      WHERE n.level = 'segment' AND n.title_ar IS NULL
        AND c.deleted_at IS NULL AND c.code LIKE 'seg-%'
        AND n.code = split_part(btrim(c.code), '-', 2);

      UPDATE classification_node n
      SET title_ar = src.name, updated_at = NOW()
      FROM (
        SELECT DISTINCT ON (m.node_id) m.node_id, c.name
        FROM item_category_node m
        JOIN item_categories c ON c.id = m.category_id AND c.deleted_at IS NULL
        ORDER BY m.node_id, m.method, c.id
      ) src
      WHERE n.id = src.node_id AND n.title_ar IS NULL;

      UPDATE classification_node n
      SET title_ar = src.name, updated_at = NOW()
      FROM (
        SELECT DISTINCT ON (n2.id) n2.id, f.name
        FROM classification_node n2
        JOIN item_categories f
          ON f.deleted_at IS NULL AND f.code IS NOT NULL AND f.code NOT LIKE 'seg-%'
        JOIN item_categories c
          ON c.parent_id = f.id AND c.deleted_at IS NULL
         AND c.code IS NOT NULL AND btrim(c.code) <> '' AND c.code NOT LIKE 'seg-%'
        WHERE n2.level = 'family' AND n2.title_ar IS NULL
          AND n2.code = left(btrim(c.code), 4)
        ORDER BY n2.id, f.id
      ) src
      WHERE n.id = src.id;

      -- ── Map the SUPPLIER tree onto the spine ──────────────────────────────
      -- The two trees are mirrors with the same names, so the honest join is
      -- the name (case- and whitespace-normalised, the same expression the
      -- category dedupe uses). Most specific node wins. A leaf with no twin is
      -- left unmapped on purpose: those are the decisions, never a guess.
      CREATE TABLE IF NOT EXISTS supplier_category_node (
        category_id INTEGER PRIMARY KEY REFERENCES supplier_categories(id) ON DELETE CASCADE,
        node_id INTEGER NOT NULL REFERENCES classification_node(id) ON DELETE RESTRICT,
        method TEXT NOT NULL,
        note TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS supplier_category_node_node_idx ON supplier_category_node (node_id);

      INSERT INTO supplier_category_node (category_id, node_id, method)
      SELECT DISTINCT ON (s.id) s.id, n.id,
             CASE WHEN n.title_ar IS NULL AND n.level = 'family'
                  THEN 'name-needs-family-code' ELSE 'name' END
      FROM supplier_categories s
      JOIN item_categories c
        ON lower(btrim(regexp_replace(c.name, '\\s+', ' ', 'g')))
         = lower(btrim(regexp_replace(s.name, '\\s+', ' ', 'g')))
       AND c.deleted_at IS NULL
      JOIN item_category_node m ON m.category_id = c.id
      JOIN classification_node n ON n.id = m.node_id
      WHERE s.deleted_at IS NULL AND s.is_active
      ORDER BY s.id,
               array_position(ARRAY['commodity','class','family','segment'], n.level),
               n.id
      ON CONFLICT (category_id) DO UPDATE
        SET node_id = EXCLUDED.node_id, method = EXCLUDED.method
        WHERE supplier_category_node.method <> 'decision';

      -- ── Compatibility views: the legacy row as it now looks on the spine ──
      CREATE OR REPLACE VIEW item_category_spine AS
      SELECT c.id AS category_id,
             c.name AS legacy_name,
             c.kind AS legacy_kind,
             m.node_id,
             n.code AS unspsc_code,
             n.level AS unspsc_level,
             n.parent_id AS unspsc_parent_id,
             COALESCE(n.title_ar, n.title_en) AS node_name
      FROM item_categories c
      LEFT JOIN item_category_node m ON m.category_id = c.id
      LEFT JOIN classification_node n ON n.id = m.node_id
      WHERE c.deleted_at IS NULL;

      CREATE OR REPLACE VIEW supplier_category_spine AS
      SELECT s.id AS category_id,
             s.name AS legacy_name,
             m.node_id,
             n.code AS unspsc_code,
             n.level AS unspsc_level,
             COALESCE(n.title_ar, n.title_en) AS node_name
      FROM supplier_categories s
      LEFT JOIN supplier_category_node m ON m.category_id = s.id
      LEFT JOIN classification_node n ON n.id = m.node_id
      WHERE s.deleted_at IS NULL;
    `);
  } catch (err) {
    logger.error({ err }, "init-db: UNSPSC spine (phase 1) FAILED");
  }

  try {
    // ── سعر الشراء اليدوي (manual purchase price) ────────────────────────────
    // The items sheet shows each line's purchase price from its supplier
    // purchase order (`purchase_order_items.reference_price`). A line that has
    // no supplier order yet had no price at all — the cell was empty with no way
    // to record what was actually paid. A person holding `items:purchase-price`
    // can now type it into the cell; that value lives here.
    //
    // Only the MANUAL exception is stored: a PO-derived price is still read from
    // the PO itself on every request, so it can never go stale in a copy, and a
    // manual row that is deleted immediately falls back to the PO price.
    //
    // Keyed by the sheet row: the customer RFQ line, plus the customer-PO line
    // when the row has one. Two PARTIAL unique indexes keep one manual price per
    // row — a plain UNIQUE would let the no-PO rows duplicate, because NULLs are
    // distinct in a unique index.
    //
    // Idempotent, because this runs on EVERY boot: CREATE ... IF NOT EXISTS and
    // CREATE INDEX IF NOT EXISTS only.
    await client.query(`
      CREATE TABLE IF NOT EXISTS purchase_price_overrides (
        id SERIAL PRIMARY KEY,
        customer_rfq_item_id INTEGER REFERENCES customer_rfq_items(id) ON DELETE CASCADE,
        customer_po_item_id INTEGER REFERENCES customer_po_items(id) ON DELETE CASCADE,
        price NUMERIC(15,4) NOT NULL,
        entered_by INTEGER,
        entered_by_name TEXT,
        entered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CHECK (customer_rfq_item_id IS NOT NULL OR customer_po_item_id IS NOT NULL)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS purchase_price_overrides_rfq_row_key
        ON purchase_price_overrides (customer_rfq_item_id)
        WHERE customer_po_item_id IS NULL AND customer_rfq_item_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS purchase_price_overrides_po_row_key
        ON purchase_price_overrides (customer_po_item_id)
        WHERE customer_po_item_id IS NOT NULL;
    `);
  } catch (err) {
    logger.error({ err }, "init-db: purchase price override migration FAILED");
  }

  try {
    // ── Category from the item code (map + trigger + one backfill) ───────────
    // A line that carries no category is the reason the KPI cannot be measured:
    // 10,525 live lines had none, and 98% of them pointed at an item that already
    // carried a UNSPSC code. The code knows the trade; the line did not.
    //
    // Three pieces, and each has one job:
    //   • `item_code_category_map` holds the rule as DATA (UNSPSC family → the
    //     live item category), so the mapping can be corrected without a deploy;
    //   • a BEFORE INSERT/UPDATE trigger fills a line's category from its item's
    //     code, so new lines arrive classified and nobody has to remember;
    //   • one backfill statement classifies what is already there.
    //
    // Idempotency, because this runs on EVERY boot: the map upserts by family,
    // the trigger only writes when `category_id IS NULL`, and the backfill only
    // touches rows that are still null — so a second run cannot double-write and
    // a category a human chose is never overwritten.
    //
    // The rule decides at FAMILY level on purpose: every class in 3912 lands on
    // كهرباء, which is coarse but never wrong about the trade. A class-level
    // exception list is a later decision, not a default.
    await client.query(`
      CREATE TABLE IF NOT EXISTS item_code_category_map (
        family TEXT PRIMARY KEY,
        category_id INTEGER NOT NULL REFERENCES item_categories(id) ON DELETE CASCADE,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await client.query(`
      INSERT INTO item_code_category_map (family, category_id)
      SELECT v.family, c.id
      FROM (VALUES
          ('1216', 'دهانات'),
          ('1235', 'لواصق شحوم وسيلكون و CRC'),
          ('1311', 'مواد الفيبر جلاس والمواد المركبة'),
          ('1411', 'طباعة وورق'),
          ('1512', 'رولمان بلي وشحوم'),
          ('2313', 'عدد وأدوات'),
          ('2327', 'أسطوانات غاز وأدوات لحام وتنكات'),
          ('2411', 'أكياس بلاستيك'),
          ('2412', 'براميل صاج ومعدات تعبئة'),
          ('2413', 'تبريد وتكييف'),
          ('2414', 'براميل صاج ومعدات تعبئة'),
          ('2517', 'كاوتش معدات ثقيلة'),
          ('2610', 'كهرباء'),
          ('2611', 'بطاريات UPS ومحطات طاقة محمولة'),
          ('2612', 'كهرباء'),
          ('2711', 'عدد وأدوات'),
          ('2712', 'الميكانيكا'),
          ('2713', 'الميكانيكا'),
          ('3010', 'حدايد وبوايات'),
          ('3014', 'مواد عازلة ودهانات'),
          ('3018', 'سباكة'),
          ('3026', 'حدايد وبوايات'),
          ('3115', 'الميكانيكا'),
          ('3116', 'مسامير'),
          ('3117', 'رولمان بلي وشحوم'),
          ('3119', 'عدد وأدوات'),
          ('3120', 'لواصق شحوم وسيلكون و CRC'),
          ('3121', 'دهانات'),
          ('3140', 'الميكانيكا'),
          ('3141', 'الميكانيكا'),
          ('3210', 'الإلكترونيات'),
          ('3212', 'الإلكترونيات'),
          ('3213', 'الإلكترونيات'),
          ('3215', 'اتوميشن'),
          ('3910', 'إضاءة'),
          ('3911', 'إضاءة'),
          ('3912', 'كهرباء'),
          ('3913', 'كهرباء'),
          ('4010', 'تبريد وتكييف'),
          ('4014', 'مواسير ووصلات'),
          ('4015', 'مضخات مياه ومعالجة مياه وإمداد المياه'),
          ('4017', 'مواسير ووصلات'),
          ('4018', 'مواسير ووصلات'),
          ('4110', 'أجهزة قياس وتحكم'),
          ('4111', 'أجهزة قياس وتحكم'),
          ('4319', 'تكنولوجيا المعلومات (IT)'),
          ('4320', 'تكنولوجيا المعلومات (IT)'),
          ('4321', 'تكنولوجيا المعلومات (IT)'),
          ('4322', 'تكنولوجيا المعلومات (IT)'),
          ('4323', 'تكنولوجيا المعلومات (IT)'),
          ('4410', 'طباعة وورق'),
          ('4412', 'طباعة وورق'),
          ('4616', 'الصحة والسلامة ومقاومة الحريق'),
          ('4617', 'الأنظمة الأمنية'),
          ('4618', 'الصحة والسلامة ومقاومة الحريق'),
          ('4619', 'مقاومة حريق'),
          ('4710', 'مضخات مياه ومعالجة مياه وإمداد المياه'),
          ('4712', 'أدوات النظافة'),
          ('4713', 'أدوات النظافة'),
          ('4810', 'معدات المطابخ الكبيرة الفندقية'),
          ('5013', 'مشروبات ومواد غذائية'),
          ('5019', 'مشروبات ومواد غذائية'),
          ('5020', 'مشروبات ومواد غذائية'),
          ('5214', 'أجهزة منزلية'),
          ('5215', 'أجهزة منزلية'),
          ('4016', 'فلاتر'),
          ('3127', 'قطع غيار معدات الحفر'),
          ('1019', 'مكافحة حشرات'),
          ('3016', 'سجاد وأرضيات وأسقف'),
          ('2315', 'أدوات لحام'),
          ('1112', 'خشب و MDF'),
          ('5216', 'الإلكترونيات'),
          ('5512', 'طباعة وورق'),
          ('5610', 'أثاث مكتبي')
      ) AS v(family, cat_name)
      JOIN item_categories c
        ON c.name = v.cat_name AND c.is_active AND c.deleted_at IS NULL
      ON CONFLICT (family) DO UPDATE
        SET category_id = EXCLUDED.category_id, updated_at = now();
    `);
    await client.query(`
      CREATE OR REPLACE FUNCTION rfq_line_category_from_code() RETURNS trigger AS $rfqline$
      BEGIN
        IF NEW.category_id IS NULL AND NEW.item_master_id IS NOT NULL THEN
          SELECT map.category_id INTO NEW.category_id
          FROM item_master m
          JOIN item_code_category_map map
            ON map.family = left(btrim(coalesce(m.unspsc_code, '')), 4)
          JOIN item_categories c
            ON c.id = map.category_id AND c.is_active AND c.deleted_at IS NULL
          WHERE m.id = NEW.item_master_id;
        END IF;
        RETURN NEW;
      END
      $rfqline$ LANGUAGE plpgsql;
    `);
    await client.query(`
      DROP TRIGGER IF EXISTS rfq_line_category_from_code_trg ON customer_rfq_items;
    `);
    await client.query(`
      CREATE TRIGGER rfq_line_category_from_code_trg
      BEFORE INSERT OR UPDATE OF item_master_id ON customer_rfq_items
      FOR EACH ROW EXECUTE FUNCTION rfq_line_category_from_code();
    `);
    await client.query(`
      UPDATE customer_rfq_items r
      SET category_id = map.category_id
      FROM item_master m
      JOIN item_code_category_map map
        ON map.family = left(btrim(coalesce(m.unspsc_code, '')), 4)
      JOIN item_categories c
        ON c.id = map.category_id AND c.is_active AND c.deleted_at IS NULL
      WHERE r.item_master_id = m.id
        AND r.category_id IS NULL
        AND NOT r.is_cancelled;
    `);
  } catch (err) {
    logger.error({ err }, "init-db: category-from-code block FAILED");
  }

  // A «يحتاج للمراجعة» placeholder is a working state, so one that holds nobody
  // is removed at boot — the case a crash between creating it and re-filing its
  // suppliers would otherwise leave behind. Best-effort: a boot must not fail
  // over a cleanup.
  try {
    const { sweepReviewQueues } = await import("./category-placeholder");
    const swept = await sweepReviewQueues();
    if (swept.removed + swept.moved + swept.pruned > 0)
      logger.info(`initDb: review sweep ${JSON.stringify(swept)}`);
  } catch (err) {
    logger.warn({ err }, "init-db: review-placeholder prune failed (non-fatal)");
  }

  // The WhatsApp linking layer: which RFQ a message is about, and which supplier
  // a number belongs to. Both are additive tables — no existing column changes —
  // so the console keeps working if this block ever fails.
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS whatsapp_rfq_links (
        id SERIAL PRIMARY KEY,
        message_id INTEGER NOT NULL UNIQUE REFERENCES whatsapp_chats(id) ON DELETE CASCADE,
        rfq_id INTEGER NOT NULL REFERENCES rfq(id) ON DELETE CASCADE,
        method TEXT NOT NULL,
        confidence TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_wa_rfq_links_rfq ON whatsapp_rfq_links (rfq_id);
      CREATE TABLE IF NOT EXISTS whatsapp_phone_links (
        phone TEXT PRIMARY KEY,
        supplier_id INTEGER REFERENCES suppliers(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'linked',
        source TEXT NOT NULL DEFAULT 'manual',
        employee_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_wa_chats_phone_created ON whatsapp_chats (phone, created_at);
    `);
  } catch (err) {
    logger.error({ err }, "init-db: WhatsApp link tables FAILED");
  }

  // One definition of "the same number" for the app and for the backfill:
  // digits only, international form, Egyptian trunk zero widened — the mirror of
  // `canonicalPhone` in the WhatsApp module.
  try {
    await client.query(`
      CREATE OR REPLACE FUNCTION wa_canon_phone(raw TEXT) RETURNS TEXT AS $$
        SELECT CASE
          WHEN d = '' THEN ''
          WHEN left(d, 2) = '00' THEN substr(d, 3)
          WHEN length(d) = 11 AND left(d, 1) = '0' THEN '2' || d
          WHEN length(d) = 10 AND left(d, 1) = '1' THEN '20' || d
          ELSE d
        END
        FROM (SELECT regexp_replace(coalesce(raw, ''), '[^0-9]', '', 'g') AS d) t;
      $$ LANGUAGE sql IMMUTABLE;
    `);
  } catch (err) {
    logger.error({ err }, "init-db: wa_canon_phone FAILED");
  }

  // The canonical number, stored on the message row and indexed.
  //
  // A function call in a join condition cannot use an index: every query that
  // wrote `v.phone = wa_canon_phone(w.phone)` had to read and rewrite the phone
  // of all 10k messages before it could compare, and the numbers summary timed
  // out at 20s on live whenever the database was busy. A generated column is
  // computed once, at write time, so the same join is an index lookup.
  //
  // GENERATED, not a plain column kept up by hand: Postgres refuses any write
  // whose phone_canon disagrees with phone, so the two can never drift.
  //
  // Non-fatal, and with a lock_timeout: the ALTER wants ACCESS EXCLUSIVE on the
  // busiest table in the console, and boot must not queue behind a long reader.
  try {
    await client.query(`SET lock_timeout = '5s';`);
    await client.query(`
      ALTER TABLE whatsapp_chats
        ADD COLUMN IF NOT EXISTS phone_canon TEXT
        GENERATED ALWAYS AS (wa_canon_phone(phone)) STORED;
    `);
    await client.query(`RESET lock_timeout;`);
  } catch (err) {
    await client.query(`RESET lock_timeout;`).catch(() => undefined);
    logger.error({ err }, "init-db: whatsapp_chats.phone_canon FAILED");
  }

  // CONCURRENTLY so building the index never blocks a write to the messages
  // table, and its own statement: Postgres refuses CREATE INDEX CONCURRENTLY in
  // a multi-statement string or inside a transaction block.
  try {
    await client.query(`
      CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_wa_chats_phone_canon
        ON whatsapp_chats (phone_canon);
    `);
  } catch (err) {
    logger.error({ err }, "init-db: idx_wa_chats_phone_canon FAILED");
  }

  // Which supplier owns which number, read from the supplier's own phone fields.
  // A supplier field may hold several numbers («a / b»), which is exactly the
  // case the old whole-field comparison missed. A number two suppliers share is
  // left OUT: an automatic answer would be a coin toss, so it stays for a human
  // to decide in the unlinked list.
  //
  // MATERIALISED, not a plain view. Splitting every supplier's phone fields is
  // cheap ONCE and ruinous per request: as a view it was re-evaluated inside a
  // join against 10k messages and the unlinked-numbers summary timed out at 20s
  // on live. The map is now built once, indexed on the number, and rebuilt when
  // a supplier's phone changes (statement trigger below) and at boot.
  try {
    await client.query(`
      CREATE MATERIALIZED VIEW IF NOT EXISTS whatsapp_supplier_numbers_mv AS
      SELECT phone, min(supplier_id) AS supplier_id
      FROM (
        SELECT DISTINCT wa_canon_phone(part) AS phone, s.id AS supplier_id
        FROM suppliers s,
             regexp_split_to_table(
               concat_ws('/', s.phone, s.phone2),
               '[/,;|]|\s+أو\s+|\s+or\s+',
               'i'
             ) AS part
        WHERE wa_canon_phone(part) <> ''
      ) numbers
      GROUP BY phone
      HAVING count(DISTINCT supplier_id) = 1;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_wa_supplier_numbers_phone
        ON whatsapp_supplier_numbers_mv (phone);
      -- The name every caller already uses stays a view over the map, so no
      -- query had to change to get the speed-up.
      CREATE OR REPLACE VIEW whatsapp_supplier_numbers AS
        SELECT phone, supplier_id FROM whatsapp_supplier_numbers_mv;
    `);
  } catch (err) {
    logger.error({ err }, "init-db: whatsapp_supplier_numbers map FAILED");
  }

  // The four counters behind /api/whatsapp/link-stats, precomputed into one row.
  //
  // Even with the canonical phone indexed, the summary still read the map on
  // every request, and the map's refresh takes ACCESS EXCLUSIVE: while another
  // session's refresh was queued behind a reader, the summary queued behind the
  // refresh and took 7-10s on live. A cache nobody can be blocked behind is the
  // only shape that stays fast under load, so the endpoint reads this row and
  // nothing else.
  //
  // Kept fresh by the triggers below (messages, links, phone decisions, supplier
  // numbers), at most once every 3 seconds so a burst of webhook messages costs
  // one recompute rather than one per message. A skipped refresh leaves the
  // counters a few seconds stale and self-heals on the next write.
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS whatsapp_link_stats (
        id BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
        messages_total INTEGER NOT NULL DEFAULT 0,
        messages_inbound INTEGER NOT NULL DEFAULT 0,
        messages_outbound INTEGER NOT NULL DEFAULT 0,
        linked INTEGER NOT NULL DEFAULT 0,
        linked_inbound INTEGER NOT NULL DEFAULT 0,
        linked_outbound INTEGER NOT NULL DEFAULT 0,
        exact_count INTEGER NOT NULL DEFAULT 0,
        high_count INTEGER NOT NULL DEFAULT 0,
        medium_count INTEGER NOT NULL DEFAULT 0,
        rfqs INTEGER NOT NULL DEFAULT 0,
        numbers_total INTEGER NOT NULL DEFAULT 0,
        numbers_resolved INTEGER NOT NULL DEFAULT 0,
        numbers_unlinked INTEGER NOT NULL DEFAULT 0,
        numbers_dismissed INTEGER NOT NULL DEFAULT 0,
        refreshed_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );

      CREATE OR REPLACE FUNCTION wa_refresh_link_stats(p_force BOOLEAN DEFAULT false)
      RETURNS void AS $wa$
      BEGIN
        IF NOT p_force AND EXISTS (
          SELECT 1 FROM whatsapp_link_stats
          WHERE refreshed_at > now() - interval '5 seconds'
        ) THEN
          RETURN;
        END IF;
        -- Two requests arriving on a stale row refresh once, not once each.
        IF NOT pg_try_advisory_xact_lock(918273645) THEN
          RETURN;
        END IF;
        -- The recompute reads the supplier map. If a map refresh is queued, wait
        -- 2s at most: a stale counter beats a blocked write.
        SET LOCAL lock_timeout = '2s';
        INSERT INTO whatsapp_link_stats AS s (
          id, messages_total, messages_inbound, messages_outbound,
          linked, linked_inbound, linked_outbound,
          exact_count, high_count, medium_count, rfqs,
          numbers_total, numbers_resolved, numbers_unlinked, numbers_dismissed,
          refreshed_at
        )
        SELECT true,
               m.total, m.inbound, m.outbound,
               l.linked, l.linked_inbound, l.linked_outbound,
               l.exact_count, l.high_count, l.medium_count, l.rfqs,
               n.total, n.resolved, n.unlinked, n.dismissed,
               now()
        FROM
          (SELECT count(*)::int AS total,
                  count(*) FILTER (WHERE direction = 'inbound')::int AS inbound,
                  count(*) FILTER (WHERE direction = 'outbound')::int AS outbound
             FROM whatsapp_chats) m,
          (SELECT count(*)::int AS linked,
                  count(*) FILTER (WHERE w.direction = 'inbound')::int AS linked_inbound,
                  count(*) FILTER (WHERE w.direction = 'outbound')::int AS linked_outbound,
                  count(*) FILTER (WHERE r.confidence = 'exact')::int AS exact_count,
                  count(*) FILTER (WHERE r.confidence = 'high')::int AS high_count,
                  count(*) FILTER (WHERE r.confidence = 'medium')::int AS medium_count,
                  count(DISTINCT r.rfq_id)::int AS rfqs
             FROM whatsapp_rfq_links r
             JOIN whatsapp_chats w ON w.id = r.message_id) l,
          (SELECT count(*)::int AS total,
                  count(*) FILTER (WHERE resolved)::int AS resolved,
                  count(*) FILTER (WHERE NOT resolved AND status IS DISTINCT FROM 'dismissed')::int AS unlinked,
                  count(*) FILTER (WHERE NOT resolved AND status = 'dismissed')::int AS dismissed
             FROM (
               SELECT w.phone_canon,
                      bool_or(w.supplier_id IS NOT NULL) OR v.supplier_id IS NOT NULL AS resolved,
                      max(pl.status) AS status
               FROM whatsapp_chats w
               LEFT JOIN whatsapp_supplier_numbers_mv v ON v.phone = w.phone_canon
               LEFT JOIN whatsapp_phone_links pl ON pl.phone = w.phone_canon
               GROUP BY w.phone_canon, v.supplier_id
             ) p) n
        ON CONFLICT (id) DO UPDATE SET
          messages_total = EXCLUDED.messages_total,
          messages_inbound = EXCLUDED.messages_inbound,
          messages_outbound = EXCLUDED.messages_outbound,
          linked = EXCLUDED.linked,
          linked_inbound = EXCLUDED.linked_inbound,
          linked_outbound = EXCLUDED.linked_outbound,
          exact_count = EXCLUDED.exact_count,
          high_count = EXCLUDED.high_count,
          medium_count = EXCLUDED.medium_count,
          rfqs = EXCLUDED.rfqs,
          numbers_total = EXCLUDED.numbers_total,
          numbers_resolved = EXCLUDED.numbers_resolved,
          numbers_unlinked = EXCLUDED.numbers_unlinked,
          numbers_dismissed = EXCLUDED.numbers_dismissed,
          refreshed_at = now();
      END
      $wa$ LANGUAGE plpgsql;

      -- Never let a counter refresh fail the write that triggered it.
      CREATE OR REPLACE FUNCTION wa_link_stats_trigger() RETURNS trigger AS $wa$
      BEGIN
        BEGIN
          PERFORM wa_refresh_link_stats(false);
        EXCEPTION WHEN OTHERS THEN
          RAISE WARNING 'wa_link_stats refresh skipped: %', SQLERRM;
        END;
        RETURN NULL;
      END
      $wa$ LANGUAGE plpgsql;

      -- Messages arrive in webhook transactions that must not wait on a counter.
      -- This only marks the row stale; the next reader refreshes it.
      CREATE OR REPLACE FUNCTION wa_link_stats_mark_stale() RETURNS trigger AS $wa$
      BEGIN
        BEGIN
          UPDATE whatsapp_link_stats SET refreshed_at = now() - interval '1 hour' WHERE id;
        EXCEPTION WHEN OTHERS THEN
          RAISE WARNING 'wa_link_stats mark stale skipped: %', SQLERRM;
        END;
        RETURN NULL;
      END
      $wa$ LANGUAGE plpgsql;
    `);
  } catch (err) {
    logger.error({ err }, "init-db: whatsapp_link_stats FAILED");
  }

  // Anything that changes a counter marks it stale: new messages, new RFQ links,
  // an operator's phone decision, and (through the supplier trigger below) a
  // supplier's numbers. Statement-level, so a bulk import marks it once.
  //
  // Marking, not recomputing: a message insert is a webhook transaction and must
  // never wait on a counter that reads the whole history.
  try {
    await client.query(`
      DROP TRIGGER IF EXISTS wa_link_stats_msg ON whatsapp_chats;
      CREATE TRIGGER wa_link_stats_msg
        AFTER INSERT OR UPDATE OF phone, supplier_id OR DELETE ON whatsapp_chats
        FOR EACH STATEMENT EXECUTE FUNCTION wa_link_stats_mark_stale();
      DROP TRIGGER IF EXISTS wa_link_stats_rfq ON whatsapp_rfq_links;
      CREATE TRIGGER wa_link_stats_rfq
        AFTER INSERT OR UPDATE OR DELETE ON whatsapp_rfq_links
        FOR EACH STATEMENT EXECUTE FUNCTION wa_link_stats_mark_stale();
      DROP TRIGGER IF EXISTS wa_link_stats_phone ON whatsapp_phone_links;
      CREATE TRIGGER wa_link_stats_phone
        AFTER INSERT OR UPDATE OR DELETE ON whatsapp_phone_links
        FOR EACH STATEMENT EXECUTE FUNCTION wa_link_stats_mark_stale();
    `);
  } catch (err) {
    logger.error({ err }, "init-db: whatsapp_link_stats triggers FAILED");
  }

  // Rebuild the map whenever a supplier's numbers change. Statement-level: a
  // bulk import of 5,000 suppliers must rebuild it once, not 5,000 times.
  //
  // The refresh takes ACCESS EXCLUSIVE on the map, so it is guarded twice: a 2s
  // lock_timeout means a long reader makes it skip rather than queue every
  // reader behind it, and a swallowed exception means a cache can never fail the
  // supplier write that triggered it. A skipped refresh self-heals on the next
  // phone change or at the next boot.
  //
  // REFRESH ... CONCURRENTLY is not an option here: Postgres refuses it inside a
  // function, so the guard is the timeout, not the concurrent form.
  try {
    await client.query(`
      CREATE OR REPLACE FUNCTION wa_refresh_supplier_numbers() RETURNS trigger AS $wa$
      BEGIN
        SET LOCAL lock_timeout = '2s';
        BEGIN
          REFRESH MATERIALIZED VIEW whatsapp_supplier_numbers_mv;
        EXCEPTION WHEN OTHERS THEN
          RAISE WARNING 'wa_supplier_numbers refresh skipped: %', SQLERRM;
        END;
        -- The counters depend on which numbers resolve, so a supplier's phone
        -- change moves them too. Forced: the map just changed.
        BEGIN
          PERFORM wa_refresh_link_stats(true);
        EXCEPTION WHEN OTHERS THEN
          RAISE WARNING 'wa_link_stats refresh skipped: %', SQLERRM;
        END;
        RETURN NULL;
      END
      $wa$ LANGUAGE plpgsql;
      DROP TRIGGER IF EXISTS wa_supplier_numbers_refresh ON suppliers;
      CREATE TRIGGER wa_supplier_numbers_refresh
        AFTER INSERT OR UPDATE OF phone, phone2 OR DELETE ON suppliers
        FOR EACH STATEMENT EXECUTE FUNCTION wa_refresh_supplier_numbers();
    `);
  } catch (err) {
    logger.error({ err }, "init-db: whatsapp_supplier_numbers refresh trigger FAILED");
  }

  // One refresh at boot covers rows written before the map existed.
  //
  // CONCURRENTLY, and never fatal. During a rolling deploy the OLD instance is
  // still answering and holds an ACCESS SHARE lock on the map for every read; a
  // plain REFRESH wants ACCESS EXCLUSIVE, so it queues behind those readers until
  // the new instance's connection is cut — which is exactly how the first version
  // of this block failed a boot on live ("Connection terminated unexpectedly").
  // A cache must never be able to take the service down.
  try {
    await client.query(`REFRESH MATERIALIZED VIEW CONCURRENTLY whatsapp_supplier_numbers_mv;`);
  } catch (err) {
    logger.warn({ err }, "init-db: whatsapp_supplier_numbers initial refresh failed");
  }

  // The counters must exist before the console asks for them, and a failed
  // refresh must never fail a boot.
  try {
    await client.query(`SELECT wa_refresh_link_stats(true);`);
  } catch (err) {
    logger.warn({ err }, "init-db: whatsapp_link_stats initial refresh failed");
  }
}
