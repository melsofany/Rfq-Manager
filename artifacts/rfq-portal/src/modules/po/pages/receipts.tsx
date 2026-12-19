import { useState, useEffect } from "react";
import { useDebounced } from "@/hooks/use-debounced";
import { useLocation } from "wouter";
import { useListPurchaseOrders, getListPurchaseOrdersQueryKey } from "@workspace/api-client-react";
import { StatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Search,
  PackageCheck,
  Truck,
  Send,
  ChevronLeft,
  ChevronRight,
  Plus,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { getApiErrorMessage } from "@/lib/api-error";

// PO line charge types — mirrored from lib/db/src/schema/expenses.ts.
const PO_CHARGE_TYPES: string[] = [
  "نقل",
  "شحن",
  "جمارك",
  "تحميل",
  "تنزيل",
  "تخزين",
  "تأمين",
  "أخرى",
] as const;

interface ChargeRow {
  id: number;
  chargeType: string;
  description: string | null;
  amount: string | null;
  createdAt: string;
}

interface PoItemRow {
  id: number;
  poId: number;
  supplierId: number | null;
  supplierName: string | null;
  lineItem: string | null;
  partNo: string | null;
  description: string;
  /** Stored Arabic translation, drawn under the description; never replaces it. */
  descriptionTranslation?: string | null;
  uom: string | null;
  qty: number | null;
  referencePrice: number | null;
  customerPoItemId: number | null;
  totalReceivedQty: number | null;
  totalAcceptedQty: number | null;
  totalRejectedQty: number | null;
  finalActualCost: number | null;
  lineStatus: string;
  rejectionReason?: string | null;
}

const LINE_STATUS_LABEL: Record<string, string> = {
  pending: "بانتظار الاستلام",
  partial: "استلام جزئي",
  fulfilled: "تم الاستلام",
  rejected: "مرفوض",
  postponed: "مؤجّل",
  cancelled: "ملغي",
};

function statusTone(status: string): string {
  switch (status) {
    case "fulfilled":
      return "text-emerald-600";
    case "partial":
      return "text-amber-600";
    case "rejected":
      return "text-red-600";
    case "postponed":
      return "text-muted-foreground";
    case "cancelled":
      return "text-red-600";
    default:
      return "text-muted-foreground";
  }
}

interface PoProgress {
  poId: number;
  total: number;
  received: number;
  rejected: number;
  receivable: number;
  receivableReceived: number;
  suppliers: string[];
}

export default function GoodsReceiptPage() {
  const [, navigate] = useLocation();
  const [search, setSearch] = useState("");
  const [expandedPo, setExpandedPo] = useState<number | null>(null);
  const [items, setItems] = useState<PoItemRow[]>([]);
  const [loadingItems, setLoadingItems] = useState(false);
  const [receipts, setReceipts] = useState<Record<number, ReceiptRow[]>>({});
  const [repPhone, setRepPhone] = useState("");
  const [repName, setRepName] = useState("");
  const [sending, setSending] = useState(false);
  const [progress, setProgress] = useState<Record<number, PoProgress>>({});
  const [progressLoaded, setProgressLoaded] = useState(false);

  async function loadProgress() {
    try {
      const r = await fetch("/api/po/progress", { credentials: "include" });
      if (!r.ok) return;
      const data: PoProgress[] = await r.json();
      setProgress(Object.fromEntries(data.map((p) => [p.poId, p])));
    } catch {
      /* progress badges are best-effort */
    } finally {
      setProgressLoaded(true);
    }
  }

  // Only dispatched (sent) POs are eligible for goods receipt.
  const debouncedSearch = useDebounced(search);
  const { data: purchaseOrders, isLoading } = useListPurchaseOrders(
    { status: "sent", search: debouncedSearch || undefined },
    {
      query: {
        queryKey: getListPurchaseOrdersQueryKey({
          status: "sent",
          search: debouncedSearch || undefined,
        }),
      },
    },
  );

  async function loadItems(poId: number) {
    setLoadingItems(true);
    try {
      const r = await fetch(`/api/po/${poId}/items`, { credentials: "include" });
      if (!r.ok) throw new Error("فشل تحميل بنود أمر الشراء");
      const data: PoItemRow[] = await r.json();
      // Only supplier-assigned, non-cancelled lines are eligible for receipt —
      // a line with no supplier has no one to receive from, and a cancelled
      // line (per-supplier cancel) must disappear from this tab entirely.
      setItems(data.filter((it) => it.supplierId != null && it.lineStatus !== "cancelled"));
      setExpandedPo(poId);
      // Load receipts for each item.
      const recR = await fetch(`/api/po/${poId}/receipts`, { credentials: "include" });
      if (recR.ok) {
        const recData: ReceiptRow[] = await recR.json();
        const map: Record<number, ReceiptRow[]> = {};
        for (const rec of recData) {
          (map[rec.poItemId] ??= []).push(rec);
        }
        setReceipts(map);
      } else {
        setReceipts({});
      }
    } catch (e) {
      toast.error(getApiErrorMessage(e, "فشل تحميل البنود"));
    } finally {
      setLoadingItems(false);
    }
  }

  useEffect(() => {
    void loadProgress();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Live-refresh: when a rep records a receipt via WhatsApp, the backend
  // broadcasts a `receipt_recorded` SSE event. Reload the expanded PO's items +
  // receipts + the per-PO progress so the operator sees changes instantly.
  useEffect(() => {
    const es = new EventSource("/api/whatsapp/events", { withCredentials: true });
    es.onmessage = (ev) => {
      try {
        const payload = JSON.parse(ev.data);
        if (payload?.type === "receipt_recorded") {
          void loadProgress();
          if (expandedPo !== null && expandedPo === payload.poId) {
            void loadItems(expandedPo);
          }
        }
      } catch {
        /* ignore malformed SSE frames (heartbeats etc.) */
      }
    };
    return () => es.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expandedPo]);

  async function saveReceipt(
    poId: number,
    poItemId: number,
    data: {
      receivedQty: string;
      acceptedQty: string;
      rejectedQty: string;
      rejectionReason: string;
      actualCost: string;
    },
  ) {
    try {
      const r = await fetch(`/api/po/${poId}/receipts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          poItemId,
          receivedQty: data.receivedQty || null,
          acceptedQty: data.acceptedQty || null,
          rejectedQty: data.rejectedQty || null,
          rejectionReason: data.rejectionReason || null,
          actualCost: data.actualCost || null,
        }),
      });
      if (!r.ok) {
        const body = await r.json().catch(() => ({}));
        throw new Error(body.error || "فشل حفظ الاستلام");
      }
      toast.success("تم حفظ سجل الاستلام");
      await loadItems(poId);
      void loadProgress();
    } catch (e) {
      toast.error(getApiErrorMessage(e, "فشل حفظ الاستلام"));
    }
  }

  async function postpone(poId: number, poItemId: number) {
    try {
      const r = await fetch(`/api/po/${poId}/receipts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ poItemId, postpone: true }),
      });
      if (!r.ok) throw new Error("فشل تأجيل البند");
      toast.success("تم تأجيل البند");
      await loadItems(poId);
      void loadProgress();
    } catch (e) {
      toast.error(getApiErrorMessage(e, "فشل التأجيل"));
    }
  }

  async function sendReceiptPrompts(poId: number) {
    if (!repPhone.trim() || !repName.trim()) {
      toast.error("أدخل اسم ورقم المندوب أولاً");
      return;
    }
    setSending(true);
    try {
      const r = await fetch(`/api/po/${poId}/send-receipt-prompts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ phone: repPhone, representativeName: repName }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || "فشل إرسال الطلبات");
      const sent = (body.results as { sent: boolean }[]).filter((x) => x.sent).length;
      toast.success(`تم إرسال ${sent} رسالة استلام للمندوب عبر واتساب`);
    } catch (e) {
      toast.error(getApiErrorMessage(e, "فشل الإرسال"));
    } finally {
      setSending(false);
    }
  }

  // A PO appears here only while it still has receivable lines (supplier-
  // assigned, non-cancelled). A PO whose lines are all supplier-less or
  // cancelled has nothing to receive and is hidden from this tab entirely.
  const visiblePos = (purchaseOrders ?? []).filter((po) => (progress[po.id]?.receivable ?? 0) > 0);

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-bold text-foreground flex items-center gap-2">
          <PackageCheck size={20} className="text-primary" />
          استلام التوريدات
        </h1>
        <p className="text-muted-foreground text-sm">
          متابعة استلام بنود أوامر الشراء من الموردين وتسجيل التكلفة الفعلية والرفض
        </p>
      </div>

      <div className="relative max-w-xs">
        <Search
          size={15}
          className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="بحث برقم أمر الشراء..."
          className="pl-8 h-8 text-sm"
        />
      </div>

      <div className="space-y-3">
        {isLoading || !progressLoaded ? (
          <div className="p-8 text-center text-muted-foreground text-sm">جارٍ التحميل...</div>
        ) : visiblePos.length === 0 ? (
          <div className="p-12 text-center">
            <Truck size={40} className="mx-auto text-muted-foreground/30 mb-3" />
            <p className="text-muted-foreground text-sm">لا توجد أوامر شراء مُرسلة للاستلام</p>
          </div>
        ) : (
          visiblePos.map((po) => {
            const prog = progress[po.id];
            const pct =
              prog && prog.receivable > 0
                ? Math.round((prog.receivableReceived / prog.receivable) * 100)
                : 0;
            return (
              <div key={po.id} className="bg-card border border-border rounded-lg overflow-hidden">
                <button
                  onClick={() => (expandedPo === po.id ? setExpandedPo(null) : loadItems(po.id))}
                  className="w-full flex items-center justify-between px-4 py-3 hover:bg-muted/20"
                >
                  <div className="flex items-center gap-3 text-right flex-wrap">
                    {expandedPo === po.id ? (
                      <ChevronLeft size={16} className="text-muted-foreground" />
                    ) : (
                      <ChevronRight size={16} className="text-muted-foreground" />
                    )}
                    <span className="font-mono text-xs text-primary font-medium">
                      {po.internalPoNo}
                    </span>
                    <span className="font-mono text-xs text-muted-foreground">{po.sheetPoNo}</span>
                    {prog && prog.suppliers.length > 0 && (
                      <span className="text-xs text-foreground">
                        الموردون: {prog.suppliers.join("، ")}
                      </span>
                    )}
                    {po.receiverName && (
                      <span className="text-xs text-muted-foreground">
                        المندوب: {po.receiverName}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    {prog && (
                      <span
                        className={`text-xs font-medium px-2 py-0.5 rounded-full ${
                          pct === 100
                            ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-400"
                            : pct > 0
                              ? "bg-amber-100 text-amber-700 dark:bg-amber-950/50 dark:text-amber-400"
                              : "bg-muted text-muted-foreground"
                        }`}
                      >
                        استلام {pct}% ({prog.receivableReceived}/{prog.receivable})
                      </span>
                    )}
                    <StatusBadge status={po.status} />
                  </div>
                </button>

                {expandedPo === po.id && (
                  <div className="border-t border-border">
                    {/* Representative dispatch controls */}
                    <div className="px-4 py-3 bg-muted/20 flex flex-col sm:flex-row sm:items-end gap-3">
                      <div className="flex-1">
                        <label className="text-xs text-muted-foreground mb-1 block">
                          اسم المندوب
                        </label>
                        <Input
                          value={repName}
                          onChange={(e) => setRepName(e.target.value)}
                          placeholder="اسم المستلم"
                          className="h-8 text-sm"
                        />
                      </div>
                      <div className="flex-1">
                        <label className="text-xs text-muted-foreground mb-1 block">
                          رقم واتساب
                        </label>
                        <Input
                          value={repPhone}
                          onChange={(e) => setRepPhone(e.target.value)}
                          placeholder="01xxxxxxxxx"
                          className="h-8 text-sm"
                          dir="ltr"
                        />
                      </div>
                      <Button
                        onClick={() => sendReceiptPrompts(po.id)}
                        disabled={sending}
                        size="sm"
                        className="gap-1.5"
                      >
                        <Send size={14} /> إرسال طلبات الاستلام
                      </Button>
                    </div>

                    {loadingItems ? (
                      <div className="p-6 text-center text-muted-foreground text-sm">
                        جارٍ تحميل البنود...
                      </div>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full text-sm">
                          <thead>
                            <tr className="border-b border-border bg-muted/30 text-left">
                              <th className="px-4 py-2 text-muted-foreground text-xs font-medium">
                                البند
                              </th>
                              <th className="px-4 py-2 text-muted-foreground text-xs font-medium">
                                الكمية
                              </th>
                              <th className="px-4 py-2 text-muted-foreground text-xs font-medium">
                                الحالة
                              </th>
                              <th className="px-4 py-2 text-muted-foreground text-xs font-medium">
                                مستلم/مقبول
                              </th>
                              <th className="px-4 py-2 text-muted-foreground text-xs font-medium">
                                مرفوض
                              </th>
                              <th className="px-4 py-2 text-muted-foreground text-xs font-medium">
                                التكلفة الفعلية
                              </th>
                              <th className="px-4 py-2 text-muted-foreground text-xs font-medium"></th>
                            </tr>
                          </thead>
                          <tbody>
                            {items.length === 0 ? (
                              <tr>
                                <td
                                  colSpan={7}
                                  className="px-4 py-6 text-center text-muted-foreground text-sm"
                                >
                                  لا توجد بنود قابلة للاستلام في هذا الأمر
                                </td>
                              </tr>
                            ) : (
                              items.map((it) => (
                                <ReceiptItemRow
                                  key={it.id}
                                  item={it}
                                  poId={po.id}
                                  rows={receipts[it.id] ?? []}
                                  onSave={(d) => saveReceipt(po.id, it.id, d)}
                                  onPostpone={() => postpone(po.id, it.id)}
                                />
                              ))
                            )}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

interface ReceiptRow {
  id: number;
  poItemId: number;
  receivedQty: number | null;
  acceptedQty: number | null;
  rejectedQty: number | null;
  rejectionReason: string | null;
  actualCost: number | null;
  receiptStatus: string;
  receivedBy: string | null;
  receivedAt: string;
}

function ReceiptItemRow({
  item,
  poId,
  rows,
  onSave,
  onPostpone,
}: {
  item: PoItemRow;
  poId: number;
  rows: ReceiptRow[];
  onSave: (d: {
    receivedQty: string;
    acceptedQty: string;
    rejectedQty: string;
    rejectionReason: string;
    actualCost: string;
  }) => void;
  onPostpone: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [receivedQty, setReceivedQty] = useState("");
  const [acceptedQty, setAcceptedQty] = useState("");
  const [rejectedQty, setRejectedQty] = useState("");
  const [rejectionReason, setRejectionReason] = useState("");
  const [actualCost, setActualCost] = useState("");

  // Per-line charges (مصاريف البند).
  const [charges, setCharges] = useState<ChargeRow[]>([]);
  const [chargeType, setChargeType] = useState(PO_CHARGE_TYPES[0]);
  const [chargeAmount, setChargeAmount] = useState("");
  const [chargeDesc, setChargeDesc] = useState("");
  const [showCharges, setShowCharges] = useState(false);
  const [chargeLoading, setChargeLoading] = useState(false);

  async function loadCharges() {
    try {
      const r = await fetch(`/api/po/items/${item.id}/charges`, { credentials: "include" });
      if (!r.ok) throw new Error();
      const d = await r.json();
      setCharges(d.charges ?? []);
    } catch {
      /* ignore */
    }
  }

  async function addCharge() {
    if (!chargeAmount || Number(chargeAmount) <= 0) {
      toast.error("أدخل قيمة المصروف");
      return;
    }
    setChargeLoading(true);
    try {
      const r = await fetch(`/api/po/items/${item.id}/charges`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          chargeType,
          description: chargeDesc || null,
          amount: Number(chargeAmount),
        }),
      });
      if (!r.ok) {
        const b = await r.json().catch(() => ({}));
        throw new Error(b.error ?? "فشل إضافة المصروف");
      }
      toast.success("تم إضافة المصروف");
      setChargeAmount("");
      setChargeDesc("");
      await loadCharges();
    } catch (e) {
      toast.error(getApiErrorMessage(e, "فشل إضافة المصروف"));
    } finally {
      setChargeLoading(false);
    }
  }

  async function deleteCharge(id: number) {
    try {
      const r = await fetch(`/api/po/charges/${id}`, { method: "DELETE", credentials: "include" });
      if (!r.ok) throw new Error();
      toast.success("تم حذف المصروف");
      await loadCharges();
    } catch {
      toast.error("فشل حذف المصروف");
    }
  }

  useEffect(() => {
    loadCharges();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const chargesTotal = charges.reduce((s, c) => s + (Number(c.amount) || 0), 0);

  return (
    <>
      <tr className="border-b border-border last:border-0">
        <td className="px-4 py-3">
          <div className="font-medium text-foreground text-xs">{item.description}</div>
          {item.descriptionTranslation && (
            <div className="mt-0.5 text-[11px] leading-snug text-muted-foreground" dir="auto">
              {item.descriptionTranslation}
            </div>
          )}
          {item.lineItem && (
            <div className="text-muted-foreground text-xs font-mono">{item.lineItem}</div>
          )}
        </td>
        <td className="px-4 py-3 text-foreground text-xs">{item.qty ?? "-"}</td>
        <td className={`px-4 py-3 text-xs font-medium ${statusTone(item.lineStatus)}`}>
          <div>{LINE_STATUS_LABEL[item.lineStatus] ?? item.lineStatus}</div>
          {item.lineStatus === "rejected" && item.rejectionReason && (
            <div className="text-red-500 font-normal mt-0.5">السبب: {item.rejectionReason}</div>
          )}
        </td>
        <td className="px-4 py-3 text-xs text-muted-foreground">
          {item.totalReceivedQty != null && item.totalAcceptedQty != null
            ? `${item.totalAcceptedQty} / ${item.totalReceivedQty}`
            : "-"}
        </td>
        <td className="px-4 py-3 text-xs text-red-600">{item.totalRejectedQty ?? "-"}</td>
        <td className="px-4 py-3 text-xs text-foreground">{item.finalActualCost ?? "-"}</td>
        <td className="px-4 py-3 text-left">
          {item.lineStatus !== "cancelled" && (
            <Button
              onClick={() => setOpen((o) => !o)}
              size="sm"
              variant="outline"
              className="h-7 text-xs"
            >
              تسجيل استلام
            </Button>
          )}
          {item.lineStatus === "pending" && (
            <Button onClick={onPostpone} size="sm" variant="ghost" className="h-7 text-xs ml-1">
              تأجيل
            </Button>
          )}
        </td>
      </tr>
      {open && (
        <tr className="bg-muted/10">
          <td colSpan={7} className="px-4 py-3">
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 items-end">
              <div>
                <label className="text-xs text-muted-foreground mb-1 block">مستلم</label>
                <Input
                  value={receivedQty}
                  onChange={(e) => setReceivedQty(e.target.value)}
                  type="number"
                  placeholder={String(item.qty ?? "")}
                  className="h-8 text-sm"
                />
              </div>
              <div>
                <label className="text-xs text-muted-foreground mb-1 block">مقبول</label>
                <Input
                  value={acceptedQty}
                  onChange={(e) => setAcceptedQty(e.target.value)}
                  type="number"
                  className="h-8 text-sm"
                />
              </div>
              <div>
                <label className="text-xs text-muted-foreground mb-1 block">مرفوض</label>
                <Input
                  value={rejectedQty}
                  onChange={(e) => setRejectedQty(e.target.value)}
                  type="number"
                  className="h-8 text-sm"
                />
              </div>
              <div>
                <label className="text-xs text-muted-foreground mb-1 block">التكلفة الفعلية</label>
                <Input
                  value={actualCost}
                  onChange={(e) => setActualCost(e.target.value)}
                  type="number"
                  step="0.0001"
                  className="h-8 text-sm"
                />
              </div>
              <div>
                <label className="text-xs text-muted-foreground mb-1 block">سبب الرفض</label>
                <Input
                  value={rejectionReason}
                  onChange={(e) => setRejectionReason(e.target.value)}
                  placeholder="تالف/خطأ/..."
                  className="h-8 text-sm"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 mt-3">
              <Button onClick={() => setOpen(false)} size="sm" variant="ghost" className="h-8">
                إلغاء
              </Button>
              <Button
                onClick={() =>
                  onSave({ receivedQty, acceptedQty, rejectedQty, rejectionReason, actualCost })
                }
                size="sm"
                className="h-8"
              >
                حفظ
              </Button>
            </div>
            {rows.length > 0 && (
              <div className="mt-3 border-t border-border pt-2">
                <div className="text-xs text-muted-foreground mb-1">سجلات الاستلام السابقة:</div>
                <div className="space-y-1">
                  {rows.map((r) => (
                    <div key={r.id} className="text-xs text-muted-foreground flex gap-3">
                      <span>مستلم: {r.receivedQty ?? "-"}</span>
                      <span>مقبول: {r.acceptedQty ?? "-"}</span>
                      <span>مرفوض: {r.rejectedQty ?? "-"}</span>
                      <span>تكلفة: {r.actualCost ?? "-"}</span>
                      {r.rejectionReason && <span>السبب: {r.rejectionReason}</span>}
                      <span>· {new Date(r.receivedAt).toLocaleDateString()}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Per-line charges (مصاريف البند) */}
            <div className="mt-3 border-t border-border pt-2">
              <button
                onClick={() => setShowCharges((s) => !s)}
                className="text-xs font-medium text-primary hover:underline flex items-center gap-1.5"
              >
                {showCharges ? "إخفاء" : "إظهار"} مصاريف البند
                {chargesTotal > 0 && (
                  <span className="text-muted-foreground">
                    (الإجمالي: {chargesTotal.toLocaleString("ar-EG", { minimumFractionDigits: 2 })})
                  </span>
                )}
              </button>
              {showCharges && (
                <div className="mt-2 space-y-2">
                  {charges.length > 0 && (
                    <div className="space-y-1">
                      {charges.map((c) => (
                        <div
                          key={c.id}
                          className="flex items-center justify-between bg-muted/20 rounded px-2 py-1 text-xs"
                        >
                          <span className="font-medium">{c.chargeType}</span>
                          {c.description && (
                            <span className="text-muted-foreground">— {c.description}</span>
                          )}
                          <span className="text-foreground font-semibold">
                            {Number(c.amount || 0).toLocaleString("ar-EG", {
                              minimumFractionDigits: 2,
                            })}
                          </span>
                          <button
                            onClick={() => deleteCharge(c.id)}
                            className="text-red-600 hover:text-red-700 p-0.5"
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 items-end">
                    <div>
                      <label className="text-xs text-muted-foreground mb-1 block">النوع</label>
                      <select
                        value={chargeType}
                        onChange={(e) => setChargeType(e.target.value)}
                        className="h-8 w-full text-xs rounded-md border border-border bg-card px-2"
                      >
                        {PO_CHARGE_TYPES.map((t) => (
                          <option key={t} value={t}>
                            {t}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="text-xs text-muted-foreground mb-1 block">القيمة</label>
                      <Input
                        type="number"
                        step="0.01"
                        value={chargeAmount}
                        onChange={(e) => setChargeAmount(e.target.value)}
                        className="h-8 text-sm"
                      />
                    </div>
                    <div className="col-span-2">
                      <label className="text-xs text-muted-foreground mb-1 block">الوصف</label>
                      <Input
                        value={chargeDesc}
                        onChange={(e) => setChargeDesc(e.target.value)}
                        placeholder="اختياري"
                        className="h-8 text-sm"
                      />
                    </div>
                  </div>
                  <Button
                    onClick={addCharge}
                    disabled={chargeLoading}
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs gap-1"
                  >
                    <Plus size={13} />
                    {chargeLoading ? "جارٍ الإضافة..." : "إضافة مصروف"}
                  </Button>
                  <p className="text-xs text-muted-foreground">
                    تُضاف مصاريف البند تلقائياً إلى التكلفة الفعلية في صفحة الحسابات والهامش.
                  </p>
                </div>
              )}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}
