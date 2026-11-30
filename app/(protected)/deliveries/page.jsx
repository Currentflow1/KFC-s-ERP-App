"use client";

import { useState, useEffect, useMemo } from "react";
import { createClient } from "@/lib/supabaseClient";

// ── Finished Goods tabs ──────────────────────────────────────────────────────
// Adjust these three paths to wherever the pages live in your app.
// Each one accepts a locked product type (see the small patches for each file).
import OrderTable from "../orders/page";            // folder name for Order Table
import TransactionLogsTable from "../transactions/page";
import InventoryPage from "../inventory/page";
// ─────────────────────────────────────────────────────────────────────────────
// Deliveries  (view-only)
//
//   Loading Slips – one row per agent for the week. Click a row to open that
//                   agent's weekly loading sheet (Product × Mon–Sun, with the
//                   area under each date) — same layout as the loading .xls.
//   Weekly Total  – everything across agents (the TOTAL sheet)
//   Order Table / Transaction Logs / Inventory – the Finished Products tabs
//
// DATA SOURCE: Finished Products "Load" orders from the Order Table
// (finished_products_transaction_log: agent_employee, area, product_name,
// load_bal, created_at). Removed / deleted orders are excluded. Each order
// counts on the business day (Asia/Manila) it was created.
// ─────────────────────────────────────────────────────────────────────────────

const BUSINESS_TZ = "Asia/Manila";
const DAY_LABELS  = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const MONTHS      = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// ── Small helpers ────────────────────────────────────────────────────────────

const ymdFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: BUSINESS_TZ, year: "numeric", month: "2-digit", day: "2-digit",
});
function todayBiz() { return ymdFmt.format(new Date()); }
function bizDate(iso) { return ymdFmt.format(new Date(iso)); }

function addDays(ymd, n) {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
function mondayOf(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return addDays(ymd, -((dow + 6) % 7));
}
function fmtShort(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}
// "28-Sep" (matches the loading sheet)
function fmtDM(ymd) {
  const [, m, d] = ymd.split("-").map(Number);
  return `${d}-${MONTHS[m - 1]}`;
}
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }
function fmt(n) { return Number(n).toLocaleString(); }
function sum(a) { return a.reduce((x, y) => x + y, 0); }

// ── Sorting ──────────────────────────────────────────────────────────────────

function cmp(a, b) {
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a ?? "").localeCompare(String(b ?? ""), undefined, { sensitivity: "base", numeric: true });
}
function sortRows(rows, sort, get) {
  const m = sort.dir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => m * cmp(get(a, sort.key), get(b, sort.key)));
}
function nextSort(s, k) {
  return s.key === k ? { key: k, dir: s.dir === "asc" ? "desc" : "asc" } : { key: k, dir: "asc" };
}

// ── UI bits ──────────────────────────────────────────────────────────────────

const thCls = "text-left px-3 py-2.5 text-xs font-medium uppercase tracking-wide text-black";
const btnGhost =
  "px-3 py-1.5 border border-gray-200 bg-white hover:bg-gray-50 text-black text-sm font-medium rounded-md transition-colors disabled:opacity-60 disabled:cursor-not-allowed";

function SortTh({ label, k, sort, onSort, right = false, children }) {
  const active = sort.key === k;
  return (
    <th className={`${thCls} ${right ? "text-right" : ""}`}
        aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}>
      <button type="button" onClick={() => onSort(k)}
        className={`inline-flex items-center gap-1 uppercase tracking-wide font-medium hover:text-blue-600 ${right ? "flex-row-reverse" : ""}`}>
        <span>{label}</span>
        <span className={active ? "text-blue-600" : "text-gray-300"}>{active ? (sort.dir === "asc" ? "▲" : "▼") : "↕"}</span>
      </button>
      {children}
    </th>
  );
}

// Dedicated sorter: Location → Agent, or Agent → Location, plus A→Z / Z→A.
// Drives the same sort state the column headers use.
function LocationAgentSorter({ sort, setSort }) {
  const opts = [
    { key: "location", label: "Location → Agent" },
    { key: "agent",    label: "Agent → Location" },
  ];
  const active = opts.some((o) => o.key === sort.key);
  return (
    <div className="flex items-center gap-1.5">
      <span className="text-xs font-medium uppercase tracking-wide text-gray-500">Sort</span>
      <div className="flex rounded-md border border-gray-200 overflow-hidden">
        {opts.map((o, i) => (
          <button key={o.key} type="button"
            onClick={() => setSort({ key: o.key, dir: sort.key === o.key ? sort.dir : "asc" })}
            className={`px-3 py-1.5 text-sm font-medium transition-colors ${i > 0 ? "border-l border-gray-200" : ""} ${
              sort.key === o.key ? "bg-gray-900 text-white" : "bg-white text-black hover:bg-gray-50"}`}>
            {o.label}
          </button>
        ))}
      </div>
      <button type="button" disabled={!active} className={btnGhost}
        title="Reverse order"
        onClick={() => setSort({ ...sort, dir: sort.dir === "asc" ? "desc" : "asc" })}>
        {sort.dir === "asc" ? "A → Z" : "Z → A"}
      </button>
    </div>
  );
}

function LocationChips({ locations }) {
  if (!locations?.length) return <span className="text-gray-300">—</span>;
  return (
    <div className="flex flex-wrap gap-1">
      {locations.map((l) => (
        <span key={l} className="inline-flex items-center rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-700">{l}</span>
      ))}
    </div>
  );
}

// Finished Goods tabs render the existing pages, locked to Finished Products,
// with their own outer padding / background removed.
const EMBED_CLS = "[&>div]:!min-h-0 [&>div]:!px-0 [&>div]:!py-0 [&>div]:!bg-transparent";

const TABS = [
  { id: "slips",     label: "Loading Slips",     group: "delivery" },
  { id: "totals",    label: "Weekly Total",      group: "delivery" },
  { id: "orders",    label: "Order Table",       group: "finished" },
  { id: "logs",      label: "Transaction Logs",  group: "finished" },
  { id: "inventory", label: "Inventory",         group: "finished" },
];

// ─────────────────────────────────────────────────────────────────────────────

export default function Deliveries() {
  const supabase = useMemo(() => createClient(), []);

  const [view, setView]           = useState("slips");
  const [weekStart, setWeekStart] = useState(() => mondayOf(todayBiz()));
  const weekDates = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(weekStart, i)), [weekStart]);

  const [agentLoc, setAgentLoc] = useState({});   // agent name -> [locations] (from the Employees page)
  const [products, setProducts] = useState([]);   // active finished product names (for the sheet rows)
  const [loads, setLoads]       = useState([]);   // Finished Load orders for the week
  const [loading, setLoading]   = useState(false);
  const [error, setError]       = useState(null);

  // sort state per table
  const [listSort, setListSort]   = useState({ key: "location", dir: "asc" });
  const [prodSort, setProdSort]   = useState({ key: "product", dir: "asc" });
  const [agentSort, setAgentSort] = useState({ key: "location", dir: "asc" });

  // the agent whose loading sheet is open
  const [slipAgent, setSlipAgent] = useState(null);

  // ── Loading ───────────────────────────────────────────────────────────────

  useEffect(() => {
    (async () => {
      try {
        const [agentRes, prodRes] = await Promise.all([
          supabase.from("agent_employee").select("name, location"),
          supabase.from("finished_products_static").select("name").eq("discontinued", false),
        ]);
        if (agentRes.error) throw agentRes.error;
        // an agent can have several locations: several rows and/or a comma-separated value
        const locs = {};
        for (const r of agentRes.data ?? []) {
          if (!r.name) continue;
          const list = (locs[r.name] ??= []);
          for (const l of String(r.location ?? "").split(/[,;/]/).map((x) => x.trim()).filter(Boolean)) {
            if (!list.includes(l)) list.push(l);
          }
        }
        setAgentLoc(locs);
        if (!prodRes.error) {
          setProducts([...new Set((prodRes.data ?? []).map((p) => p.name).filter(Boolean))].sort(cmp));
        }
      } catch (e) { setError(e.message); }
    })();
  }, [supabase]);

  async function loadWeek(ws = weekStart) {
    setLoading(true); setError(null);
    try {
      const start = `${ws}T00:00:00+08:00`;
      const end   = `${addDays(ws, 7)}T00:00:00+08:00`;
      const PAGE_SIZE = 1000;
      let from = 0;
      let all = [];
      while (true) {
        const { data, error: e } = await supabase
          .from("finished_products_transaction_log")
          .select("id, agent_employee, area, product_name, warehouse, load_bal, created_at")
          .gt("load_bal", 0)
          .is("removed_at", null)
          .gte("created_at", start)
          .lt("created_at", end)
          .order("created_at", { ascending: true })
          .range(from, from + PAGE_SIZE - 1);
        if (e) throw e;
        all = all.concat(data ?? []);
        if (!data || data.length < PAGE_SIZE) break;
        from += PAGE_SIZE;
      }
      setLoads(all);
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadWeek(weekStart);
    setSlipAgent(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [weekStart]);

  // ── Aggregate Load orders by agent ────────────────────────────────────────
  // byAgent[name] = { products: { [product]: number[7] }, areas: string[][7], dayTot: number[7] }

  const byAgent = useMemo(() => {
    const out = {};
    for (const r of loads) {
      const i = weekDates.indexOf(bizDate(r.created_at));
      if (i < 0) continue;
      const name = r.agent_employee || "(No agent)";
      const a = (out[name] ??= {
        products: {},
        areas: Array.from({ length: 7 }, () => []),
        dayTot: Array(7).fill(0),
      });
      const q = num(r.load_bal);
      (a.products[r.product_name] ??= Array(7).fill(0))[i] += q;
      a.dayTot[i] += q;
      const area = String(r.area ?? "").trim();
      if (area && !a.areas[i].includes(area)) a.areas[i].push(area);
    }
    return out;
  }, [loads, weekDates]);

  // ── Loading Slips list (one row per agent) ───────────────────────────────

  const slipList = useMemo(() => {
    return Object.entries(byAgent).map(([name, a]) => {
      const allAreas = [...new Set(a.areas.flat())];
      return {
        agent: name,
        locations: agentLoc[name] ?? [],
        location: (agentLoc[name] ?? []).join(", "),
        areas: allAreas.join(", "),
        days: a.dayTot.filter((t) => t > 0).length,
        total: sum(a.dayTot),
      };
    });
  }, [byAgent, agentLoc]);

  // Sort by the chosen column; ties fall back to location, then agent.
  const slipListSorted = useMemo(() => {
    const m = listSort.dir === "asc" ? 1 : -1;
    return [...slipList].sort(
      (a, b) =>
        m * cmp(a[listSort.key], b[listSort.key]) ||
        cmp(a.location, b.location) ||
        cmp(a.agent, b.agent)
    );
  }, [slipList, listSort]);

  // ── The open loading sheet ────────────────────────────────────────────────

  const slip = slipAgent ? byAgent[slipAgent] ?? null : null;

  const sheetProducts = useMemo(() => {
    if (!slip) return [];
    const names = [...products];
    for (const n of Object.keys(slip.products)) if (!names.includes(n)) names.push(n);
    return names;
  }, [slip, products]);

  // ── Weekly Total data ─────────────────────────────────────────────────────

  const totals = useMemo(() => {
    const prod = {};
    const dayTot = Array(7).fill(0);
    for (const a of Object.values(byAgent)) {
      for (const [p, days] of Object.entries(a.products)) {
        prod[p] ??= Array(7).fill(0);
        days.forEach((q, i) => { prod[p][i] += q; dayTot[i] += q; });
      }
    }
    return {
      prodRows: Object.entries(prod).map(([name, days]) => ({ name, days, week: sum(days) })),
      // one row per agent + location, so an agent with several locations appears under each one
      agentRows: Object.entries(byAgent).flatMap(([name, a]) => {
        const locs = agentLoc[name]?.length ? agentLoc[name] : [""];
        return locs.map((location) => ({
          key: `${name}|${location}`,
          name,
          location,
          days: a.dayTot,
          week: sum(a.dayTot),
          areas: a.areas.map((x) => x.join(", ")),
        }));
      }),
      dayTot,
      weekTot: sum(dayTot),
    };
  }, [byAgent, agentLoc]);

  const prodRows = useMemo(
    () => sortRows(totals.prodRows, prodSort, (r, k) => k === "product" ? r.name : k === "week" ? r.week : r.days[Number(k)]),
    [totals.prodRows, prodSort]
  );
  // Sort by location, then by agent (or by agent, then location when the Agent
  // header is chosen). Any other column sorts by its value, then location, then agent.
  const agentRows = useMemo(() => {
    const m = agentSort.dir === "asc" ? 1 : -1;
    const get = (r, k) =>
      k === "agent"    ? r.name :
      k === "location" ? r.location :
      k === "week"     ? r.week :
      r.days[Number(k)];
    const byLoc  = (a, b) => cmp(a.location, b.location);
    const byName = (a, b) => cmp(a.name, b.name);
    return [...totals.agentRows].sort((a, b) => {
      if (agentSort.key === "location") return m * byLoc(a, b) || byName(a, b);
      if (agentSort.key === "agent")    return m * byName(a, b) || byLoc(a, b);
      return m * cmp(get(a, agentSort.key), get(b, agentSort.key)) || byLoc(a, b) || byName(a, b);
    });
  }, [totals.agentRows, agentSort]);

  const weekLabel  = `${fmtShort(weekStart)} – ${fmtShort(addDays(weekStart, 6))}, ${weekStart.slice(0, 4)}`;
  const thisMonday = mondayOf(todayBiz());
  const isDeliveryView = view === "slips" || view === "totals";
  const emptyMsg = "No Load orders this week. Loads come from Order Table → Finished Products → Load.";

  // ── Render ────────────────────────────────────────────────────────────────

  return (
    <div className="px-6 py-5 bg-gray-50 min-h-screen">

      <div className="mb-5 print:hidden">
        <h1 className="text-xl font-semibold text-black">Deliveries</h1>
        <p className="text-sm text-gray-500 mt-0.5">
          Each agent's weekly loading slip and totals, plus the Finished Products orders, logs and inventory.
        </p>
      </div>

      {error && (
        <div className="mb-4 rounded-md border border-red-200 bg-red-50 px-4 py-2.5 text-sm text-red-700 print:hidden">{error}</div>
      )}

      {/* Controls */}
      <div className="flex flex-wrap items-center gap-2 mb-5 p-3 bg-white border border-gray-200 rounded-lg shadow-sm print:hidden">
        <div className="flex rounded-md border border-gray-200 overflow-hidden shrink-0">
          {TABS.map((t, i) => (
            <button key={t.id} onClick={() => setView(t.id)}
              className={`px-4 py-1.5 text-sm font-medium transition-colors ${i > 0 ? "border-l border-gray-200" : ""} ${
                TABS[i - 1] && TABS[i - 1].group !== t.group ? "border-l-2 border-l-gray-300" : ""} ${
                view === t.id ? "bg-gray-900 text-white" : "bg-white text-black hover:bg-gray-50"}`}>
              {t.label}
            </button>
          ))}
        </div>

        {isDeliveryView && (
          <>
            <div className="w-px h-6 bg-gray-200 mx-0.5" />
            <div className="flex items-center gap-1">
              <button onClick={() => setWeekStart(addDays(weekStart, -7))} className={btnGhost} title="Previous week">◀</button>
              <span className="px-2 text-sm font-medium text-black whitespace-nowrap">{weekLabel}</span>
              <button onClick={() => setWeekStart(addDays(weekStart, 7))} className={btnGhost} title="Next week">▶</button>
              {weekStart !== thisMonday && (
                <button onClick={() => setWeekStart(thisMonday)} className="ml-1 text-sm text-blue-600 hover:underline">This week</button>
              )}
            </div>
          </>
        )}

        {isDeliveryView && (
          <>
            <div className="w-px h-6 bg-gray-200 mx-0.5" />
            <LocationAgentSorter
              sort={view === "slips" ? listSort : agentSort}
              setSort={view === "slips" ? setListSort : setAgentSort}
            />
          </>
        )}

        {loading && isDeliveryView && <span className="ml-auto text-xs text-gray-500">Loading…</span>}
      </div>

      {/* ── Loading Slips ───────────────────────────────────────────────── */}
      {view === "slips" && (
        <div className="space-y-5">
          <div className="bg-white border border-gray-200 rounded-lg shadow-sm overflow-hidden print:hidden">
            <div className="px-4 py-2.5 border-b border-gray-200 bg-gray-50 text-xs text-gray-500 flex justify-between">
              <span>Click an agent to open the weekly loading sheet.</span>
              <span>{slipListSorted.length} {slipListSorted.length === 1 ? "agent" : "agents"}</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm min-w-[700px]">
                <thead>
                  <tr className="bg-gray-50 border-b border-gray-200">
                    <SortTh label="Location" k="location" sort={listSort} onSort={(k) => setListSort((s) => nextSort(s, k))} />
                    <SortTh label="Agent"    k="agent"    sort={listSort} onSort={(k) => setListSort((s) => nextSort(s, k))} />
                    <SortTh label="Areas"    k="areas"    sort={listSort} onSort={(k) => setListSort((s) => nextSort(s, k))} />
                    <SortTh label="Days"     k="days"  right sort={listSort} onSort={(k) => setListSort((s) => nextSort(s, k))} />
                    <SortTh label="Total (pcs)" k="total" right sort={listSort} onSort={(k) => setListSort((s) => nextSort(s, k))} />
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {slipListSorted.length === 0 && (
                    <tr><td colSpan={5} className="px-4 py-8 text-sm text-black text-center">{loading ? "Loading…" : emptyMsg}</td></tr>
                  )}
                  {slipListSorted.map((r) => (
                    <tr key={r.agent} onClick={() => setSlipAgent(r.agent)}
                      className={`cursor-pointer transition-colors ${slipAgent === r.agent ? "bg-blue-50" : "hover:bg-gray-50"}`}>
                      <td className="px-3 py-1.5"><LocationChips locations={r.locations} /></td>
                      <td className="px-3 py-1.5 font-medium text-black">{r.agent}</td>
                      <td className="px-3 py-1.5 text-black">{r.areas || "—"}</td>
                      <td className="px-3 py-1.5 text-right text-black">{r.days}</td>
                      <td className="px-3 py-1.5 text-right font-semibold text-black">{fmt(r.total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {slipAgent && slip && (
            <div className="bg-white border border-gray-200 rounded-lg shadow-sm overflow-hidden">
              <div className="flex items-center justify-between px-4 py-2.5 border-b border-gray-200 bg-gray-50 print:hidden">
                <span className="text-sm font-semibold text-black">Loading slip — {slipAgent}</span>
                <div className="flex items-center gap-2">
                  <button onClick={() => window.print()} className={btnGhost}>Print</button>
                  <button onClick={() => setSlipAgent(null)} className={btnGhost}>Close</button>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-sm min-w-[820px] border-collapse">
                  <thead>
                    <tr className="border-b border-gray-200">
                      <th className="px-3 py-2 text-center text-sm font-semibold text-black uppercase" colSpan={2}>{slipAgent}</th>
                      {weekDates.map((d, i) => (
                        <th key={d} className="px-3 py-2 text-center text-sm font-semibold text-black border-l border-gray-200">{DAY_LABELS[i]}</th>
                      ))}
                    </tr>
                    <tr className="border-b border-gray-200">
                      <th className="px-3 py-2 text-center text-sm font-semibold text-black" colSpan={2}>{weekStart.slice(0, 4)}</th>
                      {weekDates.map((d) => (
                        <th key={d} className="px-3 py-2 text-center text-sm font-semibold text-black border-l border-gray-200">{fmtDM(d)}</th>
                      ))}
                    </tr>
                    <tr className="border-b-2 border-gray-300">
                      <th className="px-3 py-2 text-center text-sm font-semibold text-black uppercase" colSpan={2}>Product</th>
                      {slip.areas.map((a, i) => (
                        <th key={i} className="px-3 py-2 text-center text-xs font-semibold text-black border-l border-gray-200">{a.join(", ")}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {sheetProducts.length === 0 && (
                      <tr><td colSpan={9} className="px-4 py-8 text-sm text-black text-center">No products.</td></tr>
                    )}
                    {sheetProducts.map((p, idx) => {
                      const days = slip.products[p];
                      return (
                        <tr key={p} className="border-b border-gray-100 hover:bg-gray-50 transition-colors">
                          <td className="w-10 pl-3 pr-1 py-1.5 text-right text-gray-500">{idx + 1}</td>
                          <td className="px-2 py-1.5 text-black whitespace-nowrap">{p}</td>
                          {weekDates.map((d, i) => (
                            <td key={d} className="px-3 py-1.5 text-right text-black border-l border-gray-100">
                              {days?.[i] ? fmt(days[i]) : ""}
                            </td>
                          ))}
                        </tr>
                      );
                    })}
                  </tbody>
                  <tfoot>
                    <tr className="bg-gray-50 border-t-2 border-gray-300">
                      <td className="px-3 py-2.5 text-xs font-medium uppercase tracking-wide text-black" colSpan={2}>Total</td>
                      {slip.dayTot.map((t, i) => (
                        <td key={i} className="px-3 py-2.5 text-right font-semibold text-black border-l border-gray-200">{t ? fmt(t) : ""}</td>
                      ))}
                    </tr>
                  </tfoot>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ── Weekly Total ────────────────────────────────────────────────── */}
      {view === "totals" && (
        <div className="space-y-5">
          <div className="bg-white border border-gray-200 rounded-lg shadow-sm overflow-hidden">
            <div className="px-4 py-3 border-b border-gray-200 bg-gray-50">
              <h2 className="text-sm font-semibold text-black">Total load by product (pieces)</h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm min-w-[800px]">
                <thead>
                  <tr className="bg-gray-50 border-b border-gray-200">
                    <SortTh label="Product" k="product" sort={prodSort} onSort={(k) => setProdSort((s) => nextSort(s, k))} />
                    {weekDates.map((d, i) => (
                      <SortTh key={d} label={DAY_LABELS[i]} k={String(i)} right sort={prodSort} onSort={(k) => setProdSort((s) => nextSort(s, k))}>
                        <div className="font-normal normal-case text-gray-500">{fmtShort(d)}</div>
                      </SortTh>
                    ))}
                    <SortTh label="Week" k="week" right sort={prodSort} onSort={(k) => setProdSort((s) => nextSort(s, k))} />
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {prodRows.length === 0 && (
                    <tr><td colSpan={9} className="px-4 py-8 text-sm text-black text-center">{loading ? "Loading…" : emptyMsg}</td></tr>
                  )}
                  {prodRows.map((r) => (
                    <tr key={r.name} className="hover:bg-gray-50">
                      <td className="px-3 py-1.5 font-medium text-black whitespace-nowrap">{r.name}</td>
                      {r.days.map((q, i) => (
                        <td key={i} className="px-3 py-1.5 text-right text-black">{q ? fmt(q) : <span className="text-gray-300">—</span>}</td>
                      ))}
                      <td className="px-3 py-1.5 text-right font-semibold text-black">{fmt(r.week)}</td>
                    </tr>
                  ))}
                </tbody>
                {prodRows.length > 0 && (
                  <tfoot>
                    <tr className="bg-gray-50 border-t border-gray-200">
                      <td className="px-3 py-2.5 text-xs font-medium uppercase tracking-wide text-black">Total</td>
                      {totals.dayTot.map((t, i) => <td key={i} className="px-3 py-2.5 text-right font-semibold text-black">{t ? fmt(t) : "—"}</td>)}
                      <td className="px-3 py-2.5 text-right font-semibold text-black">{fmt(totals.weekTot)}</td>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          </div>

          <div className="bg-white border border-gray-200 rounded-lg shadow-sm overflow-hidden">
            <div className="px-4 py-3 border-b border-gray-200 bg-gray-50">
              <h2 className="text-sm font-semibold text-black">By agent</h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm min-w-[900px]">
                <thead>
                  <tr className="bg-gray-50 border-b border-gray-200">
                    <SortTh label="Agent" k="agent" sort={agentSort} onSort={(k) => setAgentSort((s) => nextSort(s, k))} />
                    <SortTh label="Location" k="location" sort={agentSort} onSort={(k) => setAgentSort((s) => nextSort(s, k))} />
                    {weekDates.map((d, i) => (
                      <SortTh key={d} label={DAY_LABELS[i]} k={String(i)} right sort={agentSort} onSort={(k) => setAgentSort((s) => nextSort(s, k))}>
                        <div className="font-normal normal-case text-gray-500">{fmtShort(d)}</div>
                      </SortTh>
                    ))}
                    <SortTh label="Week" k="week" right sort={agentSort} onSort={(k) => setAgentSort((s) => nextSort(s, k))} />
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {agentRows.length === 0 && (
                    <tr><td colSpan={10} className="px-4 py-8 text-sm text-black text-center">{loading ? "Loading…" : "No loads this week."}</td></tr>
                  )}
                  {agentRows.map((r) => (
                    <tr key={r.key} className="hover:bg-gray-50">
                      <td className="px-3 py-1.5 font-medium text-black whitespace-nowrap">{r.name}</td>
                      <td className="px-3 py-1.5 text-black">{r.location || "—"}</td>
                      {r.days.map((q, i) => (
                        <td key={i} className="px-3 py-1.5 text-right text-black">
                          {q ? fmt(q) : <span className="text-gray-300">—</span>}
                          {r.areas[i] && <div className="text-[11px] text-gray-500">{r.areas[i]}</div>}
                        </td>
                      ))}
                      <td className="px-3 py-1.5 text-right font-semibold text-black">{fmt(r.week)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ── Finished Goods tabs ─────────────────────────────────────────── */}
      {view === "orders" && (
        <div className={EMBED_CLS}><OrderTable lockedType="finished" /></div>
      )}
      {view === "logs" && (
        <div className={EMBED_CLS}><TransactionLogsTable lockedType="finished" /></div>
      )}
      {view === "inventory" && (
        <div className={EMBED_CLS}><InventoryPage lockedTab="finished" /></div>
      )}
    </div>
  );
}