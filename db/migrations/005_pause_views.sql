-- Pause time that passed AFTER a participant first saw the question. Resume shifts shown_at by the
-- pause (it must not eat speed points), but the phone's monotonic timer kept running through it:
-- the +5 s network-grace check subtracts this from the phone's claim to compare like with like.
ALTER TABLE question_views ADD COLUMN paused_ms int NOT NULL DEFAULT 0 CHECK (paused_ms >= 0);
