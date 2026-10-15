"use client";

import { useState, useEffect, useMemo } from "react";
import { createClient } from "@/lib/supabaseClient";

// ─────────────────────────────────────────────────────────────────────────────
// Deliveries
//
//   Weekly Plan   – per agent: product × day grid with an area per day
//                   (the agent sheets in LOADING_*.xls)
//   Loading Slip  – per agent per trip: Order, Returns, NL, Bags, warehouse
//                   transfers, Load  (the LD sheets).  Load = Returns + transfers.
//                   "Post to Order Table" turns it into Finished Products
//                   Load / Return orders (pending until Finalize Day).
//   Weekly Total  – everything across agents (the TOTAL sheet)
//
// Needs: deliveries_schema.sql, and `npm i xlsx` for the Excel import.
// ─────────────────────────────────────────────────────────────────────────────

const BUSINESS_TZ = "Asia/Manila";           // keep in sync with business_today() in SQL
const BAG_SIZE    = 50;                      // pieces per bag (NL / 50 = Bags on the slip)
const DAY_LABELS  = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const SKIP_SHEETS = ["total", "inv", "bags", "interim"];

const FIN_INV  = "finished_products_inventory";
const FIN_TX   = "finished_products_transaction_log";
const FIN_HIST = "finished_products_inventory_history";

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
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = Sun
  return addDays(ymd, -((dow + 6) % 7));
}

function fmtShort(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
}

function norm(s)  { return String(s ?? "").replace(/\s+/g, " ").trim(); }
function key(s)   { return norm(s).toLowerCase(); }
function num(v)   { const n = Number(v); return Number.isFinite(n) ? n : 0; }
function fmt(n)   { return Number(n).toLocaleString(); }

function sumT(t) { return Object.values(t ?? {}).reduce((a, v) => a + num(v), 0); }
function hasTransfers(it) { return sumT(it.transfers) > 0; }

function cleanTransfers(t) {
  const out = {};
  for (const [w, v] of Object.entries(t ?? {})) if (num(v) > 0) out[w] = num(v);
  return out;
}

// Excel serial number (or date-ish string) → YYYY-MM-DD
function serialToYmd(v) {
  if (typeof v === "number") {
    return new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000).toISOString().slice(0, 10);
  }
  if (v instanceof Date) {
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, "0")}-${String(v.getDate()).padStart(2, "0")}`;
  }
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  return null;
}

function guessAgent(label, agents) {
  const l = key(label);
  if (!l) return "";
  return agents.find((a) => key(a).startsWith(l)) ?? agents.find((a) => key(a).includes(l)) ?? "";
}

function lineCalc(l) {
  const order = num(l.order_qty);
  const ret   = num(l.returns);
  const nl    = order - ret;
  const tr    = sumT(l.transfers);
  return { order, ret, nl, tr, load: ret + tr, bags: Math.round((nl / BAG_SIZE) * 10) / 10 };
}

// ── Excel parsing (agent plan sheets only) ───────────────────────────────────
// Layout of an agent sheet:  row 1: [#, NAME, Mon..Sun]   row 2: [_, year, dates]
//                            row 3: [_, "PRODUCT", areas]  row 4+: [n, product, qty × 7]

async function parseLoadingWorkbook(file) {
  const XLSX = await import("xlsx");
  const wb = XLSX.read(await file.arrayBuffer(), { type: "array" });
  const out = [];

  for (const name of wb.SheetNames) {
    const low = name.trim().toLowerCase();
    if (SKIP_SHEETS.includes(low) || low.startsWith("ld ")) continue;

    const rows = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true, defval: null });
    if (rows.length < 4) continue;

    const dates = [];
    for (let c = 2; c <= 8; c++) dates.push(serialToYmd(rows[1]?.[c]));
    if (dates.some((d) => !d)) continue;        // not an agent plan sheet

    const days = dates.map((date, i) => ({ date, area: norm(rows[2]?.[2 + i]), items: {} }));
    for (let r = 3; r < rows.length; r++) {
      const row = rows[r];
      const product = norm(row?.[1]);
      if (!product || typeof row[0] !== "number") continue;   // skips the totals row
      for (let i = 0; i < 7; i++) {
        const q = num(row[2 + i]);
        if (q > 0) days[i].items[product] = q;
      }
    }

    const pieces = days.reduce((a, d) => a + sumT(d.items), 0);
    out.push({ sheet: name, label: norm(rows[0]?.[1]) || name, days, pieces });
  }
  return out;
}

// ── UI bits ──────────────────────────────────────────────────────────────────

const inputCls =
  "rounded-md border border-gray-200 bg-white px-2 py-1 text-sm text-black focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-gray-100 disabled:text-gray-400 disabled:cursor-not-allowed";
const thCls = "text-left px-3 py-2.5 text-xs font-medium uppercase tracking-wide text-black";
const btnPrimary =
  "px-4 py-1.5 bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium rounded-md transition-colors disabled:opacity-60 disabled:cursor-not-allowed";
const btnGhost =
  "px-3 py-1.5 border border-gray-200 bg-white hover:bg-gray-50 text-black text-sm font-medium rounded-md transition-colors disabled:opacity-60 disabled:cursor-not-allowed";

function Modal({ title, onClose, children, wide = false }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 print:hidden">
      <div className={`bg-white rounded-lg shadow-xl w-full ${wide ? "max-w-3xl" : "max-w-lg"} max-h-[90vh] overflow-y-auto`}>
        <div className="flex items-center justify-between px-5 py-3 border-b border-gray-200">
          <h3 className="text-sm font-semibold text-black">{title}</h3>
          <button onClick={onClose} className="text-black hover:text-gray-600 text-sm">✕</button>
        </div>
        <div className="p-5">{children}</div>
      </div>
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

function ImportModal({ agents, productNames, busy, onClose, onApply }) {
  const [parsed, setParsed]   = useState(null);
  const [err, setErr]         = useState(null);
  const [parsing, setParsing] = useState(false);

  const known = useMemo(() => new Set(productNames.map(key)), [productNames]);

  async function onFile(e) {
    const f = e.target.files?.[0];
    if (!f) return;
    setParsing(true); setErr(null); setParsed(null);
    try {
      const sheets = await parseLoadingWorkbook(f);
      if (sheets.length === 0) throw new Error("No agent plan sheets found in this file.");
      setParsed(sheets.map((s) => ({
        ...s,
        include: s.pieces > 0,
        agent: guessAgent(s.label, agents),
      })));
    } catch (ex) {
      setErr(ex.message || "Could not read that file.");
    } finally {
      setParsing(false);
    }
  }

  function patch(i, p) { setParsed((prev) => prev.map((s, idx) => (idx === i ? { ...s, ...p } : s))); }

  const unmatched = useMemo(() => {
    if (!parsed || productNames.length === 0) return [];
    const set = new Set();
    for (const s of parsed) {
      if (!s.include) continue;
      for (const d of s.days) for (const n of Object.keys(d.items)) if (!known.has(key(n))) set.add(n);
    }
    return [...set];
  }, [parsed, known, productNames]);

  const ready = parsed?.filter((s) => s.include && s.agent) ?? [];

  return (
    <Modal title="Import weekly plan from Excel" onClose={onClose} wide>
      <p className="text-sm text-black mb-3">
        Choose a loading workbook (e.g. <span className="font-medium">LOADING_9-28-2026.xls</span>). Each agent sheet becomes that agent's plan for the dates in the sheet.
        Days that are already posted are skipped.
      </p>
      <input type="file" accept=".xls,.xlsx" onChange={onFile} className="text-sm text-black mb-4" />
      {parsing && <p className="text-sm text-black">Reading file…</p>}
      {err && <div className="mb-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{err}</div>}

      {parsed && (
        <>
          <div className="overflow-x-auto border border-gray-200 rounded-md">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-gray-50 border-b border-gray-200">
                  <th className={thCls}></th>
                  <th className={thCls}>Sheet</th>
                  <th className={thCls}>Dates</th>
                  <th className={thCls}>Areas</th>
                  <th className={`${thCls} text-right`}>Pieces</th>
                  <th className={thCls}>Agent</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {parsed.map((s, i) => (
                  <tr key={s.sheet}>
                    <td className="px-3 py-2">
                      <input type="checkbox" checked={s.include} onChange={(e) => patch(i, { include: e.target.checked })} />
                    </td>
                    <td className="px-3 py-2 text-black font-medium">{s.sheet}</td>
                    <td className="px-3 py-2 text-black whitespace-nowrap">{fmtShort(s.days[0].date)} – {fmtShort(s.days[6].date)}</td>
                    <td className="px-3 py-2 text-black text-xs">{s.days.map((d) => d.area).filter(Boolean).join(", ") || "—"}</td>
                    <td className="px-3 py-2 text-black text-right">{fmt(s.pieces)}</td>
                    <td className="px-3 py-2">
                      <select value={s.agent} onChange={(e) => patch(i, { agent: e.target.value })} className={`${inputCls} w-full`}>
                        <option value="">— pick agent —</option>
                        {agents.map((a) => <option key={a} value={a}>{a}</option>)}
                      </select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {unmatched.length > 0 && (
            <div className="mt-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              These product names don't match your active Finished Products and can't be posted until they do:{" "}
              <span className="font-medium">{unmatched.join(", ")}</span>
            </div>
          )}

          <div className="mt-4 flex justify-end gap-2">
            <button onClick={onClose} className={btnGhost}>Cancel</button>
            <button onClick={() => onApply(ready)} disabled={busy || ready.length === 0} className={btnPrimary}>
              {busy ? "Importing…" : `Import ${ready.length} sheet${ready.length === 1 ? "" : "s"}`}
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}

// ─────────────────────────────────────────────────────────────────────────────

export default function Deliveries() {
  const supabase = useMemo(() => createClient(), []);

  const [view, setView]           = useState("plan");        // plan | slips | totals
  const [weekStart, setWeekStart] = useState(() => mondayOf(todayBiz()));
  const weekDates = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(weekStart, i)), [weekStart]);

  // reference data
  const [agents, setAgents]           = useState([]);
  const [productNames, setProductNames] = useState([]);
  const [invRows, setInvRows]         = useState([]);
  const [stock, setStock]             = useState({});        // inventory id → available (stored + pending)
  const [isFinalized, setIsFinalized] = useState(false);
  const [userId, setUserId]           = useState(null);

  // week data
  const [deliveries, setDeliveries] = useState([]);
  const [loading, setLoading]       = useState(false);
  const [saving, setSaving]         = useState(false);
  const [error, setError]           = useState(null);
  const [successMsg, setSuccessMsg] = useState(null);

  // plan editor
  const [agent, setAgent]               = useState("");
  const [draft, setDraft]               = useState({});
  const [planProducts, setPlanProducts] = useState([]);
  const [planDirty, setPlanDirty]       = useState(false);

  // slip editor
  const [slipDate, setSlipDate]   = useState(() => todayBiz());
  const [slipId, setSlipId]       = useState(null);
  const [slip, setSlip]           = useState(null);
  const [slipDirty, setSlipDirty] = useState(false);

  // modals
  const [showImport, setShowImport]       = useState(false);
  const [postOpen, setPostOpen]           = useState(false);
  const [unpostOpen, setUnpostOpen]       = useState(false);
  const [recordReturns, setRecordReturns] = useState(true);

  function showSuccess(msg) { setSuccessMsg(msg); setTimeout(() => setSuccessMsg(null), 3500); }

  // ── Derived reference maps ────────────────────────────────────────────────

  const warehouses = useMemo(
    () => [...new Set(invRows.map((r) => r.warehouse).filter(Boolean))].sort(),
    [invRows]
  );
  const invIndex = useMemo(() => {
    const m = {};
    for (const r of invRows) (m[`${key(r.name)}|${key(r.warehouse)}`] ??= []).push(r.id);
    return m;
  }, [invRows]);
  const invById = useMemo(() => Object.fromEntries(invRows.map((r) => [r.id, r])), [invRows]);

  function availOf(productName, warehouse) {
    const ids = invIndex[`${key(productName)}|${key(warehouse)}`];
    return ids?.length === 1 && stock[ids[0]] !== undefined ? stock[ids[0]] : null;
  }

  // ── Loading ───────────────────────────────────────────────────────────────

  async function loadReference() {
    const [ag, st, inv, pend, hist] = await Promise.all([
      supabase.from("agent_employee").select("name"),
      supabase.from("finished_products_static").select("name, discontinued"),
      supabase.from(FIN_INV).select("id, name, warehouse, beg_bal, incoming_bal, load_bal, return_bal"),
      supabase.from(FIN_TX).select("inventory_id, incoming_bal, load_bal, return_bal").is("finalized_at", null).is("removed_at", null),
      supabase.from(FIN_HIST).select("id").eq("inventory_date", todayBiz()).limit(1),
    ]);
    const bad = [ag, st, inv, pend, hist].find((r) => r.error);
    if (bad) throw bad.error;

    setAgents((ag.data ?? []).map((r) => r.name).filter(Boolean).sort());

    const active = (st.data ?? []).filter((r) => !r.discontinued).map((r) => norm(r.name));
    const fallback = [...new Set((inv.data ?? []).map((r) => norm(r.name)))];
    setProductNames([...new Set(active.length ? active : fallback)].sort());

    setInvRows(inv.data ?? []);

    // Same availability formula the Order Table uses: stored + pending.
    const pendBy = {};
    for (const r of pend.data ?? []) {
      pendBy[r.inventory_id] = (pendBy[r.inventory_id] ?? 0) + num(r.incoming_bal) + num(r.return_bal) - num(r.load_bal);
    }
    const avail = {};
    for (const r of inv.data ?? []) {
      avail[r.id] = num(r.beg_bal) + num(r.incoming_bal) + num(r.return_bal) - num(r.load_bal) + (pendBy[r.id] ?? 0);
    }
    setStock(avail);
    setIsFinalized((hist.data ?? []).length > 0);
  }

  async function loadWeek(ws = weekStart) {
    setLoading(true);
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
    (async () => {
      try {
        await loadReference();
        const { data: { user } } = await supabase.auth.getUser();
        setUserId(user?.id ?? null);
      } catch (e) { setError(e.message); }
    })();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    loadWeek(weekStart);
    // keep the slip date inside the visible week
    const t = todayBiz();
    setSlipDate(t >= weekStart && t <= addDays(weekStart, 6) ? t : weekStart);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [weekStart]);

  // pick a sensible default agent once we know who has deliveries
  useEffect(() => {
    if (agent || agents.length === 0) return;
    const withData = agents.find((a) => deliveries.some((d) => d.agent_employee === a));
    setAgent(withData ?? agents[0]);
  }, [agents, deliveries, agent]);

  // rebuild the plan draft whenever the data underneath changes
  useEffect(() => {
    if (!agent) { setDraft({}); setPlanProducts([]); return; }
    const days = {};
    const names = [];
    for (const date of weekDates) {
      const d = deliveries.find((x) => x.agent_employee === agent && x.delivery_date === date);
      days[date] = { area: d?.area ?? "", qty: {}, status: d?.status ?? null };
      for (const it of d?.delivery_items ?? []) {
        if (num(it.order_qty) > 0) {
          days[date].qty[it.product_name] = String(num(it.order_qty));
          if (!names.includes(it.product_name)) names.push(it.product_name);
        }
      }
    }
    setDraft(days);
    setPlanProducts(names);
    setPlanDirty(false);
  }, [deliveries, agent, weekDates]);

  // slip selection
  const dayDeliveries = useMemo(
    () => deliveries.filter((d) => d.delivery_date === slipDate).sort((a, b) => a.agent_employee.localeCompare(b.agent_employee)),
    [deliveries, slipDate]
  );

  useEffect(() => {
    if (!dayDeliveries.some((d) => d.id === slipId)) setSlipId(dayDeliveries[0]?.id ?? null);
  }, [dayDeliveries, slipId]);

  useEffect(() => {
    const d = deliveries.find((x) => x.id === slipId);
    if (!d) { setSlip(null); setSlipDirty(false); return; }
    const lines = [];
    for (const it of d.delivery_items ?? []) {
      if (num(it.order_qty) > 0 || num(it.returns_qty) > 0 || hasTransfers(it)) {
        lines.push({
          product_name: it.product_name,
          order_qty: num(it.order_qty),
          returns: num(it.returns_qty) ? String(num(it.returns_qty)) : "",
          transfers: Object.fromEntries(Object.entries(it.transfers ?? {}).map(([k, v]) => [k, String(v)])),
        });
      }
    }
    lines.sort((a, b) => a.product_name.localeCompare(b.product_name));
    setSlip({
      id: d.id,
      agent: d.agent_employee,
      date: d.delivery_date,
      status: d.status,
      area: d.area ?? "",
      van_no: d.van_no ?? "",
      serial_no: d.serial_no ?? "",
      returns_warehouse: d.returns_warehouse ?? "",
      posted_tx_ids: d.posted_tx_ids ?? [],
      lines,
    });
    setSlipDirty(false);
  }, [deliveries, slipId]);

  // ── Shared writer: one agent-day of planned quantities ───────────────────

  async function writeDayPlan({ agentName, date, area, entries, existing }) {
    if (entries.length === 0 && !norm(area) && !existing) return;

    const { data: head, error: e1 } = await supabase
      .from("deliveries")
      .upsert(
        { agent_employee: agentName, delivery_date: date, area: norm(area) || null },
        { onConflict: "agent_employee,delivery_date" }
      )
      .select("id")
      .single();
    if (e1) throw e1;
    const id = head.id;

    if (entries.length) {
      const { error: e2 } = await supabase
        .from("delivery_items")
        .upsert(
          entries.map(([n, q]) => ({ delivery_id: id, product_name: n, order_qty: q })),
          { onConflict: "delivery_id,product_name" }
        );
      if (e2) throw e2;
    }

    // products that were planned before but are gone now
    const keep = new Set(entries.map(([n]) => n));
    const stale = (existing?.delivery_items ?? []).filter((it) => !keep.has(it.product_name));
    const delIds  = stale.filter((it) => num(it.returns_qty) === 0 && !hasTransfers(it)).map((it) => it.id);
    const zeroIds = stale.filter((it) => (num(it.returns_qty) > 0 || hasTransfers(it)) && num(it.order_qty) > 0).map((it) => it.id);
    if (delIds.length) {
      const { error: e3 } = await supabase.from("delivery_items").delete().in("id", delIds);
      if (e3) throw e3;
    }
    if (zeroIds.length) {
      const { error: e4 } = await supabase.from("delivery_items").update({ order_qty: 0 }).in("id", zeroIds);
      if (e4) throw e4;
    }
  }

  // ── Plan view handlers ────────────────────────────────────────────────────

  function setArea(date, val) {
    setDraft((p) => ({ ...p, [date]: { ...p[date], area: val } }));
    setPlanDirty(true);
  }
  function setQty(date, name, val) {
    setDraft((p) => ({ ...p, [date]: { ...p[date], qty: { ...p[date].qty, [name]: val } } }));
    setPlanDirty(true);
  }
  function addPlanProduct(name) {
    if (!name || planProducts.includes(name)) return;
    setPlanProducts((p) => [...p, name]);
    setPlanDirty(true);
  }
  function rowLocked(name) {
    return weekDates.some((d) => draft[d]?.status === "posted" && num(draft[d]?.qty?.[name]) > 0);
  }
  function removePlanProduct(name) {
    setPlanProducts((p) => p.filter((n) => n !== name));
    setDraft((p) => {
      const next = {};
      for (const d of Object.keys(p)) {
        const q = { ...p[d].qty };
        if (p[d].status !== "posted") delete q[name];
        next[d] = { ...p[d], qty: q };
      }
      return next;
    });
    setPlanDirty(true);
  }

  async function savePlan() {
    if (!agent) return;
    setSaving(true); setError(null);
    try {
      for (const date of weekDates) {
        const day = draft[date];
        const existing = deliveries.find((x) => x.agent_employee === agent && x.delivery_date === date);
        if (existing?.status === "posted") continue;
        const entries = planProducts
          .map((n) => [n, num(day?.qty?.[n])])
          .filter(([, q]) => q > 0);
        await writeDayPlan({ agentName: agent, date, area: day?.area, entries, existing });
      }
      await loadWeek();
      showSuccess("Plan saved.");
    } catch (e) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  }

  // ── Slip handlers ─────────────────────────────────────────────────────────

  function setSlipField(f, v) { setSlip((s) => ({ ...s, [f]: v })); setSlipDirty(true); }
  function setLine(name, patch) {
    setSlip((s) => ({ ...s, lines: s.lines.map((l) => (l.product_name === name ? { ...l, ...patch } : l)) }));
    setSlipDirty(true);
  }
  function setTransfer(name, wh, val) {
    setSlip((s) => ({
      ...s,
      lines: s.lines.map((l) => (l.product_name === name ? { ...l, transfers: { ...l.transfers, [wh]: val } } : l)),
    }));
    setSlipDirty(true);
  }
  function addSlipLine(name) {
    if (!name || slip.lines.some((l) => l.product_name === name)) return;
    setSlip((s) => ({ ...s, lines: [...s.lines, { product_name: name, order_qty: 0, returns: "", transfers: {} }] }));
    setSlipDirty(true);
  }
  function removeSlipLine(name) {
    setSlip((s) => ({ ...s, lines: s.lines.filter((l) => l.product_name !== name) }));
    setSlipDirty(true);
  }
  // Fill every line that has no transfers yet with its NL from one warehouse.
  function fillFrom(wh) {
    if (!wh) return;
    setSlip((s) => ({
      ...s,
      lines: s.lines.map((l) => {
        const nl = num(l.order_qty) - num(l.returns);
        if (nl <= 0 || sumT(l.transfers) > 0) return l;
        return { ...l, transfers: { ...l.transfers, [wh]: String(nl) } };
      }),
    }));
    setSlipDirty(true);
  }

  async function saveSlip() {
    if (!slip) return;
    if (slip.status === "posted") { setError("This slip is posted. Unpost it before editing."); return; }
    setSaving(true); setError(null);
    try {
      const { error: e1 } = await supabase
        .from("deliveries")
        .update({
          area: norm(slip.area) || null,
          van_no: norm(slip.van_no) || null,
          serial_no: norm(slip.serial_no) || null,
          returns_warehouse: slip.returns_warehouse || null,
        })
        .eq("id", slip.id);
      if (e1) throw e1;

      const rows = slip.lines
        .map((l) => ({
          delivery_id: slip.id,
          product_name: l.product_name,
          order_qty: num(l.order_qty),
          returns_qty: num(l.returns),
          transfers: cleanTransfers(l.transfers),
        }))
        .filter((r) => r.order_qty > 0 || r.returns_qty > 0 || Object.keys(r.transfers).length > 0);

      if (rows.length) {
        const { error: e2 } = await supabase.from("delivery_items").upsert(rows, { onConflict: "delivery_id,product_name" });
        if (e2) throw e2;
      }
      const keep = new Set(rows.map((r) => r.product_name));
      const current = deliveries.find((d) => d.id === slip.id)?.delivery_items ?? [];
      const staleIds = current.filter((it) => !keep.has(it.product_name)).map((it) => it.id);
      if (staleIds.length) {
        const { error: e3 } = await supabase.from("delivery_items").delete().in("id", staleIds);
        if (e3) throw e3;
      }

      await loadWeek();
      showSuccess("Slip saved.");
    } catch (e) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  }

  // ── Posting to the Order Table ────────────────────────────────────────────
  // Load rows:   Bldg X transfers (+ returned pieces re-loaded from the returns warehouse)
  // Return rows: returned pieces checked back in at the returns warehouse
  // Net effect on stock = the transfers, same as the paper slip.

  function buildPostRows(s, withReturns) {
    const rows = [];
    const rw = s.returns_warehouse;
    for (const l of s.lines) {
      const ret = num(l.returns);
      const whs = new Set(Object.keys(l.transfers).filter((w) => num(l.transfers[w]) > 0));
      if (withReturns && ret > 0 && rw) whs.add(rw);
      for (const w of whs) {
        const loadQty = num(l.transfers[w]) + (withReturns && ret > 0 && w === rw ? ret : 0);
        if (loadQty > 0) rows.push({ product_name: l.product_name, warehouse: w, load: loadQty, ret: 0 });
      }
      if (withReturns && ret > 0 && rw) rows.push({ product_name: l.product_name, warehouse: rw, load: 0, ret });
    }
    return rows;
  }

  const postPreview = useMemo(() => {
    if (!postOpen || !slip) return null;
    const problems = new Set();
    const warnings = [];
    const rows = buildPostRows(slip, recordReturns);

    if (isFinalized) problems.add("Today is already finalized — undo the finalize on the Inventory page to post.");
    if (recordReturns && slip.lines.some((l) => num(l.returns) > 0) && !slip.returns_warehouse) {
      problems.add("Choose the warehouse where returns are checked in (Returns warehouse).");
    }
    if (rows.length === 0) problems.add("Nothing to post — enter warehouse transfers or returns first.");

    const resolved = [];
    for (const r of rows) {
      const ids = invIndex[`${key(r.product_name)}|${key(r.warehouse)}`] ?? [];
      if (ids.length === 0) { problems.add(`No Finished Products inventory row for "${r.product_name}" in ${r.warehouse}.`); continue; }
      if (ids.length > 1)  { problems.add(`Duplicate inventory rows for "${r.product_name}" in ${r.warehouse} — ask an admin to remove one.`); continue; }
      resolved.push({ ...r, inventory_id: ids[0] });
    }

    const net = {};
    for (const r of resolved) net[r.inventory_id] = (net[r.inventory_id] ?? 0) + r.load - r.ret;
    for (const id of Object.keys(net)) {
      const avail = stock[id];
      if (avail !== undefined && net[id] > avail) {
        warnings.push(`${invById[id]?.name} (${invById[id]?.warehouse}): needs ${fmt(net[id])}, available ${fmt(avail)}`);
      }
    }
    return { rows: resolved, problems: [...problems], warnings };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [postOpen, slip, recordReturns, invIndex, invById, stock, isFinalized]);

  async function doPost() {
    const pv = postPreview;
    if (!pv || pv.problems.length || !slip) return;
    if (pv.warnings.length &&
        !window.confirm(`⚠️ Stock is short for:\n\n${pv.warnings.join("\n")}\n\nThis will push balances negative once finalized. Post anyway?`)) return;

    setSaving(true); setError(null);
    try {
      // re-check the lock right before writing
      const { data: hist, error: he } = await supabase.from(FIN_HIST).select("id").eq("inventory_date", todayBiz()).limit(1);
      if (he) throw he;
      if ((hist ?? []).length > 0) { setIsFinalized(true); throw new Error("Today was just finalized — undo the finalize to post."); }

      const payload = pv.rows.map((r) => ({
        inventory_id: r.inventory_id,
        monitoring_employee: null,
        representative_employee: null,
        staff_employee: null,
        agent_employee: slip.agent,
        product_name: r.product_name,
        warehouse: r.warehouse,
        incoming_bal: 0,
        load_bal: r.load,
        return_bal: r.ret,
        transaction_source: "ordered",
        transaction_type: "stock_movement",
        created_by: userId,
      }));
      const { data: ins, error: e1 } = await supabase.from(FIN_TX).insert(payload).select("id");
      if (e1) throw e1;
      const ids = (ins ?? []).map((r) => r.id);

      const { error: e2 } = await supabase
        .from("deliveries")
        .update({ status: "posted", posted_at: new Date().toISOString(), posted_tx_ids: ids })
        .eq("id", slip.id);
      if (e2) {
        await supabase.from(FIN_TX).update({ removed_at: new Date().toISOString(), removed_reason: "deleted" }).in("id", ids);
        throw e2;
      }

      setPostOpen(false);
      await Promise.all([loadWeek(), loadReference()]);
      showSuccess(`Posted ${ids.length} order${ids.length === 1 ? "" : "s"} to the Order Table.`);
    } catch (e) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  }

  async function doUnpost() {
    if (!slip) return;
    setSaving(true); setError(null);
    try {
      const ids = slip.posted_tx_ids ?? [];
      if (ids.length) {
        const { data: rows, error: e0 } = await supabase.from(FIN_TX).select("id, finalized_at, removed_at").in("id", ids);
        if (e0) throw e0;
        if ((rows ?? []).some((r) => r.finalized_at)) {
          throw new Error("Some of these orders were already finalized, so they can't be unposted here. Undo the finalize on the Inventory page first.");
        }
        const live = (rows ?? []).filter((r) => !r.removed_at).map((r) => r.id);
        if (live.length) {
          const { error: e1 } = await supabase
            .from(FIN_TX)
            .update({ removed_at: new Date().toISOString(), removed_reason: "deleted" })
            .in("id", live);
          if (e1) throw e1;
        }
      }
      const { error: e2 } = await supabase
        .from("deliveries")
        .update({ status: "planned", posted_at: null, posted_tx_ids: null })
        .eq("id", slip.id);
      if (e2) throw e2;

      setUnpostOpen(false);
      await Promise.all([loadWeek(), loadReference()]);
      showSuccess("Slip unposted — its orders were removed from the Order Table.");
    } catch (e) {
      setError(e.message);
      setUnpostOpen(false);
    } finally {
      setSaving(false);
    }
  }

  // ── Excel import ──────────────────────────────────────────────────────────

  async function applyImport(sheets) {
    setSaving(true); setError(null);
    try {
      const canon = new Map(productNames.map((n) => [key(n), n]));
      const allDates = sheets.flatMap((s) => s.days.map((d) => d.date)).sort();
      const from = allDates[0];
      const to = allDates[allDates.length - 1];
      const chosen = [...new Set(sheets.map((s) => s.agent))];

      const { data: existingAll, error: e0 } = await supabase
        .from("deliveries")
        .select("*, delivery_items(*)")
        .in("agent_employee", chosen)
        .gte("delivery_date", from)
        .lte("delivery_date", to);
      if (e0) throw e0;

      let written = 0;
      let skipped = 0;
      for (const s of sheets) {
        for (const day of s.days) {
          const entries = Object.entries(day.items).map(([n, q]) => [canon.get(key(n)) ?? n, q]);
          if (entries.length === 0 && !day.area) continue;
          const existing = (existingAll ?? []).find((x) => x.agent_employee === s.agent && x.delivery_date === day.date);
          if (existing?.status === "posted") { skipped++; continue; }
          await writeDayPlan({ agentName: s.agent, date: day.date, area: day.area, entries, existing });
          written++;
        }
      }

      setShowImport(false);
      const target = mondayOf(from);
      setWeekStart(target);
      await loadWeek(target);
      showSuccess(`Imported ${written} agent-day${written === 1 ? "" : "s"}${skipped ? ` (${skipped} posted day${skipped === 1 ? "" : "s"} skipped)` : ""}.`);
    } catch (e) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  }

  // ── Derived numbers for the views ─────────────────────────────────────────

  const planColTotals = useMemo(
    () => weekDates.map((d) => planProducts.reduce((a, n) => a + num(draft[d]?.qty?.[n]), 0)),
    [weekDates, planProducts, draft]
  );

  const totals = useMemo(() => {
    const prod = {};
    const byAgent = {};
    const areas = {};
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
    return { prod, byAgent, areas, dayTot };
  }, [deliveries, weekDates]);

  const slipTotals = useMemo(() => {
    if (!slip) return null;
    const t = { order: 0, ret: 0, nl: 0, load: 0, bags: 0, byWh: {} };
    for (const l of slip.lines) {
      const c = lineCalc(l);
      t.order += c.order; t.ret += c.ret; t.nl += c.nl; t.load += c.load; t.bags += c.bags;
      for (const w of warehouses) t.byWh[w] = (t.byWh[w] ?? 0) + num(l.transfers[w]);
    }
    return t;
  }, [slip, warehouses]);

  const weekLabel = `${fmtShort(weekStart)} – ${fmtShort(addDays(weekStart, 6))}, ${weekStart.slice(0, 4)}`;
  const thisMonday = mondayOf(todayBiz());
  const planLocked = (date) => draft[date]?.status === "posted";

  // ── Render ────────────────────────────────────────────────────────────────

  return (
    <div className="px-6 py-5 bg-gray-50 min-h-screen">

      {showImport && (
        <ImportModal
          agents={agents}
          productNames={productNames}
          busy={saving}
          onClose={() => setShowImport(false)}
          onApply={applyImport}
        />
      )}

      {postOpen && postPreview && slip && (
        <Modal title={`Post to Order Table — ${slip.agent}, ${fmtShort(slip.date)}`} onClose={() => setPostOpen(false)} wide>
          <p className="text-sm text-black mb-3">
            Creates pending Finished Products orders (Load / Return) that are applied to inventory on Finalize Day.
          </p>

          {slip.lines.some((l) => num(l.returns) > 0) && (
            <div className="mb-3 rounded-md border border-gray-200 bg-gray-50 px-3 py-2.5">
              <label className="flex items-start gap-2 text-sm text-black cursor-pointer">
                <input type="checkbox" className="mt-0.5" checked={recordReturns} onChange={(e) => setRecordReturns(e.target.checked)} />
                <span>
                  Record returns as separate Return orders
                  <span className="block text-xs text-gray-500">
                    Returned pieces are checked back into the Returns warehouse and re-loaded, so they show in Order Table → Return.
                    Untick to post only the warehouse transfers (same net stock).
                  </span>
                </span>
              </label>
            </div>
          )}

          {postPreview.problems.length > 0 && (
            <div className="mb-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
              <ul className="list-disc pl-4 space-y-0.5">{postPreview.problems.map((p) => <li key={p}>{p}</li>)}</ul>
            </div>
          )}
          {postPreview.warnings.length > 0 && (
            <div className="mb-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
              <p className="font-medium mb-1">Stock is short:</p>
              <ul className="list-disc pl-4 space-y-0.5">{postPreview.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
            </div>
          )}

          {postPreview.rows.length > 0 && (
            <div className="overflow-x-auto border border-gray-200 rounded-md max-h-72 overflow-y-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="bg-gray-50 border-b border-gray-200">
                    <th className={thCls}>Product</th>
                    <th className={thCls}>Warehouse</th>
                    <th className={`${thCls} text-right`}>Load</th>
                    <th className={`${thCls} text-right`}>Return</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {postPreview.rows.map((r, i) => (
                    <tr key={i}>
                      <td className="px-3 py-1.5 text-black">{r.product_name}</td>
                      <td className="px-3 py-1.5 text-black">{r.warehouse}</td>
                      <td className="px-3 py-1.5 text-right text-red-500 font-semibold">{r.load > 0 ? `-${fmt(r.load)}` : ""}</td>
                      <td className="px-3 py-1.5 text-right text-green-600 font-semibold">{r.ret > 0 ? `+${fmt(r.ret)}` : ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="mt-4 flex justify-end gap-2">
            <button onClick={() => setPostOpen(false)} className={btnGhost}>Cancel</button>
            <button onClick={doPost} disabled={saving || postPreview.problems.length > 0} className={btnPrimary}>
              {saving ? "Posting…" : `Post ${postPreview.rows.length} order${postPreview.rows.length === 1 ? "" : "s"}`}
            </button>
          </div>
        </Modal>
      )}

      {unpostOpen && (
        <Modal title="Unpost this slip?" onClose={() => setUnpostOpen(false)}>
          <p className="text-sm text-black mb-5">
            The orders created by this slip will be removed from the Order Table (recorded in Transaction Logs as deleted) and the slip becomes editable again.
          </p>
          <div className="flex justify-end gap-2">
            <button onClick={() => setUnpostOpen(false)} className={btnGhost}>Cancel</button>
            <button onClick={doUnpost} disabled={saving}
              className="px-4 py-1.5 rounded-md bg-red-600 hover:bg-red-700 text-white text-sm font-medium transition-colors disabled:opacity-60">
              {saving ? "Unposting…" : "Unpost"}
            </button>
          </div>
        </Modal>
      )}

      {/* Title */}
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3 print:hidden">
        <div>
          <h1 className="text-xl font-semibold text-black">Deliveries</h1>
          <p className="text-sm text-gray-500 mt-0.5">
            Plan each agent's week, prepare the loading slip, and post it to the Order Table.
          </p>
        </div>
        <button onClick={() => setShowImport(true)} className={btnGhost}>Import from Excel</button>
      </div>

      {isFinalized && (
        <div className="mb-4 rounded-md border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800 shadow-sm print:hidden">
          <span className="font-semibold">🔒 Today is finalized.</span> You can still plan and edit slips, but posting to the Order Table is locked until the finalize is undone.
        </div>
      )}
      {error && (
        <div className="mb-4 rounded-md border border-red-200 bg-red-50 px-4 py-2.5 text-sm text-red-700 print:hidden">{error}</div>
      )}
      {successMsg && (
        <div className="mb-4 rounded-md border border-green-200 bg-green-50 px-4 py-2.5 text-sm text-green-700 print:hidden">{successMsg}</div>
      )}

      {/* Controls */}
      <div className="flex flex-wrap items-center gap-2 mb-5 p-3 bg-white border border-gray-200 rounded-lg shadow-sm print:hidden">
        <div className="flex rounded-md border border-gray-200 overflow-hidden shrink-0">
          {[["plan", "Weekly Plan"], ["slips", "Loading Slips"], ["totals", "Weekly Total"]].map(([v, label], i) => (
            <button key={v} onClick={() => setView(v)}
              className={`px-4 py-1.5 text-sm font-medium transition-colors ${i > 0 ? "border-l border-gray-200" : ""} ${view === v ? "bg-gray-900 text-white" : "bg-white text-black hover:bg-gray-50"}`}>
              {label}
            </button>
          ))}
        </div>
        <div className="w-px h-6 bg-gray-200 mx-0.5" />
        <div className="flex items-center gap-1">
          <button onClick={() => setWeekStart(addDays(weekStart, -7))} className={btnGhost} title="Previous week">◀</button>
          <span className="px-2 text-sm font-medium text-black whitespace-nowrap">{weekLabel}</span>
          <button onClick={() => setWeekStart(addDays(weekStart, 7))} className={btnGhost} title="Next week">▶</button>
          {weekStart !== thisMonday && (
            <button onClick={() => setWeekStart(thisMonday)} className="ml-1 text-sm text-blue-600 hover:underline">This week</button>
          )}
        </div>
        {view === "plan" && (
          <>
            <div className="w-px h-6 bg-gray-200 mx-0.5" />
            <select value={agent} onChange={(e) => setAgent(e.target.value)} className={`${inputCls} min-w-[180px]`}>
              {agents.length === 0 && <option value="">No agents</option>}
              {agents.map((a) => <option key={a} value={a}>{a}</option>)}
            </select>
          </>
        )}
        {loading && <span className="ml-auto text-xs text-gray-500">Loading…</span>}
      </div>

      {/* ── Weekly Plan ───────────────────────────────────────────────────── */}
      {view === "plan" && (
        <div className="bg-white border border-gray-200 rounded-lg shadow-sm overflow-hidden">
          <div className="flex flex-wrap items-center gap-3 p-3 border-b border-gray-200 bg-gray-50">
            <select value="" onChange={(e) => addPlanProduct(e.target.value)} disabled={!agent} className={`${inputCls} min-w-[200px]`}>
              <option value="">+ Add product…</option>
              {productNames.filter((n) => !planProducts.includes(n)).map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
            <span className="text-xs text-gray-500">Quantities are in pieces.</span>
            <div className="ml-auto flex items-center gap-2">
              {planDirty && <span className="text-xs text-amber-600">Unsaved changes</span>}
              <button onClick={savePlan} disabled={saving || !agent || !planDirty} className={btnPrimary}>
                {saving ? "Saving…" : "Save plan"}
              </button>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-sm min-w-[900px]">
              <thead>
                <tr className="bg-gray-50 border-b border-gray-200">
                  <th className={thCls}>Product</th>
                  {weekDates.map((d, i) => (
                    <th key={d} className={`${thCls} text-center`}>
                      {DAY_LABELS[i]}
                      <div className="font-normal normal-case text-gray-500">{fmtShort(d)}</div>
                      {planLocked(d) && <div className="mt-0.5"><StatusBadge status="posted" /></div>}
                    </th>
                  ))}
                  <th className={`${thCls} text-right`}>Total</th>
                  <th className={thCls}></th>
                </tr>
                <tr className="border-b border-gray-200">
                  <th className="px-3 py-2 text-xs font-medium uppercase tracking-wide text-black text-left">Area</th>
                  {weekDates.map((d) => (
                    <th key={d} className="px-2 py-2">
                      <input type="text" value={draft[d]?.area ?? ""} disabled={planLocked(d) || !agent}
                        onChange={(e) => setArea(d, e.target.value)} placeholder="—"
                        className={`${inputCls} w-full text-center font-normal`} />
                    </th>
                  ))}
                  <th></th><th></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {planProducts.length === 0 && (
                  <tr>
                    <td colSpan={10} className="px-4 py-8 text-sm text-black text-center">
                      {agent ? "No products planned this week. Add a product above or import the Excel plan." : "Pick an agent."}
                    </td>
                  </tr>
                )}
                {planProducts.map((name) => {
                  const rowTotal = weekDates.reduce((a, d) => a + num(draft[d]?.qty?.[name]), 0);
                  return (
                    <tr key={name} className="hover:bg-gray-50 transition-colors">
                      <td className="px-3 py-1.5 font-medium text-black whitespace-nowrap">{name}</td>
                      {weekDates.map((d) => (
                        <td key={d} className="px-2 py-1.5">
                          <input type="number" min="0" step={BAG_SIZE} value={draft[d]?.qty?.[name] ?? ""}
                            disabled={planLocked(d)} onChange={(e) => setQty(d, name, e.target.value)}
                            title={planLocked(d) ? "Posted — unpost the slip to change" : ""}
                            className={`${inputCls} w-full text-right`} />
                        </td>
                      ))}
                      <td className="px-3 py-1.5 text-right font-semibold text-black">{fmt(rowTotal)}</td>
                      <td className="px-3 py-1.5">
                        <button onClick={() => removePlanProduct(name)} disabled={rowLocked(name)}
                          title={rowLocked(name) ? "Part of a posted slip" : "Remove row"}
                          className="text-xs text-red-600 hover:underline disabled:opacity-40 disabled:no-underline">Remove</button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              {planProducts.length > 0 && (
                <tfoot>
                  <tr className="bg-gray-50 border-t border-gray-200">
                    <td className="px-3 py-2.5 text-xs font-medium uppercase tracking-wide text-black">Total</td>
                    {planColTotals.map((t, i) => (
                      <td key={i} className="px-3 py-2.5 text-right font-semibold text-black">{t ? fmt(t) : "—"}</td>
                    ))}
                    <td className="px-3 py-2.5 text-right font-semibold text-black">{fmt(planColTotals.reduce((a, b) => a + b, 0))}</td>
                    <td></td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </div>
      )}

      {/* ── Loading Slips ─────────────────────────────────────────────────── */}
      {view === "slips" && (
        <div>
          <div className="flex flex-wrap gap-2 mb-3 print:hidden">
            {weekDates.map((d, i) => {
              const n = deliveries.filter((x) => x.delivery_date === d).length;
              return (
                <button key={d} onClick={() => setSlipDate(d)}
                  className={`px-3 py-1.5 rounded-md border text-sm font-medium transition-colors ${
                    slipDate === d ? "bg-gray-900 text-white border-gray-900" : "bg-white text-black border-gray-200 hover:bg-gray-50"}`}>
                  {DAY_LABELS[i]} <span className="font-normal">{fmtShort(d)}</span>
                  {n > 0 && <span className={`ml-1.5 text-xs ${slipDate === d ? "text-gray-300" : "text-gray-500"}`}>({n})</span>}
                </button>
              );
            })}
          </div>

          {dayDeliveries.length === 0 ? (
            <div className="bg-white border border-gray-200 rounded-lg shadow-sm px-4 py-10 text-sm text-black text-center">
              No deliveries planned for {fmtShort(slipDate)}. Plan them in the Weekly Plan tab or import the Excel file.
            </div>
          ) : (
            <>
              <div className="flex flex-wrap gap-2 mb-3 print:hidden">
                {dayDeliveries.map((d) => (
                  <button key={d.id}
                    onClick={() => {
                      if (slipDirty && !window.confirm("Discard unsaved changes on this slip?")) return;
                      setSlipId(d.id);
                    }}
                    className={`px-3 py-1.5 rounded-md border text-sm transition-colors ${
                      slipId === d.id ? "bg-blue-600 text-white border-blue-600" : "bg-white text-black border-gray-200 hover:bg-gray-50"}`}>
                    <span className="font-medium">{d.agent_employee}</span>
                    {d.area ? <span className={`ml-1.5 text-xs ${slipId === d.id ? "text-blue-100" : "text-gray-500"}`}>{d.area}</span> : null}
                    {d.status === "posted" && <span className="ml-1.5 text-xs">✓</span>}
                  </button>
                ))}
              </div>

              {slip && slipTotals && (
                <div className="bg-white border border-gray-200 rounded-lg shadow-sm overflow-hidden">
                  {/* header */}
                  <div className="p-4 border-b border-gray-200">
                    <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                      <h2 className="text-sm font-semibold text-black">
                        Loading slip — {slip.agent}
                        <span className="ml-2 font-normal text-gray-500">
                          trip {fmtShort(slip.date)} · load {fmtShort(addDays(slip.date, -1))}
                        </span>
                      </h2>
                      <StatusBadge status={slip.status} />
                    </div>
                    <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                      <label className="flex flex-col gap-1">
                        <span className="text-xs font-medium uppercase tracking-wide text-black">Area</span>
                        <input type="text" value={slip.area} disabled={slip.status === "posted"}
                          onChange={(e) => setSlipField("area", e.target.value)} className={inputCls} />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-xs font-medium uppercase tracking-wide text-black">Van #</span>
                        <input type="text" value={slip.van_no} disabled={slip.status === "posted"}
                          onChange={(e) => setSlipField("van_no", e.target.value)} className={inputCls} />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-xs font-medium uppercase tracking-wide text-black">Serial no.</span>
                        <input type="text" value={slip.serial_no} disabled={slip.status === "posted"}
                          onChange={(e) => setSlipField("serial_no", e.target.value)} className={inputCls} />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-xs font-medium uppercase tracking-wide text-black">Returns warehouse</span>
                        <select value={slip.returns_warehouse} disabled={slip.status === "posted"}
                          onChange={(e) => setSlipField("returns_warehouse", e.target.value)} className={inputCls}>
                          <option value="">— select —</option>
                          {warehouses.map((w) => <option key={w} value={w}>{w}</option>)}
                        </select>
                      </label>
                    </div>
                  </div>

                  {/* toolbar */}
                  {slip.status !== "posted" && (
                    <div className="flex flex-wrap items-center gap-3 p-3 border-b border-gray-200 bg-gray-50 print:hidden">
                      <select value="" onChange={(e) => addSlipLine(e.target.value)} className={`${inputCls} min-w-[200px]`}>
                        <option value="">+ Add product…</option>
                        {productNames.filter((n) => !slip.lines.some((l) => l.product_name === n)).map((n) => <option key={n} value={n}>{n}</option>)}
                      </select>
                      {warehouses.length > 0 && (
                        <select value="" onChange={(e) => fillFrom(e.target.value)} className={inputCls}
                          title="For lines with no transfers yet, take the whole NL from one warehouse">
                          <option value="">Fill empty NL from…</option>
                          {warehouses.map((w) => <option key={w} value={w}>{w}</option>)}
                        </select>
                      )}
                      {slipDirty && <span className="ml-auto text-xs text-amber-600">Unsaved changes</span>}
                    </div>
                  )}

                  {/* lines */}
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm min-w-[820px]">
                      <thead>
                        <tr className="bg-gray-50 border-b border-gray-200">
                          <th className={thCls}>Product</th>
                          <th className={`${thCls} text-right`}>Order</th>
                          <th className={`${thCls} text-right`}>Returns</th>
                          <th className={`${thCls} text-right`}>NL</th>
                          <th className={`${thCls} text-right`}>Bags</th>
                          {warehouses.map((w) => <th key={w} className={`${thCls} text-right`}>{w}</th>)}
                          <th className={`${thCls} text-right`}>Load</th>
                          <th className={thCls}></th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-100">
                        {slip.lines.length === 0 && (
                          <tr><td colSpan={7 + warehouses.length} className="px-4 py-8 text-sm text-black text-center">No products on this slip yet.</td></tr>
                        )}
                        {slip.lines.map((l) => {
                          const c = lineCalc(l);
                          const locked = slip.status === "posted";
                          const short = c.nl > 0 && c.tr < c.nl;
                          return (
                            <tr key={l.product_name} className="hover:bg-gray-50 transition-colors">
                              <td className="px-3 py-1.5 font-medium text-black whitespace-nowrap">{l.product_name}</td>
                              <td className="px-3 py-1.5 w-28">
                                <input type="number" min="0" value={l.order_qty || ""} disabled={locked}
                                  onChange={(e) => setLine(l.product_name, { order_qty: e.target.value })}
                                  className={`${inputCls} w-full text-right`} />
                              </td>
                              <td className="px-3 py-1.5 w-28">
                                <input type="number" min="0" value={l.returns} disabled={locked}
                                  onChange={(e) => setLine(l.product_name, { returns: e.target.value })}
                                  className={`${inputCls} w-full text-right`} />
                              </td>
                              <td className={`px-3 py-1.5 text-right ${c.nl < 0 ? "text-amber-600" : "text-black"}`}>{fmt(c.nl)}</td>
                              <td className="px-3 py-1.5 text-right text-gray-500">{c.bags}</td>
                              {warehouses.map((w) => {
                                const t = num(l.transfers[w]);
                                const av = availOf(l.product_name, w);
                                const over = av !== null && t > av;
                                return (
                                  <td key={w} className="px-3 py-1.5 w-32">
                                    <input type="number" min="0" value={l.transfers[w] ?? ""} disabled={locked}
                                      onChange={(e) => setTransfer(l.product_name, w, e.target.value)}
                                      className={`${inputCls} w-full text-right ${over ? "border-red-400" : ""}`} />
                                    <div className={`text-[11px] text-right mt-0.5 ${over ? "text-red-600" : "text-gray-400"}`}>
                                      {av === null ? "no stock row" : `avail ${fmt(av)}`}
                                    </div>
                                  </td>
                                );
                              })}
                              <td className="px-3 py-1.5 text-right font-semibold text-black">
                                {fmt(c.load)}
                                {short && !locked && (
                                  <div className="text-[11px] font-normal text-amber-600">short {fmt(c.nl - c.tr)}</div>
                                )}
                              </td>
                              <td className="px-3 py-1.5 print:hidden">
                                {!locked && c.order === 0 && (
                                  <button onClick={() => removeSlipLine(l.product_name)} className="text-xs text-red-600 hover:underline">Remove</button>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                      {slip.lines.length > 0 && (
                        <tfoot>
                          <tr className="bg-gray-50 border-t border-gray-200">
                            <td className="px-3 py-2.5 text-xs font-medium uppercase tracking-wide text-black">Total</td>
                            <td className="px-3 py-2.5 text-right font-semibold text-black">{fmt(slipTotals.order)}</td>
                            <td className="px-3 py-2.5 text-right font-semibold text-black">{fmt(slipTotals.ret)}</td>
                            <td className="px-3 py-2.5 text-right font-semibold text-black">{fmt(slipTotals.nl)}</td>
                            <td className="px-3 py-2.5 text-right font-semibold text-gray-500">{Math.round(slipTotals.bags * 10) / 10}</td>
                            {warehouses.map((w) => (
                              <td key={w} className="px-3 py-2.5 text-right font-semibold text-black">{fmt(slipTotals.byWh[w] ?? 0)}</td>
                            ))}
                            <td className="px-3 py-2.5 text-right font-semibold text-black">{fmt(slipTotals.load)}</td>
                            <td></td>
                          </tr>
                        </tfoot>
                      )}
                    </table>
                  </div>

                  {/* actions */}
                  <div className="flex flex-wrap items-center justify-end gap-2 p-3 border-t border-gray-200 print:hidden">
                    <button onClick={() => window.print()} className={btnGhost}>Print</button>
                    {slip.status === "posted" ? (
                      <button onClick={() => setUnpostOpen(true)} disabled={saving} className={btnGhost}>Unpost</button>
                    ) : (
                      <>
                        <button onClick={saveSlip} disabled={saving || !slipDirty} className={btnGhost}>
                          {saving ? "Saving…" : "Save slip"}
                        </button>
                        <button onClick={() => setPostOpen(true)} disabled={saving || slipDirty}
                          title={slipDirty ? "Save the slip first" : isFinalized ? "Today is finalized" : ""}
                          className={btnPrimary}>
                          Post to Order Table
                        </button>
                      </>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* ── Weekly Total ──────────────────────────────────────────────────── */}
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
                    <th className={thCls}>Product</th>
                    {weekDates.map((d, i) => (
                      <th key={d} className={`${thCls} text-right`}>{DAY_LABELS[i]}<div className="font-normal normal-case text-gray-500">{fmtShort(d)}</div></th>
                    ))}
                    <th className={`${thCls} text-right`}>Week</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {Object.keys(totals.prod).length === 0 && (
                    <tr><td colSpan={9} className="px-4 py-8 text-sm text-black text-center">Nothing planned this week.</td></tr>
                  )}
                  {Object.keys(totals.prod).sort().map((n) => (
                    <tr key={n} className="hover:bg-gray-50">
                      <td className="px-3 py-1.5 font-medium text-black whitespace-nowrap">{n}</td>
                      {totals.prod[n].map((q, i) => (
                        <td key={i} className="px-3 py-1.5 text-right text-black">{q ? fmt(q) : <span className="text-gray-300">—</span>}</td>
                      ))}
                      <td className="px-3 py-1.5 text-right font-semibold text-black">{fmt(totals.prod[n].reduce((a, b) => a + b, 0))}</td>
                    </tr>
                  ))}
                </tbody>
                {Object.keys(totals.prod).length > 0 && (
                  <tfoot>
                    <tr className="bg-gray-50 border-t border-gray-200">
                      <td className="px-3 py-2.5 text-xs font-medium uppercase tracking-wide text-black">Total</td>
                      {totals.dayTot.map((t, i) => <td key={i} className="px-3 py-2.5 text-right font-semibold text-black">{t ? fmt(t) : "—"}</td>)}
                      <td className="px-3 py-2.5 text-right font-semibold text-black">{fmt(totals.dayTot.reduce((a, b) => a + b, 0))}</td>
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
              <table className="w-full text-sm min-w-[800px]">
                <thead>
                  <tr className="bg-gray-50 border-b border-gray-200">
                    <th className={thCls}>Agent</th>
                    {weekDates.map((d, i) => (
                      <th key={d} className={`${thCls} text-right`}>{DAY_LABELS[i]}<div className="font-normal normal-case text-gray-500">{fmtShort(d)}</div></th>
                    ))}
                    <th className={`${thCls} text-right`}>Week</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {Object.keys(totals.byAgent).length === 0 && (
                    <tr><td colSpan={9} className="px-4 py-8 text-sm text-black text-center">No deliveries this week.</td></tr>
                  )}
                  {Object.keys(totals.byAgent).sort().map((a) => (
                    <tr key={a} className="hover:bg-gray-50">
                      <td className="px-3 py-1.5 font-medium text-black whitespace-nowrap">{a}</td>
                      {totals.byAgent[a].map((q, i) => (
                        <td key={i} className="px-3 py-1.5 text-right text-black">
                          {q ? fmt(q) : <span className="text-gray-300">—</span>}
                          {totals.areas[a][i] && <div className="text-[11px] text-gray-500">{totals.areas[a][i]}</div>}
                        </td>
                      ))}
                      <td className="px-3 py-1.5 text-right font-semibold text-black">{fmt(totals.byAgent[a].reduce((x, y) => x + y, 0))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}