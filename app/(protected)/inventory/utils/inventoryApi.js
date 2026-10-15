import { supabase } from "@/lib/supabaseClient";

// Live + history table for each tab. Finished Products rows now carry
// load_bal and return_bal (instead of outgoing_bal); select("*") returns
// them automatically, so no column list needs to change here.
const INVENTORY_TABLES = {
  raw: {
    live: "raw_materials_inventory",
    history: "raw_materials_inventory_history",
  },
  finished: {
    live: "finished_products_inventory",
    history: "finished_products_inventory_history",
  },
  packaging: {
    live: "packaging_inventory",
    history: "packaging_inventory_history",
  },
};

export async function fetchInventory({ tab, date }) {
  const isHistory = date !== "";

  // Unknown tabs fall back to raw materials, as before.
  const tables = INVENTORY_TABLES[tab] ?? INVENTORY_TABLES.raw;
  const table = isHistory ? tables.history : tables.live;

  let query = supabase.from(table).select("*");

  if (isHistory) {
    query = query.eq("inventory_date", date);
  }

  const { data, error } = await query.order("name");

  return { data: error ? [] : data || [] };
}