import { describe, expect, it } from "vitest";
import { evaluate, validateQuestion, type QuestionDef } from "../src/lib/domain/questions";
import { score, streakBonus, STREAK_BONUS_CAP } from "../src/lib/domain/scoring";

/** Rules the seed history is generated with (the game engine reuses them in Task 3). */
describe("scoring rules", () => {
  it("correct answers get 500..1000 base by speed; wrong get 0 and reset the streak", () => {
    expect(score({ correct: true, closeness: 1, elapsedMs: 0, limitMs: 20_000, prevStreak: 0 }).points).toBe(1000);
    expect(score({ correct: true, closeness: 1, elapsedMs: 20_000, limitMs: 20_000, prevStreak: 0 }).points).toBe(500);
    expect(score({ correct: true, closeness: 1, elapsedMs: 99_000, limitMs: 20_000, prevStreak: 0 }).points).toBe(500);
    expect(score({ correct: false, closeness: 0, elapsedMs: 0, limitMs: 20_000, prevStreak: 4 })).toEqual({ points: 0, base: 0, bonus: 0, streak: 0 });
  });

  it("adds a capped bonus for a streak of correct answers", () => {
    expect(streakBonus(1)).toBe(0);
    expect(streakBonus(2)).toBe(50);
    expect(streakBonus(100)).toBe(STREAK_BONUS_CAP);
    expect(score({ correct: true, closeness: 1, elapsedMs: 10_000, limitMs: 20_000, prevStreak: 2 })).toEqual({ points: 750 + 100, base: 750, bonus: 100, streak: 3 });
  });

  it("evaluates every question kind", () => {
    const single: QuestionDef = { kind: "single", text: "?", options: ["a", "b"], correct: [1], timeLimitSec: 10, imageUrl: null };
    const multi: QuestionDef = { kind: "multi", text: "?", options: ["a", "b", "c"], correct: [0, 2], timeLimitSec: 10, imageUrl: null };
    const order: QuestionDef = { kind: "order", text: "?", options: ["a", "b", "c"], correct: [2, 0, 1], timeLimitSec: 10, imageUrl: null };
    const num: QuestionDef = { kind: "number", text: "?", options: [], correct: { value: 1969, tolerance: 5 }, timeLimitSec: 10, imageUrl: null };
    for (const q of [single, multi, order, num]) expect(validateQuestion(q)).toEqual([]);
    expect(evaluate(single, { kind: "choice", indexes: [1] }).correct).toBe(true);
    expect(evaluate(single, { kind: "choice", indexes: [0, 1] }).correct).toBe(false);
    expect(evaluate(multi, { kind: "choice", indexes: [2, 0] }).correct).toBe(true);
    expect(evaluate(multi, { kind: "choice", indexes: [0] }).correct).toBe(false);
    expect(evaluate(order, { kind: "choice", indexes: [2, 0, 1] }).correct).toBe(true);
    expect(evaluate(order, { kind: "choice", indexes: [0, 2, 1] }).correct).toBe(false);
    expect(evaluate(num, { kind: "number", value: 1969 })).toEqual({ correct: true, closeness: 1 });
    expect(evaluate(num, { kind: "number", value: 1972 }).correct).toBe(true);
    expect(evaluate(num, { kind: "number", value: 1972 }).closeness).toBeLessThan(1);
    expect(evaluate(num, { kind: "number", value: 1975 }).correct).toBe(false);
    expect(evaluate(num, { kind: "choice", indexes: [0] }).correct).toBe(false);
  });

  it("rejects invalid question shapes and time limits outside 5..120 s", () => {
    expect(validateQuestion({ kind: "single", text: "?", options: ["a", "b", "c", "d", "e"], correct: [0], timeLimitSec: 10, imageUrl: null })).not.toEqual([]);
    expect(validateQuestion({ kind: "order", text: "?", options: ["a", "b"], correct: [0, 1], timeLimitSec: 10, imageUrl: null })).not.toEqual([]);
    expect(validateQuestion({ kind: "single", text: "?", options: ["a", "b"], correct: [0], timeLimitSec: 4, imageUrl: null })).not.toEqual([]);
    expect(validateQuestion({ kind: "single", text: "?", options: ["a", "b"], correct: [0], timeLimitSec: 121, imageUrl: null })).not.toEqual([]);
  });
});
