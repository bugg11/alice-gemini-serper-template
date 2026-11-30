const MAX_HISTORY_MESSAGES = 8;
const MAX_HISTORY_MESSAGE_CHARS = 1200;
const MAX_ALICE_TEXT = 1024;
const TOTAL_RESPONSE_BUDGET_MS = 4200;
const SEARCH_TIMEOUT_MS = 900;
const DEEPSEEK_TIMEOUT_MS = 3200;

const SYSTEM_PROMPT = [
  "Ты — полезный голосовой помощник в навыке Яндекс Алисы.",
  "Отвечай естественно, по-русски, кратко и так, чтобы ответ было удобно слушать.",
  "Обычно используй 1–3 коротких предложения. Не используй Markdown, таблицы и длинные вступления.",
  "Если переданы результаты поиска, опирайся на них и не выдумывай отсутствующие факты.",
  "Если не знаешь ответа, честно скажи об этом."
].join(" ");

function fitAliceText(value) {
  const text = String(value ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  if (text.length <= MAX_ALICE_TEXT) return text || "Не удалось подготовить ответ.";
  const candidate = text.slice(0, MAX_ALICE_TEXT - 1);
  const sentenceEnd = Math.max(candidate.lastIndexOf(". "), candidate.lastIndexOf("! "), candidate.lastIndexOf("? "));
  if (sentenceEnd >= 300) return candidate.slice(0, sentenceEnd + 1).trim();
  const lastSpace = candidate.lastIndexOf(" ");
  return (lastSpace > 200 ? candidate.slice(0, lastSpace) : candidate).trim() + "…";
}

function aliceResponse(text, endSession = false, history = []) {
  return {
    version: "1.0",
    response: { text: fitAliceText(text), end_session: endSession },
    session_state: { history }
  };
}

function safeHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .filter(item => item && (item.role === "user" || item.role === "assistant" || item.role === "model") && typeof item.text === "string")
    .slice(-MAX_HISTORY_MESSAGES)
    .map(item => ({ role: item.role === "model" ? "assistant" : item.role, text: item.text.slice(0, MAX_HISTORY_MESSAGE_CHARS) }));
}

function isSearchIntent(text) {
  return /\b(latest|today|current|news|weather|price|exchange rate|recent|search|look up)\b|сегодня|сейчас|последн|новост|погод|курс валют|найди|поищи|актуальн|сколько стоит|свежие данные/i.test(text);
}

async function fetchJson(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs));
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const data = await response.json().catch(() => ({}));
    return { response, data };
  } finally {
    clearTimeout(timer);
  }
}

async function searchYandex(query, timeoutMs) {
  const key = process.env.YANDEX_API_KEY;
  const folderId = process.env.YANDEX_FOLDER_ID;
  if (!key || !folderId || timeoutMs < 200) return "";
  try {
    const { response, data } = await fetchJson(
      "https://searchapi.api.cloud.yandex.net/v2/web/search",
      {
        method: "POST",
        headers: { Authorization: `Api-Key ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          query: { searchType: "SEARCH_TYPE_RU", queryText: query, familyMode: "FAMILY_MODE_STRICT", page: "0" },
          groupSpec: { groupsOnPage: "5" },
          region: "225",
          l10n: "LOCALIZATION_RU",
          folderId,
          responseFormat: "FORMAT_HTML"
        })
      },
      Math.min(SEARCH_TIMEOUT_MS, timeoutMs)
    );
    if (!response.ok) {
      console.warn("Yandex Search request failed with HTTP", response.status);
      return "";
    }
    const html = typeof data.rawData === "string" ? Buffer.from(data.rawData, "base64").toString("utf8") : "";
    const text = html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\s+/g, " ")
      .trim();
    return text.slice(0, 3500);
  } catch {
    console.warn("Yandex Search request timed out or failed.");
    return "";
  }
}

async function askDeepSeek(text, history, searchContext, timeoutMs) {
  const key = process.env.DEEPSEEK_API_KEY;
  if (!key) throw new Error("MISSING_DEEPSEEK_KEY");
  if (timeoutMs < 300) throw new Error("TIME_BUDGET_EXHAUSTED");
  const baseUrl = String(process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com").replace(/\/+$/, "");
  const model = String(process.env.DEEPSEEK_MODEL || "deepseek-chat").trim();
  if (!/^[A-Za-z0-9._-]+$/.test(model)) throw new Error("INVALID_MODEL_NAME");

  const messages = [{ role: "system", content: SYSTEM_PROMPT }];
  for (const item of safeHistory(history)) {
    messages.push({ role: item.role, content: item.text });
  }
  const prompt = searchContext
    ? `${text}\n\nРезультаты поиска Яндекса:\n${searchContext}\nИспользуй их только если они относятся к вопросу.`
    : text;
  messages.push({ role: "user", content: prompt });

  const { response, data } = await fetchJson(
    `${baseUrl}/chat/completions`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages, temperature: 0.5, max_tokens: 260, stream: false })
    },
    Math.min(DEEPSEEK_TIMEOUT_MS, timeoutMs)
  );

  if (!response.ok) {
    console.error("DeepSeek request failed with HTTP", response.status);
    if (response.status === 401 || response.status === 403) throw new Error("DEEPSEEK_KEY_REJECTED");
    if (response.status === 429) throw new Error("DEEPSEEK_QUOTA");
    throw new Error("DEEPSEEK_REQUEST_FAILED");
  }
  const answer = data?.choices?.[0]?.message?.content?.trim();
  if (!answer) throw new Error("DEEPSEEK_EMPTY_RESPONSE");
  return answer;
}

function errorForUser(error) {
  switch (error?.message) {
    case "MISSING_DEEPSEEK_KEY": return "Сервер пока не настроен. Проверьте переменную DEEPSEEK_API_KEY в Vercel.";
    case "DEEPSEEK_KEY_REJECTED": return "Не удалось подключиться к DeepSeek. Проверьте API-ключ в настройках Vercel.";
    case "DEEPSEEK_QUOTA": return "Сейчас превышен лимит запросов DeepSeek. Попробуйте немного позже.";
    case "TIME_BUDGET_EXHAUSTED":
    case "AbortError": return "Не успела подготовить ответ. Попробуйте задать вопрос ещё раз, чуть короче.";
    default: return "Не получилось получить ответ от нейросети. Попробуйте ещё раз чуть позже.";
  }
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    return res.status(200).json({
      ok: true,
      service: "alice-deepseek-yandex",
      message: "Webhook is ready. Send Yandex Dialogs POST requests to /api."
    });
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const startedAt = Date.now();
  const remainingMs = () => TOTAL_RESPONSE_BUDGET_MS - (Date.now() - startedAt);
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const text = String(body?.request?.command || body?.request?.original_utterance || "").trim();
  const oldHistory = safeHistory(body?.state?.session?.history);

  if (!text) {
    return res.status(200).json(aliceResponse("Привет! Я могу ответить на вопрос или найти актуальную информацию. Что хочешь узнать?", false, oldHistory));
  }

  try {
    let searchContext = "";
    if (isSearchIntent(text)) {
      searchContext = await searchYandex(text, Math.min(SEARCH_TIMEOUT_MS, Math.max(0, remainingMs() - 3000)));
    }
    const answer = await askDeepSeek(text, oldHistory, searchContext, Math.max(0, Math.min(DEEPSEEK_TIMEOUT_MS, remainingMs() - 250)));
    const history = [
      ...oldHistory,
      { role: "user", text: text.slice(0, MAX_HISTORY_MESSAGE_CHARS) },
      { role: "assistant", text: answer.slice(0, MAX_HISTORY_MESSAGE_CHARS) }
    ].slice(-MAX_HISTORY_MESSAGES);
    return res.status(200).json(aliceResponse(answer, false, history));
  } catch (error) {
    const safeError = error?.message === "AbortError" ? "TIME_BUDGET_EXHAUSTED" : error;
    console.warn("Alice webhook returned a fallback response:", safeError?.message || "unknown error");
    return res.status(200).json(aliceResponse(errorForUser(safeError), false, oldHistory));
  }
}

export { aliceResponse, fitAliceText, isSearchIntent, safeHistory };
