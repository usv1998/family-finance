const TWELVE_DATA_BASE = import.meta.env.VITE_TWELVEDATA_BASE || "https://api.twelvedata.com";
const TWELVE_DATA_API_KEY = import.meta.env.VITE_TWELVEDATA_API_KEY;
const PRICE_CACHE_KEY = "dk:twelve-data:prices:v1";
const PREV_CLOSE_CACHE_KEY = "dk:twelve-data:prev-close:v1";
const PRICE_TTL_MS = 5 * 60 * 1000;

function normalizeSymbol(symbol, exchange) {
  if (!symbol) return null;
  const value = String(symbol).trim().toUpperCase();
  // Accept legacy stored values while all new values use Twelve Data notation.
  if (value === "USDINR=X") return "USD/INR";
  if (/\.NS$/.test(value)) return `${value.slice(0, -3)}:NSE`;
  if (/\.BO$/.test(value)) return `${value.slice(0, -3)}:BSE`;
  if (exchange && !value.includes(":")) return `${value}:${exchange}`;
  return value;
}

function todayKey() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function readJson(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key) || "null") || fallback; }
  catch { return fallback; }
}

function writeJson(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
}

function readPriceCache() { return readJson(PRICE_CACHE_KEY, {}); }
function writePriceCache(cache) { writeJson(PRICE_CACHE_KEY, cache); }

function parseNumber(value) {
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? n : null;
}

async function fetchTwelveData(endpoint, params) {
  if (!TWELVE_DATA_API_KEY) return null;

  const url = new URL(`${TWELVE_DATA_BASE}/${endpoint}`);
  url.searchParams.set("apikey", TWELVE_DATA_API_KEY);

  for (const [key, value] of Object.entries(params)) {
    if (value != null && value !== "") url.searchParams.set(key, String(value));
  }

  const res = await fetch(url.toString(), {
    cache: "no-store",
    headers: { Accept: "application/json, text/plain, */*" },
  });
  if (!res.ok) return null;

  const json = await res.json();
  if (json?.status === "error" || json?.code) return null;
  return json;
}

export async function fetchStockPriceTD(symbol, { force = false } = {}) {
  const normalized = normalizeSymbol(symbol);
  if (!normalized || normalized === "USD/INR") return null;

  const cache = readPriceCache();
  const cached = cache[normalized];
  if (!force && cached && Date.now() - cached.fetchedAt < PRICE_TTL_MS) return cached.price;

  const json = await fetchTwelveData("price", { symbol: normalized });
  const price = parseNumber(json?.price);
  if (price != null) {
    cache[normalized] = { price, fetchedAt: Date.now() };
    writePriceCache(cache);
  }
  return price ?? cached?.price ?? null;
}

export async function fetchStockPriceWithChangeTD(symbol, { force = false } = {}) {
  const normalized = normalizeSymbol(symbol);
  if (!normalized || normalized === "USD/INR") return null;

  const price = await fetchStockPriceTD(normalized, { force });
  const cache = readJson(PREV_CLOSE_CACHE_KEY, {});
  const day = todayKey();
  let previous = cache[day]?.[normalized];

  // One historical request per symbol per UTC day. This is local until the
  // shared server cache is added; the service API is intentionally compatible.
  if (!previous) {
    const seriesJson = await fetchTwelveData("time_series", {
      symbol: normalized, interval: "1day", outputsize: 2,
    });
    const values = Array.isArray(seriesJson?.values) ? seriesJson.values : [];
    const latestClose = parseNumber(values[0]?.close);
    const prevClose = parseNumber(values[1]?.close);
    if (latestClose != null || prevClose != null) {
      cache[day] = { ...(cache[day] || {}), [normalized]: {
        latestClose, prevClose, fetchedAt: Date.now(),
      }};
      writeJson(PREV_CLOSE_CACHE_KEY, cache);
      previous = cache[day][normalized];
    }
  }

  const latestClose = previous?.latestClose ?? null;
  const prevClose = previous?.prevClose ?? null;
  const basePrice = price ?? latestClose;
  const changePct = latestClose != null && prevClose != null && prevClose > 0
    ? ((latestClose - prevClose) / prevClose) * 100 : null;

  if (basePrice == null) return null;
  return { price: basePrice, changePct, prevClose };
}

export function clearTwelveDataCache() {
  try {
    localStorage.removeItem(PRICE_CACHE_KEY);
    localStorage.removeItem(PREV_CLOSE_CACHE_KEY);
  } catch {}
}

export async function searchTwelveDataSymbols(query, exchange) {
  const q = String(query || "").trim();
  if (!q) return [];
  const json = await fetchTwelveData("symbol_search", {
    symbol: q,
    exchange,
  });
  return Array.isArray(json?.data) ? json.data : [];
}

export { normalizeSymbol };

export async function fetchStockPriceAtDateTD(symbol, targetDate) {
  const normalized = normalizeSymbol(symbol);
  if (!normalized || normalized === "USD/INR") return null;

  const json = await fetchTwelveData("time_series", {
    symbol: normalized,
    interval: "1day",
    end_date: targetDate,
    outputsize: 7,
  });
  const values = Array.isArray(json?.values) ? json.values : [];
  const row = values.find((entry) => entry?.datetime?.slice(0, 10) <= targetDate);
  return parseNumber(row?.close);
}

export async function fetchMonthlyStockHistoryTD(symbol) {
  const normalized = normalizeSymbol(symbol);
  if (!normalized || normalized === "USD/INR") return null;

  const json = await fetchTwelveData("time_series", {
    symbol: normalized,
    interval: "1month",
    outputsize: 120,
  });
  const values = Array.isArray(json?.values) ? json.values : [];
  if (!values.length) return null;

  const map = {};
  for (const entry of values) {
    const ym = entry?.datetime?.slice(0, 7);
    const close = parseNumber(entry?.close);
    if (ym && close != null && map[ym] == null) map[ym] = close;
  }
  return map;
}
