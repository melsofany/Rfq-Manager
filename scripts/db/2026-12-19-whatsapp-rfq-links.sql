-- WhatsApp linking layer — backfill of the history that existed before it.
--
-- Idempotent: every statement only touches rows that have no link / no supplier
-- yet, so it can be re-run at any time. The same rules are implemented in
-- artifacts/api-server/src/shared/whatsapp-rfq-link.ts for messages that arrive
-- after the deploy; this script is the historical pass.
--
--   psql "$DATABASE_URL" -f scripts/db/2026-12-19-whatsapp-rfq-links.sql
--
-- Nothing here sends anything: it only reads the messages already recorded.

BEGIN;

-- The normaliser and the number→supplier view are created by init-db at boot;
-- repeated here so the script also works against a database that has not booted
-- the new build yet.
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

-- The number→supplier map is MATERIALISED: splitting every supplier's phone
-- fields is cheap once and ruinous per request (as a plain view the summary
-- endpoint timed out at 20s on live). The view name every caller uses stays a
-- thin wrapper over the map, and a statement trigger on suppliers rebuilds it.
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
CREATE OR REPLACE VIEW whatsapp_supplier_numbers AS
  SELECT phone, supplier_id FROM whatsapp_supplier_numbers_mv;

CREATE OR REPLACE FUNCTION wa_refresh_supplier_numbers() RETURNS trigger AS $wa$
BEGIN
  REFRESH MATERIALIZED VIEW whatsapp_supplier_numbers_mv;
  RETURN NULL;
END
$wa$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS wa_supplier_numbers_refresh ON suppliers;
CREATE TRIGGER wa_supplier_numbers_refresh
  AFTER INSERT OR UPDATE OF phone, phone2 OR DELETE ON suppliers
  FOR EACH STATEMENT EXECUTE FUNCTION wa_refresh_supplier_numbers();

REFRESH MATERIALIZED VIEW whatsapp_supplier_numbers_mv;

-- Same shape as the init-db block, so this script also works before the new
-- build has booted once.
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

-- 1. Outbound: the request number printed in the message we sent.
INSERT INTO whatsapp_rfq_links (message_id, rfq_id, method, confidence)
SELECT c.id, r.id, 'body', 'exact'
FROM whatsapp_chats c
JOIN rfq r ON r.internal_rfq_no = upper(substring(c.body from 'CRQ-[0-9]{4}-[0-9]{6}'))
WHERE c.direction = 'outbound'
  AND c.body ~ 'CRQ-[0-9]{4}-[0-9]{6}'
  AND NOT EXISTS (SELECT 1 FROM whatsapp_rfq_links l WHERE l.message_id = c.id)
ON CONFLICT (message_id) DO NOTHING;

-- 2. Inbound: a message quoting one we linked follows the quote …
WITH sends AS (
  SELECT c.id, c.phone, c.created_at, l.rfq_id
  FROM whatsapp_chats c
  JOIN whatsapp_rfq_links l ON l.message_id = c.id
  WHERE c.direction = 'outbound'
),
quoted AS (
  SELECT i.id AS message_id, l.rfq_id
  FROM whatsapp_chats i
  JOIN whatsapp_chats q ON q.phone = i.phone AND q.wa_message_id = i.reply_to_message_id
  JOIN whatsapp_rfq_links l ON l.message_id = q.id
  WHERE i.direction = 'inbound'
)
INSERT INTO whatsapp_rfq_links (message_id, rfq_id, method, confidence)
SELECT i.id, q.rfq_id, 'quoted', 'exact'
FROM whatsapp_chats i
JOIN quoted q ON q.message_id = i.id
WHERE NOT EXISTS (SELECT 1 FROM whatsapp_rfq_links l WHERE l.message_id = i.id)
ON CONFLICT (message_id) DO NOTHING;

-- … otherwise the last request sent to that number, within the reply window.
-- Several requests that week keep the last one but are marked «medium»: the
-- supplier answered something, and we say which one we think it was.
WITH sends AS (
  SELECT c.phone, c.created_at, l.rfq_id
  FROM whatsapp_chats c
  JOIN whatsapp_rfq_links l ON l.message_id = c.id
  WHERE c.direction = 'outbound'
),
decided AS (
  SELECT
    i.id AS message_id,
    last.rfq_id,
    CASE WHEN win.distinct_rfqs <= 1 THEN 'high' ELSE 'medium' END AS confidence
  FROM whatsapp_chats i
  JOIN LATERAL (
    SELECT s.rfq_id, s.created_at
    FROM sends s
    WHERE s.phone = i.phone AND s.created_at < i.created_at
    ORDER BY s.created_at DESC
    LIMIT 1
  ) last ON last.created_at >= i.created_at - interval '30 days'
  JOIN LATERAL (
    SELECT count(DISTINCT s2.rfq_id) AS distinct_rfqs
    FROM sends s2
    WHERE s2.phone = i.phone
      AND s2.created_at < i.created_at
      AND s2.created_at >= i.created_at - interval '7 days'
  ) win ON true
  WHERE i.direction = 'inbound'
    AND NOT EXISTS (SELECT 1 FROM whatsapp_rfq_links l WHERE l.message_id = i.id)
)
INSERT INTO whatsapp_rfq_links (message_id, rfq_id, method, confidence)
SELECT message_id, rfq_id, 'reply_to_last_send', confidence
FROM decided
ON CONFLICT (message_id) DO NOTHING;

-- 3. The supplier on messages whose number we know.
--    Both directions: «we sent to X» and «X replied» are the same fact.
UPDATE whatsapp_chats c
SET supplier_id = l.supplier_id
FROM whatsapp_phone_links l
WHERE c.supplier_id IS NULL
  AND l.status = 'linked'
  AND l.supplier_id IS NOT NULL
  AND l.phone = wa_canon_phone(c.phone);

UPDATE whatsapp_chats c
SET supplier_id = v.supplier_id
FROM whatsapp_supplier_numbers v
WHERE c.supplier_id IS NULL
  AND v.phone = wa_canon_phone(c.phone);

COMMIT;

-- What the pass produced.
SELECT
  (SELECT count(*) FROM whatsapp_chats) AS messages,
  (SELECT count(*) FROM whatsapp_rfq_links) AS linked,
  (SELECT count(*) FROM whatsapp_rfq_links l JOIN whatsapp_chats c ON c.id = l.message_id
     WHERE c.direction = 'inbound') AS linked_inbound,
  (SELECT count(*) FROM whatsapp_chats WHERE direction = 'inbound'
     AND id NOT IN (SELECT message_id FROM whatsapp_rfq_links)) AS inbound_unlinked,
  (SELECT count(DISTINCT rfq_id) FROM whatsapp_rfq_links) AS rfqs_covered,
  (SELECT count(DISTINCT phone) FROM whatsapp_chats) AS numbers,
  (SELECT count(*) FROM (
     SELECT w.phone FROM whatsapp_chats w
     LEFT JOIN whatsapp_supplier_numbers v ON v.phone = wa_canon_phone(w.phone)
     LEFT JOIN whatsapp_phone_links l ON l.phone = wa_canon_phone(w.phone)
     GROUP BY w.phone, v.supplier_id
     HAVING NOT bool_or(w.supplier_id IS NOT NULL) AND v.supplier_id IS NULL
        AND coalesce(max(l.status), '') <> 'dismissed'
   ) u) AS numbers_unlinked;

-- Re-run note: safe to execute again; every statement only touches rows with no link / no supplier yet.
