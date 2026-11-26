"use client";

import { useEffect, useState } from "react";
import { createClient } from "@/lib/supabaseClient";

// ─── helpers ──────────────────────────────────────────────────────────────────

function Avatar({ name }) {
  const safeName = (name || "?").trim() || "?";
  const initials = safeName
    .split(" ")
    .map((w) => w[0])
    .slice(0, 2)
    .join("")
    .toUpperCase();
  return (
    <div className="w-7 h-7 rounded-full bg-blue-100 text-blue-700 flex items-center justify-center text-xs font-bold shrink-0">
      {initials}
    </div>
  );
}

// An agent can cover several locations. They are stored in the single
// `location` column as a comma-separated list ("Quezon City, Pasig").
function parseLocations(value) {
  const out = [];
  for (const l of String(value ?? "").split(/[,;]/).map((x) => x.trim()).filter(Boolean)) {
    if (!out.some((o) => o.toLowerCase() === l.toLowerCase())) out.push(l);
  }
  return out;
}

// ─── modal ────────────────────────────────────────────────────────────────────

function Modal({ title, onClose, children }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
      <div className="bg-white text-gray-900 rounded-lg shadow-xl w-full max-w-md p-6">
        <div className="flex justify-between items-center mb-5">
          <h2 className="font-semibold text-gray-900">{title}</h2>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-lg leading-none transition-colors">✕</button>
        </div>
        {children}
      </div>
    </div>
  );
}

function ConfirmModal({ message, onConfirm, onCancel }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
      <div className="bg-white text-gray-900 rounded-lg shadow-xl w-full max-w-sm p-6">
        <p className="text-sm text-gray-700 mb-6">{message}</p>
        <div className="flex gap-3 justify-end">
          <button onClick={onCancel} className="px-4 py-1.5 rounded-md border text-sm text-gray-600 hover:bg-gray-50 transition-colors">Cancel</button>
          <button onClick={onConfirm} className="px-4 py-1.5 rounded-md bg-red-600 text-white text-sm hover:bg-red-700 transition-colors">Delete</button>
        </div>
      </div>
    </div>
  );
}

// ─── shared form helpers ──────────────────────────────────────────────────────

function FormFields({ form, setForm, fields, error, hints = {}, labels = {} }) {
  return (
    <div className="space-y-4">
      {fields.map((f) => (
        <div key={f}>
          <label className="block text-sm font-medium text-gray-700 mb-1 capitalize">{labels[f] ?? f}</label>
          <input
            value={form[f]}
            onChange={(e) => setForm((prev) => ({ ...prev, [f]: e.target.value }))}
            className="w-full border border-gray-200 rounded-md px-3 py-1.5 text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-500"
            placeholder={hints[f] ?? ""}
          />
          {hints[f] && <p className="text-xs text-gray-400 mt-1">{hints[f]}</p>}
        </div>
      ))}
      {error && <p className="text-sm text-red-500">{error}</p>}
    </div>
  );
}

function ModalActions({ onCancel, onSave, saving }) {
  return (
    <div className="flex gap-3 justify-end mt-6">
      <button onClick={onCancel} className="px-4 py-1.5 rounded-md border text-sm text-gray-600 hover:bg-gray-50 transition-colors">Cancel</button>
      <button onClick={onSave} disabled={saving} className="px-4 py-1.5 rounded-md bg-blue-600 text-white text-sm hover:bg-blue-700 disabled:opacity-50 transition-colors">
        {saving ? "Saving…" : "Save"}
      </button>
    </div>
  );
}

// ─── monitoring table ─────────────────────────────────────────────────────────

function MonitoringTable() {
  const [open, setOpen] = useState(true);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [showAdd, setShowAdd] = useState(false);
  const [editRow, setEditRow] = useState(null);
  const [deleteRow, setDeleteRow] = useState(null);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({ name: "", role: "" });
  const [error, setError] = useState("");

  useEffect(() => { load(); }, []);

  async function load() {
    const supabase = createClient();
    setLoading(true);
    const { data } = await supabase.from("monitoring_employee").select("*");
    setRows((data ?? []).sort((a, b) => a.name.localeCompare(b.name)));
    setLoading(false);
  }

  function openAdd() { setForm({ name: "", role: "" }); setError(""); setShowAdd(true); }
  function openEdit(row) { setForm({ name: row.name, role: row.role }); setError(""); setEditRow(row); }

  async function save() {
    const supabase = createClient();
    if (!form.name.trim() || !form.role.trim()) { setError("Both fields are required."); return; }
    setSaving(true); setError("");
    if (editRow) {
      const { error: e } = await supabase.from("monitoring_employee").update({ name: form.name.trim(), role: form.role.trim() }).eq("id", editRow.id);
      if (e) { setError(e.message); setSaving(false); return; }
      setEditRow(null);
    } else {
      const { error: e } = await supabase.from("monitoring_employee").insert({ name: form.name.trim(), role: form.role.trim() });
      if (e) { setError(e.message); setSaving(false); return; }
      setShowAdd(false);
    }
    setSaving(false); load();
  }

  async function confirmDelete() {
    const supabase = createClient();
    await supabase.from("monitoring_employee").delete().eq("id", deleteRow.id);
    setDeleteRow(null); load();
  }

  const filtered = rows.filter(
    (r) =>
      r.name.toLowerCase().includes(search.toLowerCase()) ||
      r.role.toLowerCase().includes(search.toLowerCase())
  );

  return (
    <div className="bg-white text-gray-900 border border-gray-200 rounded-lg shadow-sm overflow-hidden">
      <div
        onClick={() => setOpen((p) => !p)}
        className="flex items-center justify-between px-4 py-3 border-b border-gray-200 bg-gray-50 hover:bg-gray-100 transition-colors cursor-pointer"
      >
        <div className="flex items-center gap-2">
          <span className="text-gray-400 text-[10px]">{open ? "▲" : "▼"}</span>
          <div>
            <h2 className="text-sm font-semibold text-gray-900">Monitoring Employees</h2>
            <p className="text-xs text-gray-400 mt-0.5">{rows.length} employee{rows.length !== 1 ? "s" : ""}</p>
          </div>
        </div>
        <div onClick={(e) => e.stopPropagation()}>
          <button onClick={openAdd} className="px-4 py-1.5 bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium rounded-md transition-colors">
            + Add employee
          </button>
        </div>
      </div>

      {open && (
        <>
          <div className="flex items-center gap-3 px-4 py-3 border-b border-gray-200 bg-gray-50">
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search by name or role…"
              className="w-full max-w-sm border border-gray-200 rounded-md px-3 py-1.5 text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
            {search && <button onClick={() => setSearch("")} className="text-sm text-gray-400 hover:text-gray-600 transition-colors">Clear</button>}
            {!loading && <span className="ml-auto text-xs text-gray-400 shrink-0">{filtered.length} {filtered.length === 1 ? "employee" : "employees"}</span>}
          </div>

          <table className="w-full text-sm">
            <thead>
              <tr className="bg-gray-50 border-b border-gray-200">
                <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-gray-500">Employee</th>
                <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-gray-500">Role</th>
                <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-gray-500">Added</th>
                <th className="text-right px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-gray-500">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {loading ? (
                <tr><td colSpan={4} className="px-4 py-4 text-sm text-gray-400">Loading…</td></tr>
              ) : filtered.length === 0 ? (
                <tr><td colSpan={4} className="px-4 py-8 text-sm text-gray-400 text-center">
                  {search ? `No employees matching "${search}"` : "No monitoring employees yet"}
                </td></tr>
              ) : (
                filtered.map((row) => (
                  <tr key={row.id} className="hover:bg-gray-50 transition-colors">
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2.5">
                        <Avatar name={row.name} />
                        <span className="font-medium text-gray-900">{row.name}</span>
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <span className="inline-flex items-center text-xs font-medium px-2 py-0.5 rounded-full bg-blue-50 text-blue-700">{row.role}</span>
                    </td>
                    <td className="px-4 py-3 text-gray-500 text-xs">{new Date(row.created_at).toLocaleDateString()}</td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex items-center gap-1">
                        <button onClick={() => openEdit(row)} className="px-3 py-1.5 text-sm text-blue-600 hover:bg-blue-50 rounded-md transition-colors">Edit</button>
                        <button onClick={() => setDeleteRow(row)} className="px-3 py-1.5 text-sm text-red-600 hover:bg-red-50 rounded-md transition-colors">Delete</button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </>
      )}

      {showAdd && (
        <Modal title="Add monitoring employee" onClose={() => setShowAdd(false)}>
          <FormFields form={form} setForm={setForm} fields={["name", "role"]} error={error} />
          <ModalActions onCancel={() => setShowAdd(false)} onSave={save} saving={saving} />
        </Modal>
      )}
      {editRow && (
        <Modal title="Edit monitoring employee" onClose={() => setEditRow(null)}>
          <FormFields form={form} setForm={setForm} fields={["name", "role"]} error={error} />
          <ModalActions onCancel={() => setEditRow(null)} onSave={save} saving={saving} />
        </Modal>
      )}
      {deleteRow && (
        <ConfirmModal
          message={`Delete "${deleteRow.name}"? This cannot be undone.`}
          onConfirm={confirmDelete}
          onCancel={() => setDeleteRow(null)}
        />
      )}
    </div>
  );
}

// ─── representative table ─────────────────────────────────────────────────────

function RepresentativeTable() {
  const [open, setOpen] = useState(true);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [showAdd, setShowAdd] = useState(false);
  const [editRow, setEditRow] = useState(null);
  const [deleteRow, setDeleteRow] = useState(null);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({ name: "", products: "" });
  const [error, setError] = useState("");

  useEffect(() => { load(); }, []);

  async function load() {
    const supabase = createClient();
    setLoading(true);
    const { data } = await supabase.from("representative_employee").select("*");
    setRows((data ?? []).sort((a, b) => a.name.localeCompare(b.name)));
    setLoading(false);
  }

  function openAdd() { setForm({ name: "", products: "" }); setError(""); setShowAdd(true); }
  function openEdit(row) { setForm({ name: row.name, products: row.products }); setError(""); setEditRow(row); }

  async function save() {
    const supabase = createClient();
    if (!form.name.trim() || !form.products.trim()) { setError("Both fields are required."); return; }
    setSaving(true); setError("");
    if (editRow) {
      const { error: e } = await supabase.from("representative_employee").update({ name: form.name.trim(), products: form.products.trim() }).eq("id", editRow.id);
      if (e) { setError(e.message); setSaving(false); return; }
      setEditRow(null);
    } else {
      const { error: e } = await supabase.from("representative_employee").insert({ name: form.name.trim(), products: form.products.trim() });
      if (e) { setError(e.message); setSaving(false); return; }
      setShowAdd(false);
    }
    setSaving(false); load();
  }

  async function confirmDelete() {
    const supabase = createClient();
    await supabase.from("representative_employee").delete().eq("id", deleteRow.id);
    setDeleteRow(null); load();
  }

  const filtered = rows.filter(
    (r) =>
      r.name.toLowerCase().includes(search.toLowerCase()) ||
      r.products.toLowerCase().includes(search.toLowerCase())
  );

  return (
    <div className="bg-white text-gray-900 border border-gray-200 rounded-lg shadow-sm overflow-hidden">
      <div
        onClick={() => setOpen((p) => !p)}
        className="flex items-center justify-between px-4 py-3 border-b border-gray-200 bg-gray-50 hover:bg-gray-100 transition-colors cursor-pointer"
      >
        <div className="flex items-center gap-2">
          <span className="text-gray-400 text-[10px]">{open ? "▲" : "▼"}</span>
          <div>
            <h2 className="text-sm font-semibold text-gray-900">Representative Employees</h2>
            <p className="text-xs text-gray-400 mt-0.5">{rows.length} employee{rows.length !== 1 ? "s" : ""}</p>
          </div>
        </div>
        <div onClick={(e) => e.stopPropagation()}>
          <button onClick={openAdd} className="px-4 py-1.5 bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium rounded-md transition-colors">
            + Add employee
          </button>
        </div>
      </div>

      {open && (
        <>
          <div className="flex items-center gap-3 px-4 py-3 border-b border-gray-200 bg-gray-50">
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search by name or products…"
              className="w-full max-w-sm border border-gray-200 rounded-md px-3 py-1.5 text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
            {search && <button onClick={() => setSearch("")} className="text-sm text-gray-400 hover:text-gray-600 transition-colors">Clear</button>}
            {!loading && <span className="ml-auto text-xs text-gray-400 shrink-0">{filtered.length} {filtered.length === 1 ? "employee" : "employees"}</span>}
          </div>

          <table className="w-full text-sm">
            <thead>
              <tr className="bg-gray-50 border-b border-gray-200">
                <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-gray-500">Employee</th>
                <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-gray-500">Products</th>
                <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-gray-500">Added</th>
                <th className="text-right px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-gray-500">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {loading ? (
                <tr><td colSpan={4} className="px-4 py-4 text-sm text-gray-400">Loading…</td></tr>
              ) : filtered.length === 0 ? (
                <tr><td colSpan={4} className="px-4 py-8 text-sm text-gray-400 text-center">
                  {search ? `No employees matching "${search}"` : "No representative employees yet"}
                </td></tr>
              ) : (
                filtered.map((row) => (
                  <tr key={row.id} className="hover:bg-gray-50 transition-colors">
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2.5">
                        <Avatar name={row.name} />
                        <span className="font-medium text-gray-900">{row.name}</span>
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap gap-1">
                        {row.products.split(",").map((p) => (
                          <span key={p} className="inline-flex items-center text-xs font-medium px-2 py-0.5 rounded-full bg-green-50 text-green-700">{p.trim()}</span>
                        ))}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-gray-500 text-xs">{new Date(row.created_at).toLocaleDateString()}</td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex items-center gap-1">
                        <button onClick={() => openEdit(row)} className="px-3 py-1.5 text-sm text-blue-600 hover:bg-blue-50 rounded-md transition-colors">Edit</button>
                        <button onClick={() => setDeleteRow(row)} className="px-3 py-1.5 text-sm text-red-600 hover:bg-red-50 rounded-md transition-colors">Delete</button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </>
      )}

      {showAdd && (
        <Modal title="Add representative employee" onClose={() => setShowAdd(false)}>
          <FormFields form={form} setForm={setForm} fields={["name", "products"]} error={error} hints={{ products: "Separate multiple products with commas" }} />
          <ModalActions onCancel={() => setShowAdd(false)} onSave={save} saving={saving} />
        </Modal>
      )}
      {editRow && (
        <Modal title="Edit representative employee" onClose={() => setEditRow(null)}>
          <FormFields form={form} setForm={setForm} fields={["name", "products"]} error={error} hints={{ products: "Separate multiple products with commas" }} />
          <ModalActions onCancel={() => setEditRow(null)} onSave={save} saving={saving} />
        </Modal>
      )}
      {deleteRow && (
        <ConfirmModal
          message={`Delete "${deleteRow.name}"? This cannot be undone.`}
          onConfirm={confirmDelete}
          onCancel={() => setDeleteRow(null)}
        />
      )}
    </div>
  );
}

// ─── staff table ──────────────────────────────────────────────────────────────

function StaffTable() {
  const [open, setOpen] = useState(true);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [showAdd, setShowAdd] = useState(false);
  const [editRow, setEditRow] = useState(null);
  const [deleteRow, setDeleteRow] = useState(null);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({ name: "" });
  const [error, setError] = useState("");

  useEffect(() => { load(); }, []);

  async function load() {
    const supabase = createClient();
    setLoading(true);
    const { data } = await supabase.from("staff_employee").select("*");
    setRows((data ?? []).sort((a, b) => (a.name ?? "").localeCompare(b.name ?? "")));
    setLoading(false);
  }

  function openAdd() { setForm({ name: "" }); setError(""); setShowAdd(true); }
  function openEdit(row) { setForm({ name: row.name ?? "" }); setError(""); setEditRow(row); }

  async function save() {
    const supabase = createClient();
    if (!form.name.trim()) { setError("Name is required."); return; }
    setSaving(true); setError("");
    const payload = { name: form.name.trim() };
    if (editRow) {
      const { error: e } = await supabase.from("staff_employee").update(payload).eq("id", editRow.id);
      if (e) { setError(e.message); setSaving(false); return; }
      setEditRow(null);
    } else {
      const { error: e } = await supabase.from("staff_employee").insert(payload);
      if (e) { setError(e.message); setSaving(false); return; }
      setShowAdd(false);
    }
    setSaving(false); load();
  }

  async function confirmDelete() {
    const supabase = createClient();
    await supabase.from("staff_employee").delete().eq("id", deleteRow.id);
    setDeleteRow(null); load();
  }

  const filtered = rows.filter(
    (r) => (r.name ?? "").toLowerCase().includes(search.toLowerCase())
  );

  return (
    <div className="bg-white text-gray-900 border border-gray-200 rounded-lg shadow-sm overflow-hidden">
      <div
        onClick={() => setOpen((p) => !p)}
        className="flex items-center justify-between px-4 py-3 border-b border-gray-200 bg-gray-50 hover:bg-gray-100 transition-colors cursor-pointer"
      >
        <div className="flex items-center gap-2">
          <span className="text-gray-400 text-[10px]">{open ? "▲" : "▼"}</span>
          <div>
            <h2 className="text-sm font-semibold text-gray-900">Staff Employees</h2>
            <p className="text-xs text-gray-400 mt-0.5">{rows.length} employee{rows.length !== 1 ? "s" : ""}</p>
          </div>
        </div>
        <div onClick={(e) => e.stopPropagation()}>
          <button onClick={openAdd} className="px-4 py-1.5 bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium rounded-md transition-colors">
            + Add employee
          </button>
        </div>
      </div>

      {open && (
        <>
          <div className="flex items-center gap-3 px-4 py-3 border-b border-gray-200 bg-gray-50">
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search by name…"
              className="w-full max-w-sm border border-gray-200 rounded-md px-3 py-1.5 text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
            {search && <button onClick={() => setSearch("")} className="text-sm text-gray-400 hover:text-gray-600 transition-colors">Clear</button>}
            {!loading && <span className="ml-auto text-xs text-gray-400 shrink-0">{filtered.length} {filtered.length === 1 ? "employee" : "employees"}</span>}
          </div>

          <table className="w-full text-sm">
            <thead>
              <tr className="bg-gray-50 border-b border-gray-200">
                <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-gray-500">Employee</th>
                <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-gray-500">Added</th>
                <th className="text-right px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-gray-500">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {loading ? (
                <tr><td colSpan={3} className="px-4 py-4 text-sm text-gray-400">Loading…</td></tr>
              ) : filtered.length === 0 ? (
                <tr><td colSpan={3} className="px-4 py-8 text-sm text-gray-400 text-center">
                  {search ? `No employees matching "${search}"` : "No staff employees yet"}
                </td></tr>
              ) : (
                filtered.map((row) => (
                  <tr key={row.id} className="hover:bg-gray-50 transition-colors">
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2.5">
                        <Avatar name={row.name} />
                        <span className="font-medium text-gray-900">{row.name || "—"}</span>
                      </div>
                    </td>
                    <td className="px-4 py-3 text-gray-500 text-xs">{new Date(row.created_at).toLocaleDateString()}</td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex items-center gap-1">
                        <button onClick={() => openEdit(row)} className="px-3 py-1.5 text-sm text-blue-600 hover:bg-blue-50 rounded-md transition-colors">Edit</button>
                        <button onClick={() => setDeleteRow(row)} className="px-3 py-1.5 text-sm text-red-600 hover:bg-red-50 rounded-md transition-colors">Delete</button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </>
      )}

      {showAdd && (
        <Modal title="Add staff employee" onClose={() => setShowAdd(false)}>
          <FormFields form={form} setForm={setForm} fields={["name"]} error={error} />
          <ModalActions onCancel={() => setShowAdd(false)} onSave={save} saving={saving} />
        </Modal>
      )}
      {editRow && (
        <Modal title="Edit staff employee" onClose={() => setEditRow(null)}>
          <FormFields form={form} setForm={setForm} fields={["name"]} error={error} />
          <ModalActions onCancel={() => setEditRow(null)} onSave={save} saving={saving} />
        </Modal>
      )}
      {deleteRow && (
        <ConfirmModal
          message={`Delete "${deleteRow.name || "this staff member"}"? This cannot be undone.`}
          onConfirm={confirmDelete}
          onCancel={() => setDeleteRow(null)}
        />
      )}
    </div>
  );
}

// ─── agent table (by location → agents) ───────────────────────────────────────

// Multi-location input: type a location and press Enter / comma / "Add".
function LocationsInput({ locations, draft, setLocations, setDraft }) {
  function commit() {
    const added = parseLocations(draft);
    if (added.length === 0) { setDraft(""); return; }
    const next = [...locations];
    for (const l of added) {
      if (!next.some((o) => o.toLowerCase() === l.toLowerCase())) next.push(l);
    }
    setLocations(next);
    setDraft("");
  }

  return (
    <div>
      <label className="block text-sm font-medium text-gray-700 mb-1">Locations</label>
      {locations.length > 0 && (
        <div className="flex flex-wrap gap-1.5 mb-2">
          {locations.map((l) => (
            <span key={l} className="inline-flex items-center gap-1 text-xs font-medium pl-2 pr-1 py-0.5 rounded-full bg-amber-50 text-amber-700">
              {l}
              <button
                type="button"
                onClick={() => setLocations(locations.filter((x) => x !== l))}
                className="w-4 h-4 leading-none rounded-full hover:bg-amber-100 text-amber-700"
                aria-label={`Remove ${l}`}
              >✕</button>
            </span>
          ))}
        </div>
      )}
      <div className="flex gap-2">
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === ",") { e.preventDefault(); commit(); }
          }}
          className="flex-1 border border-gray-200 rounded-md px-3 py-1.5 text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-500"
          placeholder="Type a location, press Enter"
        />
        <button type="button" onClick={commit} className="px-3 py-1.5 rounded-md border text-sm text-gray-600 hover:bg-gray-50 transition-colors">Add</button>
      </div>
      <p className="text-xs text-gray-400 mt-1">An agent can cover several locations.</p>
    </div>
  );
}

const NO_LOCATION = "No location";

function AgentTable() {
  const [open, setOpen] = useState(true);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [showAdd, setShowAdd] = useState(false);
  const [editRow, setEditRow] = useState(null);
  const [deleteRow, setDeleteRow] = useState(null);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({ name: "", locations: [], draft: "" });
  const [error, setError] = useState("");

  useEffect(() => { load(); }, []);

  async function load() {
    const supabase = createClient();
    setLoading(true);
    const { data } = await supabase.from("agent_employee").select("*");
    setRows((data ?? []).sort((a, b) => (a.name ?? "").localeCompare(b.name ?? "")));
    setLoading(false);
  }

  function openAdd() { setForm({ name: "", locations: [], draft: "" }); setError(""); setShowAdd(true); }
  function openEdit(row) {
    setForm({ name: row.name ?? "", locations: parseLocations(row.location), draft: "" });
    setError(""); setEditRow(row);
  }

  async function save() {
    const supabase = createClient();
    // include whatever is still typed in the location box
    const locations = parseLocations([...form.locations, form.draft].join(","));
    if (!form.name.trim() || locations.length === 0) {
      setError("Agent name and at least one location are required.");
      return;
    }
    setSaving(true); setError("");
    const payload = { name: form.name.trim(), location: locations.join(", ") };
    if (editRow) {
      const { error: e } = await supabase.from("agent_employee").update(payload).eq("id", editRow.id);
      if (e) { setError(e.message); setSaving(false); return; }
      setEditRow(null);
    } else {
      const { error: e } = await supabase.from("agent_employee").insert(payload);
      if (e) { setError(e.message); setSaving(false); return; }
      setShowAdd(false);
    }
    setSaving(false); load();
  }

  async function confirmDelete() {
    const supabase = createClient();
    await supabase.from("agent_employee").delete().eq("id", deleteRow.id);
    setDeleteRow(null); load();
  }

  // ── group: location -> agents (an agent shows under every location they cover) ──
  const q = search.trim().toLowerCase();
  const byLocation = new Map();
  for (const row of rows) {
    const locs = parseLocations(row.location);
    for (const loc of locs.length ? locs : [NO_LOCATION]) {
      if (!byLocation.has(loc)) byLocation.set(loc, []);
      byLocation.get(loc).push({ row, locs });
    }
  }
  const groups = [...byLocation.entries()]
    .sort(([a], [b]) => {
      if (a === NO_LOCATION) return 1;
      if (b === NO_LOCATION) return -1;
      return a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
    })
    .map(([location, agents]) => {
      const locMatch = location.toLowerCase().includes(q);
      const shown = q && !locMatch
        ? agents.filter((a) => (a.row.name ?? "").toLowerCase().includes(q))
        : agents;
      return { location, agents: shown };
    })
    .filter((g) => g.agents.length > 0);

  const agentModalBody = (
    <div className="space-y-4">
      <div>
        <label className="block text-sm font-medium text-gray-700 mb-1">Agent</label>
        <input
          value={form.name}
          onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))}
          className="w-full border border-gray-200 rounded-md px-3 py-1.5 text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-500"
        />
      </div>
      <LocationsInput
        locations={form.locations}
        draft={form.draft}
        setLocations={(locations) => setForm((p) => ({ ...p, locations }))}
        setDraft={(draft) => setForm((p) => ({ ...p, draft }))}
      />
      {error && <p className="text-sm text-red-500">{error}</p>}
    </div>
  );

  return (
    <div className="bg-white text-gray-900 border border-gray-200 rounded-lg shadow-sm overflow-hidden">
      <div
        onClick={() => setOpen((p) => !p)}
        className="flex items-center justify-between px-4 py-3 border-b border-gray-200 bg-gray-50 hover:bg-gray-100 transition-colors cursor-pointer"
      >
        <div className="flex items-center gap-2">
          <span className="text-gray-400 text-[10px]">{open ? "▲" : "▼"}</span>
          <div>
            <h2 className="text-sm font-semibold text-gray-900">Locations &amp; Agents</h2>
            <p className="text-xs text-gray-400 mt-0.5">
              {byLocation.size} location{byLocation.size !== 1 ? "s" : ""} · {rows.length} agent{rows.length !== 1 ? "s" : ""}
            </p>
          </div>
        </div>
        <div onClick={(e) => e.stopPropagation()}>
          <button onClick={openAdd} className="px-4 py-1.5 bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium rounded-md transition-colors">
            + Add agent
          </button>
        </div>
      </div>

      {open && (
        <>
          <div className="flex items-center gap-3 px-4 py-3 border-b border-gray-200 bg-gray-50">
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search by location or agent…"
              className="w-full max-w-sm border border-gray-200 rounded-md px-3 py-1.5 text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
            {search && <button onClick={() => setSearch("")} className="text-sm text-gray-400 hover:text-gray-600 transition-colors">Clear</button>}
            {!loading && <span className="ml-auto text-xs text-gray-400 shrink-0">{groups.length} {groups.length === 1 ? "location" : "locations"}</span>}
          </div>

          <table className="w-full text-sm">
            <thead>
              <tr className="bg-gray-50 border-b border-gray-200">
                <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-gray-500">Location / Agent</th>
                <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-gray-500">Also covers</th>
                <th className="text-right px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-gray-500">Action</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr><td colSpan={3} className="px-4 py-4 text-sm text-gray-400">Loading…</td></tr>
              ) : groups.length === 0 ? (
                <tr><td colSpan={3} className="px-4 py-8 text-sm text-gray-400 text-center">
                  {search ? `No locations or agents matching "${search}"` : "No agents yet"}
                </td></tr>
              ) : (
                groups.map((g) => (
                  <GroupRows
                    key={g.location}
                    group={g}
                    onEdit={openEdit}
                    onDelete={setDeleteRow}
                  />
                ))
              )}
            </tbody>
          </table>
        </>
      )}

      {showAdd && (
        <Modal title="Add agent" onClose={() => setShowAdd(false)}>
          {agentModalBody}
          <ModalActions onCancel={() => setShowAdd(false)} onSave={save} saving={saving} />
        </Modal>
      )}
      {editRow && (
        <Modal title="Edit agent" onClose={() => setEditRow(null)}>
          {agentModalBody}
          <ModalActions onCancel={() => setEditRow(null)} onSave={save} saving={saving} />
        </Modal>
      )}
      {deleteRow && (
        <ConfirmModal
          message={`Delete "${deleteRow.name || "this agent"}"? This removes them from all their locations and cannot be undone.`}
          onConfirm={confirmDelete}
          onCancel={() => setDeleteRow(null)}
        />
      )}
    </div>
  );
}

function GroupRows({ group, onEdit, onDelete }) {
  const { location, agents } = group;
  return (
    <>
      <tr className="bg-amber-50/60 border-t border-b border-gray-200">
        <td colSpan={3} className="px-4 py-2">
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center text-xs font-semibold px-2 py-0.5 rounded-full bg-amber-100 text-amber-800">{location}</span>
            <span className="text-xs text-gray-500">{agents.length} agent{agents.length !== 1 ? "s" : ""}</span>
          </div>
        </td>
      </tr>
      {agents.map(({ row, locs }) => {
        const others = locs.filter((l) => l !== location);
        return (
          <tr key={`${location}|${row.id}`} className="hover:bg-gray-50 transition-colors border-b border-gray-100">
            <td className="px-4 py-3 pl-8">
              <div className="flex items-center gap-2.5">
                <Avatar name={row.name} />
                <span className="font-medium text-gray-900">{row.name || "—"}</span>
              </div>
            </td>
            <td className="px-4 py-3">
              {others.length === 0 ? (
                <span className="text-gray-300">—</span>
              ) : (
                <div className="flex flex-wrap gap-1">
                  {others.map((l) => (
                    <span key={l} className="inline-flex items-center text-xs font-medium px-2 py-0.5 rounded-full bg-amber-50 text-amber-700">{l}</span>
                  ))}
                </div>
              )}
            </td>
            <td className="px-4 py-3 text-right">
              <div className="inline-flex items-center gap-1">
                <button onClick={() => onEdit(row)} className="px-3 py-1.5 text-sm text-blue-600 hover:bg-blue-50 rounded-md transition-colors">Edit</button>
                <button onClick={() => onDelete(row)} className="px-3 py-1.5 text-sm text-red-600 hover:bg-red-50 rounded-md transition-colors">Delete</button>
              </div>
            </td>
          </tr>
        );
      })}
    </>
  );
}

// ─── pahinante table ──────────────────────────────────────────────────────────

function PahinanteTable() {
  const [open, setOpen] = useState(true);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [showAdd, setShowAdd] = useState(false);
  const [editRow, setEditRow] = useState(null);
  const [deleteRow, setDeleteRow] = useState(null);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({ name: "" });
  const [error, setError] = useState("");

  useEffect(() => { load(); }, []);

  async function load() {
    const supabase = createClient();
    setLoading(true);
    const { data } = await supabase.from("pahinante_employee").select("*");
    setRows((data ?? []).sort((a, b) => (a.name ?? "").localeCompare(b.name ?? "")));
    setLoading(false);
  }

  function openAdd() { setForm({ name: "" }); setError(""); setShowAdd(true); }
  function openEdit(row) { setForm({ name: row.name ?? "" }); setError(""); setEditRow(row); }

  async function save() {
    const supabase = createClient();
    if (!form.name.trim()) { setError("Name is required."); return; }
    setSaving(true); setError("");
    const payload = { name: form.name.trim() };
    if (editRow) {
      const { error: e } = await supabase.from("pahinante_employee").update(payload).eq("id", editRow.id);
      if (e) { setError(e.message); setSaving(false); return; }
      setEditRow(null);
    } else {
      const { error: e } = await supabase.from("pahinante_employee").insert(payload);
      if (e) { setError(e.message); setSaving(false); return; }
      setShowAdd(false);
    }
    setSaving(false); load();
  }

  async function confirmDelete() {
    const supabase = createClient();
    await supabase.from("pahinante_employee").delete().eq("id", deleteRow.id);
    setDeleteRow(null); load();
  }

  const filtered = rows.filter(
    (r) => (r.name ?? "").toLowerCase().includes(search.toLowerCase())
  );

  return (
    <div className="bg-white text-gray-900 border border-gray-200 rounded-lg shadow-sm overflow-hidden">
      <div
        onClick={() => setOpen((p) => !p)}
        className="flex items-center justify-between px-4 py-3 border-b border-gray-200 bg-gray-50 hover:bg-gray-100 transition-colors cursor-pointer"
      >
        <div className="flex items-center gap-2">
          <span className="text-gray-400 text-[10px]">{open ? "▲" : "▼"}</span>
          <div>
            <h2 className="text-sm font-semibold text-gray-900">Pahinante</h2>
            <p className="text-xs text-gray-400 mt-0.5">{rows.length} pahinante{rows.length !== 1 ? "s" : ""}</p>
          </div>
        </div>
        <div onClick={(e) => e.stopPropagation()}>
          <button onClick={openAdd} className="px-4 py-1.5 bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium rounded-md transition-colors">
            + Add pahinante
          </button>
        </div>
      </div>

      {open && (
        <>
          <div className="flex items-center gap-3 px-4 py-3 border-b border-gray-200 bg-gray-50">
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search by name…"
              className="w-full max-w-sm border border-gray-200 rounded-md px-3 py-1.5 text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
            {search && <button onClick={() => setSearch("")} className="text-sm text-gray-400 hover:text-gray-600 transition-colors">Clear</button>}
            {!loading && <span className="ml-auto text-xs text-gray-400 shrink-0">{filtered.length} {filtered.length === 1 ? "pahinante" : "pahinantes"}</span>}
          </div>

          <table className="w-full text-sm">
            <thead>
              <tr className="bg-gray-50 border-b border-gray-200">
                <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-gray-500">Pahinante</th>
                <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-gray-500">Added</th>
                <th className="text-right px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-gray-500">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {loading ? (
                <tr><td colSpan={3} className="px-4 py-4 text-sm text-gray-400">Loading…</td></tr>
              ) : filtered.length === 0 ? (
                <tr><td colSpan={3} className="px-4 py-8 text-sm text-gray-400 text-center">
                  {search ? `No pahinante matching "${search}"` : "No pahinante yet"}
                </td></tr>
              ) : (
                filtered.map((row) => (
                  <tr key={row.id} className="hover:bg-gray-50 transition-colors">
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2.5">
                        <Avatar name={row.name} />
                        <span className="font-medium text-gray-900">{row.name || "—"}</span>
                      </div>
                    </td>
                    <td className="px-4 py-3 text-gray-500 text-xs">{new Date(row.created_at).toLocaleDateString()}</td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex items-center gap-1">
                        <button onClick={() => openEdit(row)} className="px-3 py-1.5 text-sm text-blue-600 hover:bg-blue-50 rounded-md transition-colors">Edit</button>
                        <button onClick={() => setDeleteRow(row)} className="px-3 py-1.5 text-sm text-red-600 hover:bg-red-50 rounded-md transition-colors">Delete</button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </>
      )}

      {showAdd && (
        <Modal title="Add pahinante" onClose={() => setShowAdd(false)}>
          <FormFields form={form} setForm={setForm} fields={["name"]} error={error} />
          <ModalActions onCancel={() => setShowAdd(false)} onSave={save} saving={saving} />
        </Modal>
      )}
      {editRow && (
        <Modal title="Edit pahinante" onClose={() => setEditRow(null)}>
          <FormFields form={form} setForm={setForm} fields={["name"]} error={error} />
          <ModalActions onCancel={() => setEditRow(null)} onSave={save} saving={saving} />
        </Modal>
      )}
      {deleteRow && (
        <ConfirmModal
          message={`Delete "${deleteRow.name || "this pahinante"}"? This cannot be undone.`}
          onConfirm={confirmDelete}
          onCancel={() => setDeleteRow(null)}
        />
      )}
    </div>
  );
}

// ─── janitor table ────────────────────────────────────────────────────────────

function JanitorTable() {
  const [open, setOpen] = useState(true);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [showAdd, setShowAdd] = useState(false);
  const [editRow, setEditRow] = useState(null);
  const [deleteRow, setDeleteRow] = useState(null);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({ name: "" });
  const [error, setError] = useState("");

  useEffect(() => { load(); }, []);

  async function load() {
    const supabase = createClient();
    setLoading(true);
    const { data } = await supabase.from("janitor_employee").select("*");
    setRows((data ?? []).sort((a, b) => (a.name ?? "").localeCompare(b.name ?? "")));
    setLoading(false);
  }

  function openAdd() { setForm({ name: "" }); setError(""); setShowAdd(true); }
  function openEdit(row) { setForm({ name: row.name ?? "" }); setError(""); setEditRow(row); }

  async function save() {
    const supabase = createClient();
    if (!form.name.trim()) { setError("Name is required."); return; }
    setSaving(true); setError("");
    const payload = { name: form.name.trim() };
    if (editRow) {
      const { error: e } = await supabase.from("janitor_employee").update(payload).eq("id", editRow.id);
      if (e) { setError(e.message); setSaving(false); return; }
      setEditRow(null);
    } else {
      const { error: e } = await supabase.from("janitor_employee").insert(payload);
      if (e) { setError(e.message); setSaving(false); return; }
      setShowAdd(false);
    }
    setSaving(false); load();
  }

  async function confirmDelete() {
    const supabase = createClient();
    await supabase.from("janitor_employee").delete().eq("id", deleteRow.id);
    setDeleteRow(null); load();
  }

  const filtered = rows.filter(
    (r) => (r.name ?? "").toLowerCase().includes(search.toLowerCase())
  );

  return (
    <div className="bg-white text-gray-900 border border-gray-200 rounded-lg shadow-sm overflow-hidden">
      <div
        onClick={() => setOpen((p) => !p)}
        className="flex items-center justify-between px-4 py-3 border-b border-gray-200 bg-gray-50 hover:bg-gray-100 transition-colors cursor-pointer"
      >
        <div className="flex items-center gap-2">
          <span className="text-gray-400 text-[10px]">{open ? "▲" : "▼"}</span>
          <div>
            <h2 className="text-sm font-semibold text-gray-900">Janitors</h2>
            <p className="text-xs text-gray-400 mt-0.5">{rows.length} janitor{rows.length !== 1 ? "s" : ""}</p>
          </div>
        </div>
        <div onClick={(e) => e.stopPropagation()}>
          <button onClick={openAdd} className="px-4 py-1.5 bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium rounded-md transition-colors">
            + Add janitor
          </button>
        </div>
      </div>

      {open && (
        <>
          <div className="flex items-center gap-3 px-4 py-3 border-b border-gray-200 bg-gray-50">
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search by name…"
              className="w-full max-w-sm border border-gray-200 rounded-md px-3 py-1.5 text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
            {search && <button onClick={() => setSearch("")} className="text-sm text-gray-400 hover:text-gray-600 transition-colors">Clear</button>}
            {!loading && <span className="ml-auto text-xs text-gray-400 shrink-0">{filtered.length} {filtered.length === 1 ? "janitor" : "janitors"}</span>}
          </div>

          <table className="w-full text-sm">
            <thead>
              <tr className="bg-gray-50 border-b border-gray-200">
                <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-gray-500">Janitor</th>
                <th className="text-left px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-gray-500">Added</th>
                <th className="text-right px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-gray-500">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {loading ? (
                <tr><td colSpan={3} className="px-4 py-4 text-sm text-gray-400">Loading…</td></tr>
              ) : filtered.length === 0 ? (
                <tr><td colSpan={3} className="px-4 py-8 text-sm text-gray-400 text-center">
                  {search ? `No janitors matching "${search}"` : "No janitors yet"}
                </td></tr>
              ) : (
                filtered.map((row) => (
                  <tr key={row.id} className="hover:bg-gray-50 transition-colors">
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2.5">
                        <Avatar name={row.name} />
                        <span className="font-medium text-gray-900">{row.name || "—"}</span>
                      </div>
                    </td>
                    <td className="px-4 py-3 text-gray-500 text-xs">{new Date(row.created_at).toLocaleDateString()}</td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex items-center gap-1">
                        <button onClick={() => openEdit(row)} className="px-3 py-1.5 text-sm text-blue-600 hover:bg-blue-50 rounded-md transition-colors">Edit</button>
                        <button onClick={() => setDeleteRow(row)} className="px-3 py-1.5 text-sm text-red-600 hover:bg-red-50 rounded-md transition-colors">Delete</button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </>
      )}

      {showAdd && (
        <Modal title="Add janitor" onClose={() => setShowAdd(false)}>
          <FormFields form={form} setForm={setForm} fields={["name"]} error={error} />
          <ModalActions onCancel={() => setShowAdd(false)} onSave={save} saving={saving} />
        </Modal>
      )}
      {editRow && (
        <Modal title="Edit janitor" onClose={() => setEditRow(null)}>
          <FormFields form={form} setForm={setForm} fields={["name"]} error={error} />
          <ModalActions onCancel={() => setEditRow(null)} onSave={save} saving={saving} />
        </Modal>
      )}
      {deleteRow && (
        <ConfirmModal
          message={`Delete "${deleteRow.name || "this janitor"}"? This cannot be undone.`}
          onConfirm={confirmDelete}
          onCancel={() => setDeleteRow(null)}
        />
      )}
    </div>
  );
}

// ─── page ─────────────────────────────────────────────────────────────────────

export default function EmployeePage() {
  return (
    <div className="px-6 py-5 bg-gray-50 min-h-screen">
      <div className="flex justify-between items-start mb-5">
        <div>
          <h1 className="text-xl font-semibold text-gray-900">Employees</h1>
          <p className="text-sm text-gray-500 mt-0.5">Manage monitoring, representative, staff, agent, pahinante, and janitor personnel</p>
        </div>
      </div>

      <div className="space-y-5">
        <MonitoringTable />
        <RepresentativeTable />
        <StaffTable />
        <AgentTable />
        <PahinanteTable />
        <JanitorTable />
      </div>
    </div>
  );
}