import { useState, useEffect, useCallback, useRef } from "react";
import { supabase } from "./lib/supabase";
import { TABS, EMPLOYER, LIVE_DEFAULTS } from "./lib/constants";
import { clearBiometricEnrollment } from "./lib/biometric";
import { T } from "./lib/theme";
import { getCurrentFY, getFYOptions, genId } from "./lib/formatters";
import { loadData, saveData } from "./lib/storage";
import { SEED_DATA } from "./lib/seed";
import { IMPORTED_TX } from "./lib/importedExpenses";
import { fetchLiveData } from "./lib/marketData";

import LiveStrip from "./components/LiveStrip";
import LoginScreen from "./components/LoginScreen";
import LockScreen from "./components/LockScreen";
import DashboardTab from "./components/dashboard/DashboardTab";
import IncomeTab from "./components/income/IncomeTab";
import InvestmentsTab from "./components/investments/InvestmentsTab";
import ExpensesTab from "./components/expenses/ExpensesTab";
import DailyExpensesTab from "./components/expenses/DailyExpensesTab";
import PortfolioTab from "./components/portfolio/PortfolioTab";
import RetirementTab from "./components/retirement/RetirementTab";

function buildExpensesWithTx(txList, prevExpenses) {
  const fyMap = {};
  for (const tx of txList) {
    const [y, m] = tx.date.split("-").map(Number); // m = 1-12
    const fyYear = m >= 4 ? y : y - 1;
    const fyKey  = `FY${fyYear}-${String(fyYear + 1).slice(2)}`;
    const mi     = m >= 4 ? m - 4 : m + 8; // Apr=0, Mar=11
    if (!fyMap[fyKey])       fyMap[fyKey]       = {};
    if (!fyMap[fyKey][mi])   fyMap[fyKey][mi]   = {};
    fyMap[fyKey][mi][tx.categoryId] = (fyMap[fyKey][mi][tx.categoryId] || 0) + Number(tx.amount);
  }

  const next = { ...prevExpenses };
  for (const fyKey of Object.keys(next)) {
    if (fyKey.startsWith("FY")) next[fyKey] = { ...next[fyKey], txActuals: {} };
  }
  for (const [fyKey, months] of Object.entries(fyMap)) {
    next[fyKey] = { ...(next[fyKey] || {}), txActuals: months };
  }
  return next;
}

function syncIncomeMonthFromRsuEvents(incomeData, rsuData, fyKey, person, monthIdx) {
  const nextIncome = { ...incomeData };
  if (!nextIncome[fyKey]) nextIncome[fyKey] = {};
  if (!nextIncome[fyKey][person]) nextIncome[fyKey][person] = {};

  const currentMonth = nextIncome[fyKey][person][monthIdx] || {};
  const monthEvents = (rsuData?.[fyKey] || []).filter(
    (event) => event.person === person && event.month_idx === monthIdx
  );

  if (!monthEvents.length) {
    nextIncome[fyKey][person][monthIdx] = {
      ...currentMonth,
      rsu_net_shares: "",
      rsu_price_usd: "",
      rsu_usd_inr: "",
      rsu_vest_date: "",
    };
    return nextIncome;
  }

  const totals = monthEvents.reduce((acc, event) => {
    const netUnits = Math.max(0, Number(event.units_vested) - (Number(event.tax_withheld_units) || 0));
    const priceUsd = Number(event.stock_price_usd) || 0;
    const usdInr = Number(event.usd_inr_rate) || 0;
    acc.netShares += netUnits;
    acc.priceWeighted += netUnits * priceUsd;
    acc.netInr += netUnits * priceUsd * usdInr;
    return acc;
  }, { netShares: 0, priceWeighted: 0, netInr: 0 });

  const latestVestDate = [...monthEvents]
    .map((event) => event.vest_date)
    .filter(Boolean)
    .sort()
    .at(-1) || "";

  const rsuPriceUsd = totals.netShares > 0 ? totals.priceWeighted / totals.netShares : 0;
  const rsuUsdInr = totals.netShares > 0 && rsuPriceUsd > 0
    ? totals.netInr / (totals.netShares * rsuPriceUsd)
    : 0;

  nextIncome[fyKey][person][monthIdx] = {
    ...currentMonth,
    rsu_net_shares: Number(totals.netShares.toFixed(4)),
    rsu_price_usd: Number(rsuPriceUsd.toFixed(2)),
    rsu_usd_inr: Number(rsuUsdInr.toFixed(2)),
    rsu_vest_date: latestVestDate,
  };
  return nextIncome;
}

export default function FamilyFinanceTracker() {
  const [activeTab,      setActiveTab]      = useState("dashboard");
  const [fy,             setFY]             = useState(getCurrentFY());
  const [incomeData,     setIncomeData]     = useState({});
  const [rsuData,        setRsuData]        = useState({});
  const [investmentsData,setInvestmentsData]= useState({});
  const [expensesData,   setExpensesData]   = useState({});
  const [portfolioData,  setPortfolioData]  = useState({});
  const [rsuGrants,      setRsuGrants]      = useState([]);
  const [holdingsData,   setHoldingsData]   = useState([]);
  const [txData,         setTxData]         = useState([]);
  const [retirementData, setRetirementData] = useState({});
  const [nwHistory,      setNwHistory]      = useState([]); // [{ date:"YYYY-MM-DD", value }]
  const [goalLiveValues, setGoalLiveValues] = useState({}); // { [goalId]: liveINR } — cached from Dashboard
  const [liveData,       setLiveData]       = useState(LIVE_DEFAULTS);
  const [refreshing,     setRefreshing]     = useState(false);
  const [loading,        setLoading]        = useState(true);
  const [user,           setUser]           = useState(null);
  const [authReady,      setAuthReady]      = useState(!supabase); // true immediately if no supabase
  const [syncing,        setSyncing]        = useState(false);
  const [syncState,      setSyncState]      = useState(supabase ? "checking" : "local-only");
  const [lastSyncAt,     setLastSyncAt]     = useState(null);
  const [locked,         setLocked]         = useState(false);
  // Person filter — persisted across tabs via localStorage
  const [personFilter, setPersonFilter] = useState(() => {
    try { return localStorage.getItem("dk-person-filter") || "all"; } catch { return "all"; }
  });
  const updatePersonFilter = (f) => {
    setPersonFilter(f);
    try { localStorage.setItem("dk-person-filter", f); } catch {}
  };
  const saveRef     = useRef(null);
  const userRef     = useRef(null);
  const restoreRef  = useRef(null);
  const cloudUpdatedAtRef = useRef(null);
  const pendingSaveRef = useRef(false);
  const [restoreMsg, setRestoreMsg] = useState(null); // { type: "ok"|"err", text }

  const applyLoadedSnapshot = useCallback((saved) => {
    const income = saved?.incomeData || SEED_DATA.incomeData;
    const rsus = saved?.rsuData || SEED_DATA.rsuData;
    const investments = saved?.investmentsData || SEED_DATA.investmentsData;
    const portfolio = saved?.portfolioData || SEED_DATA.portfolioData;
    const grants = saved?.rsuGrants || SEED_DATA.rsuGrants;
    const holdings = saved?.holdingsData || [];
    const retirement = saved?.retirementData || {};
    const netWorth = saved?.nwHistory || [];
    const tx = saved?.txData?.length > 0 ? saved.txData : IMPORTED_TX;
    const baseExpenses = saved?.expensesData || SEED_DATA.expensesData;
    const healedExpenses = buildExpensesWithTx(tx, baseExpenses);

    setIncomeData(income);
    setRsuData(rsus);
    setInvestmentsData(investments);
    setExpensesData(healedExpenses);
    setPortfolioData(portfolio);
    setRsuGrants(grants);
    setHoldingsData(holdings);
    setRetirementData(retirement);
    setNwHistory(netWorth);
    nwHistoryRef.current = netWorth;
    setTxData(tx);
  }, []);

  const currentSnapshot = useCallback(() => ({
    incomeData,
    rsuData,
    investmentsData,
    expensesData,
    portfolioData,
    rsuGrants,
    holdingsData,
    txData,
    retirementData,
    nwHistory: nwHistoryRef.current,
  }), [
    incomeData,
    rsuData,
    investmentsData,
    expensesData,
    portfolioData,
    rsuGrants,
    holdingsData,
    txData,
    retirementData,
  ]);

  const refreshMarket = useCallback(async (force = false) => {
    setRefreshing(true);
    try {
      const result = await fetchLiveData({ force });
      setLiveData(prev => ({
        MSFT:    result.MSFT    ?? prev.MSFT,
        NVDA:    result.NVDA    ?? prev.NVDA,
        USDINR:  result.USDINR  ?? prev.USDINR,
        fetchedAt: result.fetchedAt,
        error:   result.error,
        partial: result.partial,
      }));
    } catch (_) { /* leave previous data intact */ }
    setRefreshing(false);
  }, []);

  // Fetch on mount + every 15 minutes
  useEffect(() => {
    refreshMarket();
    const id = setInterval(refreshMarket, 15 * 60 * 1000);
    return () => clearInterval(id);
  }, [refreshMarket]);

  // Auth state listener
  useEffect(()=>{
    if(!supabase){ setAuthReady(true); return; }
    supabase.auth.getSession().then(({ data:{ session } })=>{
      setUser(session?.user ?? null);
      userRef.current = session?.user ?? null;
      // Always lock when a session is found — LockScreen handles enrollment if needed
      if (session?.user) setLocked(true);
      setAuthReady(true);
    });
    const { data:{ subscription } } = supabase.auth.onAuthStateChange((_e, session)=>{
      setUser(session?.user ?? null);
      userRef.current = session?.user ?? null;
      // Lock on new sign-in so LockScreen can prompt for fingerprint enrollment
      if (_e === "SIGNED_IN") setLocked(true);
    });
    return ()=>subscription.unsubscribe();
  },[]);

  // Lock when app comes back from background after >30 s
  useEffect(()=>{
    let hiddenAt = 0;
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        hiddenAt = Date.now();
      } else if (document.visibilityState === "visible" && hiddenAt > 0) {
        if (Date.now() - hiddenAt > 30_000 && userRef.current) setLocked(true);
        hiddenAt = 0;
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  },[]); // userRef keeps this fresh without re-subscribing

  const refreshFromCloud = useCallback(async () => {
    if (!supabase || !userRef.current?.id || pendingSaveRef.current) return;
    setSyncState("checking");
    const remote = await loadData(userRef.current.id, { remoteOnly: true });
    if (remote?.source === "error") {
      setSyncState("local-pending");
      return;
    }
    if (!remote?.data || !remote.updatedAt) {
      setSyncState(cloudUpdatedAtRef.current ? "synced" : "local-only");
      return;
    }
    if (!cloudUpdatedAtRef.current || remote.updatedAt > cloudUpdatedAtRef.current) {
      applyLoadedSnapshot(remote.data);
      cloudUpdatedAtRef.current = remote.updatedAt;
    }
    setLastSyncAt(remote.updatedAt);
    setSyncState("synced");
  }, [applyLoadedSnapshot]);

  const retryCloudSync = useCallback(async () => {
    if (!supabase || !userRef.current?.id || pendingSaveRef.current) return;
    setSyncing(true);
    setSyncState("saving");
    pendingSaveRef.current = true;
    const saved = await saveData(currentSnapshot(), userRef.current.id);
    pendingSaveRef.current = false;
    setSyncing(false);
    if (saved?.source === "cloud") {
      cloudUpdatedAtRef.current = saved.updatedAt || cloudUpdatedAtRef.current;
      setLastSyncAt(saved.updatedAt || null);
      setSyncState("synced");
      return;
    }
    setSyncState("local-pending");
  }, [currentSnapshot]);

  // Load data once auth/user is ready
  useEffect(()=>{
    if(!authReady) return;
    if (supabase && !user?.id) return;
    (async()=>{
      setLoading(true);
      const loaded = await loadData(userRef.current?.id);
      if(loaded?.data){
        applyLoadedSnapshot(loaded.data);
        cloudUpdatedAtRef.current = loaded.updatedAt || null;
        setLastSyncAt(loaded.updatedAt || null);
        setSyncState(loaded.source === "cloud" ? "synced" : "local-only");
      } else {
        const initialData = {
          incomeData: SEED_DATA.incomeData,
          rsuData: SEED_DATA.rsuData,
          investmentsData: SEED_DATA.investmentsData,
          expensesData: SEED_DATA.expensesData,
          portfolioData: SEED_DATA.portfolioData,
          rsuGrants: SEED_DATA.rsuGrants,
          holdingsData: [],
          txData: IMPORTED_TX,
          retirementData: {},
          nwHistory: [],
        };
        applyLoadedSnapshot(initialData);
        const saved = await saveData(initialData, userRef.current?.id);
        cloudUpdatedAtRef.current = saved?.updatedAt || null;
        setLastSyncAt(saved?.source === "cloud" ? saved.updatedAt || null : null);
        setSyncState(saved?.source === "cloud" ? "synced" : "local-pending");
      }
      setLoading(false);
    })();
  },[authReady, user?.id, applyLoadedSnapshot]);

  const nwHistoryRef = useRef([]);
  const persist = useCallback((iD,rD,invD,expD,portD,rG,hD,tD,retD,nwH)=>{
    if(saveRef.current) clearTimeout(saveRef.current);
    setSyncing(true);
    setSyncState("saving");
    saveRef.current = setTimeout(async()=>{
      const nwHistory = nwH ?? nwHistoryRef.current;
      pendingSaveRef.current = true;
      const saved = await saveData({incomeData:iD, rsuData:rD, investmentsData:invD, expensesData:expD, portfolioData:portD, rsuGrants:rG, holdingsData:hD, txData:tD, retirementData:retD, nwHistory}, userRef.current?.id);
      if (saved?.source === "cloud") {
        cloudUpdatedAtRef.current = saved.updatedAt || cloudUpdatedAtRef.current;
        setLastSyncAt(saved.updatedAt || null);
        setSyncState("synced");
      } else {
        setSyncState("local-pending");
      }
      pendingSaveRef.current = false;
      setSyncing(false);
    }, 500);
  },[]);

  const updateMonthlyIncome = (person, mi, data) => {
    const next={...incomeData};
    if(!next[fy])         next[fy]={};
    if(!next[fy][person]) next[fy][person]={};
    next[fy][person][mi]=data;
    // sticky EPF/ESPP/car propagation
    if(data.epf||data.car_lease){
      for(let i=mi+1;i<12;i++){
        if(!next[fy][person][i]) next[fy][person][i]={};
        const ex=next[fy][person][i];
        if(!ex.epf && data.epf) ex.epf=data.epf;
        if(person==="Selva"&&!ex.car_lease&&data.car_lease) ex.car_lease=data.car_lease;
      }
    }
    setIncomeData(next);
    persist(next, rsuData, investmentsData, expensesData, portfolioData, rsuGrants, holdingsData, txData, retirementData);
  };

  const addRsuEvent = (event) => {
    const next={...rsuData};
    if(!next[event.fy]) next[event.fy]=[];
    next[event.fy]=[...next[event.fy],event];
    const nextIncome = syncIncomeMonthFromRsuEvents(incomeData, next, event.fy, event.person, event.month_idx);
    setIncomeData(nextIncome);
    setRsuData(next);
    persist(nextIncome, next, investmentsData, expensesData, portfolioData, rsuGrants, holdingsData, txData, retirementData);
  };

  const deleteRsuEvent = (id) => {
    let deletedEvent = null;
    const next={...rsuData};
    Object.keys(next).forEach(k=>{
      const match = next[k].find(e=>e.id===id);
      if (match) deletedEvent = match;
      next[k]=next[k].filter(e=>e.id!==id);
    });
    let nextIncome = incomeData;
    if (deletedEvent) {
      nextIncome = syncIncomeMonthFromRsuEvents(
        incomeData,
        next,
        deletedEvent.fy,
        deletedEvent.person,
        deletedEvent.month_idx
      );
      setIncomeData(nextIncome);
    }
    setRsuData(next);
    persist(nextIncome, next, investmentsData, expensesData, portfolioData, rsuGrants, holdingsData, txData, retirementData);
  };

  const addRsuGrant = (grant) => {
    const next = [...rsuGrants, grant];
    setRsuGrants(next);
    persist(incomeData, rsuData, investmentsData, expensesData, portfolioData, next, holdingsData, txData, retirementData);
  };

  const deleteRsuGrant = (id) => {
    const next = rsuGrants.filter(g => g.id !== id);
    setRsuGrants(next);
    persist(incomeData, rsuData, investmentsData, expensesData, portfolioData, next, holdingsData, txData, retirementData);
  };

  const updateRsuGrant = (id, changes) => {
    const next = rsuGrants.map(g => g.id === id ? { ...g, ...changes } : g);
    setRsuGrants(next);
    persist(incomeData, rsuData, investmentsData, expensesData, portfolioData, next, holdingsData, txData, retirementData);
  };

  const updateInvestments = (fyKey, data) => {
    const next={...investmentsData,[fyKey]:data};
    setInvestmentsData(next);
    persist(incomeData, rsuData, next, expensesData, portfolioData, rsuGrants, holdingsData, txData, retirementData);
  };

  const updateExpenses = (fyKey, data) => {
    const next={...expensesData,[fyKey]:data};
    setExpensesData(next);
    persist(incomeData, rsuData, investmentsData, next, portfolioData, rsuGrants, holdingsData, txData, retirementData);
  };

  const updatePortfolio = (fyKey, data) => {
    const next={...portfolioData,[fyKey]:data};
    setPortfolioData(next);
    persist(incomeData, rsuData, investmentsData, expensesData, next, rsuGrants, holdingsData, txData, retirementData);
  };

  const addHolding = (h) => {
    const samePortfolio = holdingsData.find(existing =>
      existing.person === h.person && existing.type === h.type &&
      (h.type === "mf" ? existing.schemeCode === h.schemeCode : existing.symbol === h.symbol)
    );
    const next = [...holdingsData, {
      ...h,
      ...(samePortfolio && h.goalTag == null ? { goalTag: samePortfolio.goalTag } : {}),
      ...(samePortfolio && h.categoryOverride == null ? { categoryOverride: samePortfolio.categoryOverride } : {}),
    }];
    setHoldingsData(next);
    persist(incomeData, rsuData, investmentsData, expensesData, portfolioData, rsuGrants, next, txData, retirementData);
  };

  const deleteHolding = (id) => {
    const next = holdingsData.filter(h => h.id !== id);
    setHoldingsData(next);
    persist(incomeData, rsuData, investmentsData, expensesData, portfolioData, rsuGrants, next, txData, retirementData);
  };

  const updateHolding = (id, changes) => {
    const next = holdingsData.map(h => h.id === id ? { ...h, ...changes } : h);
    setHoldingsData(next);
    persist(incomeData, rsuData, investmentsData, expensesData, portfolioData, rsuGrants, next, txData, retirementData);
  };

  const updateHoldingsBatch = (updates) => {
    // updates: array of { id, changes }
    const next = holdingsData.map(h => {
      const u = updates.find(u => u.id === h.id);
      return u ? { ...h, ...u.changes } : h;
    });
    setHoldingsData(next);
    persist(incomeData, rsuData, investmentsData, expensesData, portfolioData, rsuGrants, next, txData, retirementData);
  };

  // Apply FIFO sells against a mutable lot array (sorted oldest-first).
  // Mutates lots in place, removes fully-sold lots.
  const applyFifoSells = (lots, sells, qtyKey) => {
    // Sort sells by date so they're applied chronologically
    const sortedSells = [...sells].sort((a, b) => a.date.localeCompare(b.date));
    for (const sell of sortedSells) {
      let remaining = sell.qty;
      for (const lot of lots) {
        if (remaining <= 0) break;
        if (lot.date > sell.date) break; // can only sell lots bought before sell date
        const before = lot[qtyKey];
        const deduct = Math.min(before, remaining);
        lot[qtyKey]      = before - deduct;
        lot.costBasisINR = before > 0 ? lot.costBasisINR * (lot[qtyKey] / before) : 0;
        remaining -= deduct;
      }
    }
    return lots.filter(l => l[qtyKey] > 0.0001);
  };

  // Merge new stock lots into existing, dedup by (date+qty+avgPrice), apply FIFO sells.
  const mergeStockLots = (person, stocks) => {
    let next = [...holdingsData];
    for (const stock of stocks) {
      // Existing lots for this symbol+person as mutable objects
      const existing = next
        .filter(h => h.type === "in_stock" && h.person === person && h.symbol === stock.symbol)
        .map(h => ({ ...h }));
      next = next.filter(h => !(h.type === "in_stock" && h.person === person && h.symbol === stock.symbol));

      // Merge new buy lots — skip if same (date, qty, avgPrice) already exists
      for (const lot of stock.lots) {
        const isDup = existing.some(e =>
          e.acquisitionDate === lot.date &&
          Math.abs(e.quantity - lot.qty) < 0.001 &&
          Math.abs((e.costBasisINR / e.quantity) - lot.avgPrice) < 0.01
        );
        if (!isDup) {
          existing.push({
            id: genId(), type: "in_stock", person,
            name: stock.symbol, symbol: stock.symbol,
            quantity: lot.qty, costBasisINR: lot.costBasisINR,
            acquisitionDate: lot.date,
            ...(existing[0]?.goalTag != null ? { goalTag: existing[0].goalTag } : {}),
            ...(existing[0]?.categoryOverride ? { categoryOverride: existing[0].categoryOverride } : {}),
          });
        }
      }

      // Sort oldest-first, apply FIFO sells, push survivors back
      existing.sort((a, b) => a.acquisitionDate.localeCompare(b.acquisitionDate));
      const survivors = applyFifoSells(existing, stock.sells || [], "quantity");
      next = [...next, ...survivors];
    }
    setHoldingsData(next);
    persist(incomeData, rsuData, investmentsData, expensesData, portfolioData, rsuGrants, next, txData, retirementData);
  };

  // Merge new MF SIP lots into existing, dedup by (date, units, navPrice), apply FIFO sells.
  const mergeMFLots = (person, funds) => {
    let next = [...holdingsData];
    for (const fund of funds) {
      const matchKey = h =>
        h.type === "mf" && h.person === person &&
        ((fund.schemeCode && h.schemeCode === fund.schemeCode) || h.isin === fund.isin);

      const existing = next.filter(matchKey).map(h => ({ ...h }));
      next = next.filter(h => !matchKey(h));

      for (const lot of fund.lots) {
        const isDup = existing.some(e =>
          e.acquisitionDate === lot.date &&
          Math.abs(e.units - lot.qty) < 0.001
        );
        if (!isDup) {
          existing.push({
            id: genId(), type: "mf", person,
            name: fund.schemeName || fund.name,
            schemeCode: fund.schemeCode || "",
            isin: fund.isin,
            units: lot.qty, costBasisINR: lot.costBasisINR,
            acquisitionDate: lot.date,
            ...(existing[0]?.goalTag != null ? { goalTag: existing[0].goalTag } : {}),
            ...(existing[0]?.categoryOverride ? { categoryOverride: existing[0].categoryOverride } : {}),
          });
        }
      }

      existing.sort((a, b) => a.acquisitionDate.localeCompare(b.acquisitionDate));
      const survivors = applyFifoSells(existing, fund.sells || [], "units");
      next = [...next, ...survivors];
    }
    setHoldingsData(next);
    persist(incomeData, rsuData, investmentsData, expensesData, portfolioData, rsuGrants, next, txData, retirementData);
  };

  // Bulk upsert: match by schemeCode (mf) + person → update; else add new.
  const upsertHoldings = (person, items) => {
    let next = [...holdingsData];
    for (const item of items) {
      const idx = next.findIndex(h =>
        h.person === person && h.type === "mf" && h.schemeCode === item.schemeCode
      );
      if (idx >= 0) {
        next[idx] = { ...next[idx], units: item.units, costBasisINR: item.costBasisINR };
      } else {
        next = [...next, item];
      }
    }
    setHoldingsData(next);
    persist(incomeData, rsuData, investmentsData, expensesData, portfolioData, rsuGrants, next, txData, retirementData);
  };

  // ── Daily transaction handlers ──────────────────────────────────────────
  const addTx = (tx) => {
    const nextTx  = [...txData, tx];
    const nextExp = rollTxIntoExpenses(nextTx); // returns updated expensesData
    setTxData(nextTx);
    persist(incomeData, rsuData, investmentsData, nextExp, portfolioData, rsuGrants, holdingsData, nextTx, retirementData);
  };

  const deleteTx = (id) => {
    const nextTx  = txData.filter(t => t.id !== id);
    const nextExp = rollTxIntoExpenses(nextTx);
    setTxData(nextTx);
    persist(incomeData, rsuData, investmentsData, nextExp, portfolioData, rsuGrants, holdingsData, nextTx, retirementData);
  };

  const editTx = (tx) => {
    const nextTx  = txData.map(t => t.id === tx.id ? tx : t);
    const nextExp = rollTxIntoExpenses(nextTx);
    setTxData(nextTx);
    persist(incomeData, rsuData, investmentsData, nextExp, portfolioData, rsuGrants, holdingsData, nextTx, retirementData);
  };

  // Convenience: update state + return new expenses for immediate use in persist()
  const rollTxIntoExpenses = (txList, currentExpenses) => {
    const next = buildExpensesWithTx(txList, currentExpenses ?? expensesData);
    setExpensesData(next);
    return next;
  };

  const exportBackup = () => {
    const payload = {
      exportedAt: new Date().toISOString(),
      appVersion: "v1.6",
      data: { incomeData, rsuData, investmentsData, expensesData, portfolioData,
              rsuGrants, holdingsData, txData, retirementData },
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement("a");
    a.href     = url;
    a.download = `duddukaasu-backup-${new Date().toISOString().slice(0,10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleRestoreFile = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = "";
    const reader = new FileReader();
    reader.onload = (ev) => {
      try {
        const parsed = JSON.parse(ev.target.result);
        const d = parsed.data || parsed; // support both wrapped and raw formats
        const required = ["incomeData","expensesData","holdingsData"];
        if (!required.every(k => k in d)) throw new Error("Missing required fields — is this a valid backup?");
        if (!window.confirm(
          `Restore backup from ${parsed.exportedAt ? new Date(parsed.exportedAt).toLocaleString() : "unknown date"}?\n\n` +
          `This will overwrite ALL current data. Your current data will be downloaded first as a safety backup.`
        )) return;
        // Auto-export current data before overwriting
        exportBackup();
        // Apply
        if (d.incomeData)      setIncomeData(d.incomeData);
        if (d.rsuData)         setRsuData(d.rsuData);
        if (d.investmentsData) setInvestmentsData(d.investmentsData);
        if (d.portfolioData)   setPortfolioData(d.portfolioData);
        if (d.rsuGrants)       setRsuGrants(d.rsuGrants);
        if (d.holdingsData)    setHoldingsData(d.holdingsData);
        if (d.retirementData)  setRetirementData(d.retirementData);
        // Heal txActuals from txData when restoring backup
        const restoredTx  = d.txData || txData;
        const restoredExp = buildExpensesWithTx(restoredTx, d.expensesData || expensesData);
        setTxData(restoredTx);
        setExpensesData(restoredExp);
        persist(
          d.incomeData      || incomeData,
          d.rsuData         || rsuData,
          d.investmentsData || investmentsData,
          restoredExp,
          d.portfolioData   || portfolioData,
          d.rsuGrants       || rsuGrants,
          d.holdingsData    || holdingsData,
          restoredTx,
          d.retirementData  || retirementData,
        );
        setRestoreMsg({ type: "ok", text: "Backup restored successfully." });
      } catch (err) {
        setRestoreMsg({ type: "err", text: `Restore failed: ${err.message}` });
      }
      setTimeout(() => setRestoreMsg(null), 5000);
    };
    reader.readAsText(file);
  };

  // Save a net-worth snapshot for today (called by Dashboard after price fetch).
  // Stores at most one entry per date; caps history at 24 months.
  const saveNwSnapshot = useCallback((value) => {
    const today = new Date().toISOString().slice(0, 10);
    const prev  = nwHistoryRef.current;
    // Skip if today already recorded or value is zero
    if (!value || prev.some(e => e.date === today)) return;
    const next  = [...prev, { date: today, value: Math.round(value) }]
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(-24); // keep last 24 snapshots
    nwHistoryRef.current = next;
    setNwHistory(next);
    persist(incomeData, rsuData, investmentsData, expensesData, portfolioData, rsuGrants, holdingsData, txData, retirementData, next);
  }, [incomeData, rsuData, investmentsData, expensesData, portfolioData, rsuGrants, holdingsData, txData, retirementData]);

  // Retirement plan assumptions are changed by sliders that fire 10s of events
  // per drag. Update React state immediately for a responsive UI, but debounce
  // the Supabase persist so only the final resting value is written.
  const retirementPersistTimer = useRef(null);
  const latestRetirementRef    = useRef({});

  const updateRetirement = (data) => {
    latestRetirementRef.current = data;
    setRetirementData(data);
    if (retirementPersistTimer.current) clearTimeout(retirementPersistTimer.current);
    retirementPersistTimer.current = setTimeout(() => {
      persist(incomeData, rsuData, investmentsData, expensesData, portfolioData, rsuGrants, holdingsData, txData, latestRetirementRef.current);
    }, 600);
  };

  // Tag derived holdings (EPF, RSU, ESPP) to a goal via investmentsData.derivedGoalTags
  const updateDerivedGoalTag = useCallback((derivedIds, goalId) => {
    const next = { ...investmentsData };
    const tags = { ...(next.derivedGoalTags || {}) };
    for (const id of derivedIds) {
      if (goalId == null) delete tags[id];
      else tags[id] = goalId;
    }
    next.derivedGoalTags = tags;
    setInvestmentsData(next);
    persist(incomeData, rsuData, next, expensesData, portfolioData, rsuGrants, holdingsData, txData, retirementData);
  }, [investmentsData, incomeData, rsuData, expensesData, portfolioData, rsuGrants, holdingsData, txData, retirementData]);

  // Sync confirmed retirement plan targets → investmentsData.goals
  const confirmRetirementPlan = (planSummary) => {
    // planSummary: { retirement, childEducation, downpayment, scenario, confirmedAt }
    const GOAL_MAP = [
      { key:"retirement",     names:["Retirement","retirement"],         termType:"long" },
      { key:"childEducation", names:["Child Education","child education","Education"], termType:"long" },
      { key:"downpayment",    names:["House Downpayment","Downpayment","Down Payment"], termType:"long" },
    ];

    const existingGoals = investmentsData?.goals || [];
    let updatedGoals = [...existingGoals];

    for (const { key, names, termType } of GOAL_MAP) {
      const data = planSummary[key];
      if (!data) continue;
      // Find matching goal (case-insensitive name match)
      const idx = updatedGoals.findIndex(g =>
        names.some(n => g.name.toLowerCase().includes(n.toLowerCase()))
      );
      const patch = {
        targetAmount: data.targetAmount,
        targetDate: data.targetDate,
        termType,
        ...(data.monthlySIP != null ? { monthlySIP: data.monthlySIP } : {}),
      };
      if (idx >= 0) {
        updatedGoals[idx] = { ...updatedGoals[idx], ...patch };
      } else {
        // Create the goal if it doesn't exist
        const nameMap = { retirement:"Retirement", childEducation:"Child Education", downpayment:"House Downpayment" };
        updatedGoals.push({ id: genId(), name: nameMap[key], savedAmount: 0, notes: "", ...patch });
      }
    }

    // Save updated goals + confirmedAt in retirementData
    const nextInv = { ...investmentsData, goals: updatedGoals };
    const nextRet = { ...retirementData, plan: retirementData?.plan, confirmedAt: planSummary.confirmedAt, confirmedScenario: planSummary.scenario };
    setInvestmentsData(nextInv);
    setRetirementData(nextRet);
    persist(incomeData, rsuData, nextInv, expensesData, portfolioData, rsuGrants, holdingsData, txData, nextRet);
  };

  // ── Dashboard quick-nav tile event ─────────────────────────────────────────
  useEffect(() => {
    const handler = (e) => setActiveTab(e.detail);
    window.addEventListener("dk-switch-tab", handler);
    return () => window.removeEventListener("dk-switch-tab", handler);
  }, []);

  useEffect(() => {
    if (!supabase || !user?.id) return;
    const onFocus = () => { refreshFromCloud(); };
    const onVisible = () => {
      if (document.visibilityState === "visible") refreshFromCloud();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [user?.id, refreshFromCloud]);

  // ── Keyboard shortcuts ──────────────────────────────────────────────────────
  useEffect(() => {
    const TAB_IDS = TABS.filter(t => t.active).map(t => t.id);
    const handler = (e) => {
      // Ignore when typing in an input/textarea/select
      const tag = document.activeElement?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      const isMod = e.metaKey || e.ctrlKey;
      if (isMod) {
        const n = parseInt(e.key, 10);
        if (n >= 1 && n <= TAB_IDS.length) {
          e.preventDefault();
          setActiveTab(TAB_IDS[n - 1]);
        }
        // Cmd/Ctrl + ← / → to cycle FY
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          setFY(prev => {
            const opts = getFYOptions();
            const idx  = opts.indexOf(prev);
            return idx > 0 ? opts[idx - 1] : prev;
          });
        }
        if (e.key === "ArrowRight") {
          e.preventDefault();
          setFY(prev => {
            const opts = getFYOptions();
            const idx  = opts.indexOf(prev);
            return idx < opts.length - 1 ? opts[idx + 1] : prev;
          });
        }
      }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, []);

  if(!authReady || (supabase && !user)) return supabase && !user && authReady ? <LoginScreen/> : <div style={{ display:"flex",alignItems:"center",justifyContent:"center",minHeight:"100vh",background:T.bg,color:T.accent,fontFamily:"'JetBrains Mono',monospace" }}>Loading…</div>;
  if(loading) return <div style={{ display:"flex",alignItems:"center",justifyContent:"center",minHeight:"100vh",background:T.bg,color:T.accent,fontFamily:"'JetBrains Mono',monospace" }}>Loading…</div>;
  if(locked) return (
    <LockScreen
      userEmail={user?.email}
      onUnlock={() => setLocked(false)}
      onSignOut={() => {
        clearBiometricEnrollment();
        supabase?.auth.signOut();
      }}/>
  );

  const selectStyle={padding:"8px 14px",background:T.card,border:`1px solid ${T.border}`,borderRadius:"8px",color:T.text,fontSize:"13px",outline:"none",cursor:"pointer",appearance:"none",fontWeight:600};
  const syncColor = syncState === "saving" || syncState === "checking"
    ? T.amber
    : syncState === "synced"
      ? T.accent
      : T.red;
  const syncLabel = syncState === "saving"
    ? "Saving…"
    : syncState === "checking"
      ? "Checking…"
      : syncState === "synced"
        ? "Synced"
        : syncState === "local-pending"
          ? "Saved locally"
          : "Local only";
  const syncTitle = syncState === "local-pending"
    ? "Changes are on this device but have not reached cloud sync yet."
    : syncState === "synced" && lastSyncAt
      ? `Last synced ${new Date(lastSyncAt).toLocaleString()}`
      : "Cloud sync status";
  const syncAction = syncState === "local-pending" ? retryCloudSync : refreshFromCloud;
  const syncButtonLabel = syncState === "local-pending" ? "Retry Sync" : "Sync Now";

  return (
    <div style={{ minHeight:"100vh", background:T.bg, color:T.text, fontFamily:"'DM Sans',-apple-system,sans-serif" }}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;500;600;700;800&display=swap');
        *{box-sizing:border-box;}
        ::-webkit-scrollbar{width:6px;height:6px;}
        ::-webkit-scrollbar-track{background:${T.bg};}
        ::-webkit-scrollbar-thumb{background:${T.border};border-radius:3px;}
        ::-webkit-scrollbar-thumb:hover{background:${T.borderLight};}
        @keyframes pulse{0%,100%{opacity:1;}50%{opacity:0.3;}}
        input[type=number]::-webkit-inner-spin-button,input[type=number]::-webkit-outer-spin-button{-webkit-appearance:none;}
        input[type=number]{-moz-appearance:textfield;}
        select{background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%238B96AD' stroke-width='2'%3E%3Cpath d='M6 9l6 6 6-6'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 10px center;padding-right:30px!important;}
        option{background:${T.card};color:${T.text};}
        .btn-label-narrow{display:none;}
        @media(max-width:860px){.btn-label-wide{display:none;}.btn-label-narrow{display:inline;}}
      `}</style>

      {/* Header */}
      <div style={{ padding:"16px 20px", borderBottom:`1px solid ${T.border}` }}>
        <div style={{ maxWidth:"1400px", margin:"0 auto" }}>
          <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", flexWrap:"wrap", gap:"12px", marginBottom:"12px" }}>
            <div style={{ display:"flex", alignItems:"center", gap:"12px" }}>
              <div style={{ width:"36px", height:"36px", borderRadius:"10px", background:`linear-gradient(135deg,${T.accent},${T.blue})`, display:"flex", alignItems:"center", justifyContent:"center", fontSize:"18px", fontWeight:800, color:T.bg }}>₹</div>
              <div>
                <h1 style={{ margin:0, fontSize:"18px", fontWeight:800, letterSpacing:"-0.3px" }}>DudduKaasu</h1>
                <p style={{ margin:0, fontSize:"11px", color:T.textMuted }}>One Stop Finance App</p>
              </div>
            </div>
            <div style={{ display:"flex", gap:"10px", alignItems:"center", flexWrap:"wrap" }}>
              <LiveStrip liveData={liveData} onRefresh={() => refreshMarket(true)} refreshing={refreshing}/>
              {supabase && (
                <>
                  <div title={syncTitle} style={{ display:"flex", alignItems:"center", gap:"6px", fontSize:"11px", color:syncColor, fontWeight:600 }}>
                    <span style={{ width:"6px", height:"6px", borderRadius:"50%", background:syncColor, display:"inline-block", animation:(syncState==="saving"||syncState==="checking")?"pulse 1s infinite":"none" }}/>
                    {syncLabel}
                  </div>
                  <button
                    onClick={syncAction}
                    disabled={syncing || syncState === "checking"}
                    title={syncState === "local-pending" ? "Retry uploading local changes to cloud" : "Check cloud for newer data"}
                    style={{
                      padding:"7px 12px",
                      background:"transparent",
                      border:`1px solid ${syncColor}44`,
                      borderRadius:"8px",
                      color:syncColor,
                      fontSize:"11px",
                      fontWeight:700,
                      cursor:(syncing || syncState === "checking")?"not-allowed":"pointer",
                      opacity:(syncing || syncState === "checking")?0.7:1,
                    }}
                  >
                    {syncButtonLabel}
                  </button>
                </>
              )}
              <select value={fy} onChange={e=>setFY(e.target.value)} style={{...selectStyle,fontFamily:"'JetBrains Mono',monospace",fontWeight:700,color:T.accent}}>
                {getFYOptions().map(f=><option key={f} value={f}>{f}</option>)}
              </select>
              <div style={{ display:"flex", gap:"4px" }}>
                <button onClick={exportBackup} title="Export backup — download all data as JSON" style={{ padding:"6px 10px", background:"transparent", border:`1px solid ${T.border}`, borderRadius:"8px 0 0 8px", color:T.textMuted, fontSize:"12px", fontWeight:600, cursor:"pointer" }}>
                  <span className="btn-label-wide">↓ Backup</span>
                  <span className="btn-label-narrow">↓</span>
                </button>
                <button onClick={()=>restoreRef.current?.click()} title="Restore backup — load a previously exported JSON file" style={{ padding:"6px 10px", background:"transparent", border:`1px solid ${T.border}`, borderLeft:"none", borderRadius:"0 8px 8px 0", color:T.textMuted, fontSize:"12px", fontWeight:600, cursor:"pointer" }}>
                  <span className="btn-label-wide">↑ Restore</span>
                  <span className="btn-label-narrow">↑</span>
                </button>
                <input ref={restoreRef} type="file" accept=".json,application/json" style={{ display:"none" }} onChange={handleRestoreFile} />
              </div>
              {supabase && user && (
                <button onClick={()=>supabase.auth.signOut()} style={{ padding:"7px 14px", background:"transparent", border:`1px solid ${T.border}`, borderRadius:"8px", color:T.textMuted, fontSize:"12px", fontWeight:600, cursor:"pointer" }}>
                  Sign Out
                </button>
              )}
            </div>
          </div>
          <div style={{ display:"flex", gap:"4px", overflowX:"auto", paddingBottom:"4px" }}>
            {TABS.map((tab, idx)=>(
              <button key={tab.id} onClick={()=>tab.active&&setActiveTab(tab.id)}
                title={`${tab.label}${tab.active ? ` (⌘${idx+1})` : " — coming soon"}`}
                style={{
                  padding:"10px 18px", borderRadius:"8px 8px 0 0", border:"none",
                  fontSize:"13px", fontWeight:600, cursor:tab.active?"pointer":"not-allowed",
                  whiteSpace:"nowrap", transition:"all 0.2s",
                  background:activeTab===tab.id?T.surface:"transparent",
                  color:!tab.active?T.textMuted:activeTab===tab.id?T.cta:T.textDim,
                  opacity:tab.active?1:0.5,
                  borderBottom:activeTab===tab.id?`2px solid ${T.cta}`:"2px solid transparent"
                }}>{tab.label}{!tab.active&&" 🔒"}</button>
            ))}
          </div>
        </div>
      </div>

      {/* Content */}
      <div style={{ maxWidth:"1400px", margin:"0 auto", padding:"20px" }}>
        {activeTab==="dashboard"&&(
          <DashboardTab
            holdingsData={holdingsData}
            rsuData={rsuData}
            incomeData={incomeData}
            investmentsData={investmentsData}
            expensesData={expensesData}
            txData={txData}
            rsuGrants={rsuGrants}
            liveData={liveData}
            fy={fy}
            nwHistory={nwHistory}
            onSaveNwSnapshot={saveNwSnapshot}
            personFilter={personFilter}
            onPersonFilterChange={updatePersonFilter}
            onGoalLiveValuesComputed={setGoalLiveValues}
          />
        )}
        {activeTab==="income"&&(
          <IncomeTab
            incomeData={incomeData}
            rsuData={rsuData}
            investmentsData={investmentsData}
            expensesData={expensesData}
            rsuGrants={rsuGrants}
            liveData={liveData}
            fy={fy}
            onUpdateIncome={updateMonthlyIncome}
          />
        )}
        {activeTab==="investments"&&(
          <InvestmentsTab
            incomeData={incomeData}
            rsuData={rsuData}
            investmentsData={investmentsData}
            holdingsData={holdingsData}
            liveData={liveData}
            fy={fy}
            onUpdateInvestments={updateInvestments}
            goalLiveValues={goalLiveValues}
            retirementData={retirementData}
          />
        )}
        {activeTab==="expenses"&&(
          <ExpensesTab
            expensesData={expensesData}
            fy={fy}
            onUpdate={updateExpenses}
            incomeData={incomeData}
            txData={txData}
            investmentsData={investmentsData}
          />
        )}
        {activeTab==="daily"&&(
          <DailyExpensesTab
            txData={txData}
            onAddTx={addTx}
            onDeleteTx={deleteTx}
            onEditTx={editTx}
            expensesData={expensesData}
            fy={fy}
          />
        )}
        {activeTab==="retirement"&&(
          <RetirementTab
            retirementData={retirementData}
            onUpdate={updateRetirement}
            onConfirmPlan={confirmRetirementPlan}
            holdingsData={holdingsData}
            liveData={liveData}
            rsuData={rsuData}
            incomeData={incomeData}
            investmentsData={investmentsData}
          />
        )}
        {activeTab==="portfolio"&&(
          <PortfolioTab
            holdingsData={holdingsData}
            rsuData={rsuData}
            incomeData={incomeData}
            investmentsData={investmentsData}
            rsuGrants={rsuGrants}
            liveData={liveData}
            fy={fy}
            personFilter={personFilter}
            onPersonFilterChange={updatePersonFilter}
            onAddHolding={addHolding}
            onDeleteHolding={deleteHolding}
            onUpdateHolding={updateHolding}
            onUpdateHoldingsBatch={updateHoldingsBatch}
            onUpsertHoldings={upsertHoldings}
            onMergeStockLots={mergeStockLots}
            onMergeMFLots={mergeMFLots}
            onAddRsuEvent={addRsuEvent}
            onDeleteRsuEvent={deleteRsuEvent}
            onAddRsuGrant={addRsuGrant}
            onDeleteRsuGrant={deleteRsuGrant}
            onUpdateRsuGrant={updateRsuGrant}
            onUpdateDerivedGoalTag={updateDerivedGoalTag}
          />
        )}
      </div>

      {restoreMsg && (
        <div style={{ position:"fixed", bottom:"24px", left:"50%", transform:"translateX(-50%)",
          background: restoreMsg.type === "ok" ? T.accentDim : "#7F1D1D",
          border: `1px solid ${restoreMsg.type === "ok" ? T.accent : T.red}`,
          color: restoreMsg.type === "ok" ? T.accent : "#FCA5A5",
          padding:"10px 20px", borderRadius:"10px", fontSize:"13px", fontWeight:600,
          zIndex:9999, boxShadow:"0 4px 24px rgba(0,0,0,0.5)", whiteSpace:"nowrap" }}>
          {restoreMsg.type === "ok" ? "✓" : "✗"} {restoreMsg.text}
        </div>
      )}
      <div style={{ padding:"16px 20px", borderTop:`1px solid ${T.border}`, textAlign:"center", color:T.textMuted, fontSize:"11px" }}>
        DudduKaasu v1.6 · Portfolio: auto-derived + XIRR · Data synced across devices
      </div>
    </div>
  );
}
