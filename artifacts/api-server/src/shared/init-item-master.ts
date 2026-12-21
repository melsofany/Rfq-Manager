import { pool } from "@workspace/db";
import { logger } from "./logger";

/**
 * Item master + UNSPSC schema — السجل الموحّد للبنود
 *
 * Kept in its own module so the boot path stays readable. Every statement is
 * IF NOT EXISTS, so running it on a database that already has the tables (the
 * production database does) is a no-op. The item code is `<unspsc>.<4-digit>`
 * and is written only on approval, so a new match lands as a pending proposal
 * first. Uniqueness is enforced in the database: one full code per item, one
 * row per normalised item.
 */
export async function initItemMasterSchema(): Promise<void> {
  const client = await pool.connect();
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
      ALTER TABLE item_master ADD COLUMN IF NOT EXISTS tier TEXT;
      ALTER TABLE item_master ADD COLUMN IF NOT EXISTS confidence TEXT;
      ALTER TABLE item_master ADD COLUMN IF NOT EXISTS reason TEXT;
      ALTER TABLE item_master ADD COLUMN IF NOT EXISTS english_text TEXT;
      ALTER TABLE item_master ADD COLUMN IF NOT EXISTS part_no TEXT;

      -- One row per real part number: the identity that stops the same part
      -- arriving twice under two descriptions. Placeholders are excluded so
      -- "N/A" and "KILOGRAM" never collide.
      CREATE UNIQUE INDEX IF NOT EXISTS item_master_part_no_key
        ON item_master (part_no)
        WHERE status = 'active'
          AND part_no IS NOT NULL
          AND part_no <> ALL (ARRAY['na','n/a','kilogram','kg','-','0','none','nil','unknown','--','nopartno']);

      CREATE TABLE IF NOT EXISTS item_master_merge (
        id SERIAL PRIMARY KEY,
        part_no TEXT NOT NULL,
        kept_id INTEGER NOT NULL,
        kept_code TEXT,
        merged_id INTEGER NOT NULL,
        merged_code TEXT,
        merged_description TEXT,
        merged_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      ALTER TABLE customer_rfq_items ADD COLUMN IF NOT EXISTS item_master_id INTEGER;
    `);
  } catch (err) {
    logger.error({ err }, "init: item master schema block FAILED");
  }

  // ── The arbiter the item-master INSERT asks for ───────────────────────────
  // `createPending()` upserts with `ON CONFLICT (part_no) WHERE status = 'active'
  // AND part_no IS NOT NULL`. Postgres refuses that statement outright — before
  // writing anything — unless a unique index with that predicate exists, and the
  // error is raised for EVERY new item, not only on a real conflict. This block
  // is deliberately OUTSIDE the DDL block above: a multi-statement query is one
  // implicit transaction, so a failure here used to roll the whole schema block
  // back and take the index with it, every boot, silently. That is exactly how
  // production ended up with no arbiter and every new RFQ line blank.
  try {
    await ensureActivePartNoArbiter(client);
  } catch (err) {
    logger.error({ err }, "init: item_master active part_no arbiter FAILED");
  } finally {
    client.release();
  }
}

// `pool.connect()` hands back a pg PoolClient whose `query` is heavily
// overloaded; the two calls this module makes are a plain text query with an
// optional parameter array, so the parameter is typed to that shape.
type Queryable = {
  query: (text: string, values?: any[]) => Promise<{ rows: any[] }>;
};

/**
 * Create the partial unique index on item_master(part_no) that the item-master
 * upsert names as its conflict target, and report (then resolve) the duplicate
 * active part numbers that would make the CREATE fail.
 *
 * Idempotent: `IF NOT EXISTS` plus a no-op when the data is already clean. It
 * never lets the migration die on dirty data — it clears `part_no` on the losing
 * duplicates (keeping the row that already carries a code), logs every one, and
 * then creates the index.
 */
async function ensureActivePartNoArbiter(client: Queryable): Promise<void> {
  const dupes = await client.query(
    `SELECT part_no, count(*)::int AS n FROM item_master
      WHERE status = 'active' AND part_no IS NOT NULL
      GROUP BY part_no HAVING count(*) > 1`,
  );
  if (dupes.rows.length > 0) {
    let cleared = 0;
    for (const row of dupes.rows) {
      const partNo = String(row.part_no);
      const holders = await client.query(
        `SELECT id, code FROM item_master
          WHERE status = 'active' AND part_no = $1
          ORDER BY (code IS NULL), id`,
        [partNo],
      );
      const keep = holders.rows[0];
      const drop = holders.rows.slice(1).map((r) => Number(r.id));
      if (drop.length === 0) continue;
      await client.query(
        `UPDATE item_master SET part_no = NULL, updated_at = NOW() WHERE id = ANY($1::int[])`,
        [drop],
      );
      cleared += drop.length;
      logger.warn(
        { partNo, keptId: keep ? Number(keep.id) : null, clearedIds: drop },
        "init: duplicate active part numbers — kept one row, cleared part_no on the rest",
      );
    }
    logger.warn(
      { duplicatePartNumbers: dupes.rows.length, clearedRows: cleared },
      "init: item_master duplicate active part numbers resolved before the unique index",
    );
  }
  await client.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS item_master_part_no_active_key
       ON item_master (part_no)
       WHERE status = 'active' AND part_no IS NOT NULL`,
  );
}
