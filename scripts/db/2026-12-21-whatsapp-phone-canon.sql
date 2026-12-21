-- Store the canonical number on every WhatsApp message.
--
-- Why: the linking layer compared `v.phone = wa_canon_phone(w.phone)`. A
-- function call on a column cannot use an index, so every summary read and
-- rewrote the phone of the whole 10k-message history, and the numbers counter
-- timed out at 20s on live whenever the database was busy. With this column the
-- same join is `v.phone = w.phone_canon`, an index lookup, and the summary
-- answers in ~80ms under the same load.
--
-- Safe to re-run. Run this BEFORE deploying the build that reads phone_canon:
-- the column is additive and the old build ignores it.
SET lock_timeout = '5s';
ALTER TABLE whatsapp_chats
  ADD COLUMN IF NOT EXISTS phone_canon TEXT
  GENERATED ALWAYS AS (wa_canon_phone(phone)) STORED;
RESET lock_timeout;

-- CONCURRENTLY so building the index never blocks a write to the messages table.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_wa_chats_phone_canon
  ON whatsapp_chats (phone_canon);
