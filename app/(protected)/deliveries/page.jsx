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
//   Weekly Plan   – per agent: product × day grid with an area per day
//   Loading Slips – every agent-trip of the week in one sortable list; click a
//                   row to open its slip (Order, Returns, NL, Bags, transfers, Load)
//   Weekly Total  – everything across agents
//   Order Table / Transaction Logs / Inventory – the Finished Products tabs
// ─────────────────────────────────────────────────────────────────────────────

const BUSINESS_TZ = "Asia/Manila";
const BAG_SIZE    = 50;
const DAY_LABELS  = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

// ── Small helpers ────────────────────────────────────────────────────────────

function todayBiz() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: BUSINESS_TZ, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
}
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
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }
function fmt(n) { return Number(n).toLocaleString(); }
function sumT(t) { return Object.values(t ?? {}).reduce((a, v) => a + num(v), 0); }

function lineCalc(l) {
  const order = num(l.order_qty);
  const ret   = num(l.returns);
  const nl    = order - ret;
  const tr    = sumT(l.transfers);
  return { order, ret, nl, tr, load: ret + tr, bags: Math.round((nl / BAG_SIZE) * 10) / 10 };
}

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

const inputCls =
  "rounded-md border border-gray-200 bg-white px-2 py-1 text-sm text-black focus:outline-none focus:ring-2 focus:ring-blue-500";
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

function StatusBadge({ status }) {
  return status === "posted" ? (
    <span className="inline-flex items-center rounded-full bg-green-100 border border-green-200 px-2 py-0.5 text-xs font-semibold text-black">Posted</span>
  ) : (
    <span className="inline-flex items-center rounded-full bg-gray-100 border border-gray-200 px-2 py-0.5 text-xs font-semibold text-black">Planned</span>
  );
}

function Field({ label, value }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs font-medium uppercase tracking-wide text-black">{label}</span>
      <span className="text-sm text-black min-h-[1.25rem]">{value || "—"}</span>
    </div>
  );
}

// Finished Goods tabs render the existing pages, locked to Finished Products,
// with their own outer padding / background removed.
const EMBED_CLS = "[&>div]:!min-h-0 [&>div]:!px-0 [&>div]:!py-0 [&>div]:!bg-transparent";

const TABS = [
  { id: "plan",      label: "Weekly Plan",       group: "delivery" },
  { id: "slips",     label: "Loading Slips",     group: "delivery" },
  { id: "totals",    label: "Weekly Total",      group: "delivery" },
  { id: "orders",    label: "Order Table",       group: "finished" },
  { id: "logs",      label: "Transaction Logs",  group: "finished" },
  { id: "inventory", label: "Inventory",         group: "finished" },
];

// ─────────────────────────────────────────────────────────────────────────────

export default function Deliveries() {
  const supabase = useMemo(() => createClient(), []);

  const [view, setView]           = useState("plan");
  const [weekStart, setWeekStart] = useState(() => mondayOf(todayBiz()));
  const weekDates = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(weekStart, i)), [weekStart]);

  const [agents, setAgents]         = useState([]);
  const [agentLoc, setAgentLoc]     = useState({});   // agent name -> [locations] (from the Employees page)
  const [agent, setAgent]           = useState("");
  const [deliveries, setDeliveries] = useState([]);
  const [loading, setLoading]       = useState(false);
  const [error, setError]           = useState(null);

  // sort state per table
  const [planSort, setPlanSort]     = useState({ key: "product", dir: "asc" });
  const [listSort, setListSort]     = useState({ key: "location", dir: "asc" });
  const [lineSort, setLineSort]     = useState({ key: "product", dir: "asc" });
  const [prodSort, setProdSort]     = useState({ key: "product", dir: "asc" });
  const [agentSort, setAgentSort]   = useState({ key: "location", dir: "asc" });

  // slips
  const [slipDay, setSlipDay] = useState("all");
  const [slipId, setSlipId]   = useState(null);

  // ── Loading ───────────────────────────────────────────────────────────────

  useEffect(() => {
    (async () => {
      try {
        const { data, error: e } = await supabase.from("agent_employee").select("name, location");
        if (e) throw e;
        // an agent can have several locations: several rows and/or a comma-separated value
        const locs = {};
        for (const r of data ?? []) {
          if (!r.name) continue;
          const list = (locs[r.name] ??= []);
          for (const l of String(r.location ?? "").split(/[,;/]/).map((x) => x.trim()).filter(Boolean)) {
            if (!list.includes(l)) list.push(l);
          }
        }
        setAgentLoc(locs);
        // agents ordered by location, then by name
        setAgents(
          Object.keys(locs).sort(
            (a, b) => cmp(locs[a].join(", "), locs[b].join(", ")) || cmp(a, b)
          )
        );
      } catch (e) { setError(e.message); }
    })();
  }, [supabase]);

  async function loadWeek(ws = weekStart) {
    setLoading(true); setError(null);
    try {
      const { data, error: e } = await supabase
        .from("deliveries")
        .select("*, delivery_items(*)")
        .gte("delivery_date", ws)
        .lte("delivery_date", addDays(ws, 6))
        .order("delivery_date");
      if (e) throw e;
      setDeliveries(data ?? []);
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadWeek(weekStart);
    setSlipId(null);
    setSlipDay("all");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [weekStart]);

  useEffect(() => {
    if (agent || agents.length === 0) return;
    const withData = agents.find((a) => deliveries.some((d) => d.agent_employee === a));
    setAgent(withData ?? agents[0]);
  }, [agents, deliveries, agent]);

  // ── Weekly Plan data ──────────────────────────────────────────────────────

  const plan = useMemo(() => {
    const areas = {}, status = {};
    const map = {};
    for (const date of weekDates) {
      const d = deliveries.find((x) => x.agent_employee === agent && x.delivery_date === date);
      areas[date]  = d?.area ?? "";
      status[date] = d?.status ?? null;
      for (const it of d?.delivery_items ?? []) {
        const q = num(it.order_qty);
        if (q <= 0) continue;
        const r = (map[it.product_name] ??= { name: it.product_name, qty: {}, total: 0 });
        r.qty[date] = q;
        r.total += q;
      }
    }
    const rows = Object.values(map);
    const colTotals = weekDates.map((d) => rows.reduce((a, r) => a + (r.qty[d] ?? 0), 0));
    return { areas, status, rows, colTotals };
  }, [deliveries, agent, weekDates]);

  const planRows = useMemo(
    () => sortRows(plan.rows, planSort, (r, k) => k === "product" ? r.name : k === "total" ? r.total : (r.qty[k] ?? 0)),
    [plan.rows, planSort]
  );

  // ── Loading Slips data ────────────────────────────────────────────────────

  const slipList = useMemo(() => {
    return deliveries
      .filter((d) => slipDay === "all" || d.delivery_date === slipDay)
      .map((d) => {
        let order = 0, ret = 0, load = 0;
        for (const it of d.delivery_items ?? []) {
          const c = lineCalc({ order_qty: it.order_qty, returns: it.returns_qty, transfers: it.transfers });
          order += c.order; ret += c.ret; load += c.load;
        }
        return { id: d.id, date: d.delivery_date, agent: d.agent_employee, location: (agentLoc[d.agent_employee] ?? []).join(", "), locations: agentLoc[d.agent_employee] ?? [], area: d.area ?? "", van: d.van_no ?? "", status: d.status, order, ret, load };
      });
  }, [deliveries, slipDay, agentLoc]);

  // Sort by the chosen column; ties fall back to location, then agent, then date.
  // (Choosing Location therefore sorts by location, then agent.)
  const slipListSorted = useMemo(() => {
    const m = listSort.dir === "asc" ? 1 : -1;
    return [...slipList].sort(
      (a, b) =>
        m * cmp(a[listSort.key], b[listSort.key]) ||
        cmp(a.location, b.location) ||
        cmp(a.agent, b.agent) ||
        cmp(a.date, b.date)
    );
  }, [slipList, listSort]);

  const slip = useMemo(() => {
    const d = deliveries.find((x) => x.id === slipId);
    if (!d) return null;
    const lines = [];
    for (const it of d.delivery_items ?? []) {
      if (num(it.order_qty) > 0 || num(it.returns_qty) > 0 || sumT(it.transfers) > 0) {
        lines.push({
          product_name: it.product_name,
          order_qty: num(it.order_qty),
          returns: num(it.returns_qty),
          transfers: it.transfers ?? {},
        });
      }
    }
    const warehouses = [...new Set(lines.flatMap((l) => Object.keys(l.transfers).filter((w) => num(l.transfers[w]) > 0)))].sort();
    return {
      agent: d.agent_employee, date: d.delivery_date, status: d.status, area: d.area,
      van_no: d.van_no, serial_no: d.serial_no, returns_warehouse: d.returns_warehouse,
      lines, warehouses,
    };
  }, [deliveries, slipId]);

  const slipLines = useMemo(() => {
    if (!slip) return [];
    return sortRows(slip.lines, lineSort, (l, k) => {
      if (k === "product") return l.product_name;
      if (k.startsWith("wh:")) return num(l.transfers[k.slice(3)]);
      return lineCalc(l)[k];
    });
  }, [slip, lineSort]);

  const slipTotals = useMemo(() => {
    if (!slip) return null;
    const t = { order: 0, ret: 0, nl: 0, load: 0, bags: 0, byWh: {} };
    for (const l of slip.lines) {
      const c = lineCalc(l);
      t.order += c.order; t.ret += c.ret; t.nl += c.nl; t.load += c.load; t.bags += c.bags;
      for (const w of slip.warehouses) t.byWh[w] = (t.byWh[w] ?? 0) + num(l.transfers[w]);
    }
    return t;
  }, [slip]);

  // ── Weekly Total data ─────────────────────────────────────────────────────

  const totals = useMemo(() => {
    const prod = {}, byAgent = {}, areas = {};
    const dayTot = Array(7).fill(0);
    for (const d of deliveries) {
      const i = weekDates.indexOf(d.delivery_date);
      if (i < 0) continue;
      byAgent[d.agent_employee] ??= Array(7).fill(0);
      areas[d.agent_employee] ??= Array(7).fill("");
      if (d.area) areas[d.agent_employee][i] = d.area;
      for (const it of d.delivery_items ?? []) {
        const q = num(it.order_qty);
        if (!q) continue;
        prod[it.product_name] ??= Array(7).fill(0);
        prod[it.product_name][i] += q;
        byAgent[d.agent_employee][i] += q;
        dayTot[i] += q;
      }
    }
    const sum = (a) => a.reduce((x, y) => x + y, 0);
    return {
      prodRows:  Object.entries(prod).map(([name, days]) => ({ name, days, week: sum(days) })),
      // one row per agent + location, so an agent with several locations appears under each one
      agentRows: Object.entries(byAgent).flatMap(([name, days]) => {
        const locs = agentLoc[name]?.length ? agentLoc[name] : [""];
        return locs.map((location) => ({
          key: `${name}|${location}`,
          name,
          location,
          days,
          week: sum(days),
          areas: areas[name],
        }));
      }),
      dayTot,
      weekTot: sum(dayTot),
    };
  }, [deliveries, weekDates, agentLoc]);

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
  const isDeliveryView = ["plan", "slips", "totals"].includes(view);

  // ── Render ────────────────────────────────────────────────────────────────

  return (
    <div className="px-6 py-5 bg-gray-50 min-h-screen">

      <div className="mb-5 print:hidden">
        <h1 className="text-xl font-semibold text-black">Deliveries</h1>
        <p className="text-sm text-gray-500 mt-0.5">
          Each agent's weekly plan and loading slips, plus the Finished Products orders, logs and inventory.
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

        {view === "plan" && (
          <>
            <div className="w-px h-6 bg-gray-200 mx-0.5" />
            <select value={agent} onChange={(e) => setAgent(e.target.value)} className={`${inputCls} min-w-[180px]`}>
              {agents.length === 0 && <option value="">No agents</option>}
              {agents.map((a) => (
                <option key={a} value={a}>
                  {a}{agentLoc[a]?.length ? ` — ${agentLoc[a].join(", ")}` : ""}
                </option>
              ))}
            </select>
          </>
        )}

        {view === "slips" && (
          <>
            <div className="w-px h-6 bg-gray-200 mx-0.5" />
            <select value={slipDay} onChange={(e) => setSlipDay(e.target.value)} className={inputCls}>
              <option value="all">All days</option>
              {weekDates.map((d, i) => <option key={d} value={d}>{DAY_LABELS[i]} {fmtShort(d)}</option>)}
            </select>
          </>
        )}

        {(view === "slips" || view === "totals") && (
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

      {/* ── Weekly Plan ─────────────────────────────────────────────────── */}
      {view === "plan" && (
        <div className="bg-white border border-gray-200 rounded-lg shadow-sm overflow-hidden">
          <div className="px-4 py-2.5 border-b border-gray-200 bg-gray-50 text-xs text-gray-500">
            Quantities are in pieces. Click a column header to sort.
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm min-w-[900px]">
              <thead>
                <tr className="bg-gray-50 border-b border-gray-200">
                  <SortTh label="Product" k="product" sort={planSort} onSort={(k) => setPlanSort((s) => nextSort(s, k))} />
                  {weekDates.map((d, i) => (
                    <SortTh key={d} label={DAY_LABELS[i]} k={d} right sort={planSort} onSort={(k) => setPlanSort((s) => nextSort(s, k))}>
                      <div className="font-normal normal-case text-gray-500">{fmtShort(d)}</div>
                      {plan.status[d] === "posted" && <div className="mt-0.5"><StatusBadge status="posted" /></div>}
                    </SortTh>
                  ))}
                  <SortTh label="Total" k="total" right sort={planSort} onSort={(k) => setPlanSort((s) => nextSort(s, k))} />
                </tr>
                <tr className="border-b border-gray-200">
                  <th className="px-3 py-2 text-xs font-medium uppercase tracking-wide text-black text-left">Area</th>
                  {weekDates.map((d) => (
                    <th key={d} className="px-3 py-2 text-xs font-normal text-black text-right">{plan.areas[d] || "—"}</th>
                  ))}
                  <th></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {planRows.length === 0 && (
                  <tr>
                    <td colSpan={9} className="px-4 py-8 text-sm text-black text-center">
                      {agent ? "No products planned this week." : "Pick an agent."}
                    </td>
                  </tr>
                )}
                {planRows.map((r) => (
                  <tr key={r.name} className="hover:bg-gray-50 transition-colors">
                    <td className="px-3 py-1.5 font-medium text-black whitespace-nowrap">{r.name}</td>
                    {weekDates.map((d) => (
                      <td key={d} className="px-3 py-1.5 text-right text-black">
                        {r.qty[d] ? fmt(r.qty[d]) : <span className="text-gray-300">—</span>}
                      </td>
                    ))}
                    <td className="px-3 py-1.5 text-right font-semibold text-black">{fmt(r.total)}</td>
                  </tr>
                ))}
              </tbody>
              {planRows.length > 0 && (
                <tfoot>
                  <tr className="bg-gray-50 border-t border-gray-200">
                    <td className="px-3 py-2.5 text-xs font-medium uppercase tracking-wide text-black">Total</td>
                    {plan.colTotals.map((t, i) => (
                      <td key={i} className="px-3 py-2.5 text-right font-semibold text-black">{t ? fmt(t) : "—"}</td>
                    ))}
                    <td className="px-3 py-2.5 text-right font-semibold text-black">{fmt(plan.colTotals.reduce((a, b) => a + b, 0))}</td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </div>
      )}

      {/* ── Loading Slips ───────────────────────────────────────────────── */}
      {view === "slips" && (
        <div className="space-y-5">
          <div className="bg-white border border-gray-200 rounded-lg shadow-sm overflow-hidden print:hidden">
            <div className="px-4 py-2.5 border-b border-gray-200 bg-gray-50 text-xs text-gray-500 flex justify-between">
              <span>Click a row to open its slip.</span>
              <span>{slipListSorted.length} {slipListSorted.length === 1 ? "slip" : "slips"}</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm min-w-[800px]">
                <thead>
                  <tr className="bg-gray-50 border-b border-gray-200">
                    <SortTh label="Date"   k="date"  sort={listSort} onSort={(k) => setListSort((s) => nextSort(s, k))} />
                    <SortTh label="Location" k="location" sort={listSort} onSort={(k) => setListSort((s) => nextSort(s, k))} />
                    <SortTh label="Agent"  k="agent" sort={listSort} onSort={(k) => setListSort((s) => nextSort(s, k))} />
                    <SortTh label="Area"   k="area"  sort={listSort} onSort={(k) => setListSort((s) => nextSort(s, k))} />
                    <SortTh label="Van #"  k="van"   sort={listSort} onSort={(k) => setListSort((s) => nextSort(s, k))} />
                    <SortTh label="Order"  k="order" right sort={listSort} onSort={(k) => setListSort((s) => nextSort(s, k))} />
                    <SortTh label="Returns" k="ret"  right sort={listSort} onSort={(k) => setListSort((s) => nextSort(s, k))} />
                    <SortTh label="Load"   k="load"  right sort={listSort} onSort={(k) => setListSort((s) => nextSort(s, k))} />
                    <SortTh label="Status" k="status" sort={listSort} onSort={(k) => setListSort((s) => nextSort(s, k))} />
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {slipListSorted.length === 0 && (
                    <tr><td colSpan={9} className="px-4 py-8 text-sm text-black text-center">No deliveries for this selection.</td></tr>
                  )}
                  {slipListSorted.map((r) => (
                    <tr key={r.id} onClick={() => setSlipId(r.id)}
                      className={`cursor-pointer transition-colors ${slipId === r.id ? "bg-blue-50" : "hover:bg-gray-50"}`}>
                      <td className="px-3 py-1.5 text-black whitespace-nowrap">{fmtShort(r.date)}</td>
                      <td className="px-3 py-1.5"><LocationChips locations={r.locations} /></td>
                      <td className="px-3 py-1.5 font-medium text-black">{r.agent}</td>
                      <td className="px-3 py-1.5 text-black">{r.area || "—"}</td>
                      <td className="px-3 py-1.5 text-black">{r.van || "—"}</td>
                      <td className="px-3 py-1.5 text-right text-black">{fmt(r.order)}</td>
                      <td className="px-3 py-1.5 text-right text-black">{fmt(r.ret)}</td>
                      <td className="px-3 py-1.5 text-right font-semibold text-black">{fmt(r.load)}</td>
                      <td className="px-3 py-1.5"><StatusBadge status={r.status} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {slip && slipTotals && (
            <div className="bg-white border border-gray-200 rounded-lg shadow-sm overflow-hidden">
              <div className="p-4 border-b border-gray-200">
                <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                  <h2 className="text-sm font-semibold text-black">
                    Loading slip — {slip.agent}
                    <span className="ml-2 font-normal text-gray-500">
                      trip {fmtShort(slip.date)} · load {fmtShort(addDays(slip.date, -1))}
                    </span>
                  </h2>
                  <div className="flex items-center gap-2">
                    <StatusBadge status={slip.status} />
                    <button onClick={() => window.print()} className={`${btnGhost} print:hidden`}>Print</button>
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <Field label="Area" value={slip.area} />
                  <Field label="Van #" value={slip.van_no} />
                  <Field label="Serial no." value={slip.serial_no} />
                  <Field label="Returns warehouse" value={slip.returns_warehouse} />
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-sm min-w-[720px]">
                  <thead>
                    <tr className="bg-gray-50 border-b border-gray-200">
                      <SortTh label="Product" k="product" sort={lineSort} onSort={(k) => setLineSort((s) => nextSort(s, k))} />
                      <SortTh label="Order"   k="order" right sort={lineSort} onSort={(k) => setLineSort((s) => nextSort(s, k))} />
                      <SortTh label="Returns" k="ret"   right sort={lineSort} onSort={(k) => setLineSort((s) => nextSort(s, k))} />
                      <SortTh label="NL"      k="nl"    right sort={lineSort} onSort={(k) => setLineSort((s) => nextSort(s, k))} />
                      <SortTh label="Bags"    k="bags"  right sort={lineSort} onSort={(k) => setLineSort((s) => nextSort(s, k))} />
                      {slip.warehouses.map((w) => (
                        <SortTh key={w} label={w} k={`wh:${w}`} right sort={lineSort} onSort={(k) => setLineSort((s) => nextSort(s, k))} />
                      ))}
                      <SortTh label="Load"    k="load"  right sort={lineSort} onSort={(k) => setLineSort((s) => nextSort(s, k))} />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {slipLines.length === 0 && (
                      <tr><td colSpan={6 + slip.warehouses.length} className="px-4 py-8 text-sm text-black text-center">No products on this slip.</td></tr>
                    )}
                    {slipLines.map((l) => {
                      const c = lineCalc(l);
                      const short = c.nl > 0 && c.tr < c.nl;
                      return (
                        <tr key={l.product_name} className="hover:bg-gray-50 transition-colors">
                          <td className="px-3 py-1.5 font-medium text-black whitespace-nowrap">{l.product_name}</td>
                          <td className="px-3 py-1.5 text-right text-black">{fmt(c.order)}</td>
                          <td className="px-3 py-1.5 text-right text-black">{c.ret ? fmt(c.ret) : "—"}</td>
                          <td className={`px-3 py-1.5 text-right ${c.nl < 0 ? "text-amber-600" : "text-black"}`}>{fmt(c.nl)}</td>
                          <td className="px-3 py-1.5 text-right text-gray-500">{c.bags}</td>
                          {slip.warehouses.map((w) => (
                            <td key={w} className="px-3 py-1.5 text-right text-black">
                              {num(l.transfers[w]) ? fmt(num(l.transfers[w])) : <span className="text-gray-300">—</span>}
                            </td>
                          ))}
                          <td className="px-3 py-1.5 text-right font-semibold text-black">
                            {fmt(c.load)}
                            {short && slip.status !== "posted" && (
                              <div className="text-[11px] font-normal text-amber-600">short {fmt(c.nl - c.tr)}</div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                  {slipLines.length > 0 && (
                    <tfoot>
                      <tr className="bg-gray-50 border-t border-gray-200">
                        <td className="px-3 py-2.5 text-xs font-medium uppercase tracking-wide text-black">Total</td>
                        <td className="px-3 py-2.5 text-right font-semibold text-black">{fmt(slipTotals.order)}</td>
                        <td className="px-3 py-2.5 text-right font-semibold text-black">{fmt(slipTotals.ret)}</td>
                        <td className="px-3 py-2.5 text-right font-semibold text-black">{fmt(slipTotals.nl)}</td>
                        <td className="px-3 py-2.5 text-right font-semibold text-gray-500">{Math.round(slipTotals.bags * 10) / 10}</td>
                        {slip.warehouses.map((w) => (
                          <td key={w} className="px-3 py-2.5 text-right font-semibold text-black">{fmt(slipTotals.byWh[w] ?? 0)}</td>
                        ))}
                        <td className="px-3 py-2.5 text-right font-semibold text-black">{fmt(slipTotals.load)}</td>
                      </tr>
                    </tfoot>
                  )}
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
                    <tr><td colSpan={9} className="px-4 py-8 text-sm text-black text-center">Nothing planned this week.</td></tr>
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
                    <tr><td colSpan={10} className="px-4 py-8 text-sm text-black text-center">No deliveries this week.</td></tr>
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