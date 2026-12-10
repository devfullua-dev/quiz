-- Гра на телефоні: діагностика межі довіри до часу і один учасник на пристрій у грі
-- (повернення з того самого телефону = відновлення, а не новий учасник; основа бану після видалення).
ALTER TABLE answers ADD COLUMN client_elapsed_ms int;
-- in_time | grace: чи відповідь прийнята в межах 5 с мережевого допуску
ALTER TABLE answers ADD COLUMN accept_note text;
CREATE UNIQUE INDEX players_game_device_uniq ON players (game_id, device_id);
