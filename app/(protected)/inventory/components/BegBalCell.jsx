"use client";

import { useState, useEffect } from "react";

// Editable Beginning Balance cell. Use it in InventoryTable in place of the
// plain beg_bal <td> content:
//
//   <td className="px-3 py-1.5 text-right" onClick={(e) => e.stopPropagation()}>
//     <BegBalCell
//       value={item.beg_bal}
//       disabled={!canEditBegBal || item._discontinued}
//       onCommit={(v) => onEditBegBal?.(item, v)}
//     />
//   </td>
//
// (stopPropagation keeps a click on the input from opening the row's
// manipulation panel.) InventoryTable must accept the new props
// `onEditBegBal` and `canEditBegBal` and pass them through from the page.

export default function BegBalCell({ value, disabled = false, onCommit }) {
  const [text, setText] = useState(String(value ?? 0));

  useEffect(() => { setText(String(value ?? 0)); }, [value]);

  if (disabled) return <span>{Number(value ?? 0).toLocaleString()}</span>;

  async function commit() {
    if (Number(text) === Number(value ?? 0)) return;
    const ok = await onCommit?.(text);
    if (ok === false) setText(String(value ?? 0)); // rejected: show the old value
  }

  return (
    <input
      type="number"
      min="0"
      step="1"
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        if (e.key === "Escape") { setText(String(value ?? 0)); e.currentTarget.blur(); }
      }}
      className="w-24 text-right text-sm text-black border border-gray-200 rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-blue-500"
    />
  );
}