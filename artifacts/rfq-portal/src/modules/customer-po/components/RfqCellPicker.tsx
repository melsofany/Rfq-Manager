import { useState } from "react";
import { ChevronDown, X } from "lucide-react";

export interface RfqOption {
  id: number;
  customerRfqNo: string;
  internalNo: string;
  customerName?: string;
}

/**
 * Per-item customer-RFQ picker for a customer-PO line (عمود «طلب التسعير»).
 *
 * The cell shows ONLY a committed link. A typed number is a search term inside
 * the open dropdown, never a value: the old picker rendered whatever was typed
 * as the cell's value, so a number that was never selected looked exactly like
 * a link. Saving then posted `customerRfqId: null` and the record came back
 * with a dash — the operator had "confirmed" a quote that was never attached.
 *
 * Now: typing resolves to a real selection (exact match on the RFQ number or
 * the internal number, on Enter or on leaving the field), and anything that
 * does not resolve is dropped instead of masquerading as a link.
 */
export function RfqCellPicker({
  rfqs,
  rfqId,
  rfqNo,
  onPick,
}: {
  rfqs?: RfqOption[];
  rfqId: number | null;
  rfqNo: string;
  onPick: (rfq: { id: number; customerRfqNo: string } | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [noMatch, setNoMatch] = useState(false);

  const selected = rfqs?.find((r) => r.id === rfqId);
  // The committed number is the only thing this cell may display.
  const committed = selected ? selected.customerRfqNo : rfqNo;

  const findExact = (text: string) => {
    const t = text.trim().toLowerCase();
    if (!t) return undefined;
    return (rfqs ?? []).find(
      (r) =>
        (r.customerRfqNo ?? "").trim().toLowerCase() === t ||
        (r.internalNo ?? "").trim().toLowerCase() === t,
    );
  };

  const commit = (rfq: { id: number; customerRfqNo: string }) => {
    onPick(rfq);
    setFilter("");
    setNoMatch(false);
    setOpen(false);
  };

  // Commit what was typed if it names a real RFQ, otherwise drop the text so
  // nothing on screen claims a link that does not exist.
  const commitTyped = () => {
    if (!filter.trim()) {
      setNoMatch(false);
      return;
    }
    const hit = findExact(filter);
    if (hit) commit({ id: hit.id, customerRfqNo: hit.customerRfqNo });
    else {
      setFilter("");
      setNoMatch(false);
    }
  };

  const close = () => {
    setFilter("");
    setNoMatch(false);
    setOpen(false);
  };

  const filtered = filter
    ? (rfqs ?? [])
        .filter(
          (r) =>
            (r.customerRfqNo ?? "").toLowerCase().includes(filter.toLowerCase()) ||
            (r.internalNo ?? "").toLowerCase().includes(filter.toLowerCase()),
        )
        .slice(0, 50)
    : (rfqs ?? []).slice(0, 50);

  return (
    <div className="relative">
      <div className="flex">
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            setOpen((o) => !o);
            setNoMatch(false);
          }}
          aria-label="تعديل طلب التسعير"
          className={`flex-1 h-7 text-xs rounded-l-none border px-2 text-start font-mono truncate ${
            noMatch ? "border-destructive" : "border-border"
          } bg-background`}
          dir="ltr"
          title={committed || "لا يوجد طلب تسعير مرتبط"}
        >
          {committed || <span className="text-muted-foreground">—</span>}
        </button>
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            setOpen((o) => !o);
            setNoMatch(false);
          }}
          className="border border-r-0 border-border rounded-r-md px-1 bg-muted hover:bg-muted/80 text-muted-foreground"
          aria-label="فتح قائمة طلبات التسعير"
          title="اختيار طلب تسعير"
        >
          <ChevronDown size={12} />
        </button>
      </div>
      {open && (
        <div className="absolute z-50 mt-1 w-64 bg-popover border border-border rounded-md shadow-md text-xs">
          <input
            autoFocus
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value);
              setNoMatch(false);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                // Never let Enter submit the PO form from this cell.
                e.preventDefault();
                e.stopPropagation();
                const hit = findExact(filter);
                if (hit) commit({ id: hit.id, customerRfqNo: hit.customerRfqNo });
                else setNoMatch(true);
              } else if (e.key === "Escape") {
                e.preventDefault();
                close();
              }
            }}
            onBlur={() => {
              /* Commit (or drop) whatever was typed the moment focus leaves, so a
                 save that follows can never miss a number the operator typed. */
              commitTyped();
              setOpen(false);
            }}
            placeholder="اكتب رقم طلب التسعير ثم Enter"
            className="w-full h-7 px-2 border-b border-border bg-transparent outline-none rounded-t-md"
            dir="ltr"
          />
          <ul className="max-h-48 overflow-y-auto">
            {filtered.length === 0 ? (
              <li className="px-3 py-2 text-muted-foreground">لا توجد طلبات تسعير</li>
            ) : (
              filtered.map((r) => (
                <li
                  key={r.id}
                  className="px-2 py-1 cursor-pointer hover:bg-accent hover:text-accent-foreground"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    commit({ id: r.id, customerRfqNo: r.customerRfqNo });
                  }}
                >
                  <div className="font-mono font-medium" dir="ltr">
                    {r.customerRfqNo}
                  </div>
                  <div className="text-muted-foreground text-[10px]">{r.internalNo}</div>
                </li>
              ))
            )}
          </ul>
          {noMatch && (
            <div className="px-2 py-1 text-[10px] text-destructive border-t border-border">
              لا يوجد طلب تسعير بهذا الرقم — اكتبه كاملاً أو اختره من القائمة
            </div>
          )}
          {committed && (
            <button
              type="button"
              className="flex items-center gap-1 w-full px-2 py-1 text-[10px] text-muted-foreground border-t border-border hover:text-destructive"
              onMouseDown={(e) => {
                e.preventDefault();
                onPick(null);
                setFilter("");
                setNoMatch(false);
                setOpen(false);
              }}
            >
              <X size={10} /> إزالة الربط
            </button>
          )}
        </div>
      )}
    </div>
  );
}
