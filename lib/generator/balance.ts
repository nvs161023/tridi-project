/**
 * Балансы внешних генераторов 3D: Tripo3D и Meshy AI.
 *
 * Зачем: генерация моделей платная и списывается с предоплаченных счетов
 * провайдеров. Когда кредиты заканчиваются, `/3d-generator` перестаёт работать,
 * и узнаём мы об этом от пользователя. Отчёт `/api/cron/daily-report` показывает
 * балансы каждый день, чтобы пополнить счёт заранее.
 *
 * Правила модуля:
 *   1. Отчёт не должен ломаться из-за чужого API. Любая ошибка (сеть, 401, 500,
 *      неожиданный ответ) превращается в `null` для этого сервиса: в письме
 *      будет «Недоступно», а остальные цифры отчёта останутся на месте.
 *   2. Запросы идут параллельно и с собственным таймаутом: отчёт не должен
 *      ждать зависшую сеть.
 *   3. Разбор ответов терпим к форме: у Tripo деньги приходят строкой
 *      (`"1.00"`), у Meshy — целым числом, а баланс может лежать как в корне,
 *      так и внутри конверта `{ code, data }`.
 */

/** Боевой адрес Tripo3D v3 — тот же, что у генератора (`/api/generate-3d`). */
const TRIPO_BASE_URL = "https://openapi.tripo3d.ai/v3";

/** Адрес Meshy из документации: `/openapi/v1/...` — часть пути. */
const MESHY_BASE_URL = "https://api.meshy.ai";

/** Баланс — короткий запрос: если сеть молчит дольше, отчёту он не нужен. */
const BALANCE_TIMEOUT_MS = 8_000;

/**
 * Куда вести за пополнением счёта.
 *
 * Ссылки живут рядом с балансом, а не в шаблоне письма: карточка в отчёте
 * получает готовый адрес и не знает, у какого провайдера какая страница
 * биллинга. Если Tripo переедет на `/billing`, правится одна строка здесь.
 */
export const TRIPO_TOP_UP_URL = "https://platform.tripo3d.ai/";

/** Meshy: страница тарифов и пополнения кредитов в кабинете. */
export const MESHY_TOP_UP_URL = "https://www.meshy.ai/settings/subscription";

/**
 * Баланс Tripo3D.
 *
 * Кредиты — основное число: именно они тратятся на генерации. `balanceAmount`
 * — денежный эквивалент в валюте счёта (1 кредит = $0.01), его показываем
 * расшифровкой под карточкой.
 */
export type TripoBalance = {
  /** Остаток в кредитах Tripo (поле `balance`). */
  credits: number;
  /** Денежный эквивалент кредитов в валюте счёта (`balance_amount`). */
  balanceAmount: number;
  /** Замороженные кредиты под задачи в очереди (`frozen`). */
  frozenCredits: number;
  /** Валюта счёта из ответа, по умолчанию USD. */
  currency: string;
  /** Страница пополнения счёта Tripo — кнопка «Пополнить» в письме. */
  topUpUrl: string;
};

/** Месячные кредиты Meshy сгорают при обновлении, постоянные — нет. */
export type MeshyBalance = {
  /** Сколько кредитов можно потратить (`balance`). */
  balance: number;
  /** Кредиты, которые сгорят при обновлении (`monthly_credits`). */
  monthlyCredits: number;
  /** Кредиты без срока действия (`permanent_credits`). */
  permanentCredits: number;
  /** Когда обновятся месячные кредиты (мс), `null` — обновление не запланировано. */
  monthlyResetsAt: number | null;
  /** Страница пополнения счёта Meshy — кнопка «Пополнить» в письме. */
  topUpUrl: string;
};

/**
 * Ссылки на пополнение обоих сервисов.
 *
 * Возвращаются отдельно от балансов: если провайдер не ответил, баланса нет
 * (`null`), но кнопка «Пополнить» всё равно нужна — именно в этот момент счёт
 * и хочется пополнить. Поэтому адрес не зависит от успеха запроса.
 */
export type GeneratorTopUpLinks = {
  tripo: string;
  meshy: string;
};

/** Всё, что отчёт знает о балансах: суммы и ссылки на пополнение. */
export type GeneratorBalanceReport = {
  tripo: TripoBalance | null;
  meshy: MeshyBalance | null;
  topUp: GeneratorTopUpLinks;
};

/** Балансы обоих генераторов: `null` — получить не удалось. */
export type GeneratorBalances = {
  tripo: TripoBalance | null;
  meshy: MeshyBalance | null;
};

/** Ответ сети в виде объекта: при неожиданном теле — `null`. */
function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Число из ответа сервиса: `100`, `100.5` и `"1.00"` читаются одинаково.
 * Нечисло и пустая строка — `null`, чтобы карточка показала «Недоступно»,
 * а не «NaN».
 */
function toNumber(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }

  if (typeof value === "string") {
    const parsed = Number(value.trim());

    return value.trim().length > 0 && Number.isFinite(parsed) ? parsed : null;
  }

  return null;
}

/**
 * Запрос баланса с Bearer-ключом.
 *
 * Явный `cache` не передаём: в dev-сервере Next патченный fetch с явным `cache`
 * на внешнем запросе зависает до таймаута (так же сделано в
 * `/api/check-3d-status`).
 */
async function fetchBalanceJson(
  url: string,
  apiKey: string,
  label: string,
): Promise<Record<string, unknown>> {
  let response: Response;

  try {
    response = await fetch(url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: "application/json",
      },
      signal: AbortSignal.timeout(BALANCE_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(
      `${label}: запрос баланса не удался — ${
        error instanceof Error ? error.message : "сеть недоступна"
      }`,
    );
  }

  if (!response.ok) {
    throw new Error(`${label}: баланс недоступен (HTTP ${response.status}).`);
  }

  let parsed: unknown;

  try {
    parsed = await response.json();
  } catch {
    throw new Error(`${label}: сервис вернул не JSON.`);
  }

  const body = asRecord(parsed);

  if (!body) {
    throw new Error(`${label}: сервис вернул пустой ответ.`);
  }

  return body;
}

/**
 * Баланс Tripo3D.
 *
 * Ответ — конверт `{ code, status, data }`, где:
 *   - `balance` — остаток в кредитах Tripo (`100.00`), это основное число
 *     для карточки: именно кредиты тратятся на генерации;
 *   - `balance_amount` — денежный эквивалент тех же кредитов в валюте счёта
 *     (`"1.00"` USD при 100 кредитах: 1 кредит = $0.01);
 *   - `frozen` — замороженные кредиты под задачи в очереди.
 *
 * Отдельного эндпоинта «только кредиты» в API нет, поэтому берём
 * `/account/balance`. Деньги приходят строками — приводим их к числу.
 */
async function fetchTripoBalance(apiKey: string): Promise<TripoBalance> {
  const envelope = await fetchBalanceJson(
    `${TRIPO_BASE_URL}/account/balance`,
    apiKey,
    "Tripo3D",
  );
  const code = toNumber(envelope.code);

  if (code !== null && code !== 0) {
    const message =
      typeof envelope.message === "string" ? envelope.message : "код ошибки";

    throw new Error(`Tripo3D: отказ API (код ${code}): ${message}.`);
  }

  const data = asRecord(envelope.data) ?? envelope;
  const credits = toNumber(data.balance);

  if (credits === null) {
    throw new Error("Tripo3D: в ответе нет поля balance.");
  }

  return {
    credits,
    // Сумма в валюте счёта: строка `"1.00"` или число, если сервис передумает.
    balanceAmount: toNumber(data.balance_amount) ?? credits / 100,
    frozenCredits: toNumber(data.frozen) ?? 0,
    currency:
      typeof data.currency === "string" && data.currency.trim().length > 0
        ? data.currency.trim().toUpperCase()
        : "USD",
    topUpUrl: TRIPO_TOP_UP_URL,
  };
}

/**
 * Баланс Meshy AI.
 *
 * Ответ — плоский объект `{ balance, monthly_credits, permanent_credits,
 * monthly_resets_at }`. Документация допускает `null` в `monthly_resets_at`,
 * когда обновление не запланировано.
 */
async function fetchMeshyBalance(apiKey: string): Promise<MeshyBalance> {
  const body = await fetchBalanceJson(
    `${MESHY_BASE_URL}/openapi/v1/balance`,
    apiKey,
    "Meshy AI",
  );

  // На случай, если сервис обернёт ответ в конверт `{ data: {...} }`.
  const data = asRecord(body.data) ?? body;
  const balance = toNumber(data.balance);
  const monthlyCredits = toNumber(data.monthly_credits);
  const permanentCredits = toNumber(data.permanent_credits);

  if (balance === null && monthlyCredits === null && permanentCredits === null) {
    throw new Error("Meshy AI: в ответе нет полей кредитов.");
  }

  return {
    balance: balance ?? (monthlyCredits ?? 0) + (permanentCredits ?? 0),
    monthlyCredits: monthlyCredits ?? 0,
    permanentCredits: permanentCredits ?? 0,
    monthlyResetsAt: toNumber(data.monthly_resets_at),
    topUpUrl: MESHY_TOP_UP_URL,
  };
}

/**
 * Балансы Tripo3D и Meshy AI параллельно.
 *
 * `Promise.allSettled` вместо `Promise.all`: падение одного сервиса не должно
 * убирать из письма баланс второго. Пустой ключ — сразу `null` без запроса,
 * чтобы не тратить время отчёта на заведомо неудачный вызов.
 *
 * Ссылки на пополнение возвращаются всегда: если провайдер не ответил, цифры
 * в письме нет, но кнопка «Пополнить» остаётся — именно тогда она и нужна.
 */
export async function fetchGeneratorBalances(): Promise<GeneratorBalanceReport> {
  const tripoKey = process.env.TRIPO_API_KEY?.trim();
  const meshyKey = process.env.MESHY_API_KEY?.trim();

  const [tripoResult, meshyResult] = await Promise.allSettled([
    tripoKey
      ? fetchTripoBalance(tripoKey)
      : Promise.reject(new Error("Tripo3D: не задан TRIPO_API_KEY.")),
    meshyKey
      ? fetchMeshyBalance(meshyKey)
      : Promise.reject(new Error("Meshy AI: не задан MESHY_API_KEY.")),
  ]);

  /** Причина отказа — в лог: письмо покажет «Недоступно», а детали нужны тут. */
  const logFailure = (label: string, result: PromiseSettledResult<unknown>) => {
    if (result.status === "rejected") {
      console.warn(
        `[generator-balance] ${label}:`,
        result.reason instanceof Error ? result.reason.message : result.reason,
      );
    }
  };

  logFailure("Tripo3D", tripoResult);
  logFailure("Meshy AI", meshyResult);

  return {
    tripo: tripoResult.status === "fulfilled" ? tripoResult.value : null,
    meshy: meshyResult.status === "fulfilled" ? meshyResult.value : null,
    topUp: { tripo: TRIPO_TOP_UP_URL, meshy: MESHY_TOP_UP_URL },
  };
}

