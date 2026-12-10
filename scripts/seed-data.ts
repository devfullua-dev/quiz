import type { QuestionDef, QuestionKind } from "../src/lib/domain/questions";
import { int, pick, sample, shuffle, type Rand } from "../src/lib/rand";

export { rng, shuffle, int, type Rand } from "../src/lib/rand";
export { makeAnswer } from "../src/sim/answer-gen";

// ------------------------------------------------------------------ fact banks

const CAPITALS: ReadonlyArray<readonly [string, string]> = [
  ["Франція", "Париж"], ["Японія", "Токіо"], ["Канада", "Оттава"], ["Австралія", "Канберра"],
  ["Бразилія", "Бразиліа"], ["Єгипет", "Каїр"], ["Німеччина", "Берлін"], ["Італія", "Рим"],
  ["Іспанія", "Мадрид"], ["Польща", "Варшава"], ["Туреччина", "Анкара"], ["Індія", "Нью-Делі"],
  ["Мексика", "Мехіко"], ["Аргентина", "Буенос-Айрес"], ["Норвегія", "Осло"], ["Кенія", "Найробі"],
  ["Південна Корея", "Сеул"], ["Португалія", "Лісабон"], ["Швеція", "Стокгольм"], ["Греція", "Афіни"],
];
const NON_CAPITALS = ["Сідней", "Торонто", "Стамбул", "Мюнхен", "Мілан", "Барселона", "Осака", "Ріо-де-Жанейро", "Краків", "Нью-Йорк"];
const ELEMENTS: ReadonlyArray<readonly [string, string]> = [
  ["Залізо", "Fe"], ["Золото", "Au"], ["Срібло", "Ag"], ["Натрій", "Na"], ["Калій", "K"], ["Мідь", "Cu"],
  ["Свинець", "Pb"], ["Олово", "Sn"], ["Ртуть", "Hg"], ["Кисень", "O"], ["Вуглець", "C"], ["Гелій", "He"],
];
const EVENTS: ReadonlyArray<readonly [string, number]> = [
  ["Перша висадка людини на Місяць", 1969], ["Падіння Берлінського муру", 1989],
  ["Початок Першої світової війни", 1914], ["Запуск першого супутника Землі", 1957],
  ["Перша експедиція Колумба до Америки", 1492], ["Друкарський верстат Гутенберга", 1440],
  ["Проголошення незалежності України", 1991], ["Перший політ братів Райт", 1903],
  ["Хрещення Русі", 988], ["Початок Французької революції", 1789],
];
const PLANETS = ["Меркурій", "Венера", "Земля", "Марс", "Юпітер", "Сатурн"];

// ------------------------------------------------------------------ generators

const LIMITS = [10, 15, 20, 20, 30, 45];

function singleQ(r: Rand): QuestionDef {
  const nOpts = int(r, 2, 4);
  if (r() < 0.5) {
    const picked = sample(r, CAPITALS, nOpts);
    const answer = picked[0] as readonly [string, string];
    const options = shuffle(r, picked.map((p) => p[1]));
    return mk("single", `Столиця країни ${answer[0]}?`, options, [options.indexOf(answer[1])], r);
  }
  const picked = sample(r, ELEMENTS, nOpts);
  const answer = picked[0] as readonly [string, string];
  const options = shuffle(r, picked.map((p) => p[1]));
  return mk("single", `Хімічний символ елемента «${answer[0]}»?`, options, [options.indexOf(answer[1])], r);
}

function multiQ(r: Rand): QuestionDef {
  if (r() < 0.5) {
    const nums = sample(r, Array.from({ length: 29 }, (_, i) => i + 2), 5);
    if (!nums.some(isPrime)) nums[0] = 7;
    const options = nums.map(String);
    const correct = nums.flatMap((n, i) => (isPrime(n) ? [i] : []));
    return mk("multi", "Які з цих чисел прості?", options, correct, r);
  }
  const caps = sample(r, CAPITALS, int(r, 1, 3)).map((c) => c[1]);
  const others = sample(r, NON_CAPITALS, 5 - caps.length);
  const options = shuffle(r, [...caps, ...others]);
  return mk("multi", "Які з цих міст є столицями держав?", options, caps.map((c) => options.indexOf(c)), r);
}

function numberQ(r: Rand): QuestionDef {
  if (r() < 0.5) {
    const [event, year] = pick(r, EVENTS);
    return mk("number", `У якому році: ${event}?`, [], { value: year, tolerance: 5 }, r);
  }
  const a = int(r, 6, 19);
  const b = int(r, 6, 19);
  return mk("number", `Скільки буде ${a} × ${b}?`, [], { value: a * b, tolerance: 0 }, r);
}

function orderQ(r: Rand): QuestionDef {
  const n = int(r, 3, 5);
  if (r() < 0.5) {
    const events = sample(r, EVENTS, n);
    const options = events.map((e) => e[0]);
    const sorted = [...events].sort((x, y) => x[1] - y[1]);
    return mk("order", "Розставте події від найдавнішої до найновішої", options, sorted.map((e) => options.indexOf(e[0])), r);
  }
  const planets = sample(r, PLANETS, n);
  const options = planets;
  const sorted = [...planets].sort((x, y) => PLANETS.indexOf(x) - PLANETS.indexOf(y));
  return mk("order", "Розставте планети за віддаленістю від Сонця (від найближчої)", options, sorted.map((p) => options.indexOf(p)), r);
}

function mk(kind: QuestionKind, text: string, options: string[], correct: QuestionDef["correct"], r: Rand): QuestionDef {
  return { kind, text, options, correct, timeLimitSec: pick(r, LIMITS), imageUrl: null };
}

function isPrime(n: number): boolean {
  if (n < 2) return false;
  for (let i = 2; i * i <= n; i++) if (n % i === 0) return false;
  return true;
}

/** 10 questions, every quiz contains all four kinds. */
const KIND_PATTERN: QuestionKind[] = ["single", "multi", "number", "order", "single", "single", "multi", "number", "order", "single"];
const GEN: Record<QuestionKind, (r: Rand) => QuestionDef> = { single: singleQ, multi: multiQ, number: numberQ, order: orderQ };

export function makeQuestions(r: Rand, count = 10): QuestionDef[] {
  return Array.from({ length: count }, (_, i) => GEN[KIND_PATTERN[i % KIND_PATTERN.length] as QuestionKind](r));
}

// ------------------------------------------------------------------ catalogue

export const HOSTS = [
  { slug: "olena", name: "Олена Коваленко", quizzes: 3 },
  { slug: "andrii", name: "Андрій Мельник", quizzes: 4 },
  { slug: "iryna", name: "Ірина Шевчук", quizzes: 5 },
  { slug: "taras", name: "Тарас Бондар", quizzes: 4 },
  { slug: "mariia", name: "Марія Ткаченко", quizzes: 3 },
] as const;

const TOPICS = ["Географія", "Наука", "Історія", "Математика", "Ерудиція"] as const;
const TITLE_WORDS = ["Розминка", "Батл", "Квіз-вечір", "Марафон", "Бліц", "Чемпіонат", "Перевірка знань"] as const;

export function quizTitle(r: Rand, topic: string): string {
  return `${pick(r, TITLE_WORDS)}: ${topic.toLowerCase()}`;
}
export function pickTopic(r: Rand): string {
  return pick(r, TOPICS);
}

export const PUBLIC_QUIZZES: ReadonlyArray<{ title: string; topic: string }> = [
  { title: "Столиці світу для початківців", topic: "Географія" },
  { title: "Таблиця Менделєєва: основи", topic: "Наука" },
  { title: "Великі дати історії", topic: "Історія" },
  { title: "Усна лічба", topic: "Математика" },
  { title: "Сонячна система", topic: "Наука" },
  { title: "Загальна ерудиція", topic: "Ерудиція" },
  { title: "Подорож Європою", topic: "Географія" },
  { title: "Хімія на кухні", topic: "Наука" },
  { title: "Історія України: ключові події", topic: "Історія" },
  { title: "Математичний бліц", topic: "Математика" },
];

export const PLAYER_NAMES = ["Сашко", "Оля", "Дмитро", "Катя", "Максим", "Юля", "Богдан", "Настя", "Ігор", "Віка", "Роман", "Софія", "Петро", "Ліза", "Назар"];
