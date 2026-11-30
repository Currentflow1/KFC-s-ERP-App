"use client";

import { useState, useEffect, useRef, useMemo } from "react";
import { createClient } from "@/lib/supabaseClient";
import { db } from "@/lib/db";
import { enqueueOp, flushOutbox, OP_PENDING, OP_REJECTED } from "@/lib/outbox";
import { getCache, setCache } from "@/lib/sync";

const PRODUCT_TYPE = { RAW: "raw", FINISHED: "finished", PACKAGING: "packaging" };
// OUTGOING is shown as "Load". RETURN and BO (bad order) are available for Finished Products only.
const STOCK_TYPE   = { INCOMING: "incoming", OUTGOING: "outgoing", RETURN: "return", BO: "bo" };

// Must match business_today() in the database. Use this same helper anywhere
// else in the app that decides "which business day is it" (e.g. the Inventory
// page's Finalize Day) so the client and the server never disagree.
const BUSINESS_TZ = "Asia/Manila";

// Single source of truth for which tables + supplier requirement each
// product type uses. Packaging mirrors Raw Materials (supplier + receipt
// number required on incoming stock); Finished Products has no supplier.
// Finished Products uses a single "Agent" (Load / Return / BO) or an
// "Employee" (Incoming), plus Monitoring on every tab and an optional
// Pahinante on Load, instead of the Monitoring / Representative / Staff
// trio (see `isFinished` below). Finished Products also has an "Area" on
// every tab, picked from the locations set on agents in the Employees page.
//
// NOTE: the Finished Incoming "Employee" is still stored in the
// `janitor_employee` column (any employee can be picked, not only janitors).
const TAB_CONFIG = {
  raw: {
    tx:   "raw_materials_transaction_log",
    inv:  "raw_materials_inventory",
    hist: "raw_materials_inventory_history",
    outCol: "outgoing_bal",
    hasReturn: false,
    hasSupplier: true,
    label: "Raw Materials",
  },
  finished: {
    tx:   "finished_products_transaction_log",
    inv:  "finished_products_inventory",
    hist: "finished_products_inventory_history",
    outCol: "load_bal",
    hasReturn: true,
    hasSupplier: false,
    label: "Finished Products",
  },
  packaging: {
    tx:   "packaging_transaction_log",
    inv:  "packaging_inventory",
    hist: "packaging_inventory_history",
    outCol: "outgoing_bal",
    hasReturn: false,
    hasSupplier: true,
    label: "Packaging",
  },
};

function isOnline() {
  return typeof navigator === "undefined" ? true : navigator.onLine;
}

// `bags` and `qty` (pieces) are separate inputs. For Finished Products with a
// conversion value, the saved quantity is bags × pcs_per_bag + pieces.
function emptyForm() {
  return {
    monitoring_employee: "",
    representative_employee: "",
    staff_employee: "",
    agent_employee: "",
    janitor_employee: "",
    pahinante_employee: "",
    area: "",
    supplier_name: "",
    receipt_number: "",
    warehouse: "",
    product_name: "",
    bags: "",
    qty: "",
  };
}

// Pinned to the business timezone (YYYY-MM-DD).
function todayLocal() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: BUSINESS_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

// Client-generated id so offline orders have a stable identity (React key,
// dedupe against server rows after sync, safe deletion from the queue).
function newId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

// An agent can cover several areas. The Employees page stores them in the
// single `location` column as a comma-separated list ("Quezon City, Pasig").
// Keep this in sync with parseLocations() in the Employees page.
function parseAreas(value) {
  const out = [];
  for (const l of String(value ?? "").split(/[,;]/).map((x) => x.trim()).filter(Boolean)) {
    if (!out.some((o) => o.toLowerCase() === l.toLowerCase())) out.push(l);
  }
  return out;
}

// ── Offline outbox helpers ────────────────────────────────────────────────
// Orders that were added offline and are still waiting in the outbox.
// Each queued order remembers which outbox op / which tx_log slot it came
// from, so it can be removed precisely even if it has no id (older queue
// entries) and without touching other orders in the same op.
async function getQueuedOrders(txTable) {
  try {
    const ops = await db.outbox.where("status").anyOf(OP_PENDING, OP_REJECTED).sortBy("id");
    return ops
      .filter((op) => op.payload?.tx_table === txTable)
      .flatMap((op) =>
        (op.payload.tx_logs ?? []).flatMap((t, idx) =>
          t.transaction_source === "ordered"
            ? [{
                ...t,
                id: t.id ?? `queued-${op.id}-${idx}`,
                _queued: true,
                _opId: op.id,
                _txIdx: idx,
                _opStatus: op.status,
                _opError: op.last_error,
              }]
            : []
        )
      );
  } catch { return []; }
}

async function removeQueuedOrder(row) {
  if (row?._opId == null) return;
  const op = await db.outbox.get(row._opId);
  if (!op) return;
  const logs = op.payload?.tx_logs ?? [];
  const remaining = logs.filter((_, i) => i !== row._txIdx);
  if (remaining.length === 0) {
    await db.outbox.delete(op.id);
  } else {
    await db.outbox.update(op.id, { payload: { ...op.payload, tx_logs: remaining } });
  }
}

function ConfirmModal({ message, onConfirm, onCancel }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
      <div className="bg-white rounded-lg shadow-xl w-full max-w-sm p-6">
        <p className="text-sm text-black mb-6">{message}</p>
        <div className="flex gap-2 justify-end">
          <button onClick={onCancel} className="px-4 py-1.5 rounded-md border border-gray-200 text-black hover:bg-gray-50 text-sm font-medium transition-colors">Cancel</button>
          <button onClick={onConfirm} className="px-4 py-1.5 rounded-md bg-red-600 hover:bg-red-700 text-white text-sm font-medium transition-colors">Delete</button>
        </div>
      </div>
    </div>
  );
}

function SearchableSelect({ label, value, options, onChange, placeholder, disabled = false }) {
  const [open, setOpen]   = useState(false);
  const [query, setQuery] = useState("");
  const containerRef      = useRef(null);
  const filtered = options.filter((o) => o.toLowerCase().includes(query.toLowerCase()));

  useEffect(() => {
    function handler(e) {
      if (containerRef.current && !containerRef.current.contains(e.target)) {
        setOpen(false); setQuery("");
      }
    }
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  function select(opt) { onChange(opt); setOpen(false); setQuery(""); }
  function clear(e) { e.stopPropagation(); onChange(""); setQuery(""); }

  return (
    <div className="flex flex-col gap-1" ref={containerRef}>
      {label && <label className="text-xs font-medium uppercase tracking-wide text-black">{label}</label>}
      <div className="relative">
        <button type="button" disabled={disabled}
          onClick={() => { if (!disabled) setOpen((p) => !p); setQuery(""); }}
          className={`w-full flex items-center justify-between rounded-md border px-3 py-1.5 text-sm text-left transition-colors ${
            disabled ? "bg-gray-100 text-black border-gray-200 cursor-not-allowed"
                     : "bg-white border-gray-200 text-black hover:border-blue-400 focus:outline-none"
          }`}>
          <span className={value ? "text-black" : "text-black"}>
            {value || placeholder || `Select ${label}…`}
          </span>
          <span className="flex items-center gap-1 ml-2 shrink-0">
            {value && !disabled && <span onClick={clear} className="text-black hover:text-black text-xs cursor-pointer px-1">✕</span>}
            <span className="text-black text-xs">{open ? "▲" : "▼"}</span>
          </span>
        </button>
        {open && (
          <div className="absolute z-50 mt-1 w-full bg-white border border-gray-200 rounded-lg shadow-lg">
            <div className="p-2 border-b border-gray-100">
              <input autoFocus type="text" value={query} onChange={(e) => setQuery(e.target.value)}
                placeholder="Search…" className="placeholder:text-black w-full text-sm px-2 py-1.5 border border-gray-200 rounded-md text-black focus:outline-none focus:ring-2 focus:ring-blue-500" />
            </div>
            <ul className="max-h-48 overflow-y-auto">
              {filtered.length === 0
                ? <li className="px-3 py-2 text-sm text-black">No results</li>
                : filtered.map((o) => (
                  <li key={o} onClick={() => select(o)}
                    className={`px-3 py-2 text-sm cursor-pointer hover:bg-blue-50 hover:text-blue-700 transition-colors ${value === o ? "bg-blue-50 text-blue-700 font-medium" : "text-black"}`}>
                    {o}
                  </li>
                ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

function WarehouseMultiSelect({ options, selected, onChange }) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef(null);

  useEffect(() => {
    function handler(e) {
      if (containerRef.current && !containerRef.current.contains(e.target)) setOpen(false);
    }
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  function toggle(w) {
    onChange(selected.includes(w) ? selected.filter((x) => x !== w) : [...selected, w]);
  }

  const label = selected.length === 0
    ? "All warehouses"
    : selected.length === 1
      ? `Warehouse: ${selected[0]}`
      : `${selected.length} warehouses`;

  return (
    <div className="relative" ref={containerRef}>
      <button
        type="button"
        onClick={() => setOpen((p) => !p)}
        disabled={options.length === 0}
        className={`flex items-center gap-2 px-3 py-1.5 rounded-md border text-sm font-medium transition-colors ${
          selected.length > 0
            ? "bg-blue-50 text-blue-700 border-blue-300"
            : "bg-white text-black border-gray-200 hover:bg-gray-50"
        } disabled:opacity-50 disabled:cursor-not-allowed`}
      >
        {label}
        <span className="text-black text-xs">{open ? "▲" : "▼"}</span>
      </button>

      {open && options.length > 0 && (
        <div className="absolute z-50 mt-1 w-56 bg-white border border-gray-200 rounded-lg shadow-lg p-2">
          <div className="flex items-center justify-between px-1 pb-2 mb-1 border-b border-gray-100">
            <span className="text-xs font-medium uppercase tracking-wide text-black">Warehouses</span>
            {selected.length > 0 && (
              <button onClick={() => onChange([])} className="text-xs text-blue-600 hover:underline">Clear</button>
            )}
          </div>
          <ul className="max-h-56 overflow-y-auto">
            {options.map((w) => {
              const checked = selected.includes(w);
              return (
                <li key={w}>
                  <label className="flex items-center gap-2 px-2 py-1.5 rounded-md text-sm text-black hover:bg-gray-50 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggle(w)}
                      className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                    />
                    {w}
                  </label>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}

// `lockedType` pins the page to one product type and hides the type switcher
// (used when this page is embedded as a tab, e.g. in Deliveries).
export default function OrderTable({ lockedType = null }) {
  const supabase = useMemo(() => createClient(), []);

  const [productType, setProductType] = useState(lockedType ?? PRODUCT_TYPE.RAW);
  const [stockType, setStockType]     = useState(STOCK_TYPE.INCOMING);
  const [rows, setRows]               = useState([]);
  const [formData, setFormData]       = useState(emptyForm());
  const [editingId, setEditingId]     = useState(null);
  const [editData, setEditData]       = useState({});
  const [loading, setLoading]         = useState(false);
  const [saving, setSaving]           = useState(false);
  const [error, setError]             = useState(null);
  const [successMsg, setSuccessMsg]   = useState(null);
  const [search, setSearch]           = useState("");
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [offline, setOffline]         = useState(false);
  const [isFinalized, setIsFinalized] = useState(false);
  const [checkingFinalization, setCheckingFinalization] = useState(false);
  const [tableWarehouseFilter, setTableWarehouseFilter] = useState([]);

  // Current user — stamped onto every inserted order as `created_by` so
  // Transaction Logs can resolve "Account Responsible" for ordered rows too
  // (previously only manipulated rows from ManipulatePanel carried this).
  const [userId, setUserId] = useState(null);

  const [monitoringOptions, setMonitoringOptions]         = useState([]);
  const [representativeOptions, setRepresentativeOptions] = useState([]);
  const [staffOptions, setStaffOptions]                   = useState([]);
  const [agentOptions, setAgentOptions]                   = useState([]);
  const [janitorOptions, setJanitorOptions]               = useState([]);
  const [pahinanteOptions, setPahinanteOptions]           = useState([]);
  const [supplierOptions, setSupplierOptions]             = useState([]);

  // { [agentName]: string[] } — the areas (Employees page "locations") each agent covers.
  const [agentAreas, setAgentAreas] = useState({});

  // Products shaped as { name, warehouse, pcsPerBag } — only active (non-discontinued) products.
  // Each product can appear multiple times (once per warehouse).
  // pcsPerBag is only populated for Finished Products.
  const [rawProducts, setRawProducts]               = useState([]);
  const [finishedProducts, setFinishedProducts]     = useState([]);
  const [packagingProducts, setPackagingProducts]   = useState([]);

  // Guards against out-of-order responses when the user switches tabs quickly.
  const fetchSeq = useRef(0);

  const tabCfg       = TAB_CONFIG[productType] ?? TAB_CONFIG.raw;
  const isIncoming   = stockType === STOCK_TYPE.INCOMING;
  const isReturn     = stockType === STOCK_TYPE.RETURN;
  const isBO         = stockType === STOCK_TYPE.BO;
  const isOutgoing   = stockType === STOCK_TYPE.OUTGOING;
  const outCol       = tabCfg.outCol;           // "outgoing_bal" or, for finished, "load_bal"
  // Column that holds the quantity for the selected tab
  const qtyCol       = isIncoming ? "incoming_bal" : isReturn ? "return_bal" : isBO ? "bo_bal" : outCol;
  const isFinished   = productType === PRODUCT_TYPE.FINISHED;
  const stockLabel   = isFinished
    ? { incoming: "Incoming", outgoing: "Load", return: "Return", bo: "BO" }[stockType]
    : (isIncoming ? "Incoming" : "Outgoing");
  const qtyLabel     = `${stockLabel} Qty`;
  const showSupplier = tabCfg.hasSupplier && isIncoming;
  // Receipt number: proof of delivery for Raw / Packaging incoming only.
  const showReceipt  = !isFinished && isIncoming;

  // Monitoring: shown on every tab for every product type
  // (Finished Products: Incoming / Load / Return / BO).
  const showMonitoring = true;
  // Representative + Staff: Raw/Packaging outgoing only (unchanged behaviour).
  const showRepStaff   = !isFinished && !isIncoming;
  // Finished Products: Employee on Incoming (stored in janitor_employee),
  // Agent on Load / Return / BO.
  const showJanitor    = isFinished && isIncoming;
  const showAgent      = isFinished && !isIncoming;
  // Pahinante: Finished Load only. Change this line to widen it.
  const showPahinante  = isFinished && isOutgoing;
  // Area: every Finished Products tab (Incoming / Load / Return / BO).
  const showArea       = isFinished;

  const txTableName   = tabCfg.tx;
  const invTableName  = tabCfg.inv;
  const histTableName = tabCfg.hist;

  // Products for the active product type
  const activeProducts =
    productType === PRODUCT_TYPE.RAW       ? rawProducts :
    productType === PRODUCT_TYPE.PACKAGING ? packagingProducts :
    finishedProducts;

  // Bag conversion (Finished only). Bags and loose pieces are entered in
  // separate inputs, and the saved quantity is always in pieces:
  //   total pieces = (bags × pcs_per_bag) + loose pieces
  // e.g. 6 bags × 30 + 5 pcs = 185 pcs.
  const selectedProduct = activeProducts.find(
    (p) => p.name === formData.product_name && p.warehouse === formData.warehouse
  );
  const pcsPerBag     = Number(selectedProduct?.pcsPerBag ?? 0);
  const canUseBags    = isFinished && pcsPerBag > 0;
  const bagsEntered   = canUseBags ? Number(formData.bags || 0) : 0;
  const piecesEntered = Number(formData.qty || 0);
  const bagPieces     = bagsEntered * pcsPerBag;
  const totalQty      = bagPieces + piecesEntered;
  const usingBags     = canUseBags && bagsEntered > 0;

  // "6 bags × 30 + 5 pcs" for a saved row (null when the row was entered in pieces only).
  function bagBreakdown(row) {
    const bags = Number(row.bag_qty ?? 0);
    const per  = Number(row.pcs_per_bag ?? 0);
    if (!bags || !per) return null;
    const loose = Number(row[qtyCol] ?? 0) - bags * per;
    if (loose < 0) return null;
    return `${bags} ${bags === 1 ? "bag" : "bags"} × ${per}${loose > 0 ? ` + ${loose} pcs` : ""}`;
  }

  // All unique warehouses for the active product type (from active products only)
  const warehouseOptions = useMemo(() => {
    return [...new Set(activeProducts.map((p) => p.warehouse).filter(Boolean))].sort();
  }, [activeProducts]);

  // Product names filtered by selected warehouse in the add form
  const productOptions = useMemo(() => {
    if (!formData.warehouse) return [...new Set(activeProducts.map((p) => p.name))];
    return activeProducts.filter((p) => p.warehouse === formData.warehouse).map((p) => p.name);
  }, [activeProducts, formData.warehouse]);

  // Product names filtered by selected warehouse in edit mode
  const editProductOptions = useMemo(() => {
    if (!editData.warehouse) return [...new Set(activeProducts.map((p) => p.name))];
    return activeProducts.filter((p) => p.warehouse === editData.warehouse).map((p) => p.name);
  }, [activeProducts, editData.warehouse]);

  // Every area across all agents (used when no agent is picked, e.g. Incoming).
  const allAreas = useMemo(() => {
    const out = [];
    for (const list of Object.values(agentAreas)) {
      for (const a of list) {
        if (!out.some((o) => o.toLowerCase() === a.toLowerCase())) out.push(a);
      }
    }
    return out.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true }));
  }, [agentAreas]);

  // Finished Incoming can be tracked by anyone, not only janitors, so the
  // Employee dropdown combines every employee list (de-duplicated by name).
  const employeeOptions = useMemo(() => {
    const seen = new Set();
    const out = [];
    for (const n of [
      ...janitorOptions, ...monitoringOptions, ...representativeOptions,
      ...staffOptions, ...agentOptions, ...pahinanteOptions,
    ]) {
      const k = String(n ?? "").trim().toLowerCase();
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push(n);
    }
    return out.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
  }, [janitorOptions, monitoringOptions, representativeOptions, staffOptions, agentOptions, pahinanteOptions]);

  // Area options for the add form: the picked agent's areas, else all areas.
  const areaOptions = useMemo(() => {
    if (showAgent && formData.agent_employee) return agentAreas[formData.agent_employee] ?? [];
    return allAreas;
  }, [showAgent, formData.agent_employee, agentAreas, allAreas]);

  // Area options in edit mode. Keeps the row's current value selectable even if
  // it is no longer one of the agent's areas (e.g. an older free-text entry).
  const editAreaOptions = useMemo(() => {
    const base = showAgent && editData.agent_employee
      ? (agentAreas[editData.agent_employee] ?? [])
      : allAreas;
    const current = String(editData.area ?? "").trim();
    return current && !base.some((o) => o.toLowerCase() === current.toLowerCase())
      ? [current, ...base]
      : base;
  }, [showAgent, editData.agent_employee, editData.area, agentAreas, allAreas]);

  // ── Offline detection ─────────────────────────────────────────────────────

  useEffect(() => {
    setOffline(!isOnline());
    function handleOffline() { setOffline(true); }
    function handleOnline()  { setOffline(false); }
    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
    return () => {
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
    };
  }, []);

  // ── Load current user (for created_by stamping) ──────────────────────────

  useEffect(() => {
    async function loadUser() {
      if (!isOnline()) { setUserId(await getCache("userId")); return; }
      try {
        const { data: { user } } = await supabase.auth.getUser();
        setUserId(user?.id ?? null);
        if (user?.id) setCache("userId", user.id);
      } catch (e) {
        console.error("[OrderTable] failed to load current user:", e.message);
      }
    }
    loadUser();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Check if today is already finalized ───────────────────────────────────

  async function checkIfTodayFinalized() {
    const key = `orderTable:finalized:${histTableName}:${todayLocal()}`;
    if (!isOnline()) {
      const cached = await getCache(key);
      if (cached !== null) setIsFinalized(!!cached);
      return;
    }
    setCheckingFinalization(true);
    try {
      const { data, error } = await supabase
        .from(histTableName)
        .select("id")
        .eq("inventory_date", todayLocal())
        .limit(1);
      if (error) throw error;
      const done = !!(data && data.length > 0);
      setIsFinalized(done);
      setCache(key, done);
    } catch (e) {
      console.error("Failed to check finalization status:", e.message);
    } finally {
      setCheckingFinalization(false);
    }
  }

  useEffect(() => {
    fetchOptions();
    checkIfTodayFinalized();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    fetchRows();
    resetForm();
    checkIfTodayFinalized();
    setTableWarehouseFilter([]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [productType, stockType]);

  // ── Auto-sync queued orders ───────────────────────────────────────────────
  // Runs when the page loads while online AND whenever the connection comes
  // back. Flushing on load matters: if the page was reloaded (or opened)
  // after reconnecting, there is no offline -> online event to trigger it,
  // and queued orders would otherwise stay "Queued — not synced yet".
  const wasOffline = useRef(false);
  useEffect(() => {
    if (offline) { wasOffline.current = true; return; }

    const cameBack = wasOffline.current;
    wasOffline.current = false;

    (async () => {
      await flushOutbox();
      if (cameBack) {
        // Refresh the cached dropdown data after a reconnect.
        await fetchOptions();
        await checkIfTodayFinalized();
      }
      await fetchRows();
    })();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offline]);

  // ── Fetch dropdown options ────────────────────────────────────────────────
  // Only active (non-discontinued) products are fetched via !inner join filtering.
  // Warehouse is fetched from junction tables joined to the static table,
  // producing { name, warehouse } pairs. Discontinued products are excluded
  // at the database level using the !inner join + .eq() filter.
  // Finished products also carry pcs_per_bag for bag conversion.
  // Agents also carry their location(s), which are the selectable Areas.
  // Results are cached so the form still works offline.

  async function fetchOptions() {
    if (!isOnline()) {
      const c = await getCache("orderTable:options");
      if (c) {
        setMonitoringOptions(c.monitoring ?? []);
        setRepresentativeOptions(c.representative ?? []);
        setStaffOptions(c.staff ?? []);
        setAgentOptions(c.agent ?? []);
        setAgentAreas(c.agentAreas ?? {});
        setJanitorOptions(c.janitor ?? []);
        setPahinanteOptions(c.pahinante ?? []);
        setSupplierOptions(c.supplier ?? []);
        setRawProducts(c.raw ?? []);
        setFinishedProducts(c.finished ?? []);
        setPackagingProducts(c.packaging ?? []);
      }
      return;
    }

    const [mon, rep, staff, agent, janitor, pah, sup, rawJunction, finJunction, pkgJunction] = await Promise.all([
      supabase.from("monitoring_employee").select("name"),
      supabase.from("representative_employee").select("name"),
      supabase.from("staff_employee").select("name"),
      supabase.from("agent_employee").select("name, location"),
      supabase.from("janitor_employee").select("name"),
      supabase.from("pahinante_employee").select("name"),
      supabase.from("suppliers").select("contact_person"),
      // Join raw_materials_warehouses → raw_materials_static, excluding discontinued
      supabase
        .from("raw_materials_warehouses")
        .select("warehouse, raw_materials_static!inner(name, discontinued)")
        .eq("raw_materials_static.discontinued", false),
      // Join finished_products_warehouses → finished_products_static, excluding discontinued
      supabase
        .from("finished_products_warehouses")
        .select("warehouse, finished_products_static!inner(name, discontinued, pcs_per_bag)")
        .eq("finished_products_static.discontinued", false),
      // Join packaging_warehouses → packaging_static, excluding discontinued
      supabase
        .from("packaging_warehouses")
        .select("warehouse, packaging_static!inner(name, discontinued)")
        .eq("packaging_static.discontinued", false),
    ]);

    const monitoring     = mon.data?.map((r) => r.name) ?? [];
    const representative = rep.data?.map((r) => r.name) ?? [];
    const staffNames     = staff.data?.map((r) => r.name) ?? [];
    const agentNames     = agent.data?.map((r) => r.name) ?? [];
    const janitorNames   = janitor.data?.map((r) => r.name) ?? [];
    const pahinanteNames = pah.data?.map((r) => r.name) ?? [];
    const supplier       = (sup.data?.map((r) => r.contact_person) ?? []).filter((n) => n !== "N/A");

    // { agentName: [areas] } from the agent's `location` column
    const areasByAgent = {};
    for (const r of agent.data ?? []) {
      if (!r.name) continue;
      areasByAgent[r.name] = parseAreas(r.location);
    }

    // Flatten junction rows into { name, warehouse } pairs — only active products
    const raw = (rawJunction.data ?? [])
      .filter((r) => r.raw_materials_static?.name && !r.raw_materials_static?.discontinued)
      .map((r) => ({ name: r.raw_materials_static.name, warehouse: r.warehouse }));
    const finished = (finJunction.data ?? [])
      .filter((r) => r.finished_products_static?.name && !r.finished_products_static?.discontinued)
      .map((r) => ({
        name: r.finished_products_static.name,
        warehouse: r.warehouse,
        pcsPerBag: r.finished_products_static.pcs_per_bag ?? null,
      }));
    const packaging = (pkgJunction.data ?? [])
      .filter((r) => r.packaging_static?.name && !r.packaging_static?.discontinued)
      .map((r) => ({ name: r.packaging_static.name, warehouse: r.warehouse }));

    setMonitoringOptions(monitoring);
    setRepresentativeOptions(representative);
    setStaffOptions(staffNames);
    setAgentOptions(agentNames);
    setAgentAreas(areasByAgent);
    setJanitorOptions(janitorNames);
    setPahinanteOptions(pahinanteNames);
    setSupplierOptions(supplier);
    setRawProducts(raw);
    setFinishedProducts(finished);
    setPackagingProducts(packaging);

    setCache("orderTable:options", {
      monitoring, representative, staff: staffNames, agent: agentNames, agentAreas: areasByAgent,
      janitor: janitorNames, pahinante: pahinanteNames, supplier, raw, finished, packaging,
    });

    // Cache inventory ids so orders can be tied to an inventory row while offline.
    try {
      const [r, f, p] = await Promise.all(
        ["raw", "finished", "packaging"].map((k) =>
          supabase.from(TAB_CONFIG[k].inv).select("id, name, warehouse")
        )
      );
      if (!r.error && !f.error && !p.error) {
        setCache("orderTable:invIds", { raw: r.data, finished: f.data, packaging: p.data });
      }
    } catch (e) { console.error("[OrderTable] inventory id cache failed:", e.message); }
  }

  // ── Fetch pending orders ──────────────────────────────────────────────────
  // Server rows (or the cached copy when offline) plus any orders still
  // waiting in the local outbox. A sequence number discards stale responses
  // so switching tabs quickly can't show the previous tab's rows.

  async function fetchRows() {
    const seq = ++fetchSeq.current;
    setLoading(true);
    setError(null);
    try {
      const cacheKey = `orderTable:rows:${txTableName}`;
      let serverRows;
      if (isOnline()) {
        const { data, error: e } = await supabase
          .from(txTableName)
          .select("*")
          .is("finalized_at", null)
          .is("removed_at", null)
          .order("created_at", { ascending: false });
        if (e) throw e;
        serverRows = data ?? [];
        setCache(cacheKey, serverRows);
      } else {
        serverRows = (await getCache(cacheKey)) ?? [];
      }
      const queued = (await getQueuedOrders(txTableName))
        .filter((q) => !serverRows.some((r) => r.id === q.id))
        .reverse(); // newest first
      if (seq !== fetchSeq.current) return;
      setRows([...queued, ...serverRows]);
    } catch (e) {
      if (seq === fetchSeq.current) setError(e.message);
    } finally {
      if (seq === fetchSeq.current) setLoading(false);
    }
  }

  // Return and BO only exist for Finished Products, so fall back to Incoming
  // when switching to another product type while one of them is selected.
  function changeProductType(t) {
    if (lockedType) return;
    setProductType(t);
    if (t !== PRODUCT_TYPE.FINISHED && (stockType === STOCK_TYPE.RETURN || stockType === STOCK_TYPE.BO)) {
      setStockType(STOCK_TYPE.INCOMING);
    }
  }

  function showSuccess(msg) {
    setSuccessMsg(msg);
    setTimeout(() => setSuccessMsg(null), 3000);
  }

  function resetForm() {
    setFormData(emptyForm());
    setEditingId(null);
    setEditData({});
    setError(null);
    setSuccessMsg(null);
    setSearch("");
  }

  function handleWarehouseChange(warehouse) {
    setFormData((prev) => {
      const validNames = warehouse
        ? activeProducts.filter((p) => p.warehouse === warehouse).map((p) => p.name)
        : [...new Set(activeProducts.map((p) => p.name))];
      return {
        ...prev,
        warehouse,
        product_name: validNames.includes(prev.product_name) ? prev.product_name : "",
      };
    });
  }

  function handleEditWarehouseChange(warehouse) {
    setEditData((prev) => {
      const validNames = warehouse
        ? activeProducts.filter((p) => p.warehouse === warehouse).map((p) => p.name)
        : [...new Set(activeProducts.map((p) => p.name))];
      return {
        ...prev,
        warehouse,
        product_name: validNames.includes(prev.product_name) ? prev.product_name : "",
      };
    });
  }

  // Picking an agent narrows the Area list to that agent's areas: keep the
  // current area if it is still valid, auto-fill when the agent has exactly
  // one, otherwise clear it. Clearing the agent leaves the area untouched.
  function nextAreaForAgent(agentName, currentArea) {
    if (!agentName) return currentArea ?? "";
    const areas = agentAreas[agentName] ?? [];
    if (currentArea && areas.some((a) => a.toLowerCase() === String(currentArea).toLowerCase())) return currentArea;
    return areas.length === 1 ? areas[0] : "";
  }

  function handleAgentChange(agentName) {
    setFormData((prev) => ({
      ...prev,
      agent_employee: agentName,
      area: nextAreaForAgent(agentName, prev.area),
    }));
  }

  function handleEditAgentChange(agentName) {
    setEditData((prev) => ({
      ...prev,
      agent_employee: agentName,
      area: nextAreaForAgent(agentName, prev.area),
    }));
  }

  // Fails loudly if multiple inventory rows match the same product name +
  // warehouse (the schema has no unique constraint on that pair), instead of
  // silently attaching the order to the wrong physical row.
  // Offline, it reads from the cached inventory id list instead.
  async function resolveInventoryId(productName, warehouse) {
    let data;
    if (isOnline()) {
      const res = await supabase
        .from(invTableName)
        .select("id")
        .eq("name", productName)
        .eq("warehouse", warehouse);
      if (res.error) throw new Error(`Inventory lookup failed: ${res.error.message}`);
      data = res.data;
    } else {
      const cache = await getCache("orderTable:invIds");
      data = (cache?.[productType] ?? []).filter(
        (r) => r.name === productName && r.warehouse === warehouse
      );
    }
    if (!data || data.length === 0) {
      throw new Error(
        `No inventory row found for "${productName}" in warehouse "${warehouse}".` +
        (isOnline() ? "" : " (Offline: the saved inventory list may be out of date — reconnect and try again.)")
      );
    }
    if (data.length > 1) {
      throw new Error(
        `Found ${data.length} inventory rows for "${productName}" in warehouse "${warehouse}". ` +
        `This is a data problem — please ask an admin to remove the duplicate row before ordering this item.`
      );
    }
    return data[0].id;
  }

  // Live stock check for outgoing orders. Mirrors the exact formula
  // InventoryPage.js uses for current_bal — beg_bal plus stored + pending
  // incoming, minus stored + pending outgoing — so "available" here always
  // matches what the Inventory page will show. BO is tracked only and is
  // deliberately NOT part of this formula.
  // NOTE: this is an advisory warning (read-then-insert), not enforcement —
  // two users ordering at the same moment can both pass it. The user can also
  // choose to proceed past the warning by design.
  async function getAvailableStock(inventoryId, excludeTxId = null) {
    const { data: invRow, error: invErr } = await supabase
      .from(invTableName)
      .select(["beg_bal", "incoming_bal", outCol, ...(tabCfg.hasReturn ? ["return_bal"] : [])].join(", "))
      .eq("id", inventoryId)
      .maybeSingle();
    if (invErr) throw new Error(`Stock check failed: ${invErr.message}`);
    if (!invRow) throw new Error("Stock check failed: inventory row not found.");

    const { data: pendingRows, error: pendErr } = await supabase
      .from(txTableName)
      .select(["id", "incoming_bal", outCol, ...(tabCfg.hasReturn ? ["return_bal"] : [])].join(", "))
      .eq("inventory_id", inventoryId)
      .is("finalized_at", null)
      .is("removed_at", null);
    if (pendErr) throw new Error(`Stock check failed: ${pendErr.message}`);

    const pending = (pendingRows ?? [])
      .filter((r) => r.id !== excludeTxId)
      .reduce(
        (acc, r) => {
          // Returns add stock back, like incoming.
          acc.incoming += Number(r.incoming_bal ?? 0) + Number(r.return_bal ?? 0);
          acc.outgoing += Number(r[outCol] ?? 0);
          return acc;
        },
        { incoming: 0, outgoing: 0 }
      );

    const beg      = Number(invRow.beg_bal ?? 0);
    const incoming = Number(invRow.incoming_bal ?? 0) + Number(invRow.return_bal ?? 0) + pending.incoming;
    const outgoing = Number(invRow[outCol] ?? 0) + pending.outgoing;
    return beg + incoming - outgoing;
  }

  async function confirmOutgoingWithinStock(inventoryId, qty, productName, excludeTxId = null) {
    const available = await getAvailableStock(inventoryId, excludeTxId);
    if (qty <= available) return true;
    const shortfall = qty - available;
    return window.confirm(
      `⚠️ "${productName}" only has ${available} available, but this order requests ${qty} ` +
      `(${shortfall} short).\n\nThis will push the balance negative once finalized. Proceed anyway?`
    );
  }

  // ── ADD ───────────────────────────────────────────────────────────────────

  async function handleAdd() {
    if (isFinalized) { setError("⚠️ Today is already finalized. Undo finalize to add orders."); return; }
    setError(null);

    // Total in pieces: (bags × pcs per bag) + loose pieces.
    // Inventory is always stored in pieces.
    const qty = totalQty;

    if (!formData.warehouse) { setError("Select a warehouse."); return; }
    if (isFinished) {
      if (showJanitor && !formData.janitor_employee) { setError("Select an employee."); return; }
      if (showAgent && !formData.agent_employee)     { setError("Select an agent."); return; }
      if (showMonitoring && !formData.monitoring_employee) { setError("Select a monitoring employee."); return; }
    } else {
      if (!formData.monitoring_employee)                    { setError("Select a monitoring employee."); return; }
      if (!isIncoming && !formData.representative_employee) { setError("Select a representative employee."); return; }
    }
    if (showSupplier && !formData.supplier_name) { setError("Select a supplier."); return; }
    if (showReceipt && !formData.receipt_number.trim()) { setError("Enter the receipt number."); return; }
    if (!formData.product_name)                  { setError("Select a product."); return; }
    if (
      !Number.isInteger(bagsEntered) || bagsEntered < 0 ||
      !Number.isInteger(piecesEntered) || piecesEntered < 0
    ) { setError("Bags and pieces must be whole numbers."); return; }
    if (!qty || qty <= 0)                        { setError("Enter a valid quantity."); return; }

    setSaving(true);
    try {
      const inventory_id = await resolveInventoryId(formData.product_name, formData.warehouse);

      // The stock check needs the server, so it only runs when online.
      if (isOutgoing && isOnline()) {
        const ok = await confirmOutgoingWithinStock(inventory_id, qty, formData.product_name);
        if (!ok) { setSaving(false); return; }
      }

      const payload = {
        inventory_id,
        // Finished Products: employee (janitor_employee column) on Incoming,
        // agent on Load/Return/BO
        // (+ monitoring on every tab, pahinante on Load, area on all tabs).
        // Everything else: the usual monitoring / representative / staff trio.
        ...(isFinished
          ? {
              monitoring_employee:     showMonitoring ? formData.monitoring_employee : null,
              representative_employee: null,
              staff_employee:          null,
              agent_employee:          showAgent ? formData.agent_employee : null,
              janitor_employee:        showJanitor ? formData.janitor_employee : null,
              pahinante_employee:      showPahinante ? (formData.pahinante_employee || null) : null,
              area:                    showArea ? (formData.area.trim() || null) : null,
              // Audit trail for bag entry (inventory itself is stored in pieces).
              // Loose pieces = quantity − bag_qty × pcs_per_bag.
              bag_qty:                 usingBags ? bagsEntered : null,
              pcs_per_bag:             usingBags ? pcsPerBag : null,
            }
          : {
              monitoring_employee:     formData.monitoring_employee,
              representative_employee: isIncoming ? null : formData.representative_employee,
              staff_employee:          isIncoming ? null : (formData.staff_employee || null),
            }),
        product_name:             formData.product_name,
        warehouse:                formData.warehouse,
        incoming_bal:             isIncoming ? qty : 0,
        [outCol]:                 isOutgoing ? qty : 0,
        ...(tabCfg.hasReturn ? { return_bal: isReturn ? qty : 0, bo_bal: isBO ? qty : 0 } : {}),
        transaction_source:       "ordered",
        transaction_type:         "stock_movement",
        created_by:               userId,
        ...(tabCfg.hasSupplier ? { supplier_name: isIncoming ? formData.supplier_name : null } : {}),
        ...(!isFinished ? { receipt_number: isIncoming ? formData.receipt_number.trim() : null } : {}),
      };

      if (isOnline()) {
        const { error: insertError } = await supabase.from(txTableName).insert([payload]);
        if (insertError) throw insertError;
        resetForm();
        await fetchRows();
        showSuccess("Order added.");
      } else {
        // Offline: queue it in the outbox. It syncs in order when we reconnect.
        // The queued order gets a client-generated id so it has a stable
        // identity for rendering, dedupe after sync, and deletion.
        await enqueueOp({
          tab: productType,
          txLogs: [{ ...payload, id: newId(), created_at: new Date().toISOString() }],
        });
        resetForm();
        await fetchRows();
        showSuccess("Saved offline — will sync when you're back online.");
      }
    } catch (e) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  }

  // ── EDIT ──────────────────────────────────────────────────────────────────
  // Edited quantities are always in pieces (bags + pieces entry only applies when adding).
  // If the quantity of a Finished Products order is changed, its bag breakdown
  // (bag_qty / pcs_per_bag) is cleared so it can't go out of sync with the total.

  async function handleEditSave(id) {
    if (isFinalized) { setError("⚠️ Today is already finalized. Undo finalize to edit orders."); return; }
    if (!isOnline())  { setError("You're offline — reconnect to save changes."); return; }
    setError(null);
    if (showReceipt && !String(editData.receipt_number ?? "").trim()) {
      setError("Enter the receipt number."); return;
    }
    setSaving(true);
    try {
      const newInventoryId = await resolveInventoryId(editData.product_name, editData.warehouse);
      const newOutgoingQty = Number(editData[outCol] ?? 0);

      if (newOutgoingQty > 0) {
        // Exclude this row's own current pending amount from the
        // availability calc — otherwise it would double-count itself.
        const ok = await confirmOutgoingWithinStock(newInventoryId, newOutgoingQty, editData.product_name, id);
        if (!ok) { setSaving(false); return; }
      }

      const originalRow = rows.find((r) => r.id === id);
      const qtyChanged  = Number(editData[qtyCol] ?? 0) !== Number(originalRow?.[qtyCol] ?? 0);

      const updatePayload = {
        inventory_id: newInventoryId,
        ...(isFinished
          ? {
              agent_employee:      showAgent ? (editData.agent_employee ?? null) : null,
              janitor_employee:    showJanitor ? (editData.janitor_employee ?? null) : null,
              monitoring_employee: showMonitoring ? (editData.monitoring_employee ?? null) : null,
              pahinante_employee:  showPahinante ? (editData.pahinante_employee ?? null) : null,
              area:                showArea ? (String(editData.area ?? "").trim() || null) : null,
              ...(qtyChanged ? { bag_qty: null, pcs_per_bag: null } : {}),
            }
          : {
              monitoring_employee:     editData.monitoring_employee,
              representative_employee: editData.representative_employee ?? null,
              staff_employee:          editData.staff_employee ?? null,
            }),
        product_name:             editData.product_name,
        warehouse:                editData.warehouse,
        incoming_bal:             Number(editData.incoming_bal ?? 0),
        [outCol]:                 newOutgoingQty,
        ...(tabCfg.hasReturn ? {
          return_bal: Number(editData.return_bal ?? 0),
          bo_bal:     Number(editData.bo_bal ?? 0),
        } : {}),
        ...(tabCfg.hasSupplier ? {
          supplier_name: Number(editData.incoming_bal ?? 0) > 0
            ? (editData.supplier_name || null) : null,
        } : {}),
        ...(!isFinished ? {
          receipt_number: Number(editData.incoming_bal ?? 0) > 0
            ? (String(editData.receipt_number ?? "").trim() || null) : null,
        } : {}),
      };
      const { error: updateError } = await supabase.from(txTableName).update(updatePayload).eq("id", id);
      if (updateError) throw updateError;
      setEditingId(null);
      await fetchRows();
      showSuccess("Order updated.");
    } catch (e) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  }

  // ── DELETE (soft) ─────────────────────────────────────────────────────────

  async function confirmDelete() {
    const id = deleteTarget;
    const target = rows.find((r) => r.id === id);

    // Orders still waiting in the outbox were never sent to the server,
    // so deleting one just removes it from the local queue.
    if (target?._queued) {
      setDeleteTarget(null);
      setError(null);
      try {
        await removeQueuedOrder(target);
        await fetchRows();
        showSuccess("Queued order removed.");
      } catch (e) { setError(e.message); }
      return;
    }

    if (isFinalized) { setError("⚠️ Today is already finalized. Undo finalize to delete orders."); setDeleteTarget(null); return; }
    if (!isOnline())  { setError("You're offline — reconnect to delete this order."); setDeleteTarget(null); return; }
    setDeleteTarget(null);
    setError(null);
    try {
      const { error: deleteError } = await supabase
        .from(txTableName)
        .update({ removed_at: new Date().toISOString(), removed_reason: "deleted" })
        .eq("id", id);
      if (deleteError) throw deleteError;
      await fetchRows();
      showSuccess("Order deleted.");
    } catch (e) {
      setError(e.message);
    }
  }

  function handleEditStart(row) {
    if (isFinalized) { setError("⚠️ Today is already finalized. Undo finalize to edit orders."); return; }
    if (!isOnline())  { setError("You're offline — reconnect to edit this order."); return; }
    setEditingId(row.id);
    setEditData({ ...row, warehouse: row.warehouse || "" });
  }

  function handleEditChange(field, value) { setEditData((prev) => ({ ...prev, [field]: value })); }

  const filteredRows = rows
    .filter((r) => (r[qtyCol] ?? 0) > 0)
    .filter((r) => r.product_name?.toLowerCase().includes(search.trim().toLowerCase()))
    .filter((r) => tableWarehouseFilter.length === 0 || tableWarehouseFilter.includes(r.warehouse));

  // ── Render ────────────────────────────────────────────────────────────────

  return (
    <div className="px-6 py-5 bg-gray-50 min-h-screen">

      {deleteTarget && (
        <ConfirmModal
          message="Delete this order? The change will be recorded in Transaction Logs."
          onConfirm={confirmDelete}
          onCancel={() => setDeleteTarget(null)}
        />
      )}

      <div className="mb-5">
        <h1 className="text-xl font-semibold text-black">Order Table</h1>
        <p className="text-sm text-black mt-0.5">Pending orders — applied to inventory permanently on Finalize Day.</p>
      </div>

      {offline && (
        <div className="mb-4 rounded-md border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-700">
          <span className="font-semibold">You're offline.</span> Orders you add are saved on this device and sent automatically when you reconnect.
        </div>
      )}

      {isFinalized && (
        <div className="mb-4 rounded-md border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800 shadow-sm">
          <div className="flex items-start gap-3">
            <span className="text-lg">🔒</span>
            <div>
              <p className="font-semibold">Today is finalized — Order Table is locked</p>
              <p className="text-xs mt-1 text-red-700">
                Go to the Inventory page and use <strong>↩ Finalize</strong> to re-open today's orders, or wait until tomorrow.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Controls */}
      <div className="flex flex-wrap items-center gap-2 mb-5 p-3 bg-white border border-gray-200 rounded-lg shadow-sm">
        {!lockedType && (
          <>
            <div className="flex rounded-md border border-gray-200 overflow-hidden shrink-0">
              <button onClick={() => changeProductType(PRODUCT_TYPE.RAW)}
                className={`px-4 py-1.5 text-sm font-medium transition-colors ${productType === PRODUCT_TYPE.RAW ? "bg-gray-900 text-white" : "bg-white text-black hover:bg-gray-50"}`}>
                Raw Materials
              </button>
              <button onClick={() => changeProductType(PRODUCT_TYPE.FINISHED)}
                className={`px-4 py-1.5 text-sm font-medium border-l border-gray-200 transition-colors ${productType === PRODUCT_TYPE.FINISHED ? "bg-gray-900 text-white" : "bg-white text-black hover:bg-gray-50"}`}>
                Finished Products
              </button>
              <button onClick={() => changeProductType(PRODUCT_TYPE.PACKAGING)}
                className={`px-4 py-1.5 text-sm font-medium border-l border-gray-200 transition-colors ${productType === PRODUCT_TYPE.PACKAGING ? "bg-gray-900 text-white" : "bg-white text-black hover:bg-gray-50"}`}>
                Packaging
              </button>
            </div>
            <div className="w-px h-6 bg-gray-200 mx-0.5" />
          </>
        )}
        <div className="flex rounded-md border border-gray-200 overflow-hidden shrink-0">
          <button onClick={() => setStockType(STOCK_TYPE.INCOMING)}
            className={`px-4 py-1.5 text-sm font-medium transition-colors ${isIncoming ? "bg-blue-600 text-white" : "bg-white text-black hover:bg-gray-50"}`}>
            ↓ Incoming
          </button>
          <button onClick={() => setStockType(STOCK_TYPE.OUTGOING)}
            className={`px-4 py-1.5 text-sm font-medium border-l border-gray-200 transition-colors ${stockType === STOCK_TYPE.OUTGOING ? "bg-blue-600 text-white" : "bg-white text-black hover:bg-gray-50"}`}>
            {isFinished ? "↑ Load" : "↑ Outgoing"}
          </button>
          {isFinished && (
            <button onClick={() => setStockType(STOCK_TYPE.RETURN)}
              className={`px-4 py-1.5 text-sm font-medium border-l border-gray-200 transition-colors ${isReturn ? "bg-blue-600 text-white" : "bg-white text-black hover:bg-gray-50"}`}>
              ↩ Return
            </button>
          )}
          {isFinished && (
            <button onClick={() => setStockType(STOCK_TYPE.BO)}
              className={`px-4 py-1.5 text-sm font-medium border-l border-gray-200 transition-colors ${isBO ? "bg-blue-600 text-white" : "bg-white text-black hover:bg-gray-50"}`}>
              ⚠ BO
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="mb-4 rounded-md border border-red-200 bg-red-50 px-4 py-2.5 text-sm text-red-700">{error}</div>
      )}
      {successMsg && (
        <div className="mb-4 rounded-md border border-green-200 bg-green-50 px-4 py-2.5 text-sm text-green-700">{successMsg}</div>
      )}

      {/* Add form */}
      <div className={`bg-white border border-gray-200 rounded-lg shadow-sm p-4 mb-5 transition-opacity ${isFinalized ? "opacity-60" : ""}`}>
        <h2 className="text-sm font-semibold text-black mb-4">
          Add {stockLabel} Order
          <span className="ml-2 text-black font-normal">— {tabCfg.label}</span>
        </h2>

        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-6">
          <SearchableSelect
            label="Warehouse"
            value={formData.warehouse}
            options={warehouseOptions}
            disabled={isFinalized || warehouseOptions.length === 0}
            placeholder={warehouseOptions.length === 0 ? "No warehouses set" : "All warehouses"}
            onChange={handleWarehouseChange}
          />
          {isFinished ? (
            <>
              {showJanitor && (
                <SearchableSelect label="Employee" value={formData.janitor_employee}
                  options={employeeOptions} disabled={isFinalized}
                  onChange={(v) => setFormData((p) => ({ ...p, janitor_employee: v }))} />
              )}
              {showAgent && (
                <SearchableSelect label="Agent" value={formData.agent_employee}
                  options={agentOptions} disabled={isFinalized}
                  onChange={handleAgentChange} />
              )}
              {showMonitoring && (
                <SearchableSelect label="Monitoring" value={formData.monitoring_employee}
                  options={monitoringOptions} disabled={isFinalized}
                  onChange={(v) => setFormData((p) => ({ ...p, monitoring_employee: v }))} />
              )}
              {showPahinante && (
                <SearchableSelect label="Pahinante" value={formData.pahinante_employee}
                  options={pahinanteOptions} disabled={isFinalized}
                  onChange={(v) => setFormData((p) => ({ ...p, pahinante_employee: v }))} />
              )}
              {showArea && (
                <SearchableSelect
                  label={showAgent && formData.agent_employee ? `Area (${formData.agent_employee})` : "Area"}
                  value={formData.area}
                  options={areaOptions}
                  disabled={isFinalized || areaOptions.length === 0}
                  placeholder={areaOptions.length === 0 ? "No areas set" : "Select area"}
                  onChange={(v) => setFormData((p) => ({ ...p, area: v }))} />
              )}
            </>
          ) : (
            <>
              <SearchableSelect label="Monitoring" value={formData.monitoring_employee}
                options={monitoringOptions} disabled={isFinalized}
                onChange={(v) => setFormData((p) => ({ ...p, monitoring_employee: v }))} />
              {showRepStaff && (
                <SearchableSelect label="Representative" value={formData.representative_employee}
                  options={representativeOptions} disabled={isFinalized}
                  onChange={(v) => setFormData((p) => ({ ...p, representative_employee: v }))} />
              )}
              {showRepStaff && (
                <SearchableSelect label="Staff" value={formData.staff_employee}
                  options={staffOptions} disabled={isFinalized}
                  onChange={(v) => setFormData((p) => ({ ...p, staff_employee: v }))} />
              )}
            </>
          )}
          {showSupplier && (
            <SearchableSelect label="Supplier" value={formData.supplier_name}
              options={supplierOptions} disabled={isFinalized}
              onChange={(v) => setFormData((p) => ({ ...p, supplier_name: v }))} />
          )}
          {showReceipt && (
            <div className="flex flex-col gap-1">
              <label className="text-xs font-medium uppercase tracking-wide text-black">Receipt No.</label>
              <input type="text" placeholder="e.g. OR-12345" disabled={isFinalized}
                className="placeholder:text-black rounded-md border border-gray-200 bg-white px-3 py-1.5 text-sm text-black focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-gray-100 disabled:text-black disabled:cursor-not-allowed"
                value={formData.receipt_number}
                onChange={(e) => setFormData((p) => ({ ...p, receipt_number: e.target.value }))} />
            </div>
          )}
          <SearchableSelect
            label={formData.warehouse ? `Product (${formData.warehouse})` : "Product"}
            value={formData.product_name}
            options={productOptions}
            disabled={isFinalized}
            onChange={(v) => setFormData((p) => ({ ...p, product_name: v, bags: "" }))}
          />

          {/* Quantity — separate Bags + Pieces inputs when the product has a conversion value */}
          <div className={`flex flex-col gap-1 ${canUseBags ? "col-span-2" : ""}`}>
            <label className="text-xs font-medium uppercase tracking-wide text-black">
              {qtyLabel}{canUseBags ? " (bags + pieces)" : ""}
            </label>
            {canUseBags ? (
              <div className="grid grid-cols-2 gap-2">
                <div className="flex flex-col gap-0.5">
                  <input type="number" min="0" step="1" placeholder="0" disabled={isFinalized}
                    className="placeholder:text-black rounded-md border border-gray-200 bg-white px-3 py-1.5 text-sm text-black focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-gray-100 disabled:text-black disabled:cursor-not-allowed"
                    value={formData.bags}
                    onChange={(e) => setFormData((p) => ({ ...p, bags: e.target.value }))} />
                  <span className="text-xs text-black">Bags ({pcsPerBag} pcs each)</span>
                </div>
                <div className="flex flex-col gap-0.5">
                  <input type="number" min="0" step="1" placeholder="0" disabled={isFinalized}
                    className="placeholder:text-black rounded-md border border-gray-200 bg-white px-3 py-1.5 text-sm text-black focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-gray-100 disabled:text-black disabled:cursor-not-allowed"
                    value={formData.qty}
                    onChange={(e) => setFormData((p) => ({ ...p, qty: e.target.value }))} />
                  <span className="text-xs text-black">Pieces (butal)</span>
                </div>
              </div>
            ) : (
              <input type="number" min="0" step="1" placeholder="0" disabled={isFinalized}
                className="placeholder:text-black rounded-md border border-gray-200 bg-white px-3 py-1.5 text-sm text-black focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-gray-100 disabled:text-black disabled:cursor-not-allowed"
                value={formData.qty}
                onChange={(e) => setFormData((p) => ({ ...p, qty: e.target.value }))} />
            )}
            {canUseBags && totalQty > 0 && (
              <span className="text-xs text-black">
                {bagsEntered} {bagsEntered === 1 ? "bag" : "bags"} × {pcsPerBag} = {bagPieces.toLocaleString()} pcs
                {piecesEntered > 0 ? ` + ${piecesEntered.toLocaleString()} pcs` : ""}
                {" "}= <span className="font-semibold">{totalQty.toLocaleString()} pcs total</span>
              </span>
            )}
          </div>
        </div>

        <div className="mt-4 flex justify-end">
          <button onClick={handleAdd} disabled={saving || isFinalized}
            title={isFinalized ? "Order Table is locked — undo finalize to add orders" : ""}
            className="px-5 py-1.5 bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium rounded-md transition-colors disabled:opacity-60 disabled:cursor-not-allowed">
            {saving ? "Saving…" : "Add Order"}
          </button>
        </div>
      </div>

      {/* Table */}
      <div className="bg-white border border-gray-200 rounded-lg shadow-sm overflow-hidden">
        <div className="flex flex-wrap items-center gap-3 p-3 border-b border-gray-200 bg-gray-50">
          <input type="text" value={search} onChange={(e) => setSearch(e.target.value)}
            placeholder="Search products…"
            className="placeholder:text-black w-full max-w-xs border border-gray-200 rounded-md px-3 py-1.5 text-sm text-black focus:outline-none focus:ring-2 focus:ring-blue-500" />
          {search && (
            <button onClick={() => setSearch("")} className="text-sm text-black hover:text-black transition-colors">Clear</button>
          )}

          <WarehouseMultiSelect
            options={warehouseOptions}
            selected={tableWarehouseFilter}
            onChange={setTableWarehouseFilter}
          />

          {!loading && (
            <span className="ml-auto text-xs text-black shrink-0">
              {filteredRows.length} {filteredRows.length === 1 ? "order" : "orders"}
            </span>
          )}
        </div>

        <div className="overflow-x-auto">
          {loading ? (
            <div className="px-4 py-4 text-sm text-black">Loading…</div>
          ) : filteredRows.length === 0 ? (
            <div className="px-4 py-8 text-sm text-black text-center">
              {search ? `No orders matching "${search}"` : `No ${stockLabel.toLowerCase()} orders found.`}
            </div>
          ) : (
            <table className="w-full text-sm min-w-[1200px]">
              <thead>
                <tr className="bg-gray-50 border-b border-gray-200">
                  <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-black">Warehouse</th>
                  {showJanitor && <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-black">Employee</th>}
                  {showAgent && <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-black">Agent</th>}
                  {showMonitoring && <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-black">Monitoring</th>}
                  {showRepStaff && <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-black">Representative</th>}
                  {showRepStaff && <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-black">Staff</th>}
                  {showPahinante && <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-black">Pahinante</th>}
                  {showArea && <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-black">Area</th>}
                  {showSupplier && <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-black">Supplier</th>}
                  {showReceipt && <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-black">Receipt No.</th>}
                  <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-black">Product</th>
                  <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-black">{qtyLabel}</th>
                  <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-black">Date</th>
                  <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-black">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {filteredRows.map((row, i) => {
                  const isEditing = editingId === row.id;
                  const breakdown = bagBreakdown(row);
                  return (
                    <tr key={row.id ?? `row-${i}`} className="hover:bg-gray-50 transition-colors">
                      <td className="px-4 py-3 text-black">{row.warehouse ?? "—"}</td>
                      {showJanitor && (
                        <td className="px-4 py-3 min-w-[160px]">
                          {isEditing
                            ? <SearchableSelect value={editData.janitor_employee ?? ""} options={employeeOptions} onChange={(v) => handleEditChange("janitor_employee", v)} />
                            : <span className="text-black">{row.janitor_employee ?? "—"}</span>}
                        </td>
                      )}
                      {showAgent && (
                        <td className="px-4 py-3 min-w-[160px]">
                          {isEditing
                            ? <SearchableSelect value={editData.agent_employee ?? ""} options={agentOptions} onChange={handleEditAgentChange} />
                            : <span className="text-black">{row.agent_employee ?? "—"}</span>}
                        </td>
                      )}
                      {showMonitoring && (
                        <td className="px-4 py-3 min-w-[160px]">
                          {isEditing
                            ? <SearchableSelect value={editData.monitoring_employee ?? ""} options={monitoringOptions} onChange={(v) => handleEditChange("monitoring_employee", v)} />
                            : <span className="text-black">{row.monitoring_employee ?? "—"}</span>}
                        </td>
                      )}
                      {showRepStaff && (
                        <td className="px-4 py-3 min-w-[160px]">
                          {isEditing
                            ? <SearchableSelect value={editData.representative_employee ?? ""} options={representativeOptions} onChange={(v) => handleEditChange("representative_employee", v)} />
                            : <span className="text-black">{row.representative_employee}</span>}
                        </td>
                      )}
                      {showRepStaff && (
                        <td className="px-4 py-3 min-w-[160px]">
                          {isEditing
                            ? <SearchableSelect value={editData.staff_employee ?? ""} options={staffOptions} onChange={(v) => handleEditChange("staff_employee", v)} />
                            : <span className="text-black">{row.staff_employee}</span>}
                        </td>
                      )}
                      {showPahinante && (
                        <td className="px-4 py-3 min-w-[160px]">
                          {isEditing
                            ? <SearchableSelect value={editData.pahinante_employee ?? ""} options={pahinanteOptions} onChange={(v) => handleEditChange("pahinante_employee", v)} />
                            : <span className="text-black">{row.pahinante_employee ?? "—"}</span>}
                        </td>
                      )}
                      {showArea && (
                        <td className="px-4 py-3 min-w-[160px]">
                          {isEditing
                            ? <SearchableSelect value={editData.area ?? ""} options={editAreaOptions} placeholder="Select area" onChange={(v) => handleEditChange("area", v)} />
                            : <span className="text-black">{row.area ?? "—"}</span>}
                        </td>
                      )}
                      {showSupplier && (
                        <td className="px-4 py-3 min-w-[160px]">
                          {isEditing
                            ? <SearchableSelect value={editData.supplier_name ?? ""} options={supplierOptions} onChange={(v) => handleEditChange("supplier_name", v)} />
                            : <span className="text-black">{row.supplier_name}</span>}
                        </td>
                      )}
                      {showReceipt && (
                        <td className="px-4 py-3 min-w-[140px]">
                          {isEditing
                            ? <input type="text"
                                className="w-full rounded-md border border-gray-200 px-2 py-1 text-sm text-black focus:outline-none focus:ring-2 focus:ring-blue-500"
                                value={editData.receipt_number ?? ""}
                                onChange={(e) => handleEditChange("receipt_number", e.target.value)} />
                            : <span className="text-black">{row.receipt_number ?? "—"}</span>}
                        </td>
                      )}
                      <td className="px-4 py-3 font-medium text-black min-w-[200px]">
                        {isEditing ? (
                          <div className="flex flex-col gap-1.5">
                            <SearchableSelect
                              placeholder="Filter by warehouse…"
                              value={editData.warehouse ?? ""}
                              options={warehouseOptions}
                              onChange={handleEditWarehouseChange}
                            />
                            <SearchableSelect
                              value={editData.product_name}
                              options={editProductOptions}
                              onChange={(v) => handleEditChange("product_name", v)}
                            />
                          </div>
                        ) : row.product_name}
                      </td>
                      <td className="px-4 py-3">
                        {isEditing ? (
                          <input type="number" min="0"
                            className="w-full rounded-md border border-gray-200 px-2 py-1 text-sm text-black focus:outline-none focus:ring-2 focus:ring-blue-500"
                            value={editData[qtyCol] ?? ""}
                            onChange={(e) => handleEditChange(qtyCol, e.target.value)} />
                        ) : (
                          <span className="text-black">
                            {row[qtyCol]}
                            {breakdown && (
                              <span className="block text-xs text-black">{breakdown}</span>
                            )}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-xs text-black whitespace-nowrap">
                        {new Date(row.created_at).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })}
                        {row._queued && (
                          <div className={`mt-1 ${row._opStatus === "rejected" ? "text-red-600" : "text-amber-600"}`}>
                            {row._opStatus === "rejected" ? `Rejected: ${row._opError}` : "Queued — not synced yet"}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        {row._queued ? (
                          <button onClick={() => setDeleteTarget(row.id)}
                            className="px-3 py-1.5 text-xs font-medium bg-red-50 hover:bg-red-100 text-red-600 border border-red-200 rounded-md transition-colors">
                            Delete
                          </button>
                        ) : isEditing ? (
                          <div className="inline-flex items-center gap-1">
                            <button onClick={() => handleEditSave(row.id)} disabled={saving || offline || isFinalized}
                              className="px-3 py-1.5 text-xs font-medium bg-green-600 hover:bg-green-700 text-white rounded-md transition-colors disabled:opacity-60 disabled:cursor-not-allowed">Save</button>
                            <button onClick={() => setEditingId(null)}
                              className="px-3 py-1.5 text-xs font-medium bg-gray-100 hover:bg-gray-200 text-black rounded-md transition-colors">Cancel</button>
                          </div>
                        ) : (
                          <div className="inline-flex items-center gap-1">
                            <button onClick={() => handleEditStart(row)} disabled={offline || isFinalized}
                              title={isFinalized ? "Order Table is locked" : ""}
                              className="px-3 py-1.5 text-xs font-medium bg-blue-600 hover:bg-blue-700 text-white rounded-md transition-colors disabled:opacity-60 disabled:cursor-not-allowed">Edit</button>
                            <button onClick={() => setDeleteTarget(row.id)} disabled={offline || isFinalized}
                              title={isFinalized ? "Order Table is locked" : ""}
                              className="px-3 py-1.5 text-xs font-medium bg-red-50 hover:bg-red-100 text-red-600 border border-red-200 rounded-md transition-colors disabled:opacity-60 disabled:cursor-not-allowed">Delete</button>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}