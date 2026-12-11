"use client"

import { useEffect, useState, useRef, useCallback, useMemo } from "react";
import { createClient } from "@/lib/supabaseClient";
import {
  saveInventorySnapshot,
  getInventorySnapshot,
  resetDailyIfNeeded,
  pushItemChange,
  peekItemChange,
  popItemChange,
  hasItemChangeHistory,
  clearItemChangeHistory,
  writeInventory,
  sanitizeInventoryRow,
  warmPermissionCache,
  evictStaleQueueEntries,
  attachTxIdToItemChange,
} from "@/lib/sync";
import InventoryHeader from "./components/InventoryHeader";
import InventoryTable from "./components/InventoryTable";
import ManipulatePanel from "./components/ManipulationPanel";
import InventoryCalendar from "./components/InventoryCalendar";

import DashboardCards from "@/components/DashboardCards";

// ─── Tab config ───────────────────────────────────────────────────────────
// Single source of truth for which table each tab reads/writes.
//
// outCol:    the column holding outgoing stock. Finished Products renamed it
//            to "load_bal"; Raw + Packaging still use "outgoing_bal".
// hasReturn: Finished Products also have "return_bal". It is TRACKED ONLY —
//            it never enters current_bal.
//            current_bal = (beg_bal + incoming_bal) - outgoing/load
// BO (bad order): Finished Products also have "bo_bal". TRACKED ONLY —
//            it never enters current_bal either (see hasBO below).
// ledgerType: inventory_ledger.inventory_type for audit rows (Packaging isn't
//            allowed by that table's check constraint, so it is skipped).
//
// NOTE: "finished" stays in TAB_CONFIG but is no longer shown on this page's
// own tab bar — the Finished Products Inventory lives in Deliveries, which
// renders this page with lockedTab="finished".
const TAB_CONFIG = {
  raw: {
    tx: "raw_materials_transaction_log",
    inv: "raw_materials_inventory",
    hist: "raw_materials_inventory_history",
    wh: "raw_materials_warehouses",
    static: "raw_materials_static",
    fk: "raw_material_id",
    outCol: "outgoing_bal",
    hasReturn: false,
    label: "Raw",
    ledgerType: "RAW_MATERIAL",
  },
  finished: {
    tx: "finished_products_transaction_log",
    inv: "finished_products_inventory",
    hist: "finished_products_inventory_history",
    wh: "finished_products_warehouses",
    static: "finished_products_static",
    fk: "finished_product_id",
    outCol: "load_bal",
    hasReturn: true,
    label: "Finished",
    ledgerType: "FINISHED_PRODUCT",
  },
  packaging: {
    tx: "packaging_transaction_log",
    inv: "packaging_inventory",
    hist: "packaging_inventory_history",
    wh: "packaging_warehouses",
    static: "packaging_static",
    fk: "packaging_id",
    outCol: "outgoing_bal",
    hasReturn: false,
    label: "Packaging",
    ledgerType: null,
  },
};
const TAB_ORDER = ["raw", "packaging"];

const DEFAULT_LOW_STOCK_VALUE = 10;

function cfg(tab) { return TAB_CONFIG[tab] ?? TAB_CONFIG.finished; }
function txTable(tab) { return cfg(tab).tx; }
function invTable(tab) { return cfg(tab).inv; }
function histTable(tab) { return cfg(tab).hist; }
function warehouseTable(tab) { return cfg(tab).wh; }
function staticTable(tab) { return cfg(tab).static; }
function fkField(tab) { return cfg(tab).fk; }
function outCol(tab) { return cfg(tab).outCol; }
function hasReturn(tab) { return cfg(tab).hasReturn; }
// BO (bad order) is tracked on Finished Products only. It never counts toward current_bal.
function hasBO(tab) { return tab === "finished"; }

// Finished Products: nobody does a physical count on this tab every day, so an
// item that has NO count correction today uses its current balance (ending)
// as its actual count. That is what becomes tomorrow's beginning balance.
// An item that WAS counted today keeps the counted value, as before.
// To apply the same rule to Raw / Packaging, change this to `return true`.
function rollsCurrentWhenUncounted(tab) { return tab === "finished"; }

function txSelect(tab, lead = "inventory_id") {
  return [
    lead, "incoming_bal", outCol(tab),
    ...(hasReturn(tab) ? ["return_bal"] : []),
    ...(hasBO(tab) ? ["bo_bal"] : []),
  ].join(", ");
}

function sumPending(tab, txRows) {
  const oc = outCol(tab);
  const totals = {};
  (txRows || []).forEach((r) => {
    const id = r.inventory_id;
    if (!totals[id]) totals[id] = { incoming: 0, outgoing: 0, returned: 0, bo: 0 };
    totals[id].incoming += Number(r.incoming_bal ?? 0);
    totals[id].outgoing += Number(r[oc] ?? 0);
    totals[id].returned += Number(r.return_bal ?? 0);
    totals[id].bo += Number(r.bo_bal ?? 0);
  });
  return totals;
}

const NO_PENDING = { incoming: 0, outgoing: 0, returned: 0, bo: 0 };

// `counted`: whether this item had a count correction today. Only matters for
// tabs where rollsCurrentWhenUncounted() is true. History rows always pass true
// (they already hold their stored actual).
function buildItem(t, row, liveId, tx, discontinuedIds, lowStockById, counted = true) {
  const oc = outCol(t);
  const withReturn = hasReturn(t);

  const beg_bal = Number(row.beg_bal ?? 0);
  const storedActual = Number(row.actual_bal ?? 0);
  const incoming_bal = Number(row.incoming_bal ?? 0) + tx.incoming;
  const outgoing = Number(row[oc] ?? 0) + tx.outgoing;
  // Return and BO are tracked only — NOT part of current_bal below.
  const returned = withReturn ? Number(row.return_bal ?? 0) + tx.returned : 0;
  const bo_bal = hasBO(t) ? Number(row.bo_bal ?? 0) + tx.bo : 0;
  // current = (beg + incoming) - outgoing/load
  const current_bal = beg_bal + incoming_bal - outgoing;
  const actual_bal =
    rollsCurrentWhenUncounted(t) && !counted ? current_bal : storedActual;
  // Loss (S/O) is recomputed live from the displayed current_bal.
  // SIGNED convention (matches Records page + Transaction Logs):
  //   loss < 0  -> deficit / shortage  (actual < current)
  //   loss > 0  -> surplus             (actual > current)
  //   loss = 0  -> no discrepancy
  const loss = actual_bal - current_bal;

  const productId = row[fkField(t)];
  const staticId = productId ?? liveId;

  return {
    id: liveId,
    name: row.name,
    warehouse: row.warehouse ?? null,
    beg_bal,
    incoming_bal,
    [oc]: outgoing,
    ...(withReturn ? { return_bal: returned } : {}),
    current_bal,
    actual_bal,
    loss,
    low_stock_value: lowStockById.get(staticId) ?? DEFAULT_LOW_STOCK_VALUE,
    _pendingIncoming: tx.incoming,
    _pendingOutgoing: tx.outgoing,
    _pendingReturn: tx.returned,
    _pendingBO: tx.bo,
    _counted: counted,
    ...(hasBO(t) ? { bo_bal } : {}),
    _discontinued: discontinuedIds.has(staticId),
    raw_material_id: row.raw_material_id ?? null,
    finished_product_id: row.finished_product_id ?? null,
    packaging_id: row.packaging_id ?? null,
  };
}

function sortItems(list) {
  return list.sort((a, b) =>
    (a.name ?? "").localeCompare(b.name ?? "", undefined, { sensitivity: "base" }) ||
    (a.warehouse ?? "").localeCompare(b.warehouse ?? "", undefined, { sensitivity: "base" })
  );
}

// Pinned to the business timezone so this page and the Order Table always
// agree on which day is "today" (must match business_today() in the database).
const bizDayFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Manila", year: "numeric", month: "2-digit", day: "2-digit",
});
function todayLocal() { return bizDayFmt.format(new Date()); }
function bizDayOf(iso) { return bizDayFmt.format(new Date(iso)); }
function isOnline() { return typeof navigator === "undefined" ? true : navigator.onLine; }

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

  const label =
    selected.length === 0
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
            : "bg-white text-black border-gray-300 hover:bg-gray-50"
        } disabled:opacity-50 disabled:cursor-not-allowed`}
      >
        {label}
        <span className="text-black text-xs">{open ? "▲" : "▼"}</span>
      </button>

      {open && options.length > 0 && (
        <div className="absolute z-50 mt-1 w-56 bg-white border border-gray-200 rounded-lg shadow-lg p-2">
          <div className="flex items-center justify-between px-1 pb-2 mb-1 border-b border-gray-100">
            <span className="text-xs font-semibold uppercase tracking-wide text-black">Warehouses</span>
            {selected.length > 0 && (
              <button onClick={() => onChange([])} className="text-xs text-blue-600 hover:underline">
                Clear
              </button>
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

// `lockedTab` pins the page to one tab and hides the tab switcher (the
// Deliveries page renders <InventoryPage lockedTab="finished" />).
export default function InventoryPage({ lockedTab = null }) {
  const supabase = createClient();

  const initialTab = lockedTab ?? "raw";
  const visibleTabs = lockedTab ? [lockedTab] : TAB_ORDER;

  const [tab, setTab] = useState(initialTab);
  const [date, setDate] = useState("");

  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(false);
  const [finalizing, setFinalizing] = useState(false);
  const [alreadyFinalized, setAlreadyFinalized] = useState(false);
  const [undoing, setUndoing] = useState(null);
  const [canUndoItem, setCanUndoItem] = useState(false);
  const [canUndoSession, setCanUndoSession] = useState(false);
  const [canUndoCloseDay, setCanUndoCloseDay] = useState(false);
  const [activeItem, setActiveItem] = useState(null);
  const [booted, setBooted] = useState(false);
  const [usingOffline, setUsingOffline] = useState(false);
  const [manipulationError, setManipulationError] = useState(null);
  const [warehouseFilter, setWarehouseFilter] = useState([]);
  const [availableWarehouses, setAvailableWarehouses] = useState([]);
  const [search, setSearch] = useState("");

  const tabRef = useRef(initialTab);
  const dateRef = useRef("");
  tabRef.current = tab;
  dateRef.current = date;

  function dateNow() { return dateRef.current; }

  // ─── Count corrections made today ────────────────────────────────────────
  // Returns the set of inventory ids that had a (non-removed) count correction
  // since the start of today's business day. Manual count corrections are
  // written to the tx log already finalized, so they never show up in the
  // "pending" queries — this lookup is how we know an item was physically
  // counted. `strict` makes failures throw (used by Finalize so it never rolls
  // forward on a guess).
  async function loadCountedToday(t, { strict = false } = {}) {
    if (!rollsCurrentWhenUncounted(t)) return new Set();
    const { data, error } = await supabase
      .from(txTable(t))
      .select("inventory_id")
      .eq("transaction_type", "count_correction")
      .is("removed_at", null)
      .gte("created_at", `${todayLocal()}T00:00:00+08:00`);
    if (error) {
      if (strict) throw error;
      console.error("[loadCountedToday] error:", error.message);
      return new Set();
    }
    return new Set((data || []).map((r) => r.inventory_id));
  }

  // ─── Load warehouses ──────────────────────────────────────────────────────

  async function loadAvailableWarehouses(whichTab) {
    if (!isOnline()) return;
    const table = warehouseTable(whichTab);

    try {
      const { data, error } = await supabase
        .from(table)
        .select("warehouse")
        .order("warehouse", { ascending: true });

      if (error) throw error;

      const uniqueWarehouses = Array.from(
        new Set((data || []).map((row) => row.warehouse).filter(Boolean))
      ).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));

      setAvailableWarehouses(uniqueWarehouses);
    } catch (e) {
      console.error("[loadAvailableWarehouses] error:", e);
      setAvailableWarehouses([]);
    }
  }

  // ─── checkFinalizedFor ────────────────────────────────────────────────────

  async function checkFinalizedFor(whichTab) {
    if (!isOnline()) return;
    const { data, error } = await supabase
      .from(histTable(whichTab))
      .select("id")
      .eq("inventory_date", todayLocal())
      .limit(1);
    if (error) { console.error("checkFinalizedFor:", error.message); return; }
    setAlreadyFinalized(!!(data && data.length > 0));
  }

  // ─── checkUndoAvailability ────────────────────────────────────────────────

  async function checkUndoAvailability(whichTab) {
    const t = whichTab ?? tabRef.current;
    const hasLocal = await hasItemChangeHistory(t);
    if (!isOnline()) { setCanUndoItem(hasLocal); return; }
    const [a, b, c] = await Promise.all([
      supabase.from("undo_log").select("id").eq("tab", t).eq("undo_type", "item_change").order("created_at", { ascending: false }).limit(1),
      supabase.from("undo_log").select("id").eq("tab", t).eq("undo_type", "session").order("created_at", { ascending: false }).limit(1),
      supabase.from("undo_log").select("id").eq("tab", t).eq("undo_type", "close_day").order("created_at", { ascending: false }).limit(1),
    ]);
    setCanUndoItem(hasLocal || (a.data || []).length > 0);
    setCanUndoSession((b.data || []).length > 0);
    setCanUndoCloseDay((c.data || []).length > 0);
  }

  // ─── loadData ─────────────────────────────────────────────────────────────

  async function loadData(whichTab, whichDate) {
    const t = whichTab ?? tabRef.current;
    const chosenDate = whichDate ?? dateRef.current;
    const isHistory = chosenDate !== "";
    const snapKey = t;

    if (!isOnline()) {
      if (isHistory) { setItems([]); setUsingOffline(true); return; }
      setItems(await getInventorySnapshot(snapKey));
      setUsingOffline(true);
      return;
    }

    setLoading(true);
    try {
      const { data: staticData } = await supabase
        .from(staticTable(t))
        .select("id, discontinued, low_stock_value");
      const discontinuedIds = new Set(
        (staticData || []).filter((r) => r.discontinued).map((r) => r.id)
      );
      const lowStockById = new Map(
        (staticData || []).map((r) => [r.id, Number(r.low_stock_value ?? DEFAULT_LOW_STOCK_VALUE)])
      );

      let query = supabase.from(isHistory ? histTable(t) : invTable(t)).select("*");
      if (isHistory) query = query.eq("inventory_date", chosenDate);
      const { data: invRows } = await query;

      let txTotals = {};
      let countedIds = new Set();
      if (!isHistory) {
        const { data: txRows } = await supabase
          .from(txTable(t))
          .select(txSelect(t))
          .is("finalized_at", null)
          .is("removed_at", null);
        txTotals = sumPending(t, txRows);
        countedIds = await loadCountedToday(t);
      }

      const merged = (invRows || []).map((row) => {
        const liveId = isHistory ? row.inventory_id : row.id;
        const tx = txTotals[liveId] ?? NO_PENDING;
        const counted = isHistory ? true : countedIds.has(liveId);
        return buildItem(t, row, liveId, tx, discontinuedIds, lowStockById, counted);
      });

      sortItems(merged);

      setItems(merged);
      setUsingOffline(false);
      if (!isHistory) await saveInventorySnapshot(snapKey, merged);
    } catch (e) {
      console.error("[InventoryPage] loadData fallback:", e);
      if (!isHistory) { setItems(await getInventorySnapshot(snapKey)); setUsingOffline(true); }
    } finally { setLoading(false); }
  }

  // ─── snapshots ────────────────────────────────────────────────────────────

  async function saveSnapshot(undoType, whichTab) {
    const t = whichTab ?? tabRef.current;
    const since = new Date().toISOString();

    if (undoType === "item_change") {
      let before;
      if (isOnline()) {
        const { data } = await supabase.from(invTable(t)).select("*");
        before = data || [];
      } else {
        before = await getInventorySnapshot(t);
      }
      await pushItemChange(t, before, since);
      if (isOnline()) {
        await supabase.from("undo_log").insert({
          undo_type: undoType,
          tab: t,
          snapshot: { inventory: before, since },
        });
      }
      return since;
    }

    if (!isOnline()) return since;
    const { data } = await supabase.from(invTable(t)).select("*");
    await supabase.from("undo_log").insert({
      undo_type: undoType,
      tab: t,
      snapshot: { inventory: data || [], since },
    });
    return since;
  }

  async function saveCloseDaySnapshot(t, finalizedTxIds, historyDate) {
    const { data } = await supabase.from(invTable(t)).select("*");
    await supabase.from("undo_log").insert({
      undo_type: "close_day",
      tab: t,
      snapshot: { inventory: data || [], finalizedTxIds, historyDate },
    });
  }

  // ── deletePendingTxSince ─────────────────────────────────────────────────
  // Time-range based undo path. Kept as a fallback for session/close_day
  // undo and for older item-change entries that predate exact tx-id
  // tracking. Vulnerable to client/server clock skew; where possible
  // (single item undo), prefer exact tx ids.
  async function deletePendingTxSince(t, since, inventoryId, reason = "deleted") {
    let query = supabase
      .from(txTable(t))
      .update({ removed_at: new Date().toISOString(), removed_reason: reason })
      .is("removed_at", null)
      .gte("created_at", since);
    if (inventoryId) query = query.eq("inventory_id", inventoryId);

    const { data, error } = await query.select("id");
    if (error) throw error;

    if (!data || data.length === 0) {
      console.warn(
        `[deletePendingTxSince] No rows matched for table=${txTable(t)}, since=${since}, inventoryId=${inventoryId ?? "ALL"}. ` +
        `This usually means an RLS policy on ${txTable(t)} is blocking the UPDATE, or the timestamp filter excluded the row.`
      );
    }
    return data;
  }

  async function restoreSnapshot(undoType, whichTab) {
    const t = whichTab ?? tabRef.current;
    const { data: logs } = await supabase
      .from("undo_log")
      .select("*")
      .eq("tab", t)
      .eq("undo_type", undoType)
      .order("created_at", { ascending: false })
      .limit(1);
    if (!logs || logs.length === 0) { alert("No undo snapshot found."); return false; }
    const log = logs[0];
    const rows = Array.isArray(log.snapshot) ? log.snapshot : (log.snapshot?.inventory ?? []);
    if (rows.length > 0) {
      const { error } = await supabase.from(invTable(t)).upsert(rows, { onConflict: "id" });
      if (error) { alert("Restore failed: " + error.message); return false; }
    }
    await supabase.from("undo_log").delete().eq("id", log.id);
    return { ok: true, snapshot: log.snapshot };
  }

  // ─── boot ─────────────────────────────────────────────────────────────────

  useEffect(() => {
    const t = tabRef.current;
    async function boot() {
      await resetDailyIfNeeded();
      await evictStaleQueueEntries();
      await saveSnapshot("session", t);
      await Promise.all([
        loadData(t, ""),
        checkUndoAvailability(t),
        checkFinalizedFor(t),
        warmPermissionCache(),
        loadAvailableWarehouses(t),
      ]);
      setBooted(true);
      if (isOnline()) {
        visibleTabs.filter((x) => x !== t).forEach((x) => prewarmOtherTab(x));
      }
    }
    boot();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ─── prewarmOtherTab ──────────────────────────────────────────────────────

  async function prewarmOtherTab(whichTab) {
    const t = whichTab;
    try {
      const { data: staticData } = await supabase
        .from(staticTable(t))
        .select("id, discontinued, low_stock_value");
      const discontinuedIds = new Set(
        (staticData || []).filter((r) => r.discontinued).map((r) => r.id)
      );
      const lowStockById = new Map(
        (staticData || []).map((r) => [r.id, Number(r.low_stock_value ?? DEFAULT_LOW_STOCK_VALUE)])
      );

      const [{ data: invRows }, { data: txRows }, countedIds] = await Promise.all([
        supabase.from(invTable(t)).select("*"),
        supabase
          .from(txTable(t))
          .select(txSelect(t))
          .is("finalized_at", null)
          .is("removed_at", null),
        loadCountedToday(t),
      ]);
      const txTotals = sumPending(t, txRows);
      const merged = (invRows || []).map((row) =>
        buildItem(t, row, row.id, txTotals[row.id] ?? NO_PENDING, discontinuedIds, lowStockById, countedIds.has(row.id))
      );
      sortItems(merged);
      await saveInventorySnapshot(t, merged);
    } catch (e) {
      console.error("[InventoryPage] prewarmOtherTab failed:", e);
    }
  }

  // ─── tab / date changes ───────────────────────────────────────────────────

  useEffect(() => {
    if (!booted) return;
    const t = tab;
    const d = date;
    loadData(t, d);
    checkUndoAvailability(t);
    checkFinalizedFor(t);
    loadAvailableWarehouses(t);
    setManipulationError(null);
    setWarehouseFilter([]);
    setSearch("");
    setActiveItem(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, date, booted]);

  // ─── realtime ─────────────────────────────────────────────────────────────

  useEffect(() => {
    const subs = visibleTabs.map((t) =>
      supabase
        .channel(`${t}-tx-live`)
        .on(
          "postgres_changes",
          { event: "*", schema: "public", table: txTable(t) },
          () => { if (tabRef.current === t && dateNow() === "") loadData(t, ""); }
        )
        .subscribe()
    );
    return () => { subs.forEach((s) => supabase.removeChannel(s)); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ─── back online ──────────────────────────────────────────────────────────

  useEffect(() => {
    function handleOnline() {
      const t = tabRef.current;
      const d = dateRef.current;
      resetDailyIfNeeded().then(() => {
        loadData(t, d);
        checkUndoAvailability(t);
        checkFinalizedFor(t);
        warmPermissionCache();
        loadAvailableWarehouses(t);
      });
    }
    window.addEventListener("online", handleOnline);
    return () => window.removeEventListener("online", handleOnline);
  }, []);

  // ─── undo item ────────────────────────────────────────────────────────────

  async function undoItemChange() {
    if (
      !confirm(
        "Undo the last item change? This will also remove the related pending order/transaction."
      )
    )
      return;
    const t = tabRef.current;
    setUndoing("item");

    const entry = await peekItemChange(t);

    if (entry) {
      try {
        for (const row of entry.rows) {
          await writeInventory(invTable(t), row.id, sanitizeInventoryRow(row));
        }

        const snapKey = t;
        const oc = outCol(t);
        const cached = await getInventorySnapshot(snapKey);
        const revertedIds = new Set(entry.rows.map((r) => r.id));
        const merged = cached.map((item) => {
          if (!revertedIds.has(item.id)) return item;
          const stored = entry.rows.find((r) => r.id === item.id);
          const pendingIn = Number(item._pendingIncoming ?? 0);
          const pendingOut = Number(item._pendingOutgoing ?? 0);
          const pendingRet = Number(item._pendingReturn ?? 0);
          const pendingBO = Number(item._pendingBO ?? 0);

          const beg_bal = Number(stored.beg_bal ?? 0);
          const incoming_bal = Number(stored.incoming_bal ?? 0) + pendingIn;
          const outgoing = Number(stored[oc] ?? 0) + pendingOut;
          // Return is tracked only — NOT part of current_bal.
          const returned = hasReturn(t) ? Number(stored.return_bal ?? 0) + pendingRet : 0;
          const current_bal = beg_bal + incoming_bal - outgoing;
          const actual_bal =
            rollsCurrentWhenUncounted(t) && !item._counted
              ? current_bal
              : Number(stored.actual_bal ?? 0);
          const loss = actual_bal - current_bal;
          return {
            ...item,
            beg_bal,
            incoming_bal,
            [oc]: outgoing,
            ...(hasReturn(t) ? { return_bal: returned } : {}),
            current_bal,
            actual_bal,
            loss,
            _pendingIncoming: pendingIn,
            _pendingOutgoing: pendingOut,
            _pendingReturn: pendingRet,
            _pendingBO: pendingBO,
            ...(hasBO(t) ? { bo_bal: Number(stored.bo_bal ?? 0) + pendingBO } : {}),
          };
        });
        await saveInventorySnapshot(snapKey, merged);
        setItems(merged);

        if (isOnline()) {
          if (Array.isArray(entry.txIds) && entry.txIds.length > 0) {
            try {
              const { data, error } = await supabase
                .from(txTable(t))
                .update({ removed_at: new Date().toISOString(), removed_reason: "undone_item" })
                .in("id", entry.txIds)
                .is("removed_at", null)
                .select("id");
              if (error) throw error;
              if (!data || data.length === 0) {
                console.warn(
                  `[undoItemChange] exact-id delete matched 0 rows for tab=${t}, txIds=`,
                  entry.txIds
                );
              }
            } catch (e) {
              console.error("[undoItemChange] failed to delete tx rows by id:", e.message);
            }
          } else if (entry.since) {
            for (const itemId of revertedIds) {
              try {
                await deletePendingTxSince(t, entry.since, itemId, "undone_item");
              } catch (e) {
                console.error("[undoItemChange] failed to delete tx row for", itemId, e.message);
              }
            }
          }
        }

        await popItemChange(t, entry.id);

        if (isOnline()) {
          const { data: lg } = await supabase
            .from("undo_log")
            .select("id")
            .eq("tab", t)
            .eq("undo_type", "item_change")
            .order("created_at", { ascending: false })
            .limit(1);
          if (lg?.length) await supabase.from("undo_log").delete().eq("id", lg[0].id);
        }
      } catch (e) {
        alert("Undo failed: " + e.message);
      }

      setUndoing(null);
      await checkUndoAvailability(t);
      if (isOnline()) {
        await checkFinalizedFor(t);
        await loadData(t, dateRef.current);
      }
      return;
    }

    // Fallback: no local entry — restore from the server-side undo_log.
    if (!isOnline()) {
      alert("No undo snapshot found.");
      setUndoing(null);
      return;
    }

    const { data: logs } = await supabase
      .from("undo_log")
      .select("*")
      .eq("tab", t)
      .eq("undo_type", "item_change")
      .order("created_at", { ascending: false })
      .limit(1);
    if (!logs?.length) {
      alert("No undo snapshot found.");
      setUndoing(null);
      return;
    }

    const log = logs[0];
    const rows = Array.isArray(log.snapshot) ? log.snapshot : (log.snapshot?.inventory ?? []);
    if (rows.length) {
      const { error } = await supabase.from(invTable(t)).upsert(rows, { onConflict: "id" });
      if (error) {
        alert("Restore failed: " + error.message);
        setUndoing(null);
        return;
      }
    }

    const txId = log.snapshot?.txInsertedId;
    const since = log.snapshot?.since;
    if (txId) {
      await supabase
        .from(txTable(t))
        .update({ removed_at: new Date().toISOString(), removed_reason: "undone_item" })
        .eq("id", txId)
        .is("removed_at", null);
    } else if (since) {
      try {
        await deletePendingTxSince(t, since, undefined, "undone_item");
      } catch (e) {
        console.error("[undoItemChange fallback] tx delete failed:", e.message);
      }
    }

    await supabase.from("undo_log").delete().eq("id", log.id);

    setUndoing(null);
    await loadData(t, dateRef.current);
    await checkUndoAvailability(t);
    await checkFinalizedFor(t);
  }

  // ─── undo session ─────────────────────────────────────────────────────────

  async function undoSession() {
    if (
      !confirm(
        "Undo all changes made this session? This will also remove every pending order/transaction created this session."
      )
    )
      return;
    const t = tabRef.current;
    setUndoing("session");

    const result = await restoreSnapshot("session", t);
    if (!result?.ok) {
      setUndoing(null);
      return;
    }

    const since = result.snapshot?.since;
    if (since) {
      try {
        await deletePendingTxSince(t, since, undefined, "undone_session");
      } catch (e) {
        alert(
          "Inventory restored but failed to remove this session's pending orders: " + e.message
        );
      }
    }

    await clearItemChangeHistory(t);
    await loadData(t, dateRef.current);
    await checkUndoAvailability(t);
    await checkFinalizedFor(t);
  }

  // ─── undo close day ───────────────────────────────────────────────────────

  async function undoCloseDay() {
    if (
      !confirm(
        "Undo the last Finalize? Balances will be restored and today's orders will become pending again."
      )
    )
      return;
    const t = tabRef.current;
    setUndoing("close_day");

    const result = await restoreSnapshot("close_day", t);
    if (!result?.ok) {
      setUndoing(null);
      return;
    }

    const { finalizedTxIds = [], historyDate } = result.snapshot ?? {};
    const dateToDelete = historyDate || todayLocal();

    if (finalizedTxIds.length) {
      const { data: originalRows, error: fetchErr } = await supabase
        .from(txTable(t))
        .select("*")
        .in("id", finalizedTxIds);
      if (fetchErr) {
        alert("Inventory restored but failed to read finalized orders: " + fetchErr.message);
        setUndoing(null);
        return;
      }

      const { error: revertErr } = await supabase
        .from(txTable(t))
        .update({ removed_at: new Date().toISOString(), removed_reason: "finalize_reverted" })
        .in("id", finalizedTxIds);
      if (revertErr) {
        alert("Inventory restored but failed to mark orders as reverted: " + revertErr.message);
        setUndoing(null);
        return;
      }

      const freshRows = (originalRows ?? []).map((row) => {
        const { id, created_at, finalized_at, removed_at, removed_reason, ...rest } = row;
        return { ...rest, finalized_at: null, removed_at: null, removed_reason: null };
      });
      if (freshRows.length) {
        const { error: reinsertErr } = await supabase.from(txTable(t)).insert(freshRows);
        if (reinsertErr) {
          alert("Inventory restored but failed to re-open orders as pending: " + reinsertErr.message);
          setUndoing(null);
          return;
        }
      }
    }

    const { error: hErr } = await supabase
      .from(histTable(t))
      .delete()
      .eq("inventory_date", dateToDelete);
    if (hErr) alert("Undo completed but failed to clear history: " + hErr.message);

    setUndoing(null);
    await clearItemChangeHistory(t);
    await Promise.all([
      loadData(t, ""),
      checkUndoAvailability(t),
      checkFinalizedFor(t),
    ]);
    if (dateRef.current !== "") setDate("");
  }

  // ─── finalize ─────────────────────────────────────────────────────────────

  async function runFinalize(t, { silent = false } = {}) {
    if (!isOnline()) {
      if (!silent) alert("Finalize requires an internet connection.");
      return false;
    }
    const today = todayLocal();
    const oc = outCol(t);
    const withReturn = hasReturn(t);

    const { data: existing } = await supabase
      .from(histTable(t))
      .select("id")
      .eq("inventory_date", today)
      .limit(1);
    if (existing?.length) {
      if (!silent) {
        alert("Today has already been finalized.");
        setAlreadyFinalized(true);
      } else setAlreadyFinalized(true);
      return false;
    }

    if (!silent) {
      const { data: pending } = await supabase
        .from(txTable(t))
        .select("id")
        .is("finalized_at", null)
        .is("removed_at", null)
        .limit(1);
      const confirmed = pending?.length
        ? confirm("Finalize today's data and roll balances forward?")
        : confirm(
            "⚠️ No pending orders found for today.\n\nFinalizing now will roll the balance forward with no new movement.\n\nContinue anyway?"
          );
      if (!confirmed) return false;
    }

    try {
      const { data: txRows, error: e1 } = await supabase
        .from(txTable(t))
        .select(txSelect(t, "id, inventory_id"))
        .is("finalized_at", null)
        .is("removed_at", null);
      if (e1) throw e1;

      const { data: allInv, error: e2 } = await supabase.from(invTable(t)).select("*");
      if (e2) throw e2;

      const countedIds = await loadCountedToday(t, { strict: true });

      const finalizedTxIds = (txRows || []).map((r) => r.id);
      await saveCloseDaySnapshot(t, finalizedTxIds, today);

      const totals = sumPending(t, txRows);
      const rolls = rollsCurrentWhenUncounted(t);

      const finalRows = (allInv || []).map((row) => {
        const tt = totals[row.id];
        if (!tt && !rolls) return row;
        const p = tt ?? NO_PENDING;
        const incoming_bal = Number(row.incoming_bal ?? 0) + p.incoming;
        const outgoing = Number(row[oc] ?? 0) + p.outgoing;
        // Return and BO are tracked only — NOT part of current_bal below.
        const returned = withReturn ? Number(row.return_bal ?? 0) + p.returned : 0;
        const bo = hasBO(t) ? Number(row.bo_bal ?? 0) + p.bo : 0;
        // current = (beg + incoming) - outgoing/load
        const current_bal = Number(row.beg_bal ?? 0) + incoming_bal - outgoing;
        // Counted today -> keep the counted value. Not counted (Finished) ->
        // the ending balance IS the actual, so tomorrow begins from it.
        const actual_bal =
          rolls && !countedIds.has(row.id)
            ? current_bal
            : Number(row.actual_bal ?? current_bal);
        // Signed convention (actual - current). Persisted into *_inventory
        // and *_inventory_history; Records / Transaction Logs trust it.
        const loss = actual_bal - current_bal;
        return {
          ...row,
          incoming_bal,
          ...(hasBO(t) ? { bo_bal: bo } : {}),
          [oc]: outgoing,
          ...(withReturn ? { return_bal: returned } : {}),
          current_bal,
          actual_bal,
          loss,
        };
      });

      const { error: e3 } = await supabase
        .from(invTable(t))
        .upsert(finalRows, { onConflict: "id" });
      if (e3) throw e3;

      const histRows = finalRows.map((row) => ({
        inventory_id: row.id,
        inventory_date: today,
        name: row.name,
        warehouse: row.warehouse,
        beg_bal: row.beg_bal,
        incoming_bal: row.incoming_bal,
        [oc]: row[oc],
        ...(withReturn ? { return_bal: row.return_bal ?? 0 } : {}),
        ...(hasBO(t) ? { bo_bal: row.bo_bal ?? 0 } : {}),
        current_bal: row.current_bal,
        actual_bal: row.actual_bal,
        loss: row.loss,
      }));
      const { error: e4 } = await supabase
        .from(histTable(t))
        .upsert(histRows, { onConflict: "inventory_id, inventory_date" });
      if (e4) throw e4;

      if (finalizedTxIds.length) {
        const { error: e5 } = await supabase
          .from(txTable(t))
          .update({ finalized_at: new Date().toISOString() })
          .in("id", finalizedTxIds);
        if (e5) throw e5;
      }

      const fk = fkField(t);
      const rolled = finalRows.map((row) => ({
        id: row.id,
        name: row.name,
        warehouse: row.warehouse,
        beg_bal: row.actual_bal,
        incoming_bal: 0,
        [oc]: 0,
        ...(withReturn ? { return_bal: 0 } : {}),
        ...(hasBO(t) ? { bo_bal: 0 } : {}),
        current_bal: row.actual_bal,
        actual_bal: row.actual_bal,
        loss: row.loss,
        [fk]: row[fk],
      }));
      const { error: e6 } = await supabase
        .from(invTable(t))
        .upsert(rolled, { onConflict: "id" });
      if (e6) throw e6;

      setAlreadyFinalized(true);
      return true;
    } catch (e) {
      if (!silent) alert("Failed to finalize: " + e.message);
      else console.error("[runFinalize] auto-finalize failed:", e.message);
      return false;
    }
  }

  async function finalizeDay() {
    const t = tabRef.current;
    setFinalizing(true);
    const ok = await runFinalize(t, { silent: false });
    setFinalizing(false);
    if (ok) {
      await checkFinalizedFor(t);
      await loadData(t, "");
      await checkUndoAvailability(t);
      alert(
        rollsCurrentWhenUncounted(t)
          ? "Finalized. Balances rolled forward. Tomorrow's beginning balance = today's ending balance (the counted value if you counted the item, otherwise the current balance)."
          : "Finalized. Balances rolled forward. Tomorrow's beginning balance = today's actual count."
      );
    } else {
      await checkFinalizedFor(t);
    }
  }

  // ─── edit a PAST day's actual count ───────────────────────────────────────
  // Used by the panel when a past date is open. It:
  //   1. sets that day's actual (and its loss) in the history table;
  //   2. makes each following saved day begin with the previous day's actual,
  //      recomputing its current / loss. If a following day was not counted,
  //      its actual follows too (Finished: = its current; Raw/Packaging:
  //      = previous actual), so the change carries forward. A day that WAS
  //      counted (count correction in the tx log) keeps its counted value;
  //   3. updates the live (today / next) row's beginning balance the same way.
  // Every changed value is written to inventory_ledger (Raw + Finished).
  // Needs internet. Not covered by the Undo buttons — the ledger is the record.
  async function savePastActual(item, rawValue) {
    const t = tabRef.current;
    const day = dateRef.current;
    if (!day) return { ok: false, error: "Open a past date first." };
    if (!isOnline()) return { ok: false, error: "Editing a past day needs an internet connection." };

    const next = Math.trunc(Number(rawValue));
    if (rawValue === "" || !Number.isFinite(next) || next < 0) {
      return { ok: false, error: "Actual count must be a whole number, 0 or more." };
    }

    const oc = outCol(t);
    const rolls = rollsCurrentWhenUncounted(t);
    // current = (beg + incoming) - outgoing/load. Return and BO are not included.
    const curOf = (r) =>
      Number(r.beg_bal ?? 0) + Number(r.incoming_bal ?? 0) - Number(r[oc] ?? 0);

    try {
      // This day and every later saved day for this item.
      const { data: hist, error: hErr } = await supabase
        .from(histTable(t))
        .select("*")
        .eq("inventory_id", item.id)
        .gte("inventory_date", day)
        .order("inventory_date", { ascending: true });
      if (hErr) throw hErr;
      if (!hist?.length || hist[0].inventory_date !== day) {
        return { ok: false, error: "No saved record found for that day." };
      }
      const rows = hist.map((r) => ({ ...r }));

      // Days on which this item was physically counted.
      const { data: txs, error: tErr } = await supabase
        .from(txTable(t))
        .select("created_at")
        .eq("inventory_id", item.id)
        .eq("transaction_type", "count_correction")
        .is("removed_at", null)
        .gte("created_at", `${day}T00:00:00+08:00`);
      if (tErr) throw tErr;
      const countedDays = new Set((txs || []).map((r) => bizDayOf(r.created_at)));

      const ledger = [];
      const changed = [];

      // The edited day.
      const first = rows[0];
      const oldFirst = Number(first.actual_bal ?? 0);
      if (oldFirst === next) return { ok: true, affected: 0, unchanged: true };
      first.current_bal = curOf(first);
      first.actual_bal = next;
      first.loss = next - first.current_bal;
      changed.push(first);
      ledger.push({ date: day, field: "actual_bal", old: oldFirst, neu: next });

      // Later saved days.
      let prev = next;
      for (let i = 1; i < rows.length; i++) {
        const r = rows[i];
        const oldBeg = Number(r.beg_bal ?? 0);
        const oldAct = Number(r.actual_bal ?? 0);
        r.beg_bal = prev;
        r.current_bal = curOf(r);
        const counted = countedDays.has(r.inventory_date);
        const act = counted ? oldAct : rolls ? r.current_bal : prev;
        r.actual_bal = act;
        r.loss = act - r.current_bal;
        if (oldBeg !== prev || oldAct !== act) {
          changed.push(r);
          if (oldBeg !== prev) ledger.push({ date: r.inventory_date, field: "beg_bal", old: oldBeg, neu: prev });
          if (oldAct !== act) ledger.push({ date: r.inventory_date, field: "actual_bal", old: oldAct, neu: act });
        }
        prev = act;
      }

      // The live row (today, or tomorrow if today is already finalized).
      const { data: live, error: lErr } = await supabase
        .from(invTable(t)).select("*").eq("id", item.id).maybeSingle();
      if (lErr) throw lErr;
      let livePatch = null;
      if (live) {
        const today = todayLocal();
        const liveIsTomorrow = rows[rows.length - 1].inventory_date === today;
        const countedToday = !liveIsTomorrow && countedDays.has(today);
        const cur = curOf({ ...live, beg_bal: prev });
        const act = countedToday ? Number(live.actual_bal ?? 0) : rolls ? cur : prev;
        livePatch = { beg_bal: prev, current_bal: cur, actual_bal: act, loss: act - cur };
        const oldLiveBeg = Number(live.beg_bal ?? 0);
        if (oldLiveBeg !== prev) ledger.push({ date: today, field: "beg_bal", old: oldLiveBeg, neu: prev });
      }

      const later = changed.length - 1;
      const ok = confirm(
        `Change the actual count for ${item.name} on ${day} to ${next}?\n\n` +
        `${later} later saved day(s)${livePatch ? " and the current beginning balance" : ""} ` +
        `will be recalculated so each day begins with the previous day's actual count.`
      );
      if (!ok) return { ok: false, cancelled: true };

      const { error: uErr } = await supabase.from(histTable(t)).upsert(changed, { onConflict: "id" });
      if (uErr) throw uErr;

      if (livePatch) {
        const { error: e2 } = await supabase.from(invTable(t)).update(livePatch).eq("id", item.id);
        if (e2) throw new Error("The past days were saved, but updating the live beginning balance failed: " + e2.message);
      }

      // Audit trail (best effort).
      const ledgerType = cfg(t).ledgerType;
      if (ledgerType && ledger.length) {
        try {
          const { data: auth } = await supabase.auth.getUser();
          await supabase.from("inventory_ledger").insert(
            ledger.map((l) => ({
              inventory_type: ledgerType,
              inventory_id: item.id,
              inventory_date: l.date,
              field_changed: l.field,
              old_value: l.old,
              new_value: l.neu,
              changed_by: auth?.user?.id ?? null,
            }))
          );
        } catch (e) {
          console.error("[savePastActual] ledger insert failed:", e);
        }
      }

      await loadData(t, day);
      return { ok: true, affected: later };
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
  }

  // ─── manipulation ─────────────────────────────────────────────────────────

  function requestManipulationUpdate(updateFn) {
    if (alreadyFinalized) {
      setManipulationError(
        "⚠️ Today is finalized. You cannot edit inventory balances. Please undo the finalize or wait until tomorrow."
      );
      return;
    }

    const t = tabRef.current;
    (async () => {
      const since = await saveSnapshot("item_change", t);
      const insertedTxId = await updateFn();

      if (insertedTxId) {
        const localEntry = await peekItemChange(t);
        if (localEntry) await attachTxIdToItemChange(t, localEntry.id, insertedTxId);
      }

      if (isOnline()) {
        const { data: lg } = await supabase
          .from("undo_log")
          .select("id, snapshot")
          .eq("tab", t)
          .eq("undo_type", "item_change")
          .order("created_at", { ascending: false })
          .limit(1);
        if (lg?.length) {
          const prevSnapshot = lg[0].snapshot;
          const inventoryPart = Array.isArray(prevSnapshot)
            ? prevSnapshot
            : prevSnapshot?.inventory;
          await supabase
            .from("undo_log")
            .update({
              snapshot: { inventory: inventoryPart, since, txInsertedId: insertedTxId ?? null },
            })
            .eq("id", lg[0].id);
        }
      }

      if (insertedTxId !== null && isOnline()) {
        await loadData(t, dateRef.current);
      }

      await checkUndoAvailability(t);
    })();
  }

  function handleSelectItem(item) {
    // Past days: only the actual count can be edited (discontinued items too).
    if (date !== "") {
      setManipulationError(null);
      setActiveItem(item);
      return;
    }

    if (item._discontinued) {
      setManipulationError(
        "⛔ This product is discontinued and cannot be edited. Re-activate it in the Products page first."
      );
      return;
    }

    if (alreadyFinalized && date === "") {
      setManipulationError(
        "🔒 Today is finalized. You cannot edit inventory balances. Please undo the finalize or wait until tomorrow."
      );
      return;
    }
    setManipulationError(null);
    setActiveItem(item);
  }

  const applyLocalPatch = useCallback((itemId, patch) => {
    setItems((prev) =>
      prev.map((it) => (it.id === itemId ? { ...it, ...patch } : it))
    );
  }, []);

  // ─── filter items ─────────────────────────────────────────────────────────

  const filteredItems = useMemo(() => {
    let result = items;

    if (warehouseFilter.length > 0) {
      result = result.filter((it) => warehouseFilter.includes(it.warehouse));
    }

    const q = search.trim().toLowerCase();
    if (q) {
      result = result.filter((it) => (it.name ?? "").toLowerCase().includes(q));
    }

    return result;
  }, [items, warehouseFilter, search]);

  // ─── render ───────────────────────────────────────────────────────────────

  return (
    <div className="px-6 py-5 bg-gray-50 min-h-screen">
      <div className="mb-5">
        <InventoryHeader items={items} date={date} />
      </div>

      {usingOffline && (
        <div className="mb-4 rounded-md border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-700">
          Showing locally saved data — you're offline. Changes will sync when wifi returns.
        </div>
      )}

      {alreadyFinalized && date === "" && (
        <div className="mb-4 rounded-md border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800 shadow-sm">
          <div className="flex items-start gap-3">
            <span className="text-lg">🔒</span>
            <div>
              <p className="font-semibold">Today is finalized — Inventory is locked</p>
              <p className="text-xs mt-1 text-red-700">
                You cannot edit inventory balances for today. Go to the Undo section below to{" "}
                <strong>↩ Finalize</strong> if you need to make changes, or wait until tomorrow.
              </p>
            </div>
          </div>
        </div>
      )}

      {date !== "" && (
        <div className="mb-4 rounded-md border border-blue-200 bg-blue-50 px-4 py-2.5 text-sm text-blue-800">
          Viewing {date}. Click a product to correct that day's <strong>actual count</strong> —
          the following days will start from the corrected value.
        </div>
      )}

      {manipulationError && (
        <div className="mb-4 rounded-md border border-red-200 bg-red-50 px-4 py-2.5 text-sm text-red-700">
          {manipulationError}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 mb-5 p-3 bg-white border border-gray-200 rounded-lg shadow-sm">
        {!lockedTab && (
          <div className="flex rounded-md border border-gray-200 overflow-hidden shrink-0">
            {visibleTabs.map((t, idx) => (
              <button
                key={t}
                onClick={() => setTab(t)}
                className={`px-4 py-1.5 text-sm font-medium transition-colors ${idx > 0 ? "border-l border-gray-200" : ""} ${
                  tab === t
                    ? "bg-blue-600 text-white"
                    : "bg-white text-black hover:bg-gray-50"
                }`}
              >
                {cfg(t).label}
              </button>
            ))}
          </div>
        )}

        <InventoryCalendar tab={tab} date={date} onSelectDate={setDate} />

        <WarehouseMultiSelect
          options={availableWarehouses}
          selected={warehouseFilter}
          onChange={setWarehouseFilter}
        />

        <div className="relative">
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search products…"
            className="border border-gray-300 rounded-md pl-3 pr-7 py-1.5 text-sm text-black placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-blue-500 w-44 sm:w-56"
          />
          {search && (
            <button
              onClick={() => setSearch("")}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-black hover:text-gray-600 text-xs"
            >
              ✕
            </button>
          )}
        </div>

        <div className="w-px h-6 bg-gray-200 mx-0.5" />

        {date === "" &&
          (alreadyFinalized ? (
            <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-green-50 text-green-700 border border-green-200 text-sm font-medium">
              <span className="w-1.5 h-1.5 rounded-full bg-green-500 inline-block" />
              Finalized today
            </span>
          ) : (
            <button
              onClick={finalizeDay}
              disabled={finalizing}
              className="px-4 py-1.5 rounded-md bg-amber-500 hover:bg-amber-600 text-white text-sm font-medium transition-colors disabled:opacity-50"
            >
              {finalizing ? "Finalizing…" : "Finalize day"}
            </button>
          ))}

        <div className="w-px h-6 bg-gray-200 mx-0.5" />

        <div className="flex items-center gap-1">
          <span className="text-xs text-black mr-1 font-semibold uppercase tracking-wide">
            Undo
          </span>

          <button
            onClick={undoItemChange}
            disabled={!canUndoItem || undoing === "item"}
            title="Undo last item change and remove its pending transaction"
            className="px-3 py-1.5 rounded-md text-sm text-black bg-white border border-gray-300 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            {undoing === "item" ? "…" : "↩ Item"}
          </button>

          <button
            onClick={undoSession}
            disabled={!canUndoSession || undoing === "session"}
            title="Undo all changes this session and remove this session's pending transactions"
            className="px-3 py-1.5 rounded-md text-sm text-black bg-white border border-gray-300 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            {undoing === "session" ? "…" : "↩ Session"}
          </button>

          <button
            onClick={undoCloseDay}
            disabled={!canUndoCloseDay || undoing === "close_day"}
            title="Undo last finalize"
            className="px-3 py-1.5 rounded-md text-sm text-red-600 bg-red-50 border border-red-200 hover:bg-red-100 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            {undoing === "close_day" ? "…" : "↩ Finalize"}
          </button>
        </div>
      </div>

      <div className="bg-white border border-gray-200 rounded-lg shadow-sm overflow-hidden">
        <InventoryTable
          items={filteredItems}
          loading={loading}
          onSelect={handleSelectItem}
          isFinalized={alreadyFinalized && date === ""}
          warehouseFilter={warehouseFilter}
          tab={tab}
        />
      </div>

      {activeItem && (
        <ManipulatePanel
          key={`${activeItem.id}-${date}`}
          item={activeItem}
          tab={tab}
          onClose={() => setActiveItem(null)}
          onUpdated={(fn) => requestManipulationUpdate(fn)}
          onLocalPatch={applyLocalPatch}
          isFinalized={alreadyFinalized && date === ""}
          historyDate={date !== "" ? date : null}
          onSavePastActual={savePastActual}
        />
      )}
    </div>
  );
}