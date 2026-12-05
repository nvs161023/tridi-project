"use server";

import { redirect } from "next/navigation";

import {
  isNewAccountSignUp,
  withSignupMarker,
} from "@/lib/analytics/signup-marker";
import { resolveAfterAuthPath } from "@/lib/auth-redirect";
import {
  formatFullName,
  validateFirstName,
} from "@/lib/person-name";
import { buildEmailRedirectUrl, resolveSiteUrl } from "@/lib/site-url";
import { createClient } from "@/lib/supabase/server";
import type { AuthFormState } from "@/app/actions/auth-state";

/**
 * Вход и регистрация на сервере (Server Actions).
 *
 * Почему это выгоднее клиентского варианта: клиент Supabase в браузере весит
 * около 70 КБ и был нужен только для того, чтобы отправить форму. Здесь всё
 * делает серверный клиент — он же умеет записывать cookies сессии прямо в ответ,
 * поэтому и переход в кабинет происходит без «гонки» между записью cookies и
 * навигацией.
 *
 * Наружу возвращаем только текст для пользователя: ошибки Supabase переводим на
 * русский, а при успехе сразу уходим дальше — на страницу, с которой человека
 * отправил middleware (скрытое поле next), или в личный кабинет.
 */

const NETWORK_ERROR_MESSAGE =
  "Не удалось связаться с сервером. Проверьте интернет и повторите.";

/**
 * Supabase отвечает на английском, и на входе важно не путать причины:
 * «неверный пароль» и «почта не подтверждена» — разные советы пользователю.
 */
function translateSignInError(message: string): string {
  const normalized = message.toLowerCase();

  if (normalized.includes("email not confirmed")) {
    return "Email ещё не подтверждён. Откройте письмо от нас и перейдите по ссылке из него.";
  }

  if (normalized.includes("rate limit") || normalized.includes("too many requests")) {
    return "Слишком много попыток входа. Подождите минуту и повторите.";
  }

  if (normalized.includes("invalid email")) {
    return "Проверьте, пожалуйста, адрес email — он выглядит некорректно.";
  }

  // invalid login credentials и всё остальное нестандартное — «неверный пароль»
  return "Неверный email или пароль";
}

/**
 * Supabase отвечает на английском. Частые случаи переводим,
 * остальное показываем как есть, чтобы ничего не потерять.
 */
function translateSignUpError(message: string): string {
  const normalized = message.toLowerCase();

  if (normalized.includes("already registered") || normalized.includes("already exists")) {
    return "Пользователь с таким email уже зарегистрирован. Попробуйте войти.";
  }

  if (normalized.includes("password should be at least")) {
    return "Пароль слишком короткий — минимум 6 символов.";
  }

  if (normalized.includes("invalid email") || normalized.includes("unable to validate email")) {
    return "Проверьте, пожалуйста, адрес email — он выглядит некорректно.";
  }

  if (normalized.includes("rate limit") || normalized.includes("too many requests")) {
    return "Слишком много попыток. Подождите минуту и повторите.";
  }

  if (normalized.includes("signups not allowed") || normalized.includes("signup is disabled")) {
    return "Регистрация временно закрыта. Напишите нам, и мы поможем.";
  }

  return message;
}

/**
 * Вход по email и паролю.
 *
 * При успехе сервер записывает cookies сессии в ответ и переводит пользователя
 * дальше — на страницу из скрытого поля next (туда, откуда его увели на вход)
 * или в личный кабинет. Браузеру не нужно ничего решать про навигацию.
 */
export async function signInAction(
  _prevState: AuthFormState,
  formData: FormData,
): Promise<AuthFormState> {
  const email = String(formData.get("email") ?? "").trim();
  const password = String(formData.get("password") ?? "");
  // Куда вернуться после входа: путь проверяем, чтобы не уехать на чужой сайт.
  const afterAuth = resolveAfterAuthPath(String(formData.get("next") ?? ""));

  if (email.length === 0 || password.length === 0) {
    return { error: "Заполните email и пароль.", values: { email } };
  }

  const supabase = await createClient();

  try {
    const { error } = await supabase.auth.signInWithPassword({ email, password });

    if (error) {
      return { error: translateSignInError(error.message), values: { email } };
    }
  } catch {
    // Supabase или сеть недоступны: форма не должна «падать» — покажем текст.
    return { error: NETWORK_ERROR_MESSAGE, values: { email } };
  }

  // ВАЖНО: redirect() бросает служебное исключение Next.js, поэтому вызываем его
  // вне try/catch — иначе catch перехватит переход и он не состоится.
  // Путь кодируем: у нас есть кириллические модули (A-без, E-хим), а Node
  // запрещает не-ASCII символы в заголовке Location — без encodeURI вход
  // с возвратом в такой урок падал бы с 500 (ERR_INVALID_CHAR).
  redirect(encodeURI(afterAuth));
}

/** Адрес страницы «проверьте почту» с сохранением возврата. */
function verifyEmailHref(next: string): string {
  return `/auth/verify-email?next=${encodeURIComponent(next)}`;
}

/**
 * Регистрация.
 *
 * Имя обязательно: по нему кабинет здоровается с человеком, а сертификат
 * печатает имя владельца. Фамилии в форме нет — лишнее поле на входе роняет
 * конверсию, а для документа её можно добавить позже в профиле. Проверка
 * повторяется на сервере — форму можно подменить, а Server Action доступен по
 * публичному адресу.
 *
 * Если в проекте Supabase выключено подтверждение email, signUp() сразу отдаёт
 * сессию — тогда уходим дальше: на страницу из next (например, в урок) или
 * в личный кабинет.
 *
 * Если подтверждение включено, сессии нет: показываем страницу «проверьте почту»
 * с формой повторной отправки. Ссылка из письма ведёт на /auth/confirm (её
 * подставляет Supabase через emailRedirectTo): адрес подтверждает страница
 * app/auth/confirm/page.tsx — и только после нажатия кнопки, чтобы одноразовый
 * токен не сгорел от почтового сервиса, который открывает письма автоматически.
 */
export async function signUpAction(
  _prevState: AuthFormState,
  formData: FormData,
): Promise<AuthFormState> {
  const firstName = String(formData.get("firstName") ?? "").trim();
  // Фамилия необязательна: в форме поля нет. Старые клиенты и подменённая форма
  // могут её прислать — тогда сохраняем, чтобы не потерять данные.
  const lastName = String(formData.get("lastName") ?? "").trim();
  const email = String(formData.get("email") ?? "").trim();
  const password = String(formData.get("password") ?? "");
  // Куда вернуться после регистрации: путь проверяем, чтобы не уехать на чужой сайт.
  const afterAuth = resolveAfterAuthPath(String(formData.get("next") ?? ""));
  const values = { firstName, lastName, email };

  const firstNameError = validateFirstName(firstName);

  if (firstNameError) {
    return {
      fieldErrors: { firstName: firstNameError },
      values,
    };
  }

  if (email.length === 0) {
    return {
      error: "Укажите email — на него придёт письмо для входа.",
      values,
    };
  }

  if (password.length < 6) {
    return {
      error: "Пароль должен содержать минимум 6 символов.",
      values,
    };
  }

  // Согласие на обработку персональных данных — обязательное условие регистрации.
  // В форме кнопка неактивна без отметки, но полагаться только на браузер нельзя:
  // Server Action — публичный адрес, поэтому проверяем согласие и на сервере.
  if (!formData.get("consent")) {
    return {
      error:
        "Чтобы зарегистрироваться, отметьте согласие на обработку персональных данных.",
      values,
    };
  }

  // Подтверждение возраста и оферты — второе обязательное условие регистрации:
  // сервис предназначен для лиц от 18 лет (п. 2.5 Публичной оферты, п. 2.4
  // Пользовательского соглашения, раздел 3.6 Политики обработки персональных
  // данных). Проверяем на сервере по той же причине, что и согласие: разметку
  // формы можно подменить.
  if (!formData.get("ageConfirmed")) {
    return {
      error:
        "Подтвердите, что вам исполнилось 18 лет и вы принимаете условия оферты.",
      values,
    };
  }

  const supabase = await createClient();

  // Куда Supabase вернёт человека после подтверждения: на /auth/confirm, а оттуда
  // он попадёт туда, куда шёл (обычно в урок).
  const emailRedirectTo = await buildEmailRedirectUrl(afterAuth);
  const fullName = formatFullName(firstName, lastName);

  // Флаг вместо redirect() внутри try: redirect бросает служебное исключение, и
  // catch перехватил бы его, отменив переход.
  let needsEmailConfirmation = false;
  // Создан ли действительно новый аккаунт: от этого зависит маркер `signup=1`
  // в адресе перехода, по которому аналитика отправит цель в пиксель VK.
  let isNewAccount = false;

  try {
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      // Имя храним отдельным полем: по нему кабинет строит обращение, а
      // сертификат — подпись владельца. `name` оставляем для старых мест, где
      // читается полное имя одной строкой (например, письма Supabase).
      // Фамилия необязательна: в форме её больше нет, поэтому пустую строку в
      // метаданные не пишем — иначе профиль покажет «Иван » с хвостом.
      //
      // Кроме имени в метаданные аккаунта пишем факт подтверждения возраста и
      // принятия оферты: 18+ — обязательное условие сервиса, и отметка остаётся
      // в самом аккаунте (видна через Admin API), а не только в разметке формы,
      // которую можно подменить. Это доказательство по 152-ФЗ: видно, что
      // человек дал его при регистрации.
      options: {
        data: {
          first_name: firstName,
          ...(lastName ? { last_name: lastName } : {}),
          name: fullName,
          age_confirmed: true,
          offer_accepted: true,
        },
        emailRedirectTo,
      },
    });

    if (error) {
      return { error: translateSignUpError(error.message), values };
    }

    // Supabase при включённой защите от перебора адресов не отвечает ошибкой на
    // уже зарегистрированный email, а возвращает пользователя с пустым
    // `identities`. Такую попытку регистрацией не считаем: иначе цель в пикселе
    // VK засчитывала бы повторные отправки формы на существующий адрес.
    isNewAccount = isNewAccountSignUp(data.user);
    needsEmailConfirmation = !data.session;
  } catch {
    return { error: NETWORK_ERROR_MESSAGE, values };
  }

  if (needsEmailConfirmation) {
    // Подтверждение email включено: аккаунт создан, сессии пока нет. Уводим на
    // страницу «проверьте почту» — там объяснение и повторная отправка письма.
    // Маркер `signup=1` уходит вместе с адресом: цель в пикселе VK отправляется
    // на странице, а не здесь — Server Action не знает про уже загруженный в
    // браузере пиксель и не должен отправлять событие повторно при перезагрузке.
    redirect(withSignupMarker(verifyEmailHref(afterAuth), isNewAccount));
  }

  // Та же причина, что и во входе: кириллический путь кодируем для заголовка Location.
  redirect(encodeURI(withSignupMarker(afterAuth, isNewAccount)));
}

/**
 * Повторная отправка письма для подтверждения адреса.
 *
 * Нужна, когда письмо не пришло, улетело в спам или ссылка в нём устарела.
 * Ответ всегда нейтральный: Supabase не сообщает, зарегистрирован ли адрес, и
 * форма не должна превращаться в способ проверять чужие адреса.
 */
export async function resendVerificationAction(
  _prevState: AuthFormState,
  formData: FormData,
): Promise<AuthFormState> {
  const email = String(formData.get("email") ?? "").trim();

  if (email.length === 0) {
    return { error: "Укажите email, на который регистрировались." };
  }

  const supabase = await createClient();
  // Повторное письмо должно вести туда же, куда вело первое: на странице
  // «проверьте почту» в next лежит урок или другой адрес возврата. Без этого
  // человек, запросивший письмо заново, после подтверждения попадал в кабинет
  // и терял выбранный урок.
  const afterAuth = resolveAfterAuthPath(String(formData.get("next") ?? ""));
  const emailRedirectTo = await buildEmailRedirectUrl(afterAuth);

  try {
    const { error } = await supabase.auth.resend({
      type: "signup",
      email,
      options: { emailRedirectTo },
    });

    if (error) {
      const normalized = error.message.toLowerCase();

      if (
        normalized.includes("rate limit") ||
        normalized.includes("too many requests")
      ) {
        return {
          error: "Письмо уже отправлено. Подождите минуту и попробуйте снова.",
          values: { email },
        };
      }

      console.warn("Повторная отправка письма не удалась:", error.message);

      return {
        error: "Не удалось отправить письмо. Проверьте адрес и попробуйте ещё раз.",
        values: { email },
      };
    }
  } catch {
    return { error: NETWORK_ERROR_MESSAGE, values: { email } };
  }

  return {
    info: `Если адрес ${email} зарегистрирован и ещё не подтверждён, письмо отправлено — проверьте почту и папку «Спам».`,
    values: { email },
  };
}

/**
 * Письмо со ссылкой для сброса пароля.
 *
 * Ответ всегда нейтральный: Supabase не сообщает, зарегистрирован ли адрес, и форма
 * не должна превращаться в способ проверять чужие адреса. Отдельно показываем
 * только лимит отправок — он не выдаёт существование аккаунта, зато объясняет, что
 * делать дальше.
 *
 * redirectTo ведёт на нашу страницу /auth/reset-password — там ссылку подтверждает
 * кнопка. Причина та же, что и у подтверждения email: ссылку из письма может
 * открыть почтовый сервис, который проверяет письма автоматически, и одноразовый
 * токен сгорел бы раньше, чем письмо прочитает человек.
 */
export async function resetPasswordAction(
  _prevState: AuthFormState,
  formData: FormData,
): Promise<AuthFormState> {
  const email = String(formData.get("email") ?? "").trim();

  if (email.length === 0) {
    return { error: "Укажите email, на который зарегистрирован аккаунт." };
  }

  const supabase = await createClient();
  // Адрес сайта определяет lib/site-url.ts: NEXT_PUBLIC_SITE_URL → (в разработке)
  // хост запроса → боевой домен. Так письмо с локального сервера не уводит человека
  // на продовый домен и наоборот.
  const siteUrl = await resolveSiteUrl();

  try {
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: `${siteUrl}/auth/reset-password`,
    });

    if (error) {
      const normalized = error.message.toLowerCase();

      if (
        normalized.includes("rate limit") ||
        normalized.includes("too many requests")
      ) {
        return {
          error: "Письмо уже отправлено. Подождите минуту и попробуйте снова.",
          values: { email },
        };
      }

      console.warn("Письмо для сброса пароля не отправлено:", error.message);

      return {
        error: "Не удалось отправить письмо. Проверьте адрес и попробуйте ещё раз.",
        values: { email },
      };
    }
  } catch {
    return { error: NETWORK_ERROR_MESSAGE, values: { email } };
  }

  return {
    info: "Если аккаунт существует, мы отправили письмо. Проверьте почту.",
    values: { email },
  };
}
