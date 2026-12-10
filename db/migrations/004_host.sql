-- Пауза: момент початку (на відновленні час паузи не рахується учасникам у швидкість).
ALTER TABLE games ADD COLUMN paused_at timestamptz;
-- Пошук гри для великого екрана за кодом (у т. ч. завершеної).
CREATE INDEX games_code_idx ON games (code, created_at DESC);
-- Автозавершення ігор без дій ведучого.
CREATE INDEX games_inactive_idx ON games (last_host_action_at) WHERE status <> 'finished';
