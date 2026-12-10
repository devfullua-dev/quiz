import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seed } from "../scripts/seed";
import { evaluate, validateQuestion, type AnswerPayload, type QuestionDef } from "../src/lib/domain/questions";
import { score } from "../src/lib/domain/scoring";

const url = process.env.TEST_DATABASE_URL as string;
let c: Client;

async function counts(): Promise<Record<string, number>> {
  const tables = ["hosts", "quizzes", "questions", "games", "game_questions", "players", "question_views", "answers"];
  const out: Record<string, number> = {};
  for (const t of tables) {
    const r = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${t}`);
    out[t] = Number(r.rows[0]?.n);
  }
  return out;
}

beforeAll(async () => {
  c = new Client({ connectionString: url });
  await c.connect();
});
afterAll(async () => {
  await c.end();
});

// Other test files create quizzes and games of their own, so checks are scoped to seeded rows (seed_key).
describe("seed: data volume", () => {
  it("has 5 hosts with 3–5 quizzes each, 10 questions per quiz", async () => {
    const hosts = await c.query<{ id: number; n: string }>(
      "SELECT h.id, count(q.id)::text AS n FROM hosts h LEFT JOIN quizzes q ON q.owner_id = h.id AND q.seed_key IS NOT NULL GROUP BY h.id",
    );
    expect(hosts.rows).toHaveLength(5);
    for (const h of hosts.rows) {
      expect(Number(h.n)).toBeGreaterThanOrEqual(3);
      expect(Number(h.n)).toBeLessThanOrEqual(5);
    }
    const perQuiz = await c.query<{ n: string }>("SELECT count(*)::text AS n FROM questions q JOIN quizzes z ON z.id = q.quiz_id WHERE z.seed_key IS NOT NULL GROUP BY q.quiz_id");
    expect(perQuiz.rows.every((r) => r.n === "10")).toBe(true);
  });

  it("has 10 public quizzes", async () => {
    const r = await c.query<{ n: string }>("SELECT count(*)::text AS n FROM quizzes WHERE is_public AND seed_key IS NOT NULL");
    expect(Number(r.rows[0]?.n)).toBe(10);
  });

  it("has 50 finished games with ~2 000 answers", async () => {
    const g = await c.query<{ n: string; finished: string }>("SELECT count(*)::text AS n, count(*) FILTER (WHERE status = 'finished')::text AS finished FROM games WHERE seed_key IS NOT NULL");
    expect(Number(g.rows[0]?.n)).toBe(50);
    expect(Number(g.rows[0]?.finished)).toBe(50);
    const a = await c.query<{ n: string }>("SELECT count(*)::text AS n FROM answers a JOIN games g ON g.id = a.game_id WHERE g.seed_key IS NOT NULL");
    const n = Number(a.rows[0]?.n);
    expect(n).toBeGreaterThanOrEqual(1800);
    expect(n).toBeLessThanOrEqual(2200);
  });
});

describe("seed: idempotency", () => {
  it("a second (and third) run inserts nothing and changes nothing", async () => {
    const before = await counts();
    const sums = await c.query("SELECT sum(score)::text AS s FROM players");
    const r1 = await seed({ databaseUrl: url });
    const r2 = await seed({ databaseUrl: url });
    expect(r1).toEqual({ hosts: 0, quizzes: 0, games: 0, answers: 0 });
    expect(r2).toEqual(r1);
    expect(await counts()).toEqual(before);
    expect((await c.query("SELECT sum(score)::text AS s FROM players")).rows).toEqual(sums.rows);
  });

  it("does not overwrite a quiz the host edited after seeding", async () => {
    const q = await c.query<{ id: number }>("SELECT id FROM quizzes WHERE seed_key = 'quiz:olena:0'");
    const id = q.rows[0]?.id;
    await c.query("UPDATE quizzes SET title = 'Моя назва' WHERE id = $1", [id]);
    await seed({ databaseUrl: url });
    const after = await c.query<{ title: string }>("SELECT title FROM quizzes WHERE id = $1", [id]);
    expect(after.rows[0]?.title).toBe("Моя назва");
  });

  it("concurrent runs (two containers starting) do not double-seed", async () => {
    const before = await counts();
    await Promise.all([seed({ databaseUrl: url }), seed({ databaseUrl: url })]);
    expect(await counts()).toEqual(before);
  });
});

describe("seed: correctness", () => {
  it("every question is valid for its kind (2–4 options single, 3–5 order, time 5–120 s)", async () => {
    const rows = await c.query<{ kind: QuestionDef["kind"]; text: string; options: string[]; correct: QuestionDef["correct"]; time_limit_sec: number; image_url: string | null }>(
      "SELECT q.kind, q.text, q.options, q.correct, q.time_limit_sec, q.image_url FROM questions q JOIN quizzes z ON z.id = q.quiz_id WHERE z.seed_key IS NOT NULL",
    );
    const kinds = new Set<string>();
    for (const r of rows.rows) {
      kinds.add(r.kind);
      const errs = validateQuestion({ kind: r.kind, text: r.text, options: r.options, correct: r.correct, timeLimitSec: r.time_limit_sec, imageUrl: r.image_url });
      expect(errs, `${r.kind}: ${r.text}`).toEqual([]);
    }
    expect([...kinds].sort()).toEqual(["multi", "number", "order", "single"]);
  });

  it("games use 6-digit codes and a frozen copy of the quiz questions", async () => {
    const bad = await c.query("SELECT id FROM games WHERE code !~ '^[0-9]{6}$'");
    expect(bad.rowCount).toBe(0);
    const mismatch = await c.query(
      "SELECT g.id FROM games g WHERE (SELECT count(*) FROM game_questions gq WHERE gq.game_id = g.id) <> g.question_count",
    );
    expect(mismatch.rowCount).toBe(0);
  });

  it("players have unique names per game and at most one answer per question", async () => {
    const dupNames = await c.query("SELECT game_id FROM players GROUP BY game_id, name_key HAVING count(*) > 1");
    expect(dupNames.rowCount).toBe(0);
    const dupAnswers = await c.query("SELECT player_id FROM answers GROUP BY player_id, idx HAVING count(*) > 1");
    expect(dupAnswers.rowCount).toBe(0);
    const perGame = await c.query<{ n: string }>("SELECT count(*)::text AS n FROM players p JOIN games g ON g.id = p.game_id WHERE g.seed_key IS NOT NULL GROUP BY p.game_id");
    expect(perGame.rows.every((r) => Number(r.n) >= 3 && Number(r.n) <= 5)).toBe(true);
  });

  it("answer correctness, points and streaks follow the scoring rules; player score = sum of points", async () => {
    const rows = await c.query<{
      player_id: number; idx: number; payload: AnswerPayload; is_correct: boolean; points: number; streak: number; elapsed_ms: number;
      kind: QuestionDef["kind"]; options: string[]; correct: QuestionDef["correct"]; time_limit_sec: number; shown_at: Date; received_at: Date; deadline_at: Date;
    }>(
      `SELECT a.player_id, a.idx, a.payload, a.is_correct, a.points, a.streak, a.elapsed_ms, gq.kind, gq.options, gq.correct, gq.time_limit_sec,
              a.shown_at, a.received_at, gq.deadline_at
       FROM answers a JOIN game_questions gq ON gq.game_id = a.game_id AND gq.idx = a.idx
       JOIN games g ON g.id = a.game_id WHERE g.seed_key IS NOT NULL
       ORDER BY a.player_id, a.idx`,
    );
    const prevByPlayer = new Map<number, { idx: number; streak: number }>();
    for (const r of rows.rows) {
      const ev = evaluate({ kind: r.kind, options: r.options, correct: r.correct }, r.payload);
      expect(r.is_correct).toBe(ev.correct);
      const prev = prevByPlayer.get(r.player_id);
      // a missed question (no answer row) resets the streak
      const prevStreak = prev && prev.idx === r.idx - 1 ? prev.streak : 0;
      const s = score({ correct: ev.correct, closeness: ev.closeness, elapsedMs: r.elapsed_ms, limitMs: r.time_limit_sec * 1000, prevStreak });
      expect(r.points).toBe(s.points);
      expect(r.streak).toBe(s.streak);
      if (r.is_correct) {
        expect(r.points).toBeGreaterThanOrEqual(500);
      } else {
        expect(r.points).toBe(0);
      }
      expect(r.received_at.getTime() - r.shown_at.getTime()).toBe(r.elapsed_ms);
      expect(r.received_at.getTime()).toBeLessThanOrEqual(r.deadline_at.getTime() + 400);
      prevByPlayer.set(r.player_id, { idx: r.idx, streak: r.streak });
    }
    const mismatch = await c.query(
      `SELECT p.id FROM players p LEFT JOIN answers a ON a.player_id = p.id
       GROUP BY p.id, p.score, p.correct_count
       HAVING p.score <> coalesce(sum(a.points), 0) OR p.correct_count <> count(a.id) FILTER (WHERE a.is_correct)`,
    );
    expect(mismatch.rowCount).toBe(0);
  });
});
