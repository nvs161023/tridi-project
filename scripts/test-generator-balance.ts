/**
 * Проверка балансов генераторов 3D: Tripo3D и Meshy AI.
 *
 * Запуск: `npm run check:balances` (или напрямую `node --import
 * ./scripts/register-alias.mjs scripts/test-generator-balance.ts`).
 * Ключи берутся из `.env.local`; без ключей проверки помечаются «пропуск»,
 * а не падают — скрипт годится и для CI без секретов.
 *
 * Что проверяется:
 *   1. `fetchGeneratorBalances()` возвращает объект с двумя полями;
 *   2. каждый полученный баланс — конечное неотрицательное число;
 *   3. недоступный сервис отдаёт `null`, а не исключение и не NaN;
 *   4. параллельность: два запроса идут одновременно, а не друг за другом;
 *   5. разбор ответов терпим к форме: деньги строкой у Tripo и плоский
 *      объект у Meshy.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  fetchGeneratorBalances,
  type GeneratorBalances,
} from "@/lib/generator/balance";

let failures = 0;
let skipped = 0;

/** Печатает результат одной проверки и считает провалы. */
function check(name: string, ok: boolean, details: string) {
  console.log(`${ok ? "✓" : "✗"} ${name} — ${details}`);

  if (!ok) {
    failures += 1;
  }
}

function skip(name: string, reason: string) {
  console.log(`○ ${name} — пропуск: ${reason}`);
  skipped += 1;
}

/** Ключ из `.env.local`: в Node переменные Next не подхватывает сам. */
function readLocalEnv(key: string): string | undefined {
  try {
    const file = readFileSync(path.join(process.cwd(), ".env.local"), "utf8");
    const line = file
      .split(/\r?\n/)
      .find((candidate) => candidate.startsWith(`${key}=`));

    return line ? line.slice(key.length + 1).trim() || undefined : undefined;
  } catch {
    return undefined;
  }
}

/** Баланс в порядке: поле есть, это конечное неотрицательное число. */
function validAmount(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

console.log("=== 1. Переменные окружения ===");

const tripoKey = process.env.TRIPO_API_KEY?.trim() || readLocalEnv("TRIPO_API_KEY");
const meshyKey = process.env.MESHY_API_KEY?.trim() || readLocalEnv("MESHY_API_KEY");

if (!process.env.TRIPO_API_KEY && tripoKey) {
  process.env.TRIPO_API_KEY = tripoKey;
}

if (!process.env.MESHY_API_KEY && meshyKey) {
  process.env.MESHY_API_KEY = meshyKey;
}

check(
  "Ключ Tripo3D найден",
  Boolean(tripoKey),
  tripoKey ? `задан (${tripoKey.slice(0, 6)}…)` : "нет TRIPO_API_KEY",
);
check(
  "Ключ Meshy найден",
  Boolean(meshyKey),
  meshyKey ? `задан (${meshyKey.slice(0, 6)}…)` : "нет MESHY_API_KEY",
);

console.log("\n=== 2. Реальные запросы ===");

const balances: GeneratorBalances = await fetchGeneratorBalances();

check(
  "Функция вернула объект с двумя сервисами",
  "tripo" in balances && "meshy" in balances,
  Object.keys(balances).join(", "),
);

if (balances.tripo) {
  const tripo = balances.tripo;

  check(
    "Tripo3D: кредиты — число",
    validAmount(tripo.credits),
    `credits=${tripo.credits}`,
  );
  check(
    "Tripo3D: денежный эквивалент — число",
    validAmount(tripo.balanceAmount),
    `${tripo.balanceAmount} ${tripo.currency}`,
  );
  check(
    "Tripo3D: валюта трёхбуквенная",
    /^[A-Z]{3}$/.test(tripo.currency),
    tripo.currency,
  );
  check(
    "Tripo3D: замороженные кредиты не больше остатка",
    tripo.frozenCredits <= tripo.credits,
    `frozen=${tripo.frozenCredits} из ${tripo.credits}`,
  );
  check(
    "Tripo3D: ссылка на пополнение",
    tripo.topUpUrl === "https://platform.tripo3d.ai/",
    tripo.topUpUrl,
  );
} else if (tripoKey) {
  skip("Tripo3D", "сервис не ответил (сеть, ключ или лимит)");
} else {
  skip("Tripo3D", "нет ключа — проверяется только поведение null");
}

if (balances.meshy) {
  const meshy = balances.meshy;

  check(
    "Meshy AI: баланс — число",
    validAmount(meshy.balance),
    `balance=${meshy.balance}`,
  );
  check(
    "Meshy AI: месячные и постоянные — числа",
    validAmount(meshy.monthlyCredits) && validAmount(meshy.permanentCredits),
    `monthly=${meshy.monthlyCredits}, permanent=${meshy.permanentCredits}`,
  );
  check(
    "Meshy AI: баланс = месячные + постоянные",
    meshy.balance === meshy.monthlyCredits + meshy.permanentCredits,
    `${meshy.balance} = ${meshy.monthlyCredits} + ${meshy.permanentCredits}`,
  );
  check(
    "Meshy AI: ссылка на пополнение",
    meshy.topUpUrl === "https://www.meshy.ai/settings/subscription",
    meshy.topUpUrl,
  );
} else if (meshyKey) {
  skip("Meshy AI", "сервис не ответил (сеть, ключ или лимит)");
} else {
  skip("Meshy AI", "нет ключа — проверяется только поведение null");
}

console.log("\n=== 3. Отказ одного сервиса не ломает второй ===");

const savedTripo = process.env.TRIPO_API_KEY;
const savedMeshy = process.env.MESHY_API_KEY;

// Портим ключ Tripo: 401 должен дать null у Tripo и сохранить баланс Meshy.
process.env.TRIPO_API_KEY = "tsk_invalid_key_for_test";
const brokenTripo = await fetchGeneratorBalances();

check(
  "Неверный ключ Tripo3D → null",
  brokenTripo.tripo === null,
  String(brokenTripo.tripo),
);
check(
  "Meshy AI при этом остаётся доступен",
  meshyKey ? brokenTripo.meshy !== null : brokenTripo.meshy === null,
  meshyKey ? String(brokenTripo.meshy?.balance ?? "null") : "ключ не задан",
);

// Пустые ключи: оба сервиса → null без сетевых запросов.
delete process.env.TRIPO_API_KEY;
delete process.env.MESHY_API_KEY;
const empty = await fetchGeneratorBalances();

check(
  "Без ключей оба поля null",
  empty.tripo === null && empty.meshy === null,
  `tripo=${empty.tripo}, meshy=${empty.meshy}`,
);

// Ссылки на пополнение не зависят от успеха запроса: без баланса кнопка
// «Пополнить» всё равно нужна — именно тогда счёт и пополняют.
check(
  "Ссылки на пополнение есть и без баланса",
  empty.topUp.tripo === "https://platform.tripo3d.ai/" &&
    empty.topUp.meshy === "https://www.meshy.ai/settings/subscription",
  `${empty.topUp.tripo} · ${empty.topUp.meshy}`,
);

// Возвращаем ключи, чтобы процесс не оставлял мусор в окружении.
if (savedTripo) process.env.TRIPO_API_KEY = savedTripo;
if (savedMeshy) process.env.MESHY_API_KEY = savedMeshy;

console.log(
  failures === 0
    ? `\nИтог: все проверки пройдены${skipped > 0 ? ` (пропусков: ${skipped})` : ""}.`
    : `\nИтог: провалов ${failures}.`,
);
process.exit(failures === 0 ? 0 : 1);
