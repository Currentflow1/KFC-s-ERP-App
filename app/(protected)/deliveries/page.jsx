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
//   Loading Slips  – Load and Return as ONE combined value (net = load − return),
//                    one row per agent.
//   Incoming Slips – Incoming only, one row per employee.
//   Returns Slips  – Returns only, one row per agent.
//   BO Slips       – Bad orders only, one row per agent.
//   Each slip opens as a weekly sheet (Product × Mon–Sun, with the area under
//   each date) — same layout as the loading .xls. The Area row is printed too.
//   Weekly Total   – net load across agents (the TOTAL sheet)
//   Order Table / Transaction Logs / Inventory – the Finished Products tabs
//
// DATA SOURCE: finished_products_transaction_log (agent_employee,
// janitor_employee [the Incoming "Employee"], area, product_name, load_bal,
// return_bal, incoming_bal, bo_bal, created_at). Removed / deleted orders are
// excluded. Each order counts on the business day (Asia/Manila) it was created.
// ─────────────────────────────────────────────────────────────────────────────

const BUSINESS_TZ = "Asia/Manila";
const DAY_LABELS  = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const MONTHS      = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// One entry per slip tab. `who` is the column that names the person on the slip.
const SLIP_KINDS = {
  slips: {
    title: "Loading slip", who: "agent_employee", whoLabel: "Agent",
    totalLabel: "Net load (pcs)", noun: "Load or Return", source: "Load / Return",
    qty: (r) => num(r.load_bal) - num(r.return_bal),
    floorAtZero: true,
    hint: "Quantities are Load minus Returns, never below 0 (extra returns show in Returns Slips).",
  },
  incoming: {
    title: "Incoming slip", who: "janitor_employee", whoLabel: "Employee",
    totalLabel: "Incoming (pcs)", noun: "Incoming", source: "Incoming",
    qty: (r) => num(r.incoming_bal),
    hint: "",
  },
  returns: {
    title: "Returns slip", who: "agent_employee", whoLabel: "Agent",
    totalLabel: "Returns (pcs)", noun: "Return", source: "Return",
    qty: (r) => num(r.return_bal),
    hint: "",
  },
  bo: {
    title: "BO slip", who: "agent_employee", whoLabel: "Agent",
    totalLabel: "BO (pcs)", noun: "BO", source: "BO",
    qty: (r) => num(r.bo_bal),
    hint: "",
  },
};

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

// Group the week's rows by person for one slip kind.
// out[name] = { products: { [product]: number[7] }, areas: string[][7], dayTot: number[7] }
function aggregate(rows, kind, weekDates) {
  const out = {};
  for (const r of rows) {
    const q = kind.qty(r);
    if (q === 0) continue;
    const i = weekDates.indexOf(bizDate(r.created_at));
    if (i < 0) continue;
    const name = r[kind.who] || `(No ${kind.whoLabel.toLowerCase()})`;
    const a = (out[name] ??= {
      products: {},
      areas: Array.from({ length: 7 }, () => []),
      dayTot: Array(7).fill(0),
    });
    (a.products[r.product_name] ??= Array(7).fill(0))[i] += q;
    a.dayTot[i] += q;
    const area = String(r.area ?? "").trim();
    if (area && !a.areas[i].some((x) => x.toLowerCase() === area.toLowerCase())) a.areas[i].push(area);
  }
  if (kind.floorAtZero) {
    for (const [name, a] of Object.entries(out)) {
      a.dayTot.fill(0);
      for (const days of Object.values(a.products)) {
        days.forEach((q, i) => {
          days[i] = Math.max(0, q);
          a.dayTot[i] += days[i];
        });
      }
      if (sum(a.dayTot) === 0) delete out[name];
    }
  }
  return out;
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

// ── Print ────────────────────────────────────────────────────────────────────
// Opens the slip alone in a clean window (no site header / sidebar) sized to fit
// one page, then prints it. @page margin is 0 so the browser's own header/footer
// (date, title, URL) is not printed either; the body padding is the real margin.
function escHtml(v) {
  return String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function printSlip({ title, agent, slip, productNames, weekDates, weekStart, weekLabel }) {
  const days = weekDates.map((d, i) => ({ label: DAY_LABELS[i], date: fmtDM(d) }));
  const th = (t, extra = "") => `<th ${extra}>${escHtml(t)}</th>`;
  const rows = productNames.map((p, idx) => {
    const q = slip.products[p];
    return `<tr><td class="n">${idx + 1}</td><td class="p">${escHtml(p)}</td>` +
      weekDates.map((_, i) => `<td class="q">${q?.[i] ? fmt(q[i]) : ""}</td>`).join("") + `</tr>`;
  }).join("");
  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8" /><title>${escHtml(title)} — ${escHtml(agent)}</title>
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  @page { size: A4 portrait; margin: 0; }
  body { font-family: Arial, Helvetica, sans-serif; font-size: 8pt; color:#000; background:#fff; padding: 8mm 8mm; }
  h1 { font-size: 10pt; font-weight: 600; margin-bottom: 3mm; }
  table { width:100%; border-collapse:collapse; table-layout:fixed; }
  th, td { border:1px solid #888; padding:1px 4px; line-height:1.25; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
  th { font-weight:600; text-align:center; background:#f3f3f3; }
  th.area { white-space:normal; font-size:7.5pt; }
  td.n { text-align:right; color:#555; }
  td.p { text-align:left; }
  td.q { text-align:right; }
  col.cn { width:6%; } col.cp { width:22%; } col.cd { width:10.3%; }
  thead { display: table-header-group; }
  tr { page-break-inside: avoid; }
  tfoot td { font-weight:600; background:#f3f3f3; border-top:2px solid #444; }
</style></head>
<body>
<h1>${escHtml(title)} — ${escHtml(agent)} · ${escHtml(weekLabel)}</h1>
<table>
  <colgroup><col class="cn"><col class="cp">${weekDates.map(() => '<col class="cd">').join("")}</colgroup>
  <thead>
    <tr>${th(agent, 'colspan="2"')}${days.map((d) => th(d.label)).join("")}</tr>
    <tr>${th(weekStart.slice(0, 4), 'colspan="2"')}${days.map((d) => th(d.date)).join("")}</tr>
    <tr>${th("Area", 'colspan="2"')}${slip.areas.map((a) => th(a.join(", "), 'class="area"')).join("")}</tr>
    <tr>${th("Product", 'colspan="2"')}${days.map(() => th("")).join("")}</tr>
  </thead>
  <tbody>${rows}</tbody>
  <tfoot><tr><td colspan="2">Total</td>${slip.dayTot.map((t) => `<td class="q">${t ? fmt(t) : ""}</td>`).join("")}</tr></tfoot>
</table>
<script>window.onload=function(){window.print();}<\/script>
</body></html>`;
  const win = window.open("", "_blank", "width=900,height=1000");
  if (!win) { alert("Pop-up blocked — please allow pop-ups for this page."); return; }
  win.document.open();
  win.document.write(html);
  win.document.close();
}

// Finished Goods tabs render the existing pages, locked to Finished Products,
// with their own outer padding / background removed.
const EMBED_CLS = "[&>div]:!min-h-0 [&>div]:!px-0 [&>div]:!py-0 [&>div]:!bg-transparent";

// Returns and BO sit right beside Incoming.
const TABS = [
  { id: "slips",     label: "Loading Slips",     group: "delivery" },
  { id: "incoming",  label: "Incoming Slips",    group: "delivery" },
  { id: "returns",   label: "Returns Slips",     group: "delivery" },
  { id: "bo",        label: "BO Slips",          group: "delivery" },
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

  const [products, setProducts] = useState([]);   // active finished product names (for the sheet rows)
  const [rows, setRows]         = useState([]);   // Finished Load / Return / Incoming / BO orders for the week
  const [loading, setLoading]   = useState(false);
  const [error, setError]       = useState(null);

  // sort state per table
  const [listSort, setListSort]   = useState({ key: "agent", dir: "asc" });
  const [prodSort, setProdSort]   = useState({ key: "product", dir: "asc" });
  const [agentSort, setAgentSort] = useState({ key: "agent", dir: "asc" });

  // the person whose slip is open
  const [slipAgent, setSlipAgent] = useState(null);

  const slipKind = SLIP_KINDS[view] ?? null;

  // ── Loading ───────────────────────────────────────────────────────────────

  useEffect(() => {
    (async () => {
      try {
        const { data, error: e } = await supabase
          .from("finished_products_static").select("name").eq("discontinued", false);
        if (e) throw e;
        setProducts([...new Set((data ?? []).map((p) => p.name).filter(Boolean))].sort(cmp));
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
          .select("id, agent_employee, janitor_employee, area, product_name, warehouse, load_bal, return_bal, incoming_bal, bo_bal, created_at")
          .or("load_bal.gt.0,return_bal.gt.0,incoming_bal.gt.0,bo_bal.gt.0")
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
      setRows(all);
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

  useEffect(() => { setSlipAgent(null); }, [view]);

  // ── Aggregates ────────────────────────────────────────────────────────────
  // byAgent: net load by agent (feeds Weekly Total).
  // bySlip:  whichever slip tab is open.

  const byAgent = useMemo(() => aggregate(rows, SLIP_KINDS.slips, weekDates), [rows, weekDates]);
  const bySlip  = useMemo(() => (slipKind ? aggregate(rows, slipKind, weekDates) : {}), [rows, slipKind, weekDates]);

  // ── Slips list (one row per person) ──────────────────────────────────────

  const slipList = useMemo(() => {
    return Object.entries(bySlip).map(([name, a]) => {
      const allAreas = [];
      for (const x of a.areas.flat()) {
        if (!allAreas.some((y) => y.toLowerCase() === x.toLowerCase())) allAreas.push(x);
      }
      return {
        agent: name,
        areas: allAreas.join(", "),
        days: a.dayTot.filter((t) => t !== 0).length,
        total: sum(a.dayTot),
      };
    });
  }, [bySlip]);

  const slipListSorted = useMemo(() => {
    const m = listSort.dir === "asc" ? 1 : -1;
    return [...slipList].sort(
      (a, b) => m * cmp(a[listSort.key], b[listSort.key]) || cmp(a.agent, b.agent)
    );
  }, [slipList, listSort]);

  // ── The open slip sheet ───────────────────────────────────────────────────

  const slip = slipAgent ? bySlip[slipAgent] ?? null : null;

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
      agentRows: Object.entries(byAgent).map(([name, a]) => ({
        key: name,
        name,
        days: a.dayTot,
        week: sum(a.dayTot),
        areas: a.areas.map((x) => x.join(", ")),
      })),
      dayTot,
      weekTot: sum(dayTot),
    };
  }, [byAgent]);

  const prodRows = useMemo(
    () => sortRows(totals.prodRows, prodSort, (r, k) => k === "product" ? r.name : k === "week" ? r.week : r.days[Number(k)]),
    [totals.prodRows, prodSort]
  );
  const agentRows = useMemo(() => {
    const m = agentSort.dir === "asc" ? 1 : -1;
    const get = (r, k) => k === "agent" ? r.name : k === "week" ? r.week : r.days[Number(k)];
    return [...totals.agentRows].sort(
      (a, b) => m * cmp(get(a, agentSort.key), get(b, agentSort.key)) || cmp(a.name, b.name)
    );
  }, [totals.agentRows, agentSort]);

  const weekLabel  = `${fmtShort(weekStart)} – ${fmtShort(addDays(weekStart, 6))}, ${weekStart.slice(0, 4)}`;
  const thisMonday = mondayOf(todayBiz());
  const isDeliveryView = !!slipKind || view === "totals";
  const emptyMsg = slipKind
    ? `No ${slipKind.noun} orders this week. They come from Order Table → Finished Products → ${slipKind.source}.`
    : `No Load or Return orders this week. They come from Order Table → Finished Products → Load / Return.`;

  // ── Render ────────────────────────────────────────────────────────────────

  return (
    <div className="px-6 py-5 bg-gray-50 min-h-screen">

      <div className="mb-5 print:hidden">
        <h1 className="text-xl font-semibold text-black">Deliveries</h1>
        <p className="text-sm text-gray-500 mt-0.5">
          Weekly slips for Loading (Load minus Returns), Incoming, Returns and BO, plus the Finished Products orders, logs and inventory.
        </p>
      </div>

      {error && (
        <div className="mb-4 rounded-md border border-red-200 bg-red-50 px-4 py-2.5 text-sm text-red-700 print:hidden">{error}</div>
      )}

      {/* Controls */}
      <div className="flex flex-wrap items-center gap-2 mb-5 p-3 bg-white border border-gray-200 rounded-lg shadow-sm print:hidden">
        <div className="flex flex-wrap rounded-md border border-gray-200 overflow-hidden shrink-0">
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

        {loading && isDeliveryView && <span className="ml-auto text-xs text-gray-500">Loading…</span>}
      </div>

      {/* ── Slips (Loading / Incoming / Returns / BO) ───────────────────── */}
      {slipKind && (
        <div className="space-y-5">
          <div className="bg-white border border-gray-200 rounded-lg shadow-sm overflow-hidden print:hidden">
            <div className="px-4 py-2.5 border-b border-gray-200 bg-gray-50 text-xs text-gray-500 flex justify-between">
              <span>
                Click {slipKind.whoLabel === "Agent" ? "an agent" : "an employee"} to open the weekly sheet. Click it again to close.
                {slipKind.hint ? ` ${slipKind.hint}` : ""}
              </span>
              <span>{slipListSorted.length} {slipListSorted.length === 1 ? slipKind.whoLabel.toLowerCase() : `${slipKind.whoLabel.toLowerCase()}s`}</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm min-w-[600px]">
                <thead>
                  <tr className="bg-gray-50 border-b border-gray-200">
                    <SortTh label={slipKind.whoLabel} k="agent" sort={listSort} onSort={(k) => setListSort((s) => nextSort(s, k))} />
                    <SortTh label="Areas" k="areas" sort={listSort} onSort={(k) => setListSort((s) => nextSort(s, k))} />
                    <SortTh label="Days" k="days" right sort={listSort} onSort={(k) => setListSort((s) => nextSort(s, k))} />
                    <SortTh label={slipKind.totalLabel} k="total" right sort={listSort} onSort={(k) => setListSort((s) => nextSort(s, k))} />
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {slipListSorted.length === 0 && (
                    <tr><td colSpan={4} className="px-4 py-8 text-sm text-black text-center">{loading ? "Loading…" : emptyMsg}</td></tr>
                  )}
                  {slipListSorted.map((r) => (
                    <tr key={r.agent} onClick={() => setSlipAgent((cur) => (cur === r.agent ? null : r.agent))}
                      className={`cursor-pointer transition-colors ${slipAgent === r.agent ? "bg-blue-50" : "hover:bg-gray-50"}`}>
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
                <span className="text-sm font-semibold text-black">{slipKind.title} — {slipAgent}</span>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => printSlip({ title: slipKind.title, agent: slipAgent, slip, productNames: sheetProducts, weekDates, weekStart, weekLabel })}
                    className={btnGhost}>Print</button>
                  <button onClick={() => setSlipAgent(null)} className={btnGhost}>Close</button>
                </div>
              </div>

              <div className="overflow-x-auto print:overflow-visible">
                <table className="w-full text-sm min-w-[820px] print:min-w-0 border-collapse">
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
                    <tr className="border-b border-gray-200">
                      <th className="px-3 py-2 text-center text-sm font-semibold text-black uppercase" colSpan={2}>Area</th>
                      {slip.areas.map((a, i) => (
                        <th key={i} className="px-3 py-2 text-center text-sm font-semibold text-black border-l border-gray-200">{a.join(", ")}</th>
                      ))}
                    </tr>
                    <tr className="border-b-2 border-gray-300">
                      <th className="px-3 py-2 text-center text-sm font-semibold text-black uppercase" colSpan={2}>Product</th>
                      {weekDates.map((d) => (
                        <th key={d} className="px-3 py-2 text-center text-xs font-normal text-gray-500 border-l border-gray-200">Qty</th>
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
              <h2 className="text-sm font-semibold text-black">Net load by product (pieces, Load minus Returns)</h2>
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
                    <tr><td colSpan={9} className="px-4 py-8 text-sm text-black text-center">{loading ? "Loading…" : "No loads this week."}</td></tr>
                  )}
                  {agentRows.map((r) => (
                    <tr key={r.key} className="hover:bg-gray-50">
                      <td className="px-3 py-1.5 font-medium text-black whitespace-nowrap">{r.name}</td>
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