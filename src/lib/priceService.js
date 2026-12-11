// Price fetching for all holding types.
// Stocks: Twelve Data
// MFs:    mfapi.in (free, CORS-enabled, AMFI official NAV)
// FD:     quarterly compound interest (calculated)
// EPF/PPF: manual balance, no fetch

import { fetchHistoricalUSDINR } from "./historicalFX";
import {
  fetchStockPriceAtDateTD,
  fetchStockPriceTD,
  fetchStockPriceWithChangeTD,
  normalizeSymbol,
} from "./twelveData";

const MF_BASE = "https://api.mfapi.in/mf";
const MF_DAY_CACHE_KEY = "dk:mf-nav-day:v1";

function localDayKey() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function readMfDayCache() {
  try { return JSON.parse(localStorage.getItem(MF_DAY_CACHE_KEY) || "{}"); }
  catch { return {}; }
}

function writeMfDayCache(cache) {
  try { localStorage.setItem(MF_DAY_CACHE_KEY, JSON.stringify(cache)); } catch {}
}

function previousCachedMfValue(cache, code, day) {
  return Object.keys(cache)
    .filter(key => key < day && cache[key]?.[code]?.price != null)
    .sort()
    .map(key => cache[key][code])
    .at(-1) || null;
}

function parseMfDate(value) {
  const match = String(value || "").match(/^(\d{2})-(\d{2})-(\d{4})$/);
  return match ? new Date(`${match[3]}-${match[2]}-${match[1]}T00:00:00`).getTime() : 0;
}

// Pick the newest valid NAV. If today's NAV is not published yet, this is the
// latest completed NAV (usually the previous business day).
function validMfEntries(data) {
  return (Array.isArray(data) ? data : [])
    .filter(row => parseMfDate(row?.date) > 0 && Number.isFinite(parseFloat(row?.nav)))
    .sort((a, b) => parseMfDate(b.date) - parseMfDate(a.date));
}

async function fetchMfRecentEntries(schemeCode, days = 14) {
  const end = new Date();
  const start = new Date(end);
  start.setDate(start.getDate() - days);
  const query = new URLSearchParams({
    startDate: start.toISOString().slice(0, 10),
    endDate: end.toISOString().slice(0, 10),
  });
  try {
    const res = await fetch(`${MF_BASE}/${schemeCode}?${query}`, { cache: "no-store" });
    if (!res.ok) return [];
    return validMfEntries((await res.json())?.data);
  } catch {
    return [];
  }
}

// Fetch a stock price. US stocks return USD; Indian Twelve Data exchange symbols return INR.
export async function fetchStockPrice(symbol, options) {
  try {
    return await fetchStockPriceTD(symbol, options);
  } catch { return null; }
}

// Fetch stock price + 1D change percent for a symbol.
// Returns { price, changePct, prevClose } or null.
//
// changePct = (yesterday close - day-before-yesterday close) / day-before-yesterday close
// This always shows the previous completed session's move, not today's intraday recovery.
// e.g. if NVDA crashed yesterday but is recovering today, this correctly shows the crash.
export async function fetchStockPriceWithChange(symbol, options) {
  try {
    return await fetchStockPriceWithChangeTD(symbol, options);
  } catch { return null; }
}

// Fetch prices + 1D change for all stock+MF holdings.
// onProgress(fetched, total, label) called as each price resolves.
// Returns { priceMap, changeMap } where changeMap: { symbol: changePct% }
function stockKey(holding) {
  return normalizeSymbol(holding.symbol, holding.type === "in_stock" ? "NSE" : undefined);
}

export async function fetchAllPricesWithChange(holdings, onProgress, { force = false } = {}) {
  const stockSymbols = [...new Set(
    holdings
      .filter(h => h.type === "us_stock" || h.type === "in_stock")
      .map(stockKey).filter(Boolean)
  )];
  const mfCodes = [...new Set(
    holdings.filter(h => h.type === "mf").map(h => h.schemeCode).filter(Boolean)
  )];

  const total = stockSymbols.length + mfCodes.length;
  let fetched = 0;
  const tick = (label) => { fetched++; onProgress?.(fetched, total, label); };

  const [stockResults, mfResults] = await Promise.all([
    Promise.allSettled(stockSymbols.map(s =>
      fetchStockPriceWithChange(s, { force })
        .then(r => { tick(s); return { k: s, price: r?.price, changePct: r?.changePct, prevClose: r?.prevClose }; })
        .catch(() => { tick(s); return { k: s, price: null }; })
    )),
    Promise.allSettled(mfCodes.map(c =>
      fetchMFNavWithChange(c)
        .then(r => { tick(String(c)); return { k: c, price: r?.price ?? null, changePct: r?.changePct ?? null }; })
        .catch(() => { tick(String(c)); return { k: c, price: null }; })
    )),
  ]);

  const priceMap    = {};
  const changeMap   = {};
  const prevCloseMap = {}; // { symbol: prevClose } — needed to re-derive changePct when price is overridden
  for (const r of [...stockResults, ...mfResults]) {
    if (r.status === "fulfilled" && r.value.price != null) {
      priceMap[r.value.k]  = r.value.price;
      if (r.value.changePct != null) changeMap[r.value.k]   = r.value.changePct;
      if (r.value.prevClose != null) prevCloseMap[r.value.k] = r.value.prevClose;
    }
  }
  return { priceMap, changeMap, prevCloseMap, total, fetched: Object.keys(priceMap).length };
}

// Fetch latest NAV + 1D change for an AMFI scheme code.
// mfapi.in returns data[] sorted newest-first — data[0]=today, data[1]=yesterday.
// Returns { price, changePct } or null.
export async function fetchMFNavWithChange(schemeCode) {
  try {
    const code = String(schemeCode);
    const day = localDayKey();
    const cache = readMfDayCache();
    if (cache[day]?.[code]) return cache[day][code];

    const res  = await fetch(`${MF_BASE}/${schemeCode}`, { cache: "no-store" });
    const json = res.ok ? await res.json() : null;
    let data = Array.isArray(json?.data) ? json.data : [];
    // Some valid schemes intermittently return an empty full-history payload.
    // The latest endpoint is enough for current valuation and uses a smaller response.
    if (data.length === 0) {
      const latestRes = await fetch(`${MF_BASE}/${schemeCode}/latest`, { cache: "no-store" });
      if (latestRes.ok) {
        const latestJson = await latestRes.json();
        data = Array.isArray(latestJson?.data) ? latestJson.data : [];
      }
    }
    let entries = validMfEntries(data);
    if (!entries.length) entries = await fetchMfRecentEntries(schemeCode);
    if (!entries.length) {
      const stale = previousCachedMfValue(cache, code, day);
      return stale ? { ...stale, stale: true } : null;
    }
    const todayNav  = parseFloat(entries[0].nav) || null;
    const prevNav   = entries.length > 1 ? parseFloat(entries[1].nav) || null : null;
    const changePct = todayNav != null && prevNav != null && prevNav > 0
      ? (todayNav - prevNav) / prevNav * 100
      : null;
    const result = { price: todayNav, changePct, navDate: entries[0].date };
    cache[day] = { ...(cache[day] || {}), [code]: result };
    writeMfDayCache(cache);
    return result;
  } catch {
    const cache = readMfDayCache();
    const stale = previousCachedMfValue(cache, String(schemeCode), localDayKey());
    return stale ? { ...stale, stale: true } : null;
  }
}

// ── Historical price fetching (for FY gain calculation) ──────────────────────

/**
 * Fetch closing price of a stock/index on or before targetDate.
 * Returns price or null.
 */
export async function fetchStockPriceAtDate(symbol, targetDate) {
  try {
    return await fetchStockPriceAtDateTD(symbol, targetDate);
  } catch { return null; }
}

/**
 * Fetch MF NAV on or nearest to targetDate from mfapi.in.
 * mfapi returns data[] sorted newest-first with date "DD-MM-YYYY".
 * Returns NAV or null.
 */
export async function fetchMFNavAtDate(schemeCode, targetDate) {
  try {
    const res = await fetch(`${MF_BASE}/${schemeCode}`, { cache: "no-store" });
    if (!res.ok) return null;
    const json = await res.json();
    const data = json?.data;
    if (!data?.length) return null;

    const targetTs = new Date(targetDate + "T00:00:00").getTime();
    let bestEntry = null, bestDiff = Infinity;

    for (const entry of data) {
      // mfapi date format: "DD-MM-YYYY"
      const [ed, em, ey] = entry.date.split("-");
      const entryTs = new Date(`${ey}-${em}-${ed}T00:00:00`).getTime();
      const diff = Math.abs(entryTs - targetTs);
      if (diff < bestDiff) { bestDiff = diff; bestEntry = entry; }
      // Stop once we've gone more than 7 days before the target
      if (entryTs < targetTs - 7 * 86400000) break;
    }
    return bestEntry && bestDiff <= 7 * 86400000 ? parseFloat(bestEntry.nav) || null : null;
  } catch { return null; }
}

/**
 * Fetch prices for all stock+MF holdings at a specific historical date.
 * Also fetches USD/INR on that date for accurate INR conversion.
 * Returns { priceMap, usdinr } keyed by symbol / schemeCode.
 */
export async function fetchAllPricesAtDate(holdings, targetDate) {
  const stockSymbols = [...new Set(
    holdings
      .filter(h => h.type === "us_stock" || h.type === "in_stock")
      .map(stockKey).filter(Boolean)
  )];
  const mfCodes = [...new Set(
    holdings.filter(h => h.type === "mf").map(h => h.schemeCode).filter(Boolean)
  )];

  const [stockResults, mfResults, usdinrAtDate] = await Promise.all([
    Promise.allSettled(stockSymbols.map(s =>
      fetchStockPriceAtDate(s, targetDate).then(p => ({ k: s, v: p }))
    )),
    Promise.allSettled(mfCodes.map(c =>
      fetchMFNavAtDate(c, targetDate).then(n => ({ k: c, v: n }))
    )),
    fetchHistoricalUSDINR(targetDate),
  ]);

  const priceMap = {};
  for (const r of [...stockResults, ...mfResults]) {
    if (r.status === "fulfilled" && r.value?.v != null) {
      priceMap[r.value.k] = r.value.v;
    }
  }

  return { priceMap, usdinr: usdinrAtDate || null };
}

// Fetch latest NAV for an AMFI scheme code (price only, no change).
export async function fetchMFNav(schemeCode) {
  try {
    const code = String(schemeCode);
    const day = localDayKey();
    const cache = readMfDayCache();
    if (cache[day]?.[code]) return cache[day][code].price;

    const res  = await fetch(`${MF_BASE}/${schemeCode}`, { cache: "no-store" });
    const json = res.ok ? await res.json() : null;
    let entries = validMfEntries(json?.data);
    if (!entries.length) entries = await fetchMfRecentEntries(schemeCode);
    if (entries.length > 0) {
      const price = parseFloat(entries[0].nav) || null;
      const previous = entries.length > 1 ? parseFloat(entries[1].nav) || null : null;
      const changePct = price != null && previous != null && previous > 0
        ? ((price - previous) / previous) * 100 : null;
      if (price != null) {
        cache[day] = { ...(cache[day] || {}), [code]: { price, changePct, navDate: entries[0].date } };
        writeMfDayCache(cache);
      }
      return price;
    }
    const latestRes = await fetch(`${MF_BASE}/${schemeCode}/latest`, { cache: "no-store" });
    let latestJson = null;
    if (latestRes.ok) latestJson = await latestRes.json();
    const latestEntry = validMfEntries(latestJson?.data)[0] || (await fetchMfRecentEntries(schemeCode))[0];
    const price = latestEntry ? parseFloat(latestEntry.nav) || null : null;
    if (price != null) {
      cache[day] = { ...(cache[day] || {}), [code]: { price, changePct: null, navDate: latestEntry.date } };
      writeMfDayCache(cache);
    }
    if (price != null) return price;
    return previousCachedMfValue(cache, code, day)?.price ?? null;
  } catch {
    const cache = readMfDayCache();
    return previousCachedMfValue(cache, String(schemeCode), localDayKey())?.price ?? null;
  }
}

// Search mutual funds by name. Returns [{schemeCode, schemeName, fundHouse}]
export async function searchMF(query) {
  try {
    const res = await fetch(`${MF_BASE}/search?q=${encodeURIComponent(query)}`);
    if (!res.ok) return [];
    return await res.json();
  } catch { return []; }
}

// FD current value: quarterly compounding (standard Indian bank FDs)
export function calcFDValue(principal, annualRate, startDate) {
  const days = Math.max(0, Math.floor((Date.now() - new Date(startDate)) / 86400000));
  if (days === 0) return principal;
  return principal * Math.pow(1 + annualRate / 400, days / 91.25);
}

// Compute current value in INR for any holding type.
// priceMap: { [symbol]: priceUSD_or_INR, [schemeCode]: nav }
export function getCurrentValueINR(holding, priceMap, usdinr = 85) {
  switch (holding.type) {
    case "us_stock": {
      const p = priceMap?.[holding.symbol];
      return p != null ? holding.quantity * p * usdinr : null;
    }
    case "in_stock": {
      const key = normalizeSymbol(holding.symbol, "NSE");
      const p = priceMap?.[key] ?? priceMap?.[holding.symbol];
      return p != null ? holding.quantity * p : null;
    }
    case "mf": {
      const nav = priceMap?.[holding.schemeCode];
      return nav != null ? holding.units * nav : null;
    }
    case "fd":
      return calcFDValue(holding.principal, holding.interestRate, holding.startDate);
    case "epf":
    case "ppf":
      return holding.balance || 0;
    default:
      return null;
  }
}

// Compute unrealised gain in INR (null if unknown).
export function getGainINR(holding, currentValue) {
  if (currentValue === null) return null;
  switch (holding.type) {
    case "us_stock":
    case "in_stock":
    case "mf":
      return holding.costBasisINR ? currentValue - holding.costBasisINR : null;
    case "fd":
      return currentValue - (holding.principal || 0);
    default:
      return null;
  }
}

// Fetch prices for all holdings in one parallel batch.
// Returns priceMap keyed by Twelve Data symbol (stocks) or schemeCode (MFs).
export async function fetchAllPrices(holdings, { force = false } = {}) {
  const stockSymbols = [...new Set(
    holdings
      .filter(h => h.type === "us_stock" || h.type === "in_stock")
      .map(stockKey).filter(Boolean)
  )];
  const mfCodes = [...new Set(
    holdings.filter(h => h.type === "mf").map(h => h.schemeCode).filter(Boolean)
  )];

  const results = await Promise.allSettled([
    ...stockSymbols.map(s => fetchStockPrice(s, { force }).then(p => ({ k: s, v: p }))),
    ...mfCodes.map(c =>     fetchMFNav(c).then(n =>     ({ k: c,     v: n }))),
  ]);

  const priceMap = {};
  for (const r of results) {
    if (r.status === "fulfilled" && r.value.v != null) {
      priceMap[r.value.k] = r.value.v;
    }
  }
  return priceMap;
}
