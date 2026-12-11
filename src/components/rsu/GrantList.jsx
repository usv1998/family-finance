import { useState, useMemo } from "react";
import { T } from "../../lib/theme";
import { fmtINR, fmtUSD } from "../../lib/formatters";
import { generateVestSchedule, isConfirmed, getConfirmedEvent } from "../../lib/grantUtils";
import { STOCKS } from "../../lib/constants";

const editInput = {
  display:"block", width:"100%", boxSizing:"border-box", marginTop:"4px", padding:"6px 8px",
  background:T.bg, border:`1px solid ${T.border}`, borderRadius:"6px", color:T.text, fontSize:"11px", outline:"none",
};

export default function GrantList({ grants, rsuData, liveData, onDelete, onUpdate }) {
  const [expanded, setExpanded] = useState({});
  const [sortBy, setSortBy] = useState("grant_date");
  const [editing, setEditing] = useState(null);
  const toggle = (id) => setExpanded(e => ({ ...e, [id]: !e[id] }));

  const schedules = useMemo(
    () => Object.fromEntries(grants.map(g => [g.id, generateVestSchedule(g)])),
    [grants]
  );
  const sortedGrants = useMemo(() => [...grants].sort((a, b) => {
    if (sortBy === "value") return (Number(b.total_units) || 0) - (Number(a.total_units) || 0);
    return new Date(b.grant_date || 0) - new Date(a.grant_date || 0);
  }), [grants, sortBy]);

  if (!grants.length) return (
    <div style={{ textAlign:"center", padding:"40px", color:T.textMuted, fontSize:"14px" }}>
      No grants added yet. Add a grant above to generate a projected vest schedule.
    </div>
  );

  return (
    <div style={{ display:"flex", flexDirection:"column", gap:"14px" }}>
      <div style={{ display:"flex", justifyContent:"flex-end", alignItems:"center", gap:"8px" }}>
        <span style={{ fontSize:"11px", color:T.textMuted }}>Sort schedule</span>
        <select value={sortBy} onChange={e=>setSortBy(e.target.value)}
          style={{ padding:"6px 10px", background:T.card, border:`1px solid ${T.border}`, borderRadius:"7px", color:T.text, fontSize:"12px" }}>
          <option value="grant_date">Grant date</option>
          <option value="value">Value / units</option>
        </select>
      </div>
      {sortedGrants.map(grant => {
        const schedule   = schedules[grant.id] || [];
        const confirmed  = schedule.filter(v => isConfirmed(v.vest_date, grant.person, grant.stock, rsuData)).length;
        const total      = schedule.length;
        const remaining  = total - confirmed;
        const personCol  = grant.person === "Selva" ? T.selva : T.akshaya;
        const stockCol   = grant.stock === "MSFT" ? T.blue : T.akshaya;
        const livePrice  = liveData[grant.stock] || 0;
        const usdInr     = liveData.USDINR || 85;
        const taxPct     = grant.tax_pct ?? 35;
        const netFactor  = 1 - taxPct / 100;
        const unvested   = schedule.filter(v => !isConfirmed(v.vest_date, grant.person, grant.stock, rsuData))
                                   .reduce((s,v)=>s+v.units,0);
        const projVal    = Math.round(unvested * netFactor) * livePrice * usdInr;

        return (
          <div key={grant.id} style={{ background:T.surface, borderRadius:"12px", border:`1px solid ${T.border}`, overflow:"hidden" }}>
            {/* Header */}
            <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", padding:"14px 20px" }}>
              <div style={{ display:"flex", alignItems:"center", gap:"16px", flexWrap:"wrap" }}>
                <div style={{ display:"flex", alignItems:"center", gap:"8px" }}>
                  <div style={{ width:"8px", height:"8px", borderRadius:"50%", background:personCol }}/>
                  <span style={{ fontSize:"13px", fontWeight:700, color:personCol }}>{grant.person}</span>
                  <span style={{ fontSize:"13px", fontWeight:800, color:stockCol, fontFamily:"'JetBrains Mono',monospace" }}>{grant.stock}</span>
                </div>
                <span style={{ fontSize:"12px", color:T.textDim, fontWeight:600 }}>{grant.grant_id}</span>
                <span style={{ fontSize:"11px", color:T.textMuted }}>
                  Granted {new Date(grant.grant_date).toLocaleDateString("en-IN",{day:"2-digit",month:"short",year:"numeric"})}
                </span>
                <div style={{ display:"flex", alignItems:"center", gap:"8px" }}>
                  <span style={{ fontSize:"11px", color:T.textMuted }}>
                    <span style={{ color:T.accent, fontWeight:700 }}>{confirmed}</span>/{total} vests confirmed
                  </span>
                  {/* Progress bar */}
                  <div style={{ width:"80px", height:"5px", background:T.border, borderRadius:"3px", overflow:"hidden" }}>
                    <div style={{ height:"100%", width:`${total>0?confirmed/total*100:0}%`, background:T.accent, borderRadius:"3px", transition:"width 0.4s" }}/>
                  </div>
                </div>
                {remaining > 0 && (
                  <span style={{ fontSize:"11px", color:T.purple, fontWeight:600 }}>
                    {remaining} upcoming · {fmtINR(projVal)} projected
                    <span style={{ fontSize:"10px", color:T.textMuted, fontWeight:400, marginLeft:"4px" }}>
                      (post-{taxPct}% tax)
                    </span>
                  </span>
                )}
              </div>
              <div style={{ display:"flex", gap:"8px", alignItems:"center" }}>
                <button onClick={()=>setEditing(editing === grant.id ? null : grant.id)}
                  style={{ padding:"5px 12px", background:"transparent", border:`1px solid ${T.border}`, borderRadius:"7px", color:T.textDim, fontSize:"12px", fontWeight:600, cursor:"pointer" }}>
                  {editing === grant.id ? "Done" : "Edit"}
                </button>
                <button onClick={()=>toggle(grant.id)}
                  style={{ padding:"5px 12px", background:"transparent", border:`1px solid ${T.border}`, borderRadius:"7px", color:T.textDim, fontSize:"12px", fontWeight:600, cursor:"pointer" }}>
                  {expanded[grant.id] ? "▲ Hide" : "▼ Schedule"}
                </button>
                <button onClick={()=>onDelete(grant.id)}
                  style={{ background:"none", border:"none", color:T.red, cursor:"pointer", fontSize:"16px", opacity:0.5 }}>✕</button>
              </div>
            </div>

            {editing === grant.id && (
              <div style={{ padding:"12px 20px", borderTop:`1px solid ${T.border}`, background:T.card, display:"grid", gridTemplateColumns:"repeat(auto-fit,minmax(150px,1fr))", gap:"10px" }}>
                {[
                  ["Person", <select value={grant.person} onChange={e=>onUpdate?.(grant.id,{person:e.target.value})} style={editInput}><option value="Selva">Selva</option><option value="Akshaya">Akshaya</option></select>],
                  ["Stock", <select value={grant.stock} onChange={e=>onUpdate?.(grant.id,{stock:e.target.value})} style={editInput}>{STOCKS.map(s=><option key={s} value={s}>{s}</option>)}</select>],
                  ["Grant ID", <input value={grant.grant_id||""} onChange={e=>onUpdate?.(grant.id,{grant_id:e.target.value})} style={editInput}/>],
                  ["Grant date", <input type="date" value={grant.grant_date||""} onChange={e=>onUpdate?.(grant.id,{grant_date:e.target.value})} style={editInput}/>],
                  ["Total units", <input type="number" value={grant.total_units??""} onChange={e=>onUpdate?.(grant.id,{total_units:Number(e.target.value)||0})} style={editInput}/>],
                  ["Tax %", <input type="number" value={grant.tax_pct??35} onChange={e=>onUpdate?.(grant.id,{tax_pct:Number(e.target.value)||0})} style={editInput}/>],
                  ["First vest date", <input type="date" value={grant.first_vest_date||""} onChange={e=>onUpdate?.(grant.id,{first_vest_date:e.target.value})} style={editInput}/>],
                  ["Vesting years", <input type="number" min="1" value={grant.vesting_years??1} onChange={e=>onUpdate?.(grant.id,{vesting_years:Number(e.target.value)||1})} style={editInput}/>],
                ].map(([label, control])=><label key={label} style={{ fontSize:"10px", color:T.textMuted, fontWeight:700 }}>{label}{control}</label>)}
                <label style={{ gridColumn:"1 / -1", fontSize:"10px", color:T.textMuted, fontWeight:700 }}>Notes
                  <textarea value={grant.notes||""} onChange={e=>onUpdate?.(grant.id,{notes:e.target.value})} style={{ ...editInput, minHeight:"44px", resize:"vertical" }}/>
                </label>
              </div>
            )}

            {/* Expanded schedule */}
            {expanded[grant.id] && (
              <div style={{ borderTop:`1px solid ${T.border}`, overflowX:"auto" }}>
                <table style={{ width:"100%", borderCollapse:"collapse", fontSize:"12px", minWidth:"600px" }}>
                  <thead>
                    <tr style={{ background:T.card }}>
                      {["#","Vest Date","Units","Status","Actual Price (USD)","Net Units","Net INR"].map(h=>(
                        <th key={h} style={{ padding:"8px 14px", textAlign:["#","Vest Date"].includes(h)?"left":h==="Status"?"center":"right", color:T.textDim, fontSize:"10px", fontWeight:700, borderBottom:`1px solid ${T.border}` }}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {schedule.map((v, i) => {
                      const past      = new Date(v.vest_date) < new Date();
                      const confirmed = isConfirmed(v.vest_date, grant.person, grant.stock, rsuData);
                      const actual    = getConfirmedEvent(v.vest_date, grant.person, grant.stock, rsuData);
                      const netUnits  = actual
                        ? actual.units_vested - (actual.tax_withheld_units||0)
                        : Math.round(v.units * netFactor); // projected post-tax
                      const netINR    = actual ? netUnits * actual.stock_price_usd * actual.usd_inr_rate : null;

                      return (
                        <tr key={i} style={{ borderBottom:`1px solid ${T.border}22`,
                          opacity: !confirmed && past ? 0.55 : 1,
                          background: confirmed ? T.accent+"08" : "transparent" }}>
                          <td style={{ padding:"9px 14px", color:T.textMuted, fontSize:"11px" }}>{i+1}</td>
                          <td style={{ padding:"9px 14px" }}>
                            <input type="date" value={v.vest_date}
                              onChange={e => {
                                const next = grant.vesting_type === "custom"
                                  ? (grant.vesting_schedule || []).map((row, idx) => idx === i ? { ...row, vest_date:e.target.value } : row)
                                  : { ...(grant.vest_date_overrides || {}), [i]: e.target.value };
                                onUpdate?.(grant.id, grant.vesting_type === "custom"
                                  ? { vesting_schedule: next }
                                  : { vest_date_overrides: next });
                              }}
                              style={{ padding:"5px 7px", background:T.bg, border:`1px solid ${T.border}`, borderRadius:"6px", color:T.text, fontSize:"11px" }}/>
                          </td>
                          <td style={{ padding:"9px 14px", textAlign:"right", fontFamily:"'JetBrains Mono',monospace", color:T.textDim }}>
                            {editing === grant.id ? <input type="number" value={v.units} onChange={e=>{
                              if (grant.vesting_type === "custom") {
                                const next = (grant.vesting_schedule||[]).map((row, idx) => idx === i ? { ...row, units:Number(e.target.value)||0 } : row);
                                onUpdate?.(grant.id, { vesting_schedule:next });
                              } else {
                                onUpdate?.(grant.id, { vest_unit_overrides:{ ...(grant.vest_unit_overrides||{}), [i]:Number(e.target.value)||0 } });
                              }
                            }} style={{ ...editInput, width:"75px", textAlign:"right" }}/> : v.units}
                          </td>
                          <td style={{ padding:"9px 14px", textAlign:"center" }}>
                            {confirmed
                              ? <span style={{ fontSize:"11px", color:T.accent, fontWeight:700 }}>✓ Confirmed</span>
                              : past
                                ? <span style={{ fontSize:"11px", color:T.amber, fontWeight:600 }}>⚠ Missed?</span>
                                : <span style={{ fontSize:"11px", color:T.textMuted }}>— Projected</span>}
                          </td>
                          <td style={{ padding:"9px 14px", textAlign:"right", fontFamily:"'JetBrains Mono',monospace", color:T.blue }}>
                            {actual ? fmtUSD(actual.stock_price_usd) : <span style={{ color:T.textMuted }}>—</span>}
                          </td>
                          <td style={{ padding:"9px 14px", textAlign:"right", fontFamily:"'JetBrains Mono',monospace", color: confirmed ? T.text : T.textMuted }}>
                            {netUnits}
                            {!confirmed && <span style={{ fontSize:"9px", marginLeft:"3px", color:T.textMuted }}>est.</span>}
                          </td>
                          <td style={{ padding:"9px 14px", textAlign:"right", fontFamily:"'JetBrains Mono',monospace", color:T.accent, fontWeight:confirmed?700:400 }}>
                            {netINR !== null
                              ? fmtINR(netINR)
                              : livePrice > 0
                                ? <span style={{ color:T.textMuted }}>{fmtINR(netUnits * livePrice * usdInr)}</span>
                                : <span style={{ color:T.textMuted }}>—</span>}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {grant.notes && (
                  <div style={{ padding:"10px 16px", fontSize:"11px", color:T.textMuted, borderTop:`1px solid ${T.border}22` }}>
                    {grant.notes}
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
