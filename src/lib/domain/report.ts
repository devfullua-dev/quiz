import { db, streamRows } from "../db";
import type { GameStatus } from "./engine";
import type { AnswerPayload, CorrectKey, QuestionKind } from "./questions";

/** Game report for its host (/games/[id]) and the streaming CSV export of every answer. */
export interface GameSummary {
  id: number;
  title: string;
  code: string;
  status: GameStatus;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  finishReason: string | null;
  questionCount: number;
  players: number;
  kicked: number;
  answers: number;
}

export interface ReportPlayer {
  rank: number | null;
  name: string;
  score: number;
  correct: number;
  answered: number;
  kicked: boolean;
}

export interface ReportQuestion {
  idx: number;
  kind: QuestionKind;
  text: string;
  timeLimitSec: number;
  answered: number;
  correct: number;
  avgElapsedMs: number | null;
  avgPoints: number | null;
}

export interface GameReport {
  game: GameSummary;
  players: ReportPlayer[];
  questions: ReportQuestion[];
}

export async function gameReport(hostId: number, gameId: number): Promise<GameReport | null> {
  const games = await db.read<GameSummary>(
    "report.game",
    `SELECT g.id, g.title, g.code, g.status, g.created_at AS "createdAt", g.started_at AS "startedAt", g.finished_at AS "finishedAt",
            g.finish_reason AS "finishReason", g.question_count AS "questionCount",
            (SELECT count(*)::int FROM players p WHERE p.game_id = g.id AND p.kicked_at IS NULL) AS players,
            (SELECT count(*)::int FROM players p WHERE p.game_id = g.id AND p.kicked_at IS NOT NULL) AS kicked,
            (SELECT count(*)::int FROM answers a WHERE a.game_id = g.id) AS answers
     FROM games g WHERE g.id = $1 AND g.host_id = $2`,
    [gameId, hostId],
  );
  const game = games[0];
  if (!game) return null;
  const [players, questions] = await Promise.all([
    db.read<ReportPlayer>(
      "report.players",
      `SELECT CASE WHEN p.kicked_at IS NULL THEN rank() OVER (PARTITION BY p.kicked_at IS NULL ORDER BY p.score DESC)::int END AS rank,
              p.name, p.score, p.correct_count AS correct,
              (SELECT count(*)::int FROM answers a WHERE a.player_id = p.id) AS answered, p.kicked_at IS NOT NULL AS kicked
       FROM players p WHERE p.game_id = $1
       ORDER BY p.kicked_at IS NOT NULL, p.score DESC, p.joined_at, p.id`,
      [gameId],
    ),
    db.read<ReportQuestion>(
      "report.questions",
      `SELECT gq.idx, gq.kind, gq.text, gq.time_limit_sec AS "timeLimitSec",
              count(a.id)::int AS answered, count(a.id) FILTER (WHERE a.is_correct)::int AS correct,
              round(avg(a.elapsed_ms))::int AS "avgElapsedMs", round(avg(a.points))::int AS "avgPoints"
       FROM game_questions gq LEFT JOIN answers a ON a.game_id = gq.game_id AND a.idx = gq.idx
       WHERE gq.game_id = $1 GROUP BY gq.idx, gq.kind, gq.text, gq.time_limit_sec ORDER BY gq.idx`,
      [gameId],
    ),
  ]);
  return { game, players, questions };
}

export interface MyGame {
  id: number;
  title: string;
  code: string;
  status: GameStatus;
  createdAt: string;
  players: number;
}

export async function listMyGames(hostId: number, limit = 20): Promise<MyGame[]> {
  return db.read<MyGame>(
    "report.my_games",
    `SELECT g.id, g.title, g.code, g.status, g.created_at AS "createdAt",
            (SELECT count(*)::int FROM players p WHERE p.game_id = g.id AND p.kicked_at IS NULL) AS players
     FROM games g WHERE g.host_id = $1 ORDER BY (g.status <> 'finished') DESC, g.created_at DESC, g.id DESC LIMIT $2`,
    [hostId, limit],
  );
}

// ------------------------------------------------------------------ CSV

export const CSV_HEADER = [
  "Учасник",
  "Статус учасника",
  "№ питання",
  "Питання",
  "Тип",
  "Відповідь",
  "Правильна відповідь",
  "Правильно",
  "Бали",
  "Серія",
  "Час відповіді, мс",
  "Отримано (UTC)",
  "Прийнято",
  "Зсув годинника телефона, мс",
];

interface CsvRow {
  name: string;
  kicked: boolean;
  idx: number;
  text: string;
  kind: QuestionKind;
  options: string[];
  correct_key: CorrectKey;
  payload: AnswerPayload;
  is_correct: boolean;
  points: number;
  streak: number;
  elapsed_ms: number;
  received_at: Date;
  accept_note: string | null;
  skew_ms: string | null;
}

/** RFC 4180 field; also neutralises spreadsheet formulas in user-provided text (names, answers). */
export function csvField(v: string | number | boolean | null): string {
  if (v === null) return "";
  let s = String(v);
  if (typeof v === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const csvLine = (fields: (string | number | boolean | null)[]): string => fields.map(csvField).join(",") + "\r\n";

function answerText(kind: QuestionKind, options: string[], p: AnswerPayload | CorrectKey): string {
  if (Array.isArray(p)) return p.map((i) => options[i] ?? `#${i}`).join(kind === "order" ? " → " : "; ");
  if ("tolerance" in p) return p.tolerance > 0 ? `${p.value} ±${p.tolerance}` : String(p.value);
  if (p.kind === "number") return String(p.value);
  return p.indexes.map((i) => options[i] ?? `#${i}`).join(kind === "order" ? " → " : "; ");
}

const KIND_UA: Record<QuestionKind, string> = { single: "один варіант", multi: "кілька варіантів", number: "число", order: "порядок" };

/** Extra leading columns of the host-wide export (answers of many games in one file). */
export const PERIOD_CSV_HEADER = ["Гра", "Код", "Вікторина", "Початок гри (UTC)", ...CSV_HEADER];

const CSV_SELECT = `SELECT p.name, p.kicked_at IS NOT NULL AS kicked, a.idx, gq.text, gq.kind, gq.options, gq.correct AS correct_key, a.payload,
            a.is_correct, a.points, a.streak, a.elapsed_ms, a.received_at, a.accept_note,
            (a.client_ts - (extract(epoch FROM a.received_at) * 1000)::bigint)::text AS skew_ms,
            g.id AS game_id, g.code, g.title AS game_title, coalesce(g.started_at, g.created_at) AS game_started_at
     FROM answers a
     JOIN players p ON p.id = a.player_id
     JOIN game_questions gq ON gq.game_id = a.game_id AND gq.idx = a.idx
     JOIN games g ON g.id = a.game_id`;

/**
 * CSV produced batch by batch from a server-side cursor on the export pool: constant memory
 * whatever the size, and a slow download never takes a connection the running games need.
 */
async function* csvFrom(name: string, where: string, params: unknown[], withGame: boolean, batch: number): AsyncGenerator<string, void, void> {
  yield "\uFEFF" + csvLine(withGame ? PERIOD_CSV_HEADER : CSV_HEADER); // BOM: Excel opens UTF-8 correctly
  for await (const chunk of streamRows<CsvRow & PeriodCols>(name, `${CSV_SELECT} WHERE ${where}`, params, batch)) {
    let out = "";
    for (const r of chunk) {
      const game = withGame ? [r.game_id, r.code, r.game_title, r.game_started_at.toISOString()] : [];
      out += csvLine([
        ...game,
        r.name,
        r.kicked ? "видалений" : "",
        r.idx + 1,
        r.text,
        KIND_UA[r.kind],
        answerText(r.kind, r.options, r.payload),
        answerText(r.kind, r.options, r.correct_key),
        r.is_correct ? "так" : "ні",
        r.points,
        r.streak,
        r.elapsed_ms,
        r.received_at.toISOString(),
        r.accept_note === "grace" ? "у межах +5 с" : "вчасно",
        r.skew_ms === null ? null : Number(r.skew_ms),
      ]);
    }
    yield out;
  }
}

interface PeriodCols {
  game_id: number;
  code: string;
  game_title: string;
  game_started_at: Date;
}

/** Every answer of one game. Ownership must be checked by the caller. */
export function answersCsv(gameId: number, batch = 500): AsyncGenerator<string, void, void> {
  return csvFrom("report.csv", "a.game_id = $1 ORDER BY a.idx, a.received_at, a.id", [gameId], false, batch);
}

/**
 * Every answer received in [fromMs, toMs) in ALL games of this host, historical ones included.
 * The host filter is part of the query itself: another host's answers can never be in the file.
 */
export function hostAnswersCsv(hostId: number, fromMs: number, toMs: number, batch = 500): AsyncGenerator<string, void, void> {
  return csvFrom(
    "report.csv_period",
    `g.host_id = $1 AND a.received_at >= to_timestamp($2 / 1000.0) AND a.received_at < to_timestamp($3 / 1000.0)
     ORDER BY a.received_at, a.id`,
    [hostId, fromMs, toMs],
    true,
    batch,
  );
}
