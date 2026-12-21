import { useState, useRef, useEffect } from "react";
import { Link, useLocation } from "wouter";
import { useQueryClient, useQuery } from "@tanstack/react-query";
import {
  useCreatePurchaseOrder,
  useListSuppliers,
  getListPurchaseOrdersQueryKey,
  getListSuppliersQueryKey,
} from "@workspace/api-client-react";
import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ArrowLeft, ChevronDown, Loader2, Scissors, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useDataEntrySession } from "@/hooks/use-data-entry-session";
import { useAuth } from "@/contexts/AuthContext";
import { getApiErrorMessage } from "@/lib/api-error";
import { canEditPurchaseOrders } from "@/lib/permissions";
import { applyTaxToggle, applyManualPrice, needsVatConfirm } from "../vat";
import { VatPriceConfirm } from "../components/VatPriceConfirm";
import {
  SupplierCombobox,
  RepresentativeNameInput,
  useRepresentatives,
  fetchSupplierQuote,
  type PoItemRow,
} from "../components/fields";

interface RfqLinkNotice {
  lineIndex: number;
  poItemId: number;
  status: "linked" | "suggested" | "unresolved";
  rfqNo?: string;
  warnings: string[];
  candidates: { rfqItemId: number; basis: string | null; uomMatch: boolean }[];
  reason?: string;
}

const WARNING_TEXT: Record<string, string> = {
  uom_mismatch: "وحدة القياس مختلفة عن طلب التسعير",
  qty_exceeds_remaining: "الكمية أكبر من المتبقي في طلب التسعير",
  ambiguous: "أكتر من بند في طلب التسعير ينطبق على البند",
  over_purchased: "الكمية المشتراة أكبر من المطلوب",
  under_purchased: "الكمية المشتراة أقل من المطلوب",
};

const REASON_TEXT: Record<string, string> = {
  no_rfq_found: "رقم طلب التسعير غير موجود",
  rfq_has_no_items: "طلب التسعير ده مفيهوش بنود",
  rfq_number_ambiguous: "رقم العميل ده موجود في أكتر من طلب، اكتب الرقم الداخلي بدله",
  no_matching_line: "مفيش بند مطابق في طلب التسعير",
  rfq_item_not_found: "البند المحدد غير موجود",
};

interface SheetItem {
  itemId: string | null;
  customerPoItemId?: number | null;
  lineItem: string | null;
  partNo: string | null;
  description: string;
  descriptionTranslation?: string | null;
  uom: string | null;
  qty: number | null;
  referencePrice: number | null;
  poNo: string;
}

function useSheetPoNumbers() {
  return useQuery<{ poNumbers: string[] }>({
    queryKey: ["sheet-po-numbers"],
    queryFn: async () => {
      const res = await fetch("/api/po/sheets/po-numbers", { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch PO numbers");
      return res.json();
    },
    staleTime: 5 * 60 * 1000,
  });
}

interface CustomerPoSuggestion {
  value: string;
  label: string;
  internalNo: string;
  customerName: string | null;
  status: string;
}

function useCustomerPoNumbers() {
  return useQuery<{ poNumbers: CustomerPoSuggestion[] }>({
    queryKey: ["customer-po-numbers"],
    queryFn: async () => {
      const res = await fetch("/api/po/customer-po-numbers", { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch customer PO numbers");
      return res.json();
    },
    staleTime: 5 * 60 * 1000,
  });
}

// Merge sheet PO numbers and customer PO numbers into one deduped list. Items
// present in both (a PO both in the sheet and entered on /customer-po) keep
// the richer customer-PO entry so its internalNo/customerName show in the
// dropdown.
function useMergedPoSuggestions(): CustomerPoSuggestion[] {
  const { data: sheetPoNumbers } = useSheetPoNumbers();
  const { data: customerPoNumbers } = useCustomerPoNumbers();
  const customer = customerPoNumbers?.poNumbers ?? [];
  const byValue = new Map<string, CustomerPoSuggestion>();
  for (const s of customer) byValue.set(s.value.toLowerCase(), s);
  for (const num of sheetPoNumbers?.poNumbers ?? []) {
    const key = num.toLowerCase();
    if (!byValue.has(key)) {
      byValue.set(key, {
        value: num,
        label: num,
        internalNo: "",
        customerName: null,
        status: "",
      });
    }
  }
  return Array.from(byValue.values());
}

function PoNumberCombobox({
  value,
  onChange,
  suggestions,
}: {
  value: string;
  onChange: (v: string) => void;
  suggestions: CustomerPoSuggestion[];
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState(value);
  const containerRef = useRef<HTMLDivElement>(null);

  const filtered = filter
    ? suggestions.filter((s) => s.value.toLowerCase().includes(filter.toLowerCase())).slice(0, 50)
    : suggestions.slice(0, 50);

  useEffect(() => {
    setFilter(value);
  }, [value]);

  useEffect(() => {
    function onClick(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, []);

  return (
    <div ref={containerRef} className="relative">
      <div className="flex">
        <Input
          value={filter}
          onChange={(e) => {
            setFilter(e.target.value);
            onChange(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          placeholder="e.g. PO-10023"
          required
          className="rounded-r-none"
        />
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          className="border border-l-0 border-border rounded-r-md px-2 bg-muted hover:bg-muted/80 text-muted-foreground"
        >
          <ChevronDown size={14} />
        </button>
      </div>
      {open && filtered.length > 0 && (
        <ul className="absolute z-50 mt-1 w-full max-h-60 overflow-y-auto bg-popover border border-border rounded-md shadow-md text-sm">
          {filtered.map((s) => (
            <li
              key={s.value + s.internalNo}
              className="px-3 py-1.5 cursor-pointer hover:bg-accent hover:text-accent-foreground"
              onMouseDown={(e) => {
                e.preventDefault();
                onChange(s.value);
                setFilter(s.value);
                setOpen(false);
              }}
            >
              <div className="font-medium" dir="ltr">
                {s.value}
              </div>
              {s.internalNo || s.customerName ? (
                <div className="text-xs text-muted-foreground">
                  {s.internalNo}
                  {s.customerName ? ` · ${s.customerName}` : ""}
                  {s.status ? ` · ${s.status}` : ""}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export default function NewPurchaseOrderPage() {
  const [, navigate] = useLocation();
  const queryClient = useQueryClient();
  const { employee } = useAuth();
  const { endSession } = useDataEntrySession("supplier_po");
  // Every write under /api/po needs `purchase-orders:edit`. Without it the form
  // could be filled to the end and only then refused with a bare 403, which the
  // screen showed as «Something went wrong» — so it is not offered at all.
  const mayCreatePo = canEditPurchaseOrders(employee?.role, employee?.permissions);

  const [sheetPoNo, setSheetPoNo] = useState("");
  const [lookupQuery, setLookupQuery] = useState("");
  const [receiverName, setReceiverName] = useState("");
  const [receiverPhone, setReceiverPhone] = useState("");
  // HR employee id of the chosen representative. Null means "typed by hand" —
  // the server then creates no mobile task, which the field above warns about.
  const [representativeHrEmployeeId, setRepresentativeHrEmployeeId] = useState<number | null>(null);
  const [notes, setNotes] = useState("");

  const [isLookingUp, setIsLookingUp] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);

  const [items, setItems] = useState<PoItemRow[]>([]);
  const [linkNotices, setLinkNotices] = useState<RfqLinkNotice[] | null>(null);
  const submittedDescriptionsRef = useRef<string[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [priceLoadingIds, setPriceLoadingIds] = useState<Set<string>>(new Set());

  const suggestions = useMergedPoSuggestions();
  const { data: representativesData } = useRepresentatives();
  const representatives = representativesData ?? [];

  const { data: suppliers } = useListSuppliers(
    {},
    { query: { queryKey: getListSuppliersQueryKey({}) } },
  );
  const activeSuppliers = (suppliers ?? []).filter((s) => s.isActive);

  const createMutation = useCreatePurchaseOrder({
    mutation: {
      onSuccess: (po) => {
        queryClient.invalidateQueries({ queryKey: getListPurchaseOrdersQueryKey() });
        endSession(po.id);
        const reports = (po as unknown as { rfqLinks?: RfqLinkNotice[] }).rfqLinks ?? [];
        const notices = reports.filter((r) => r.status !== "linked");
        if (notices.length > 0) {
          setLinkNotices(notices);
          return;
        }
        navigate(`/purchase-orders`);
      },
    },
  });

  const handleLookup = async () => {
    if (!lookupQuery) return;
    setLookupError(null);
    setIsLookingUp(true);
    try {
      const url = `/api/po/lookup/${encodeURIComponent(lookupQuery)}`;
      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setLookupError(err.details ?? err.error ?? "Lookup failed");
        return;
      }
      const data: SheetItem[] = await res.json();
      if (data.length > 0) {
        const mapped: PoItemRow[] = data.map((item, idx) => ({
          id: `${idx}`,
          itemId: item.itemId,
          customerPoItemId: item.customerPoItemId ?? null,
          lineItem: item.lineItem,
          partNo: item.partNo,
          description: item.description,
          descriptionTranslation: item.descriptionTranslation ?? null,
          uom: item.uom,
          qty: item.qty != null ? String(item.qty) : "",
          sheetQty: item.qty != null ? String(item.qty) : "",
          unitPrice: item.referencePrice != null ? String(item.referencePrice) : "",
          supplierId: "",
          taxIncluded: false,
          promisedDeliveryDate: "",
          rfqNumber: "",
        }));
        setItems(mapped);
        setSelectedIds(new Set(mapped.map((m) => m.id)));
        setSheetPoNo(lookupQuery);
      } else {
        setItems([]);
        setSelectedIds(new Set());
        setLookupError(`No items found for purchase order "${lookupQuery}".`);
      }
    } catch {
      setLookupError("Network error — could not reach the server.");
    } finally {
      setIsLookingUp(false);
    }
  };

  const toggleAll = () => {
    if (selectedIds.size === items.length) setSelectedIds(new Set());
    else setSelectedIds(new Set(items.map((i) => i.id)));
  };

  const toggleOne = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  // ── Split one sheet line across several suppliers ─────────────────────────
  // A split line is a copy of the original row with its own supplier and qty.
  // All rows of one item share splitGroupId (the first row's id).
  const groupKey = (i: PoItemRow) => i.splitGroupId ?? i.id;
  const roundQty = (n: number) => Math.round(n * 10000) / 10000;

  const splitItem = (id: string) => {
    setItems((prev) => {
      const row = prev.find((i) => i.id === id);
      if (!row) return prev;
      const gid = groupKey(row);
      const group = prev.filter((i) => groupKey(i) === gid);
      const total = parseFloat(row.sheetQty ?? row.qty) || 0;
      const assigned = group.reduce((sum, i) => sum + (parseFloat(i.qty) || 0), 0);
      const left = Math.max(0, roundQty(total - assigned));
      const copy: PoItemRow = {
        ...row,
        id: `${gid}-s${Date.now()}`,
        splitGroupId: gid,
        supplierId: "",
        unitPrice: "",
        offerItemId: null,
        quotedPrice: null,
        quotedTaxIncluded: null,
        taxIncluded: false,
        promisedDeliveryDate: "",
        qty: String(left),
      };
      let lastIdx = -1;
      prev.forEach((i, k) => {
        if (groupKey(i) === gid) lastIdx = k;
      });
      const next = [...prev];
      next.splice(lastIdx + 1, 0, copy);
      setSelectedIds((sel) => new Set(sel).add(copy.id));
      return next;
    });
  };

  // The selected parts of one item can never add up to more than the item's
  // total quantity: a value that would go over the total is capped at the room left.
  const updateQty = (id: string, qty: string) => {
    setItems((prev) => {
      const row = prev.find((i) => i.id === id);
      if (!row) return prev;
      const gid = groupKey(row);
      const total = parseFloat(row.sheetQty ?? row.qty) || 0;
      const others = prev
        .filter((i) => i.id !== id && groupKey(i) === gid && selectedIds.has(i.id))
        .reduce((sum, i) => sum + (parseFloat(i.qty) || 0), 0);
      const room = Math.max(0, roundQty(total - others));
      const wanted = parseFloat(qty);
      let value = qty;
      if (!Number.isNaN(wanted) && wanted > room) {
        value = String(room);
        toast.error(`مجموع الكميات لا يمكن أن يتجاوز كمية البند (${roundQty(total)})`);
      }
      return prev.map((i) => (i.id === id ? { ...i, qty: value } : i));
    });
  };

  // Groups with more than one line: selected lines must add up to the sheet qty.
  const splitGroups = (() => {
    const map = new Map<
      string,
      { description: string; total: number; sum: number; lines: number }
    >();
    for (const i of items) {
      if (!selectedIds.has(i.id)) continue;
      const k = groupKey(i);
      const g = map.get(k) ?? {
        description: i.description,
        total: parseFloat(i.sheetQty ?? i.qty) || 0,
        sum: 0,
        lines: 0,
      };
      g.sum += parseFloat(i.qty) || 0;
      g.lines += 1;
      map.set(k, g);
    }
    return [...map.values()].filter((g) => g.lines > 1);
  })();
  const badSplits = splitGroups.filter((g) => roundQty(g.sum) !== roundQty(g.total));
  const splitLineCount = (i: PoItemRow) => items.filter((x) => groupKey(x) === groupKey(i)).length;

  const removeItem = (id: string) => {
    setItems((prev) => prev.filter((i) => i.id !== id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
    setPriceLoadingIds((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  };

  // Price typed on a tax-marked line awaiting the buyer's VAT answer. A ref guards
  // the answer so the dialog's own close event cannot apply a second answer.
  const vatRef = useRef<{ id: string; typed: string } | null>(null);
  const [vatRequest, setVatRequest] = useState<{ id: string; typed: string } | null>(null);
  const askVat = (id: string, typed: string) => {
    vatRef.current = { id, typed };
    setVatRequest({ id, typed });
  };
  const answerVat = (exclusive: boolean) => {
    const req = vatRef.current;
    if (!req) return;
    vatRef.current = null;
    setVatRequest(null);
    setItems((prev) =>
      prev.map((i) => (i.id === req.id ? applyManualPrice(i, req.typed, exclusive) : i)),
    );
  };

  const updateUnitPrice = (id: string, unitPrice: string) =>
    setItems((prev) => prev.map((i) => (i.id === id ? { ...i, unitPrice } : i)));

  const updateDeliveryDate = (id: string, promisedDeliveryDate: string) =>
    setItems((prev) => prev.map((i) => (i.id === id ? { ...i, promisedDeliveryDate } : i)));

  const updateTaxIncluded = (id: string, taxIncluded: boolean) =>
    setItems((prev) => prev.map((i) => (i.id === id ? applyTaxToggle(i, taxIncluded) : i)));

  const confirmRfqSuggestion = async (notice: RfqLinkNotice, rfqItemId: number) => {
    const res = await fetch(`/api/po/items/${notice.poItemId}/rfq-allocations`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rfqItemId }),
    });
    if (!res.ok) return;
    setLinkNotices((prev) =>
      (prev ?? []).map((n) =>
        n.lineIndex === notice.lineIndex
          ? ({ ...n, status: "linked", candidates: [], rfqItemId } as RfqLinkNotice)
          : n,
      ),
    );
  };

  const updateRfqNumber = (id: string, rfqNumber: string) =>
    setItems((prev) => prev.map((i) => (i.id === id ? { ...i, rfqNumber } : i)));

  const updateSupplier = (id: string, supplierId: string) => {
    setItems((prev) =>
      prev.map((i) => (i.id === id ? { ...i, supplierId, unitPrice: "", offerItemId: null } : i)),
    );
    if (supplierId) {
      const item = items.find((i) => i.id === id);
      if (item) {
        setPriceLoadingIds((prev) => new Set([...prev, id]));
        fetchSupplierQuote(parseInt(supplierId, 10), item.description, item.partNo)
          .then((quote) => {
            setItems((prev) =>
              prev.map((i) =>
                i.id === id
                  ? {
                      ...i,
                      unitPrice: quote.price != null ? String(quote.price) : "",
                      taxIncluded: quote.taxIncluded,
                      quotedPrice: quote.price != null ? String(quote.price) : null,
                      quotedTaxIncluded: quote.taxIncluded,
                      offerItemId: quote.offerItemId,
                    }
                  : i,
              ),
            );
          })
          .finally(() => {
            setPriceLoadingIds((prev) => {
              const next = new Set(prev);
              next.delete(id);
              return next;
            });
          });
      }
    }
  };

  // Live totals summary
  const selectedItems = items.filter((i) => selectedIds.has(i.id));
  const grandTotal = selectedItems.reduce((sum, i) => {
    const qty = parseFloat(i.qty) || 0;
    const price = parseFloat(i.unitPrice) || 0;
    return sum + qty * price;
  }, 0);
  const vatTotal = selectedItems.reduce((sum, i) => {
    if (!i.taxIncluded) return sum;
    const qty = parseFloat(i.qty) || 0;
    const price = parseFloat(i.unitPrice) || 0;
    const lineTotal = qty * price;
    return sum + (lineTotal - lineTotal / 1.14);
  }, 0);
  const preTaxTotal = grandTotal - vatTotal;
  const hasAnyPrice = selectedItems.some((i) => parseFloat(i.unitPrice) > 0);
  const hasTaxItems = selectedItems.some((i) => i.taxIncluded && parseFloat(i.unitPrice) > 0);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!sheetPoNo) return;
    const chosen = items.filter((i) => selectedIds.has(i.id));
    if (chosen.length === 0) return;
    if (badSplits.length > 0) {
      const g = badSplits[0];
      toast.error(
        `مجموع الكميات الموزعة على الموردين (${roundQty(g.sum)}) لازم يساوي كمية البند (${roundQty(g.total)}): ${g.description}`,
      );
      return;
    }
    submittedDescriptionsRef.current = chosen.map((i) => i.description);
    createMutation.mutate({
      data: {
        sheetPoNo,
        receiverName: receiverName || undefined,
        receiverPhone: receiverPhone || undefined,
        representativeHrEmployeeId: representativeHrEmployeeId ?? undefined,
        notes: notes || undefined,
        items: chosen.map((i) => ({
          itemId: i.itemId || undefined,
          customerPoItemId: i.customerPoItemId ?? undefined,
          offerItemId: i.offerItemId ?? undefined,
          lineItem: i.lineItem || undefined,
          partNo: i.partNo || undefined,
          description: i.description,
          uom: i.uom || undefined,
          qty: i.qty ? parseFloat(i.qty) : undefined,
          referencePrice: i.unitPrice ? parseFloat(i.unitPrice) : undefined,
          supplierId: i.supplierId ? parseInt(i.supplierId, 10) : undefined,
          taxIncluded: i.taxIncluded,
          promisedDeliveryDate: i.promisedDeliveryDate || null,
          rfqNumber: i.rfqNumber.trim() || undefined,
        })),
      },
    });
  };

  const allSelected = items.length > 0 && selectedIds.size === items.length;
  const selectedCount = selectedIds.size;

  if (!mayCreatePo) {
    return (
      <Layout>
        <div className="p-4 sm:p-6 max-w-3xl space-y-4">
          <Link href="/purchase-orders">
            <a className="text-muted-foreground hover:text-foreground">
              <ArrowLeft size={18} />
            </a>
          </Link>
          <div className="bg-card border border-border rounded-lg p-6 space-y-2">
            <h1 className="text-lg font-bold text-foreground">New Purchase Order</h1>
            <p className="text-sm text-foreground">ليس لديك صلاحية إنشاء أوامر الشراء.</p>
            <p className="text-sm text-muted-foreground">
              You do not have permission to create purchase orders. Ask an administrator to grant
              «أوامر الشراء ← تعديل» from the permissions screen.
            </p>
          </div>
        </div>
      </Layout>
    );
  }

  return (
    <Layout>
      <VatPriceConfirm typed={vatRequest?.typed ?? null} onAnswer={answerVat} />
      <div className="p-4 sm:p-6 max-w-6xl space-y-6">
        <div className="flex items-center gap-3">
          <Link href="/purchase-orders">
            <a className="text-muted-foreground hover:text-foreground">
              <ArrowLeft size={18} />
            </a>
          </Link>
          <div>
            <h1 className="text-xl font-bold text-foreground">New Purchase Order</h1>
            <p className="text-muted-foreground text-sm">
              Create a purchase order from a PO number
            </p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="space-y-6">
          <div className="bg-card border border-border rounded-lg p-4 space-y-3">
            <Label>رقم أمر الشراء</Label>
            <div className="flex gap-2">
              <div className="flex-1">
                <PoNumberCombobox
                  value={lookupQuery}
                  onChange={setLookupQuery}
                  suggestions={suggestions}
                />
              </div>
              <Button type="button" onClick={handleLookup} disabled={isLookingUp || !lookupQuery}>
                {isLookingUp ? "Searching..." : "Fetch items"}
              </Button>
            </div>
            {lookupError && <p className="text-sm text-red-600">{lookupError}</p>}
          </div>

          {items.length > 0 && (
            <>
              <div className="bg-card border border-border rounded-lg overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="bg-muted/30 border-b border-border text-left">
                        <th className="px-3 py-2.5">
                          <input
                            type="checkbox"
                            checked={allSelected}
                            readOnly
                            className="cursor-pointer"
                            onClick={toggleAll}
                          />
                        </th>
                        <th className="px-2 py-2.5 text-muted-foreground text-xs font-medium">
                          Line item
                        </th>
                        <th className="px-2 py-2.5 text-muted-foreground text-xs font-medium">
                          Part no.
                        </th>
                        <th className="px-2 py-2.5 text-muted-foreground text-xs font-medium">
                          Description
                        </th>
                        <th className="px-2 py-2.5 text-muted-foreground text-xs font-medium">
                          UOM
                        </th>
                        <th className="px-2 py-2.5 text-muted-foreground text-xs font-medium">
                          Qty (PO)
                        </th>
                        <th className="px-2 py-2.5 text-muted-foreground text-xs font-medium min-w-[130px]">
                          رقم طلب التسعير
                        </th>
                        <th className="px-2 py-2.5 text-muted-foreground text-xs font-medium min-w-[160px]">
                          Supplier
                        </th>
                        <th className="px-2 py-2.5 text-muted-foreground text-xs font-medium min-w-[120px]">
                          Unit price
                        </th>
                        <th className="px-2 py-2.5 text-muted-foreground text-xs font-medium">
                          تاريخ التسليم
                        </th>
                        <th
                          className="px-2 py-2.5 text-muted-foreground text-xs font-medium text-center"
                          title="السعر شامل ضريبة القيمة المضافة 14%"
                        >
                          شامل ض.ق.م
                        </th>
                        <th className="px-2 py-2.5" />
                      </tr>
                    </thead>
                    <tbody>
                      {items.map((row) => (
                        <tr
                          key={row.id}
                          className={`border-b border-border last:border-0 hover:bg-muted/20 ${row.taxIncluded && selectedIds.has(row.id) ? "bg-green-50/40 dark:bg-green-950/20" : ""}`}
                        >
                          <td className="px-3 py-2 text-center">
                            <input
                              type="checkbox"
                              checked={selectedIds.has(row.id)}
                              onChange={() => toggleOne(row.id)}
                              className="cursor-pointer"
                            />
                          </td>
                          <td className="px-2 py-1.5 text-xs">{row.lineItem || "—"}</td>
                          <td className="px-2 py-1.5 text-xs">{row.partNo || "—"}</td>
                          <td className="px-2 py-1.5 text-xs max-w-[220px]">
                            <div>{row.description}</div>
                            {row.descriptionTranslation && (
                              <div
                                className="mt-0.5 text-[11px] leading-snug text-muted-foreground"
                                dir="auto"
                              >
                                {row.descriptionTranslation}
                              </div>
                            )}
                          </td>
                          <td className="px-2 py-1.5 text-xs">{row.uom || "—"}</td>
                          <td className="px-2 py-1.5 text-xs font-medium">
                            {splitLineCount(row) > 1 ? (
                              <Input
                                type="number"
                                min="0"
                                step="any"
                                value={row.qty}
                                onChange={(e) => updateQty(row.id, e.target.value)}
                                disabled={!selectedIds.has(row.id)}
                                className="h-7 text-xs w-20 disabled:opacity-50"
                              />
                            ) : (
                              row.qty || "—"
                            )}
                          </td>
                          <td className="px-2 py-1.5">
                            <Input
                              value={row.rfqNumber}
                              onChange={(e) => updateRfqNumber(row.id, e.target.value)}
                              disabled={!selectedIds.has(row.id)}
                              placeholder="داخلي أو رقم العميل"
                              dir="ltr"
                              className="h-7 text-xs w-36 disabled:opacity-50"
                            />
                          </td>
                          <td className="px-2 py-1.5">
                            <SupplierCombobox
                              value={row.supplierId}
                              onChange={(id) => updateSupplier(row.id, id)}
                              suppliers={activeSuppliers}
                              disabled={!selectedIds.has(row.id)}
                            />
                          </td>
                          <td className="px-2 py-1.5">
                            {priceLoadingIds.has(row.id) ? (
                              <div className="flex items-center gap-1 text-xs text-muted-foreground h-7 px-1.5">
                                <Loader2 size={11} className="animate-spin" />
                                <span>Loading...</span>
                              </div>
                            ) : (
                              <Input
                                type="number"
                                min="0"
                                step="0.01"
                                value={row.unitPrice}
                                onChange={(e) => updateUnitPrice(row.id, e.target.value)}
                                onBlur={() => {
                                  if (needsVatConfirm(row, row.unitPrice))
                                    askVat(row.id, row.unitPrice);
                                }}
                                disabled={!selectedIds.has(row.id)}
                                placeholder={row.supplierId ? "No offer found" : "—"}
                                className="h-7 text-xs w-28 disabled:opacity-50"
                              />
                            )}
                          </td>
                          <td className="px-2 py-1.5">
                            <input
                              type="date"
                              value={row.promisedDeliveryDate}
                              onChange={(e) => updateDeliveryDate(row.id, e.target.value)}
                              disabled={!selectedIds.has(row.id)}
                              className="h-7 text-xs w-36 rounded border border-border bg-background px-1.5 disabled:opacity-50"
                            />
                          </td>
                          {/* Tax included checkbox */}
                          <td className="px-2 py-1.5 text-center">
                            <input
                              type="checkbox"
                              checked={row.taxIncluded}
                              onChange={(e) => updateTaxIncluded(row.id, e.target.checked)}
                              disabled={!selectedIds.has(row.id)}
                              className="cursor-pointer h-4 w-4 accent-green-600 disabled:opacity-40"
                              title="السعر شامل ضريبة القيمة المضافة 14%"
                            />
                          </td>
                          <td className="px-2 py-1.5 text-center whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => splitItem(row.id)}
                              disabled={!selectedIds.has(row.id)}
                              title="تقسيم الكمية على مورد آخر"
                              className="text-muted-foreground hover:text-foreground disabled:opacity-30 mr-2"
                            >
                              <Scissors size={14} />
                            </button>
                            <button
                              type="button"
                              onClick={() => removeItem(row.id)}
                              className="text-muted-foreground hover:text-destructive"
                            >
                              <Trash2 size={14} />
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Totals summary */}
                {hasAnyPrice && (
                  <div className="border-t border-border bg-muted/10 px-4 py-3 flex flex-col items-end gap-1 text-sm">
                    {hasTaxItems && (
                      <>
                        <div className="flex gap-6 text-muted-foreground text-xs">
                          <span>الإجمالي قبل الضريبة</span>
                          <span className="font-medium text-foreground tabular-nums">
                            {preTaxTotal.toLocaleString("en-US", {
                              minimumFractionDigits: 2,
                              maximumFractionDigits: 2,
                            })}
                          </span>
                        </div>
                        <div className="flex gap-6 text-muted-foreground text-xs">
                          <span>ضريبة القيمة المضافة (14%)</span>
                          <span className="font-medium text-green-700 tabular-nums">
                            +{" "}
                            {vatTotal.toLocaleString("en-US", {
                              minimumFractionDigits: 2,
                              maximumFractionDigits: 2,
                            })}
                          </span>
                        </div>
                      </>
                    )}
                    <div className="flex gap-6 text-sm font-semibold">
                      <span>{hasTaxItems ? "الإجمالي الكلي" : "الإجمالي"}</span>
                      <span className="tabular-nums">
                        {grandTotal.toLocaleString("en-US", {
                          minimumFractionDigits: 2,
                          maximumFractionDigits: 2,
                        })}
                      </span>
                    </div>
                  </div>
                )}

                <div className="px-4 py-2 border-t border-border bg-muted/5 text-xs text-muted-foreground">
                  Unit prices auto-filled from supplier's latest offer. Check{" "}
                  <strong>شامل ض.ق.م</strong> if the price already includes 14% VAT.
                </div>
              </div>

              <div className="bg-card border border-border rounded-lg p-4 grid sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <Label>
                    المندوب المسؤول{" "}
                    <span className="text-xs text-muted-foreground">
                      (من الموارد البشرية — يُنشأ أمر الاستلام تلقائياً)
                    </span>
                  </Label>
                  <RepresentativeNameInput
                    value={receiverName}
                    onChange={setReceiverName}
                    onSelect={(representative) => {
                      setRepresentativeHrEmployeeId(representative.id);
                      if (representative.phone) setReceiverPhone(representative.phone);
                    }}
                    onClear={() => setRepresentativeHrEmployeeId(null)}
                    representatives={representatives}
                  />
                  {representativeHrEmployeeId == null && receiverName.trim() !== "" && (
                    <p className="text-xs text-amber-600">
                      اكتب اسماً أو اختر مندوباً من القائمة. بدون اختيار موظف من الموارد البشرية لن
                      يُنشأ أمر استلام في تطبيق الميدان.
                    </p>
                  )}
                </div>
                <div className="space-y-1.5">
                  <Label>هاتف المندوب</Label>
                  <Input
                    value={receiverPhone}
                    onChange={(e) => setReceiverPhone(e.target.value)}
                    placeholder="Phone number"
                  />
                </div>
                <div className="space-y-1.5 sm:col-span-2">
                  <Label>Notes</Label>
                  <Input
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="Optional notes"
                  />
                </div>
              </div>

              {linkNotices && linkNotices.length > 0 && (
                <div className="rounded border border-amber-300 bg-amber-50/60 dark:bg-amber-950/20 p-3 space-y-2 text-sm">
                  <div className="font-medium">بعض البنود محتاجة مراجعة الربط بطلب التسعير</div>
                  {linkNotices.map((n) => (
                    <div key={n.lineIndex} className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-medium max-w-[280px] truncate">
                        {submittedDescriptionsRef.current[n.lineIndex] ?? `بند ${n.lineIndex + 1}`}
                      </span>
                      {n.status === "linked" ? (
                        <span className="text-green-700 dark:text-green-400">تم الربط</span>
                      ) : n.status === "suggested" ? (
                        n.candidates.map((c) => (
                          <button
                            key={c.rfqItemId}
                            type="button"
                            onClick={() => confirmRfqSuggestion(n, c.rfqItemId)}
                            className="px-2 py-0.5 rounded border border-border hover:bg-accent"
                          >
                            تأكيد الربط بطلب {n.rfqNo ?? c.rfqItemId}
                          </button>
                        ))
                      ) : (
                        <span className="text-destructive">
                          {REASON_TEXT[n.reason ?? ""] ?? "لم يتم الربط"}
                        </span>
                      )}
                      {n.warnings.map((w) => (
                        <span key={w} className="text-amber-700 dark:text-amber-400">
                          ⚠ {WARNING_TEXT[w] ?? w}
                        </span>
                      ))}
                    </div>
                  ))}
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => navigate(`/purchase-orders`)}
                  >
                    متابعة إلى أوامر الشراء
                  </Button>
                </div>
              )}

              <div className="flex flex-col-reverse sm:flex-row gap-3 sm:justify-end sm:items-center">
                <p className="text-sm text-muted-foreground sm:mr-auto">
                  {selectedCount} item{selectedCount !== 1 ? "s" : ""} selected
                </p>
                <Link href="/purchase-orders">
                  <a className="inline-flex items-center px-4 py-2 text-sm rounded border border-border text-muted-foreground hover:text-foreground">
                    Cancel
                  </a>
                </Link>
                <Button
                  type="submit"
                  disabled={createMutation.isPending || !sheetPoNo || selectedCount === 0}
                >
                  {createMutation.isPending ? "Creating..." : "Create purchase order"}
                </Button>
              </div>

              {createMutation.isError && (
                <div className="bg-red-50 border border-red-200 rounded p-3 text-sm text-red-700">
                  {(createMutation.error as { status?: number } | null)?.status === 403
                    ? "ليس لديك صلاحية إنشاء أوامر الشراء. اطلب من مدير النظام منحك «أوامر الشراء ← تعديل»."
                    : `تعذر إنشاء أمر الشراء: ${getApiErrorMessage(createMutation.error)}`}
                </div>
              )}
            </>
          )}
        </form>
      </div>
    </Layout>
  );
}
