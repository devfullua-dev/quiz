-- Редактор з автозбереженням: чернетки зберігаються навіть незавершеними (порожній текст під час набору),
-- а готовність до запуску гри перевіряє validateQuestion. Ідемпотентне створення/копіювання вікторини
-- (подвійний клік не створює дві копії) і картинки в БД (спільні для обох інстансів).

ALTER TABLE questions DROP CONSTRAINT IF EXISTS questions_text_check;
ALTER TABLE questions ADD CONSTRAINT questions_text_len CHECK (length(text) <= 500);
ALTER TABLE questions ADD CONSTRAINT questions_options_array CHECK (jsonb_typeof(options) = 'array' AND jsonb_array_length(options) <= 6);

ALTER TABLE quizzes DROP CONSTRAINT IF EXISTS quizzes_title_check;
ALTER TABLE quizzes ADD CONSTRAINT quizzes_title_len CHECK (length(title) <= 200);

ALTER TABLE quizzes ADD COLUMN create_key text;
CREATE UNIQUE INDEX quizzes_owner_create_key ON quizzes (owner_id, create_key) WHERE create_key IS NOT NULL;

CREATE TABLE images (
  id          uuid PRIMARY KEY,
  owner_id    int NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  mime        text NOT NULL CHECK (mime IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp')),
  size        int NOT NULL CHECK (size > 0 AND size <= 2097152),
  data        bytea NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
