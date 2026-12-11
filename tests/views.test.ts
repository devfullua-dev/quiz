import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool } from "../src/lib/db";
import { createGameFromQuiz } from "../src/lib/domain/games";
import { writeViews } from "../src/lib/domain/views";
import { addLogSink } from "../src/lib/log";
import { closeRedis } from "../src/lib/redis";

/**
 * "Shown at" is written in batches, one INSERT per (game, question) per instance. After an instance
 * restart the phones reconnect and are delivered the question by BOTH instances, so two batches
 * carry the same players. Inserted in different orders they deadlocked (40P01): one batch was
 * lost, the phone's "shown at" was later recorded from a later read, and its honest late answer
 * was rejected as implausible_elapsed (88 answers in a 2 x 1 500 load run).
 */
const url = process.env.TEST_DATABASE_URL as string;
let c: Client;
let hostId: number;

beforeAll(async () => {
  c = new Client({ connectionString: url });
  await c.connect();
  hostId = (await c.query<{ id: number }>("SELECT id FROM hosts ORDER BY id LIMIT 1")).rows[0]?.id as number;
});
afterAll(async () => {
  await c.end();
  await closePool();
  await closeRedis();
});

async function gameWithPlayers(n: number): Promise<{ gameId: number; players: number[] }> {
  const quiz = (await c.query<{ id: number }>("INSERT INTO quizzes (owner_id, title) VALUES ($1, 'Перегляди') RETURNING id", [hostId])).rows[0]?.id as number;
  await c.query(
    `INSERT INTO questions (quiz_id, position, kind, text, options, correct, time_limit_sec)
     VALUES ($1, 0, 'single', 'Столиця?', '["Львів","Київ"]', '[1]', 20)`, [quiz],
  );
  const g = await createGameFromQuiz({ hostId, name: "A", sid: "views" }, quiz);
  if (!g.ok) throw new Error(g.reason);
  const players = (await c.query<{ id: number }>(
    `INSERT INTO players (game_id, name, name_key, device_id, token_hash)
     SELECT $1, 'P' || i, 'p' || i, md5($2 || i), md5($3 || i) FROM generate_series(1, $4) AS i RETURNING id`,
    [g.gameId, randomUUID(), randomUUID(), n],
  )).rows.map((r) => r.id);
  return { gameId: g.gameId, players };
}

describe("batched 'shown at' writes from two instances", () => {
  it("overlapping batches in opposite orders: no deadlock, every view is written", async () => {
    const deadlocks: unknown[] = [];
    const off = addLogSink((rec) => {
      if (rec.code === "40P01") deadlocks.push(rec);
    });
    try {
      for (let round = 0; round < 5; round++) {
        const { gameId, players } = await gameWithPlayers(400);
        const t = Date.now();
        // "app1" delivered to everyone a bit earlier than "app2"; each instance's batch arrives in its own order
        const a = players.map((p): [number, number] => [p, t]);
        const b = [...players].reverse().map((p): [number, number] => [p, t + 300]);
        await Promise.all([writeViews(gameId, 0, a), writeViews(gameId, 0, b), writeViews(gameId, 0, b.slice(100, 300))]);
        const rows = (await c.query<{ n: string }>(
          "SELECT count(*) AS n FROM question_views WHERE game_id = $1 AND idx = 0",
          [gameId],
        )).rows[0];
        expect(Number(rows?.n)).toBe(players.length); // nothing lost
      }
    } finally {
      off();
    }
    expect(deadlocks).toEqual([]);
  });

  it("a write chosen as the deadlock victim is retried, not dropped", async () => {
    const { gameId, players } = await gameWithPlayers(50);
    const t = Date.now();
    const lines: Array<Record<string, unknown>> = [];
    const off = addLogSink((l) => lines.push(l));
    // a foreign transaction holds the second half and then wants a few rows of the first half, while
    // writeViews (in player order) holds the first half and waits for the second -> a real deadlock
    const blocker = new Client({ connectionString: url });
    await blocker.connect();
    let blockerLost = false;
    try {
      await blocker.query("BEGIN");
      await blocker.query(
        "INSERT INTO question_views (game_id, player_id, idx, shown_at) SELECT $1, p, 0, to_timestamp($3 / 1000.0) FROM unnest($2::int[]) AS p",
        [gameId, players.slice(25), t + 5000],
      );
      const writing = writeViews(gameId, 0, players.map((p): [number, number] => [p, t]));
      await new Promise((r) => setTimeout(r, 700)); // past the 250 ms storage delay: writeViews now waits on the second half
      const blocked = blocker
        .query(
          "INSERT INTO question_views (game_id, player_id, idx, shown_at) SELECT $1, p, 0, to_timestamp($3 / 1000.0) FROM unnest($2::int[]) AS p ON CONFLICT DO NOTHING",
          [gameId, players.slice(0, 5), t + 5000],
        )
        .then(() => blocker.query("COMMIT"))
        .catch(async () => {
          blockerLost = true;
          await blocker.query("ROLLBACK");
        });
      await Promise.all([writing, blocked]);
    } finally {
      off();
      await blocker.end();
    }
    const n = (await c.query<{ n: string }>("SELECT count(*) AS n FROM question_views WHERE game_id = $1 AND idx = 0", [gameId])).rows[0]?.n;
    expect(Number(n)).toBe(players.length); // without a retry the victim's 20 rows (players 6..25) would be missing
    if (!blockerLost) {
      // writeViews was the victim: it saw 40P01 and wrote again
      expect(lines.some((l) => l.query === "play.view_batch" && l.code === "40P01")).toBe(true);
      expect(lines.some((l) => l.evt === "play.view_retry")).toBe(true);
    }
  });
});
