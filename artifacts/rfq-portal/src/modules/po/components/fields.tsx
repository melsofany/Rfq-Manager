import { useState, useRef, useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { Input } from "@/components/ui/input";
import { ChevronDown } from "lucide-react";

/**
 * Field representative, loaded from the HR employees module.
 *
 * `id` is the HR employee id — the value the server stores on the purchase
 * order. It is never the legacy `representatives` table id.
 */
export type RepresentativeOption = {
  id: number;
  employeeNo: string;
  fullName: string;
  fullNameEn?: string | null;
  jobTitle?: string | null;
  department?: string | null;
  phone?: string | null;
  /** An active field assignment exists, so this employee can receive mobile tasks. */
  isFieldRepresentative: boolean;
  /** Mobile access has been switched on for this employee by an administrator. */
  mobileAccessEnabled: boolean;
  /** Only an active field representative can be given a mobile pickup task. */
  eligibleForMobileTask: boolean;
};

export interface PoItemRow {
  id: string;
  /** Id of the row this line was split from (the group's first row). Unset on the first row. */
  splitGroupId?: string;
  /** Quantity on the sheet for this item, before any split. Same on every row of a group. */
  sheetQty?: string;
  itemId: string | null;
  customerPoItemId: number | null;
  /** Supplier offer line the price came from (price origin). */
  offerItemId?: number | null;
  lineItem: string | null;
  partNo: string | null;
  description: string;
  /** Stored Arabic translation of the description, drawn as a second line. */
  descriptionTranslation?: string | null;
  uom: string | null;
  qty: string;
  unitPrice: string;
  supplierId: string;
  taxIncluded: boolean;
  /** Delivery date agreed with the supplier for this line (YYYY-MM-DD), or ''. */
  promisedDeliveryDate: string;
  /** Supplier quote price this line was filled from (before VAT adjustment). */
  quotedPrice?: string | null;
  /** Whether that supplier quote already included VAT. */
  quotedTaxIncluded?: boolean | null;
  /** RFQ number typed for this line (internal or customer). Never sent to suppliers. */
  rfqNumber: string;
}

/**
 * Eligible field representatives, from the HR employees module.
 *
 * The server decides eligibility (active HR employee, current field assignment)
 * rather than the client, so a representative revoked a minute ago cannot be
 * picked from a stale cache.
 */
export function useRepresentatives() {
  return useQuery<RepresentativeOption[]>({
    queryKey: ["po", "representatives"],
    queryFn: async () => {
      const res = await fetch("/api/po/representatives", { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch representatives");
      return res.json();
    },
    staleTime: 60 * 1000,
  });
}

export function RepresentativeNameInput({
  value,
  onChange,
  onSelect,
  onClear,
  representatives,
}: {
  value: string;
  onChange: (value: string) => void;
  onSelect: (representative: RepresentativeOption) => void;
  onClear: () => void;
  representatives: RepresentativeOption[];
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState(value);
  const containerRef = useRef<HTMLDivElement>(null);

  // Search by name, employee number, or employee id — the three keys section 3A
  // requires.
  const needle = query.trim().toLowerCase();
  const filtered = (
    needle
      ? representatives.filter((rep) =>
          [rep.fullName, rep.fullNameEn, rep.employeeNo, String(rep.id)]
            .filter(Boolean)
            .some((field) => String(field).toLowerCase().includes(needle)),
        )
      : representatives
  ).slice(0, 50);

  useEffect(() => {
    setQuery(value);
  }, [value]);

  useEffect(() => {
    const handleOutsideClick = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handleOutsideClick);
    return () => document.removeEventListener("mousedown", handleOutsideClick);
  }, []);

  const selectRepresentative = (representative: RepresentativeOption) => {
    onChange(representative.fullName);
    onSelect(representative);
    setQuery(representative.fullName);
    setOpen(false);
  };

  return (
    <div ref={containerRef} className="relative">
      <div className="flex">
        <Input
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            onChange(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          placeholder="Select or type the receiving representative name"
          className="rounded-r-none"
        />
        <button
          type="button"
          onClick={() => setOpen((current) => !current)}
          aria-label="Show representatives"
          className="border border-l-0 border-border rounded-r-md px-3 bg-muted hover:bg-muted/80 text-muted-foreground"
        >
          <ChevronDown size={16} />
        </button>
      </div>
      {open && (
        <div className="absolute z-50 mt-1 w-full max-h-56 overflow-y-auto bg-popover border border-border rounded-md shadow-lg">
          {filtered.length === 0 ? (
            <div className="px-3 py-2 text-sm text-muted-foreground">
              لا يوجد موظف مطابق. المندوب يجب أن يكون موظفاً نشطاً في الموارد البشرية.
            </div>
          ) : (
            filtered.map((representative) => (
              <button
                key={representative.id}
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => selectRepresentative(representative)}
                className="w-full text-left px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground border-b border-border/50 last:border-0"
              >
                <span className="flex items-center justify-between gap-2">
                  <span className="font-medium">{representative.fullName}</span>
                  <span className="text-xs text-muted-foreground font-mono">
                    {representative.employeeNo}
                  </span>
                </span>
                <span className="block text-xs text-muted-foreground">
                  {[representative.department, representative.jobTitle].filter(Boolean).join(" · ")}
                </span>
                {representative.phone && (
                  <span className="block text-xs text-muted-foreground" dir="ltr">
                    {representative.phone}
                  </span>
                )}
                {!representative.eligibleForMobileTask && (
                  <span className="block text-xs text-amber-600">
                    ليس مندوباً ميدانياً مُسنداً — لن يُنشأ له أمر استلام
                  </span>
                )}
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}

export function SupplierCombobox({
  value,
  onChange,
  suppliers,
  disabled,
}: {
  value: string;
  onChange: (id: string) => void;
  suppliers: { id: number; name: string }[];
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);

  const selected = suppliers.find((s) => String(s.id) === value);
  const displayValue = open ? query : (selected?.name ?? "");

  const filtered = query
    ? suppliers.filter((s) => s.name.toLowerCase().includes(query.toLowerCase())).slice(0, 50)
    : suppliers.slice(0, 50);

  useEffect(() => {
    function onClickOutside(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
        setQuery("");
      }
    }
    document.addEventListener("mousedown", onClickOutside);
    return () => document.removeEventListener("mousedown", onClickOutside);
  }, []);

  const handleSelect = (id: number) => {
    onChange(String(id));
    setQuery("");
    setOpen(false);
  };
  const handleClear = () => {
    onChange("");
    setQuery("");
    setOpen(false);
  };

  return (
    <div ref={containerRef} className="relative">
      <div className="flex">
        <input
          type="text"
          value={displayValue}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          onFocus={() => {
            setQuery("");
            setOpen(true);
          }}
          disabled={disabled}
          placeholder="Type to search..."
          className="h-7 w-full flex-1 min-w-0 text-xs rounded-l border border-border bg-background px-1.5 disabled:opacity-50 outline-none focus:ring-1 focus:ring-ring"
        />
        {value ? (
          <button
            type="button"
            disabled={disabled}
            onClick={handleClear}
            className="border border-l-0 border-border rounded-r-md px-1.5 bg-muted hover:bg-muted/80 text-muted-foreground disabled:opacity-50"
            title="Clear"
          >
            ×
          </button>
        ) : (
          <button
            type="button"
            disabled={disabled}
            onClick={() => setOpen((o) => !o)}
            className="border border-l-0 border-border rounded-r-md px-1.5 bg-muted hover:bg-muted/80 text-muted-foreground disabled:opacity-50"
          >
            <ChevronDown size={12} />
          </button>
        )}
      </div>
      {open && (
        <ul className="absolute z-50 mt-1 w-full min-w-[180px] max-h-48 overflow-y-auto bg-popover border border-border rounded-md shadow-lg text-xs">
          {filtered.length === 0 ? (
            <li className="px-3 py-2 text-muted-foreground">No suppliers found</li>
          ) : (
            filtered.map((s) => (
              <li
                key={s.id}
                onMouseDown={(e) => {
                  e.preventDefault();
                  handleSelect(s.id);
                }}
                className={`px-3 py-1.5 cursor-pointer hover:bg-accent hover:text-accent-foreground ${String(s.id) === value ? "font-medium bg-accent/50" : ""}`}
              >
                {s.name}
              </li>
            ))
          )}
        </ul>
      )}
    </div>
  );
}

export interface SupplierQuote {
  price: number | null;
  taxIncluded: boolean;
  offerItemId: number | null;
}

/**
 * Fetch a supplier's most recent quoted price for an item (by description / partNo),
 * along with whether that quote included tax (used to pre-check the per-line
 * «شامل الضريبة» checkbox as soon as the supplier is chosen).
 */
export async function fetchSupplierQuote(
  supplierId: number,
  description: string,
  partNo: string | null,
): Promise<SupplierQuote> {
  const params = new URLSearchParams({ supplierId: String(supplierId), description });
  if (partNo) params.append("partNo", partNo);
  try {
    const res = await fetch(`/api/po/supplier-price?${params}`, { credentials: "include" });
    if (!res.ok) return { price: null, taxIncluded: false, offerItemId: null };
    const data = await res.json();
    return {
      price: typeof data.price === "number" ? data.price : null,
      taxIncluded: data.taxIncluded === true,
      offerItemId: typeof data.offerItemId === "number" ? data.offerItemId : null,
    };
  } catch {
    return { price: null, taxIncluded: false, offerItemId: null };
  }
}

export interface RfqOption {
  id: number;
  internalRfqNo: string;
  customerRfqNo: string;
  status: string;
}

/** RFQs eligible for linking to a PO — SENT, QUOTED, and SUCCESS (so one RFQ
 *  can be linked to more than one purchase order). */
export function useRfqOptions() {
  return useQuery<RfqOption[]>({
    queryKey: ["rfq-options-for-po"],
    queryFn: async () => {
      const res = await fetch("/api/rfq", { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch RFQs");
      const all: RfqOption[] = await res.json();
      return all.filter(
        (r) => r.status === "SENT" || r.status === "QUOTED" || r.status === "SUCCESS",
      );
    },
    staleTime: 60 * 1000,
  });
}

/** Searchable type-ahead combobox for picking a linked RFQ. Typing filters by
 *  internal RFQ number or customer RFQ number. */
export function RfqCombobox({
  value,
  onChange,
  rfqs,
  disabled,
}: {
  value: string;
  onChange: (id: string) => void;
  rfqs: RfqOption[];
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);

  const selected = rfqs.find((r) => String(r.id) === value);
  const selectedLabel = selected ? `${selected.internalRfqNo} (${selected.customerRfqNo})` : "";
  const displayValue = open ? query : selectedLabel;

  const filtered = query
    ? rfqs
        .filter((r) =>
          `${r.internalRfqNo} ${r.customerRfqNo}`
            .toLowerCase()
            .includes(query.trim().toLowerCase()),
        )
        .slice(0, 50)
    : rfqs.slice(0, 50);

  useEffect(() => {
    function onClickOutside(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
        setQuery("");
      }
    }
    document.addEventListener("mousedown", onClickOutside);
    return () => document.removeEventListener("mousedown", onClickOutside);
  }, []);

  const handleSelect = (id: number) => {
    onChange(String(id));
    setQuery("");
    setOpen(false);
  };
  const handleClear = () => {
    onChange("");
    setQuery("");
    setOpen(false);
  };

  return (
    <div ref={containerRef} className="relative flex-1">
      <div className="flex">
        <input
          type="text"
          value={displayValue}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          onFocus={() => {
            setQuery("");
            setOpen(true);
          }}
          disabled={disabled}
          placeholder="اكتب للبحث عن طلب تسعير..."
          className="flex-1 min-w-0 text-sm border border-border rounded-r-md bg-background px-3 py-1.5 disabled:opacity-50 outline-none focus:ring-2 focus:ring-ring"
        />
        {value ? (
          <button
            type="button"
            disabled={disabled}
            onClick={handleClear}
            className="border border-r-0 border-border rounded-l-md px-3 bg-muted hover:bg-muted/80 text-muted-foreground disabled:opacity-50"
            title="مسح"
          >
            ×
          </button>
        ) : (
          <button
            type="button"
            disabled={disabled}
            onClick={() => setOpen((o) => !o)}
            className="border border-r-0 border-border rounded-l-md px-3 bg-muted hover:bg-muted/80 text-muted-foreground disabled:opacity-50"
            aria-label="عرض طلبات التسعير"
          >
            <ChevronDown size={16} />
          </button>
        )}
      </div>
      {open && (
        <ul className="absolute z-50 mt-1 w-full max-h-56 overflow-y-auto bg-popover border border-border rounded-md shadow-lg text-sm">
          {filtered.length === 0 ? (
            <li className="px-3 py-2 text-muted-foreground">لا توجد طلبات تسعير مطابقة</li>
          ) : (
            filtered.map((r) => (
              <li
                key={r.id}
                onMouseDown={(e) => {
                  e.preventDefault();
                  handleSelect(r.id);
                }}
                className={`px-3 py-2 cursor-pointer hover:bg-accent hover:text-accent-foreground border-b border-border/50 last:border-0 ${String(r.id) === value ? "font-medium bg-accent/50" : ""}`}
              >
                <span className="block font-mono">{r.internalRfqNo}</span>
                <span className="block text-xs text-muted-foreground">
                  {r.customerRfqNo} — {r.status}
                </span>
              </li>
            ))
          )}
        </ul>
      )}
    </div>
  );
}
