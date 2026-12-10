-- Вікторина: початкова схема.
-- Принципи:
--  * шаблон вікторини (quizzes/questions) і запущена гра (games/game_questions) розділені:
--    при старті гри питання КОПІЮЮТЬСЯ у game_questions, тож правка шаблону не змінює гру;
--  * інваріанти "рівно один раз" закріплені унікальними індексами (одна відповідь на питання,
--    унікальне ім'я в грі, один активний код гри);
--  * усі часові мітки — серверні (timestamptz); клієнтський час лише логуються.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE hosts (
  id          serial PRIMARY KEY,
  slug        text NOT NULL UNIQUE,
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TYPE question_kind AS ENUM ('single', 'multi', 'number', 'order');

CREATE TABLE quizzes (
  id           serial PRIMARY KEY,
  owner_id     int REFERENCES hosts(id) ON DELETE CASCADE,         -- NULL: публічна бібліотечна вікторина
  title        text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  topic        text NOT NULL DEFAULT '' CHECK (length(topic) <= 100),
  is_public    boolean NOT NULL DEFAULT false,
  copied_from  int REFERENCES quizzes(id) ON DELETE SET NULL,
  seed_key     text UNIQUE,
  version      int NOT NULL DEFAULT 1,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (is_public OR owner_id IS NOT NULL)
);
CREATE INDEX quizzes_owner_idx ON quizzes (owner_id, updated_at DESC);
CREATE INDEX quizzes_public_title_trgm ON quizzes USING gin (lower(title) gin_trgm_ops) WHERE is_public;
CREATE INDEX quizzes_public_topic_trgm ON quizzes USING gin (lower(topic) gin_trgm_ops) WHERE is_public;

-- options: масив рядків. correct:
--   single  -> [i]                 (2..4 варіанти)
--   multi   -> [i, j, ...]         (2..6 варіантів, >= 1 правильний)
--   order   -> [i0, i1, ...]       перестановка індексів options у правильному порядку (3..5 пунктів)
--   number  -> {"value": n, "tolerance": t}
CREATE TABLE questions (
  id              serial PRIMARY KEY,
  quiz_id         int NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE,
  position        int NOT NULL CHECK (position >= 0),
  kind            question_kind NOT NULL,
  text            text NOT NULL CHECK (length(text) BETWEEN 1 AND 500),
  options         jsonb NOT NULL DEFAULT '[]'::jsonb,
  correct         jsonb NOT NULL,
  time_limit_sec  int NOT NULL CHECK (time_limit_sec BETWEEN 5 AND 120),
  image_url       text,
  version         int NOT NULL DEFAULT 1,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT questions_quiz_position UNIQUE (quiz_id, position) DEFERRABLE INITIALLY DEFERRED
);

CREATE TYPE game_status AS ENUM ('lobby', 'question', 'reveal', 'paused', 'finished');

CREATE TABLE games (
  id                    serial PRIMARY KEY,
  quiz_id               int REFERENCES quizzes(id) ON DELETE SET NULL,
  host_id               int NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  title                 text NOT NULL,
  code                  char(6) NOT NULL CHECK (code ~ '^[0-9]{6}$'),
  status                game_status NOT NULL DEFAULT 'lobby',
  join_open             boolean NOT NULL DEFAULT true,
  current_idx           int NOT NULL DEFAULT -1,
  question_count        int NOT NULL CHECK (question_count > 0),
  question_started_at   timestamptz,
  question_deadline_at  timestamptz,
  paused_remaining_ms   int,
  paused_from           game_status,
  state_version         bigint NOT NULL DEFAULT 0,
  controller_id         text,
  controller_seen_at    timestamptz,
  last_host_action_at   timestamptz NOT NULL DEFAULT now(),
  started_at            timestamptz,
  finished_at           timestamptz,
  finish_reason         text,
  seed_key              text UNIQUE,
  created_at            timestamptz NOT NULL DEFAULT now()
);
-- Код унікальний лише серед незавершених ігор.
CREATE UNIQUE INDEX games_active_code ON games (code) WHERE status <> 'finished';
CREATE INDEX games_host_idx ON games (host_id, created_at DESC);
CREATE INDEX games_deadline_idx ON games (question_deadline_at) WHERE status = 'question';

-- Знімок питань у момент старту гри.
CREATE TABLE game_questions (
  game_id             int NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  idx                 int NOT NULL CHECK (idx >= 0),
  source_question_id  int,
  kind                question_kind NOT NULL,
  text                text NOT NULL,
  options             jsonb NOT NULL,
  correct             jsonb NOT NULL,
  time_limit_sec      int NOT NULL CHECK (time_limit_sec BETWEEN 5 AND 120),
  image_url           text,
  started_at          timestamptz,
  deadline_at         timestamptz,
  ended_at            timestamptz,
  PRIMARY KEY (game_id, idx)
);

CREATE TABLE players (
  id             serial PRIMARY KEY,
  game_id        int NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  name           text NOT NULL CHECK (length(name) BETWEEN 1 AND 32),
  name_key       text NOT NULL,
  device_id      text NOT NULL,
  token_hash     text NOT NULL UNIQUE,
  score          int NOT NULL DEFAULT 0 CHECK (score >= 0),
  streak         int NOT NULL DEFAULT 0 CHECK (streak >= 0),
  correct_count  int NOT NULL DEFAULT 0 CHECK (correct_count >= 0),
  kicked_at      timestamptz,
  joined_at      timestamptz NOT NULL DEFAULT now(),
  last_seen_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT players_unique_name UNIQUE (game_id, name_key)
);
CREATE INDEX players_game_score_idx ON players (game_id, score DESC);

-- Заборона повертатися з того самого телефону після видалення ведучим.
CREATE TABLE game_bans (
  game_id     int NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  device_id   text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (game_id, device_id)
);

-- Коли питання вперше з'явилося у конкретного учасника (серверний час) — основа для очок за швидкість.
CREATE TABLE question_views (
  game_id    int NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  player_id  int NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  idx        int NOT NULL,
  shown_at   timestamptz NOT NULL,
  PRIMARY KEY (player_id, idx)
);

CREATE TABLE answers (
  id           bigserial PRIMARY KEY,
  game_id      int NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  player_id    int NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  idx          int NOT NULL,
  payload      jsonb NOT NULL,
  is_correct   boolean NOT NULL,
  points       int NOT NULL CHECK (points >= 0),
  streak       int NOT NULL CHECK (streak >= 0),
  shown_at     timestamptz NOT NULL,
  received_at  timestamptz NOT NULL,
  elapsed_ms   int NOT NULL CHECK (elapsed_ms >= 0),
  client_ts    bigint,
  request_id   text,
  CONSTRAINT answers_one_per_question UNIQUE (player_id, idx)
);
CREATE INDEX answers_game_idx ON answers (game_id, idx);
CREATE INDEX answers_received_idx ON answers (received_at);
