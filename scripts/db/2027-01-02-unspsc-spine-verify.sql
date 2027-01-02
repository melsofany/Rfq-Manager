-- ============================================================================
-- التحقق من المرحلة الأولى: شجرة UNSPSC واحدة
-- Verification for the UNSPSC spine, phase 1 (init-db.ts, insert-only).
--
-- Run against the deployed database:
--   psql "$DATABASE_URL" -f scripts/db/2027-01-02-unspsc-spine-verify.sql
--
-- Section A proves the spine is complete and matches the reference table.
-- Section B proves both maps are populated and names what is deliberately left
-- unmapped (the human decisions).
-- Section C lists the operational row counts that phase 1 must NOT have moved.
-- ============================================================================

\echo '── A. الشجرة / the spine ───────────────────────────────────────────────'
SELECT 'A1 segment nodes'      AS check, count(*)::text AS value FROM classification_node WHERE level = 'segment'
UNION ALL SELECT 'A1 family nodes',      count(*)::text FROM classification_node WHERE level = 'family'
UNION ALL SELECT 'A1 class nodes',       count(*)::text FROM classification_node WHERE level = 'class'
UNION ALL SELECT 'A1 commodity nodes',   count(*)::text FROM classification_node WHERE level = 'commodity'
UNION ALL SELECT 'A1 reference segments',  count(DISTINCT left(btrim(segment_code),2))::text FROM unspsc_code WHERE btrim(coalesce(segment_code,'')) <> ''
UNION ALL SELECT 'A1 reference families',  count(DISTINCT left(btrim(family_code),4))::text  FROM unspsc_code WHERE btrim(coalesce(family_code,'')) <> ''
UNION ALL SELECT 'A1 reference classes',   count(DISTINCT left(btrim(class_code),6))::text   FROM unspsc_code WHERE btrim(coalesce(class_code,'')) <> ''
UNION ALL SELECT 'A1 reference commodities', count(*)::text FROM unspsc_code WHERE length(btrim(code)) >= 6
UNION ALL SELECT 'A2 nodes with no parent (must be segments only)', count(*)::text FROM classification_node WHERE parent_id IS NULL AND level <> 'segment'
UNION ALL SELECT 'A2 family nodes with no parent', count(*)::text FROM classification_node WHERE parent_id IS NULL AND level = 'family'
UNION ALL SELECT 'A2 nodes with an Arabic name', count(*)::text FROM classification_node WHERE title_ar IS NOT NULL;

\echo '── B. الخريطتان / the two maps ─────────────────────────────────────────'
SELECT 'B1 item categories mapped' AS check, count(*)::text AS value FROM item_category_node
UNION ALL SELECT 'B1 ... by segment code',  count(*)::text FROM item_category_node WHERE method = 'segment-code'
UNION ALL SELECT 'B1 ... by class code',    count(*)::text FROM item_category_node WHERE method = 'class-code'
UNION ALL SELECT 'B1 ... by derived family', count(*)::text FROM item_category_node WHERE method = 'family-derived'
UNION ALL SELECT 'B1 ... by decision',      count(*)::text FROM item_category_node WHERE method = 'decision'
UNION ALL SELECT 'B2 live item categories with NO node', count(*)::text FROM item_categories c WHERE c.deleted_at IS NULL AND c.id NOT IN (SELECT category_id FROM item_category_node)
UNION ALL SELECT 'B3 supplier categories mapped', count(*)::text FROM supplier_category_node
UNION ALL SELECT 'B3 ... by name',          count(*)::text FROM supplier_category_node WHERE method = 'name'
UNION ALL SELECT 'B3 ... name, family without a code yet', count(*)::text FROM supplier_category_node WHERE method = 'name-needs-family-code'
UNION ALL SELECT 'B3 ... by decision',      count(*)::text FROM supplier_category_node WHERE method = 'decision'
UNION ALL SELECT 'B4 live supplier categories with NO node (the decisions)', count(*)::text FROM supplier_categories s WHERE s.deleted_at IS NULL AND s.is_active AND s.id NOT IN (SELECT category_id FROM supplier_category_node);

\echo '── C. الصفوف التشغيلية: لازم تكون زي ما كانت / operational rows: unchanged ──'
SELECT 'C1 item_categories (all rows)' AS check, count(*)::text AS value FROM item_categories
UNION ALL SELECT 'C1 item_categories (live)',  count(*)::text FROM item_categories WHERE deleted_at IS NULL
UNION ALL SELECT 'C2 supplier_categories (all rows)', count(*)::text FROM supplier_categories
UNION ALL SELECT 'C2 supplier_categories (live)',     count(*)::text FROM supplier_categories WHERE deleted_at IS NULL
UNION ALL SELECT 'C3 customer_rfq_items',  count(*)::text FROM customer_rfq_items
UNION ALL SELECT 'C4 rfq_item_assignments', count(*)::text FROM rfq_item_assignments
UNION ALL SELECT 'C5 employee_categories', count(*)::text FROM employee_categories
UNION ALL SELECT 'C6 suppliers',           count(*)::text FROM suppliers
UNION ALL SELECT 'C7 item_master',         count(*)::text FROM item_master;

\echo '── D. الدليل على مستوى الصف: صفر صف تشغيلي كُتب في معاملة الهجرة ─────────'
-- Every row the spine transaction touched carries that transaction's xid. If a
-- row of an operational table had been written by the same transaction, this
-- count would not be zero.
SELECT 'D1 item_categories written by the spine transaction' AS check, count(*)::text AS value
  FROM item_categories c WHERE EXISTS (SELECT 1 FROM classification_node n WHERE n.xmin = c.xmin)
UNION ALL SELECT 'D1 supplier_categories written by the spine transaction', count(*)::text
  FROM supplier_categories c WHERE EXISTS (SELECT 1 FROM classification_node n WHERE n.xmin = c.xmin)
UNION ALL SELECT 'D1 customer_rfq_items written by the spine transaction', count(*)::text
  FROM customer_rfq_items c WHERE EXISTS (SELECT 1 FROM classification_node n WHERE n.xmin = c.xmin)
UNION ALL SELECT 'D1 rfq_item_assignments written by the spine transaction', count(*)::text
  FROM rfq_item_assignments c WHERE EXISTS (SELECT 1 FROM classification_node n WHERE n.xmin = c.xmin)
UNION ALL SELECT 'D1 employee_categories written by the spine transaction', count(*)::text
  FROM employee_categories c WHERE EXISTS (SELECT 1 FROM classification_node n WHERE n.xmin = c.xmin);
