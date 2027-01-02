-- ============================================================================
-- تنظيف عُقد الشجرة المكرّرة — cleanup of the duplicate spine nodes
--
-- The first deploy of phase 1 built the ancestors by slicing a child's code, so
-- it created padded nodes (segment 10000000, family 10100000, class 10101500)
-- next to the canonical ones (10 / 1010 / 101015). This file removes the
-- padded duplicates. It touches ONLY classification_node and the two maps —
-- no operational row.
--
-- Run: psql "$DATABASE_URL" -f scripts/db/2027-01-02-unspsc-spine-cleanup.sql
--
-- Safety, in this order:
--   1. three full backup tables (never dropped afterwards),
--   2. the maps are repointed to the canonical node first,
--   3. a guard raises before any delete if a map row would be left dangling,
--   4. the deletes run children-first inside this one transaction,
--   5. guards after the delete compare the spine to the reference table and
--      raise — rolling the whole thing back — on any mismatch.
-- ============================================================================

BEGIN;

-- 1. النسخ الاحتياطية ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS classification_node_bak_20270102   AS SELECT * FROM classification_node;
CREATE TABLE IF NOT EXISTS supplier_category_node_bak_20270102 AS SELECT * FROM supplier_category_node;
CREATE TABLE IF NOT EXISTS item_category_node_bak_20270102     AS SELECT * FROM item_category_node;

-- 2. إعادة توجيه الخريطتين للعُقدة القانونية ────────────────────────────────
UPDATE item_category_node m
SET node_id = good.id
FROM classification_node bad
JOIN classification_node good
  ON good.level = bad.level
 AND good.code = left(bad.code, CASE bad.level
                                  WHEN 'segment' THEN 2
                                  WHEN 'family'  THEN 4
                                  WHEN 'class'   THEN 6
                                  ELSE 8 END)
WHERE m.node_id = bad.id
  AND NOT ( (bad.level = 'segment'   AND length(bad.code) = 2)
         OR (bad.level = 'family'    AND length(bad.code) = 4)
         OR (bad.level = 'class'     AND length(bad.code) = 6)
         OR (bad.level = 'commodity' AND length(bad.code) = 8) );

UPDATE supplier_category_node m
SET node_id = good.id
FROM classification_node bad
JOIN classification_node good
  ON good.level = bad.level
 AND good.code = left(bad.code, CASE bad.level
                                  WHEN 'segment' THEN 2
                                  WHEN 'family'  THEN 4
                                  WHEN 'class'   THEN 6
                                  ELSE 8 END)
WHERE m.node_id = bad.id
  AND NOT ( (bad.level = 'segment'   AND length(bad.code) = 2)
         OR (bad.level = 'family'    AND length(bad.code) = 4)
         OR (bad.level = 'class'     AND length(bad.code) = 6)
         OR (bad.level = 'commodity' AND length(bad.code) = 8) );

-- 3. بوابة الأمان: ولا صف خريطة يفضل معلّق على عقدة غير قانونية ────────────
DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n
  FROM item_category_node m JOIN classification_node c ON c.id = m.node_id
  WHERE NOT ( (c.level = 'segment'   AND length(c.code) = 2)
           OR (c.level = 'family'    AND length(c.code) = 4)
           OR (c.level = 'class'     AND length(c.code) = 6)
           OR (c.level = 'commodity' AND length(c.code) = 8) );
  IF n > 0 THEN RAISE EXCEPTION 'item_category_node: % rows still point at a non-canonical node', n; END IF;

  SELECT count(*) INTO n
  FROM supplier_category_node m JOIN classification_node c ON c.id = m.node_id
  WHERE NOT ( (c.level = 'segment'   AND length(c.code) = 2)
           OR (c.level = 'family'    AND length(c.code) = 4)
           OR (c.level = 'class'     AND length(c.code) = 6)
           OR (c.level = 'commodity' AND length(c.code) = 8) );
  IF n > 0 THEN RAISE EXCEPTION 'supplier_category_node: % rows still point at a non-canonical node', n; END IF;
END $$;

-- 4. الحذف: الأبناء الأول ──────────────────────────────────────────────────
DELETE FROM classification_node WHERE level = 'commodity' AND length(code) <> 8;
DELETE FROM classification_node WHERE level = 'class'     AND length(code) <> 6;
DELETE FROM classification_node WHERE level = 'family'    AND length(code) <> 4;
DELETE FROM classification_node WHERE level = 'segment'   AND length(code) <> 2;

-- 5. بوابات ما بعد الحذف: مطابقة المرجع وصفر عُقد يتيمة ────────────────────
DO $$
DECLARE seg int; fam int; cls int; com int; r_seg int; r_fam int; r_cls int; r_com int; orphan int;
BEGIN
  SELECT count(*) INTO seg FROM classification_node WHERE level = 'segment';
  SELECT count(*) INTO fam FROM classification_node WHERE level = 'family';
  SELECT count(*) INTO cls FROM classification_node WHERE level = 'class';
  SELECT count(*) INTO com FROM classification_node WHERE level = 'commodity';
  SELECT count(DISTINCT left(btrim(segment_code),2)) INTO r_seg FROM unspsc_code WHERE btrim(coalesce(segment_code,'')) <> '';
  SELECT count(DISTINCT left(btrim(family_code),4))  INTO r_fam FROM unspsc_code WHERE btrim(coalesce(family_code,'')) <> '';
  SELECT count(DISTINCT left(btrim(class_code),6))   INTO r_cls FROM unspsc_code WHERE btrim(coalesce(class_code,'')) <> '';
  SELECT count(*) INTO r_com FROM unspsc_code WHERE length(btrim(code)) >= 6;
  SELECT count(*) INTO orphan FROM classification_node WHERE level <> 'segment' AND parent_id IS NULL;

  RAISE NOTICE 'spine segments % (reference %)', seg, r_seg;
  RAISE NOTICE 'spine families % (reference %)', fam, r_fam;
  RAISE NOTICE 'spine classes  % (reference %)', cls, r_cls;
  RAISE NOTICE 'spine commodities % (reference %)', com, r_com;
  RAISE NOTICE 'orphan non-segment nodes %', orphan;

  IF seg <> r_seg THEN RAISE EXCEPTION 'segments % <> reference %', seg, r_seg; END IF;
  IF fam <> r_fam THEN RAISE EXCEPTION 'families % <> reference %', fam, r_fam; END IF;
  IF cls <> r_cls THEN RAISE EXCEPTION 'classes % <> reference %', cls, r_cls; END IF;
  IF com <> r_com THEN RAISE EXCEPTION 'commodities % <> reference %', com, r_com; END IF;
  IF orphan <> 0 THEN RAISE EXCEPTION 'orphan non-segment nodes: %', orphan; END IF;
END $$;

COMMIT;

\echo '── بعد التنظيف: الشجرة ─────────────────────────────────────────────────'
SELECT level, count(*) AS nodes FROM classification_node GROUP BY level ORDER BY level;
\echo '── الخريطتان ───────────────────────────────────────────────────────────'
SELECT 'item_category_node' AS map, count(*) AS rows FROM item_category_node
UNION ALL SELECT 'supplier_category_node', count(*) FROM supplier_category_node;
\echo '── النسخ الاحتياطية (تبقى مكانها) ───────────────────────────────────────'
SELECT 'classification_node_bak_20270102' AS backup, count(*) FROM classification_node_bak_20270102
UNION ALL SELECT 'item_category_node_bak_20270102', count(*) FROM item_category_node_bak_20270102
UNION ALL SELECT 'supplier_category_node_bak_20270102', count(*) FROM supplier_category_node_bak_20270102;
