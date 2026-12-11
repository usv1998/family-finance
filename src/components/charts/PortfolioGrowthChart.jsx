import { useState, useEffect, useMemo } from "react";
import {
  LineChart, Line, AreaChart, Area, ReferenceLine,
  XAxis, YAxis, CartesianGrid,
  Tooltip, Legend, ResponsiveContainer,
} from "recharts";
import { T } from "../../lib/theme";
import { getMonthlyHistory } from "../../lib/priceHistory";
import { normalizeSymbol } from "../../lib/twelveData";

// ── Benchmarks ────────────────────────────────────────────────────────────────
const BENCHMARKS = [
  { key:"nifty", label:"Nifty 50",      symbols:["NIFTY 50", "NIFTYBEES:NSE"], color:T.blue,    type:"stock" },
  { key:"sp500", label:"S&P 500 (₹)",   symbols:["S&P 500", "SPY"],          color:T.purple,  type:"stock" },
  { key:"gold",  label:"Gold",           symbols:["GOLDBEES:NSE", "GLD"],      color:"#EAB308", type:"stock" },
];

async function getBenchmarkHistory(benchmark) {
  for (const symbol of benchmark.symbols) {
    const history = await getMonthlyHistory(symbol, benchmark.type);
    if (Object.keys(history).length > 0) return history;
  }
  return {};
}

const RANGES = [
  { label:"1M",  months:1  },
  { label:"3M",  months:3  },
  { label:"6M",  months:6  },
  { label:"YTD", ytd:true  },
  { label:"1Y",  months:12 },
  { label:"2Y",  months:24 },
  { label:"3Y",  months:36 },
  { label:"5Y",  months:60 },
  { label:"All"             },
];

const DD_RANGES = [
  { label:"1Y",  months:12 },
  { label:"2Y",  months:24 },
  { label:"3Y",  months:36 },
  { label:"5Y",  months:60 },
  { label:"All"             },
];

// ── Helpers ───────────────────────────────────────────────────────────────────

function nowYM() {
  const n = new Date();
  return `${n.getFullYear()}-${String(n.getMonth()+1).padStart(2,"0")}`;
}

function subtractMonths(ym, n) {
  let [y, m] = ym.split("-").map(Number);
  m -= n;
  while (m <= 0) { m += 12; y--; }
  return `${y}-${String(m).padStart(2,"0")}`;
}

function monthRange(startYM, endYM) {
  const result = [];
  let [y, m] = startYM.split("-").map(Number);
  const [ey, em] = endYM.split("-").map(Number);
  while (y < ey || (y === ey && m <= em)) {
    result.push(`${y}-${String(m).padStart(2,"0")}`);
    m++;
    if (m > 12) { m = 1; y++; }
  }
  return result;
}

function holdingYM(h) {
  if (!h.acquisitionDate) return null;
  const d = new Date(h.acquisitionDate);
  if (isNaN(d)) return null;
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}`;
}

function nearestPrice(map, ym) {
  if (map[ym] != null) return map[ym];
  let [y, m] = ym.split("-").map(Number);
  for (let i = 1; i <= 3; i++) {
    m--; if (m <= 0) { m = 12; y--; }
    const k = `${y}-${String(m).padStart(2,"0")}`;
    if (map[k] != null) return map[k];
  }
  return null;
}

function fmtL(n) {
  if (n == null || isNaN(n) || n === 0) return "₹0";
  if (n >= 1e7) return `₹${(n/1e7).toFixed(2)}Cr`;
  if (n >= 1e5) return `₹${(n/1e5).toFixed(1)}L`;
  return `₹${Math.round(n/1000)}K`;
}

function fmtMonthLabel(ym) {
  const [y, m] = ym.split("-").map(Number);
  return ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][m-1]
    + "'" + String(y).slice(2);
}

// Compute drawdown series from a portfolio value array.
// Peak resets to the first value of the window — so stats are window-relative.
function computeDrawdown(points) {
  let peak = -Infinity;
  return points.map(d => {
    if (d.portfolio == null) return { ...d, drawdown: null };
    if (d.portfolio > peak) peak = d.portfolio;
    const dd = peak > 0 ? ((d.portfolio - peak) / peak) * 100 : 0;
    return { ...d, drawdown: parseFloat(dd.toFixed(2)) };
  }).filter(d => d.drawdown != null);
}

// ── Drawdown tooltip ──────────────────────────────────────────────────────────

function DDTooltip({ active, payload, label }) {
  if (!active || !payload?.length) return null;
  const dd = payload[0]?.value;
  if (dd == null) return null;
  return (
    <div style={{ background:T.surface, border:`1px solid ${T.border}`,
      borderRadius:"10px", padding:"10px 14px", fontSize:"12px" }}>
      <div style={{ fontWeight:700, color:T.text, marginBottom:"6px" }}>{label}</div>
      <div style={{ fontFamily:"monospace", fontWeight:800,
        color: dd < -0.01 ? T.red : T.accent, fontSize:"14px" }}>
        {Math.abs(dd) < 0.01 ? "At Peak" : `${dd.toFixed(2)}%`}
      </div>
    </div>
  );
}

// ── Drawdown section ──────────────────────────────────────────────────────────

function DrawdownSection({ chartData }) {
  const [ddRange, setDdRange] = useState("All");

  const ddPoints = useMemo(() => {
    if (!chartData || chartData.length < 2) return [];
    const cfg = DD_RANGES.find(r => r.label === ddRange);
    let base = chartData.filter(d => d.portfolio != null);
    if (cfg?.months) {
      const cutoff = subtractMonths(nowYM(), cfg.months);
      const sliced = base.filter(d => d.ym >= cutoff);
      if (sliced.length >= 2) base = sliced;
    }
    return computeDrawdown(base);
  }, [chartData, ddRange]);

  // Stats
  const maxDD = ddPoints.length ? Math.min(...ddPoints.map(d => d.drawdown)) : 0;
  const currentDD = ddPoints[ddPoints.length - 1]?.drawdown ?? 0;

  let maxUnderwater = 0, curStreak = 0;
  for (const d of ddPoints) {
    if (d.drawdown < -0.01) { curStreak++; maxUnderwater = Math.max(maxUnderwater, curStreak); }
    else curStreak = 0;
  }

  const ddTickEvery = Math.max(1, Math.floor(ddPoints.length / 8));

  const statCard = (label, value, col) => (
    <div style={{ background:T.surface, borderRadius:"10px",
      padding:"8px 14px", border:`1px solid ${T.border}`, textAlign:"center", flexShrink:0 }}>
      <div style={{ fontSize:"10px", color:T.textMuted, fontWeight:600, marginBottom:"4px" }}>{label}</div>
      <div style={{ fontFamily:"monospace", fontSize:"16px", fontWeight:800, color:col }}>{value}</div>
    </div>
  );

  return (
    <div style={{ marginTop:"28px", paddingTop:"22px", borderTop:`1px solid ${T.border}` }}>

      {/* Header + stats row */}
      <div style={{ display:"flex", justifyContent:"space-between",
        alignItems:"flex-start", flexWrap:"wrap", gap:"10px", marginBottom:"14px" }}>
        <div>
          <div style={{ fontSize:"10px", color:T.textMuted, fontWeight:700,
            letterSpacing:"0.6px", textTransform:"uppercase", marginBottom:"4px" }}>
            Portfolio Drawdown
          </div>
          <div style={{ fontSize:"11px", color:T.textMuted }}>
            % decline from the rolling peak within selected window
          </div>
        </div>
        <div style={{ display:"flex", gap:"8px", flexWrap:"wrap" }}>
          {statCard("Max Drawdown", maxDD < -0.01 ? `${maxDD.toFixed(1)}%` : "—", T.red)}
          {statCard("Max Underwater", maxUnderwater > 0 ? `${maxUnderwater}m` : "—", T.amber)}
          {statCard("Current", Math.abs(currentDD) < 0.01 ? "At Peak" : `${currentDD.toFixed(1)}%`,
            Math.abs(currentDD) < 0.01 ? T.accent : T.red)}
        </div>
      </div>

      {/* Range filter */}
      <div style={{ display:"flex", gap:"4px", flexWrap:"wrap", marginBottom:"14px" }}>
        {DD_RANGES.map(r => {
          const active = ddRange === r.label;
          return (
            <button key={r.label} onClick={() => setDdRange(r.label)} style={{
              padding:"4px 10px", borderRadius:"6px", border:"none", cursor:"pointer",
              fontSize:"11px", fontWeight:700,
              background: active ? T.red : T.surface,
              color:       active ? "#fff" : T.textMuted,
              transition:"background 0.15s",
            }}>{r.label}</button>
          );
        })}
      </div>

      {/* Chart */}
      {ddPoints.length >= 2 ? (
        <ResponsiveContainer width="100%" height={200}>
          <AreaChart data={ddPoints} margin={{ top:4, right:6, left:0, bottom:0 }}>
            <defs>
              <linearGradient id="ddFill" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%"   stopColor={T.red} stopOpacity={0.35}/>
                <stop offset="100%" stopColor={T.red} stopOpacity={0.03}/>
              </linearGradient>
            </defs>
            <CartesianGrid strokeDasharray="3 3" stroke={T.border} vertical={false}/>
            <XAxis dataKey="label" tick={{ fill:T.textMuted, fontSize:10 }}
              axisLine={false} tickLine={false} interval={ddTickEvery - 1}/>
            <YAxis tickFormatter={v => `${v.toFixed(0)}%`}
              tick={{ fill:T.textMuted, fontSize:10 }}
              axisLine={false} tickLine={false} width={44} domain={["auto", 0]}/>
            <Tooltip content={<DDTooltip/>}/>
            <ReferenceLine y={0} stroke={T.border} strokeWidth={1}/>
            <Area type="monotone" dataKey="drawdown" name="Drawdown"
              stroke={T.red} strokeWidth={1.5} fill="url(#ddFill)"
              dot={false} connectNulls/>
          </AreaChart>
        </ResponsiveContainer>
      ) : (
        <div style={{ textAlign:"center", padding:"40px", color:T.textMuted, fontSize:"13px" }}>
          Not enough data for selected range.
        </div>
      )}
    </div>
  );
}

// ── Main component ────────────────────────────────────────────────────────────

export default function PortfolioGrowthChart({ equityHoldings, liveData }) {
  const [portfolioHistories, setPortfolioHistories] = useState(null);
  const [usdinrHistory,      setUsdinrHistory]      = useState({});
  const [bmHistories,        setBmHistories]        = useState({});
  const [fetchError,         setFetchError]         = useState(null);
  const [range,              setRange]              = useState("All");

  const symbols = useMemo(() => {
    const m = new Map();
    for (const h of equityHoldings) {
      if (h.type === "us_stock" && h.symbol && (h.quantity||0) > 0)
        m.set(h.symbol, "stock");
      else if (h.type === "in_stock" && h.symbol && (h.quantity||0) > 0)
        m.set(normalizeSymbol(h.symbol, "NSE"), "stock");
      else if (h.type === "mf" && h.schemeCode && (h.units||0) > 0)
        m.set(String(h.schemeCode), "mf");
    }
    return [...m.entries()].map(([sym, type]) => ({ sym, type }));
  }, [equityHoldings]);

  const symKey = symbols.map(s => s.sym).sort().join(",");

  useEffect(() => {
    if (symbols.length === 0) { setPortfolioHistories({}); return; }
    setPortfolioHistories(null);
    setFetchError(null);

    (async () => {
      try {
        const [portResults, usdResult, bmResults] = await Promise.all([
          Promise.allSettled(
            symbols.map(({ sym, type }) =>
              getMonthlyHistory(sym, type).then(h => [sym, h])
            )
          ),
          getMonthlyHistory("USDINR=X", "stock").catch(() => ({})),
          Promise.allSettled(
            BENCHMARKS.map(b =>
              getBenchmarkHistory(b).then(h => [b.key, h])
            )
          ),
        ]);

        const ph = {};
        for (const r of portResults)
          if (r.status === "fulfilled") { const [s, h] = r.value; ph[s] = h; }

        const bh = {};
        for (const r of bmResults)
          if (r.status === "fulfilled") { const [k, h] = r.value; bh[k] = h; }

        setPortfolioHistories(ph);
        setUsdinrHistory(usdResult);
        setBmHistories(bh);
      } catch {
        setFetchError("Could not fetch price history. Check your connection.");
      }
    })();
  }, [symKey]);

  // ── Full monthly series ───────────────────────────────────────────────────────
  const chartData = useMemo(() => {
    if (portfolioHistories === null || equityHoldings.length === 0) return null;

    const fallbackUSDINR = liveData?.USDINR || 85;
    const endYM = nowYM();

    const acqMonths = equityHoldings.map(holdingYM).filter(Boolean).sort();
    if (acqMonths.length === 0) return [];
    const startYM = acqMonths[0];
    const months  = monthRange(startYM, endYM);

    const portVal = {};
    for (const ym of months) {
      let val = 0;
      for (const h of equityHoldings) {
        const acqYM = holdingYM(h);
        if (!acqYM || acqYM > ym) continue;
        const fx = nearestPrice(usdinrHistory, ym) || fallbackUSDINR;
        if (h.type === "us_stock") {
          const p = nearestPrice(portfolioHistories[h.symbol] || {}, ym);
          val += p != null ? h.quantity * p * fx : (h.costBasisINR || 0);
        } else if (h.type === "in_stock") {
          const sym = normalizeSymbol(h.symbol, "NSE");
          const p   = nearestPrice(portfolioHistories[sym] || {}, ym);
          val += p != null ? h.quantity * p : (h.costBasisINR || 0);
        } else if (h.type === "mf" && (h.units||0) > 0) {
          const nav = nearestPrice(portfolioHistories[String(h.schemeCode)] || {}, ym);
          val += nav != null ? h.units * nav : (h.costBasisINR || 0);
        }
      }
      portVal[ym] = Math.round(val);
    }

    const investEvents = equityHoldings
      .filter(h => holdingYM(h) && (h.costBasisINR || 0) > 0)
      .map(h => ({ ym: holdingYM(h), amountINR: h.costBasisINR }));

    const eventsByMonth = {};
    for (const ev of investEvents)
      eventsByMonth[ev.ym] = (eventsByMonth[ev.ym] || 0) + ev.amountINR;

    const bmVal = {};
    for (const bm of BENCHMARKS) {
      const hist = bmHistories[bm.key] || {};
      if (Object.keys(hist).length === 0) continue;

      let cumUnits = 0;
      const valByMonth = {};

      for (const ym of months) {
        const invested = eventsByMonth[ym] || 0;
        if (invested > 0) {
          const bmP = nearestPrice(hist, ym);
          if (bmP != null && bmP > 0) {
            if (bm.key === "sp500") {
              const fx = nearestPrice(usdinrHistory, ym) || fallbackUSDINR;
              cumUnits += (invested / fx) / bmP;
            } else {
              cumUnits += invested / bmP;
            }
          }
        }
        if (cumUnits > 0) {
          const bmP = nearestPrice(hist, ym);
          if (bmP != null) {
            if (bm.key === "sp500") {
              const fx = nearestPrice(usdinrHistory, ym) || fallbackUSDINR;
              valByMonth[ym] = Math.round(cumUnits * bmP * fx);
            } else {
              valByMonth[ym] = Math.round(cumUnits * bmP);
            }
          }
        }
      }
      bmVal[bm.key] = valByMonth;
    }

    return months.map(ym => ({
      ym,
      label:     fmtMonthLabel(ym),
      portfolio: portVal[ym] || null,
      nifty:     bmVal.nifty?.[ym] ?? null,
      sp500:     bmVal.sp500?.[ym] ?? null,
      gold:      bmVal.gold?.[ym]  ?? null,
    }));
  }, [portfolioHistories, usdinrHistory, bmHistories, equityHoldings, liveData]);

  // ── Slice to selected range (growth chart only) ───────────────────────────────
  const visibleData = useMemo(() => {
    if (!chartData || chartData.length === 0) return chartData;
    const cfg = RANGES.find(r => r.label === range);
    if (!cfg || (!cfg.months && !cfg.ytd)) return chartData;
    const endYM = nowYM();
    const startYM = cfg.ytd
      ? `${new Date().getFullYear()}-01`
      : subtractMonths(endYM, cfg.months);
    const sliced = chartData.filter(d => d.ym >= startYM);
    return sliced.length >= 2 ? sliced : chartData;
  }, [chartData, range]);

  // ── Render ────────────────────────────────────────────────────────────────────
  const card = {
    background:T.card, borderRadius:"14px",
    border:`1px solid ${T.border}`, padding:"18px 16px",
  };

  if (portfolioHistories === null) {
    return (
      <div style={{ ...card, textAlign:"center", padding:"36px 20px" }}>
        <div style={{ color:T.accent, fontSize:"13px", fontWeight:700 }}>
          Fetching price history…
        </div>
        <div style={{ color:T.textMuted, fontSize:"11px", marginTop:"6px" }}>
          Historical prices are cached after the first load
        </div>
      </div>
    );
  }

  if (fetchError) {
    return (
      <div style={{ ...card, textAlign:"center", color:T.red, fontSize:"13px" }}>
        {fetchError}
      </div>
    );
  }

  if (!chartData || chartData.length < 2) {
    return (
      <div style={{ ...card, textAlign:"center", color:T.textMuted, fontSize:"13px" }}>
        Add equity holdings with acquisition dates to see portfolio growth.
      </div>
    );
  }

  const portPoints  = visibleData.filter(d => d.portfolio != null);
  const firstVal    = portPoints[0]?.portfolio;
  const lastVal     = portPoints[portPoints.length - 1]?.portfolio;
  const totalRetPct = firstVal && lastVal
    ? ((lastVal / firstVal - 1) * 100).toFixed(1)
    : null;

  const tickEvery = Math.max(1, Math.floor(visibleData.length / 8));

  const CustomTooltip = ({ active, payload, label }) => {
    if (!active || !payload?.length) return null;
    const sorted = [...payload].filter(p => p.value != null).sort((a,b) => b.value - a.value);
    return (
      <div style={{ background:T.surface, border:`1px solid ${T.border}`,
        borderRadius:"10px", padding:"10px 14px", fontSize:"12px", minWidth:"170px" }}>
        <div style={{ fontWeight:700, color:T.text, marginBottom:"8px" }}>{label}</div>
        {sorted.map(p => (
          <div key={p.dataKey}
            style={{ display:"flex", justifyContent:"space-between", gap:"16px", marginBottom:"3px" }}>
            <span style={{ color:p.color }}>{p.name}</span>
            <span style={{ fontFamily:"monospace", fontWeight:700, color:T.text }}>
              {fmtL(p.value)}
            </span>
          </div>
        ))}
      </div>
    );
  };

  return (
    <div style={card}>
      {/* ── Growth chart ─────────────────────────────────────────────────────── */}
      <div style={{ display:"flex", justifyContent:"space-between",
        alignItems:"flex-start", marginBottom:"16px", flexWrap:"wrap", gap:"8px" }}>
        <div>
          <div style={{ fontSize:"10px", color:T.textMuted, fontWeight:700,
            letterSpacing:"0.6px", textTransform:"uppercase", marginBottom:"4px" }}>
            Portfolio Growth vs Benchmarks
          </div>
          <div style={{ fontSize:"11px", color:T.textMuted }}>
            If same ₹ invested on same dates in Gold / Nifty / S&amp;P 500
          </div>
        </div>
        {totalRetPct !== null && (
          <div style={{ textAlign:"right", flexShrink:0 }}>
            <div style={{ fontSize:"10px", color:T.textMuted, marginBottom:"2px" }}>
              Portfolio return
            </div>
            <div style={{ fontFamily:"monospace", fontSize:"18px", fontWeight:800,
              color: Number(totalRetPct) >= 0 ? T.accent : T.red }}>
              {Number(totalRetPct) >= 0 ? "+" : ""}{totalRetPct}%
            </div>
            <div style={{ fontSize:"10px", color:T.textMuted }}>
              {fmtMonthLabel(portPoints[0].ym)} → now
            </div>
          </div>
        )}
      </div>

      <div style={{ display:"flex", gap:"4px", flexWrap:"wrap", marginBottom:"14px" }}>
        {RANGES.map(r => {
          const active = range === r.label;
          return (
            <button key={r.label} onClick={() => setRange(r.label)} style={{
              padding:"4px 10px", borderRadius:"6px", border:"none", cursor:"pointer",
              fontSize:"11px", fontWeight:700,
              background: active ? T.accent : T.surface,
              color:       active ? T.bg     : T.textMuted,
              transition:"background 0.15s",
            }}>{r.label}</button>
          );
        })}
      </div>

      <ResponsiveContainer width="100%" height={260}>
        <LineChart data={visibleData} margin={{ top:4, right:6, left:0, bottom:0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke={T.border} vertical={false}/>
          <XAxis dataKey="label" tick={{ fill:T.textMuted, fontSize:10 }}
            axisLine={false} tickLine={false} interval={tickEvery - 1}/>
          <YAxis tickFormatter={fmtL} tick={{ fill:T.textMuted, fontSize:10 }}
            axisLine={false} tickLine={false} width={56}/>
          <Tooltip content={<CustomTooltip/>}/>
          <Legend wrapperStyle={{ fontSize:"11px", paddingTop:"10px" }}/>
          <Line type="monotone" dataKey="portfolio" name="My Portfolio"
            stroke={T.accent} strokeWidth={2.5} dot={false} connectNulls/>
          <Line type="monotone" dataKey="nifty" name="Nifty 50"
            stroke={T.blue} strokeWidth={1.5} dot={false} connectNulls strokeDasharray="5 3"/>
          <Line type="monotone" dataKey="sp500" name="S&P 500 (₹)"
            stroke={T.purple} strokeWidth={1.5} dot={false} connectNulls strokeDasharray="5 3"/>
          <Line type="monotone" dataKey="gold" name="Gold"
            stroke="#EAB308" strokeWidth={1.5} dot={false} connectNulls strokeDasharray="5 3"/>
        </LineChart>
      </ResponsiveContainer>

      <div style={{ fontSize:"10px", color:T.textMuted, marginTop:"10px", lineHeight:1.6 }}>
        Gold = GOLDBEES:NSE · Nifty 50 and S&amp;P 500 use Twelve Data symbols × USD/INR history
        · Prices cached locally after first fetch
      </div>

      {/* ── Drawdown chart ───────────────────────────────────────────────────── */}
      <DrawdownSection chartData={chartData}/>
    </div>
  );
}
