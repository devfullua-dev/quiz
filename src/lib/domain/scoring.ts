/**
 * Scoring rules (single source of truth for the game engine, the seed and the report):
 *  - wrong / no answer: 0 points, streak resets to 0;
 *  - correct: base = 500 + 500 * speed * closeness, speed = 1 - elapsed / limit (clamped to 0..1),
 *    where `elapsed` is measured on the SERVER from the moment the question appeared for THIS
 *    participant. So base is always within 500..1000;
 *  - streak bonus: +STREAK_STEP for every consecutive correct answer after the first, capped.
 */
export const BASE_MIN = 500;
export const BASE_MAX = 1000;
export const STREAK_STEP = 50;
export const STREAK_BONUS_CAP = 250;

export interface ScoreInput {
  correct: boolean;
  closeness: number;
  elapsedMs: number;
  limitMs: number;
  /** Streak BEFORE this answer. */
  prevStreak: number;
}

export interface ScoreResult {
  points: number;
  base: number;
  bonus: number;
  streak: number;
}

export function streakBonus(streak: number): number {
  return Math.min(Math.max(streak - 1, 0) * STREAK_STEP, STREAK_BONUS_CAP);
}

export function score(i: ScoreInput): ScoreResult {
  if (!i.correct) return { points: 0, base: 0, bonus: 0, streak: 0 };
  const speed = i.limitMs > 0 ? Math.min(1, Math.max(0, 1 - i.elapsedMs / i.limitMs)) : 0;
  const closeness = Math.min(1, Math.max(0, i.closeness));
  const base = Math.round(BASE_MIN + (BASE_MAX - BASE_MIN) * speed * closeness);
  const streak = i.prevStreak + 1;
  const bonus = streakBonus(streak);
  return { points: base + bonus, base, bonus, streak };
}
