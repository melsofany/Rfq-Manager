import { useState } from "react";
import { Link, useLocation, useParams } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import {
  useGetCustomerPo,
  useUpdateCustomerPo,
  useDeleteCustomerPo,
  useListCustomerPosCustomerRfqs,
  getGetCustomerPoQueryKey,
  getListCustomerPosQueryKey,
} from "@workspace/api-client-react";
import { Layout } from "@/components/Layout";
import { CustomerCombobox } from "@/components/CustomerCombobox";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  ArrowLeft,
  Trash2,
  AlertCircle,
  AlertTriangle,
  Pencil,
  Lock,
  Highlighter,
  Eraser,
  Ban,
  RotateCcw,
} from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { toast } from "sonner";
import { getApiErrorMessage } from "@/lib/api-error";
import { useCheckNumberAvailability } from "@/hooks/use-check-number-availability";
import { useAuth } from "@/contexts/AuthContext";
import { canEditCustomerDoc, EDIT_PERM } from "@/lib/permissions";
import { RfqCellPicker } from "../components/RfqCellPicker";

// Manual item highlight (admin/accountant/manager only) — tint the row on
// /items (سجل البنود والطلبات) + show the note in its «السبب» column.
const HIGHLIGHT_COLORS = [
  { key: "yellow", label: "أصفر", bg: "bg-yellow-400" },
  { key: "orange", label: "برتقالي", bg: "bg-orange-400" },
  { key: "green", label: "أخضر", bg: "bg-green-400" },
  { key: "blue", label: "أزرق", bg: "bg-blue-400" },
  { key: "red", label: "أحمر", bg: "bg-red-400" },
  { key: "purple", label: "بنفسجي", bg: "bg-purple-400" },
] as const;

// Strip trailing zeros from a NUMERIC value: "3.0000" → "3", "3.5000" → "3.5".
function formatQty(qty: unknown): string {
  if (qty == null || qty === "") return "";
  const s = String(qty);
  if (!s.includes(".")) return s;
  const trimmed = s.replace(/0+$/, "").replace(/\.$/, "");
  return trimmed === "" ? "0" : trimmed;
}

function formatLineTotal(qty: unknown, price: unknown): string {
  const q = Number(qty);
  const p = Number(price);
  if (!isFinite(q) || !isFinite(p) || q === 0 || p === 0) return "";
  const n = Math.round(q * p * 10000) / 10000;
  return formatQty(n);
}

interface ItemRow {
  id?: number;
  customerRfqId: number | null;
  customerRfqItemId: number | null;
  customerRfqNo: string;
  partNo: string;
  lineItem: string;
  description: string;
  /** Stored Arabic translation of `description`; drawn as a second line. */
  descriptionTranslation?: string | null;
  uom: string;
  qty: string;
  unitPrice: string;
  deliveryDate: string;
}

export default function CustomerPoDetailPage() {
  const params = useParams<{ id: string }>();
  const id = parseInt(params.id, 10);
  const [, navigate] = useLocation();
  const queryClient = useQueryClient();

  const { data: po, isLoading } = useGetCustomerPo(id);
  const { data: rfqOptions } = useListCustomerPosCustomerRfqs();
  const { employee } = useAuth();
  const canEdit = canEditCustomerDoc(employee?.role, employee?.permissions, EDIT_PERM.customerPo);
  const isDraft = po?.status === "draft";
  // Admins/managers may fully edit a sent (finalized) PO; the PATCH endpoint
  // enforces the same role gate. Delete stays draft-only.
  const canEditSent =
    po?.status === "sent" && (employee?.role === "admin" || employee?.role === "manager");
  const canFullEdit = isDraft || canEditSent;

  const [editing, setEditing] = useState(false);
  const [customerPoNo, setCustomerPoNo] = useState("");
  const [customerId, setCustomerId] = useState<number | null>(null);
  const [customerName, setCustomerName] = useState("");
  const [poDate, setPoDate] = useState("");
  const [buyerName, setBuyerName] = useState("");
  const [notes, setNotes] = useState("");
  const [items, setItems] = useState<ItemRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmFinalize, setConfirmFinalize] = useState(false);
  // Cancellation (ملغي). The customer can withdraw an order after sending it, so
  // the record is marked cancelled and its lines zeroed. It is never deleted.
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [cancelPending, setCancelPending] = useState(false);
  const [confirmReopen, setConfirmReopen] = useState(false);

  const poNoAvailability = useCheckNumberAvailability(
    customerPoNo,
    "/api/customer-po/check-number",
    po?.id,
  );
  const poNoDuplicate = poNoAvailability.checked && !poNoAvailability.available;

  // Highlight (admin/accountant/manager) — dialog state per selected item.
  // The backend also recognizes an "accountant" role (accounts module) even
  // though the frontend Role type only lists admin/manager/purchasing/data_entry.
  const canHighlight = ["admin", "accountant", "manager"].includes(employee?.role ?? "");
  const [highlightItem, setHighlightItem] = useState<{
    id: number;
    label: string;
  } | null>(null);
  const [hlColor, setHlColor] = useState<string | null>(null);
  const [hlNote, setHlNote] = useState("");
  const [hlSaving, setHlSaving] = useState(false);

  const openHighlight = (item: {
    id?: number;
    partNo?: string | null;
    lineItem?: string | null;
    highlightColor?: string | null;
    highlightNote?: string | null;
  }) => {
    if (!item.id) return;
    setHighlightItem({ id: item.id, label: item.partNo || item.lineItem || `#${item.id}` });
    setHlColor(item.highlightColor ?? null);
    setHlNote(item.highlightNote ?? "");
  };

  const saveHighlight = async (
    itemId: number,
    color: string | null,
    note: string,
    clear = false,
  ) => {
    setHlSaving(true);
    try {
      const res = await fetch(`/api/customer-po/items/${itemId}/highlight`, {
        method: "PATCH",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          clear ? { clear: true } : { highlightColor: color, highlightNote: note },
        ),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error || "فشل حفظ التمييز");
        return;
      }
      toast.success(clear ? "تم إزالة التمييز" : "تم تمييز البند");
      setHighlightItem(null);
      queryClient.invalidateQueries({ queryKey: getGetCustomerPoQueryKey(id) });
    } catch {
      toast.error("فشل حفظ التمييز");
    } finally {
      setHlSaving(false);
    }
  };

  const updateMutation = useUpdateCustomerPo({
    mutation: {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: getGetCustomerPoQueryKey(id) });
        queryClient.invalidateQueries({ queryKey: getListCustomerPosQueryKey() });
        setEditing(false);
        setConfirmFinalize(false);
        setError(null);
      },
      onError: (err: unknown) => {
        setError(getApiErrorMessage(err, "فشل تحديث أمر الشراء"));
        setConfirmFinalize(false);
      },
    },
  });

  const deleteMutation = useDeleteCustomerPo({
    mutation: {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: getListCustomerPosQueryKey() });
        navigate("/customer-po");
      },
      onError: (err: unknown) => {
        setError(getApiErrorMessage(err, "فشل حذف أمر الشراء"));
        setConfirmDelete(false);
      },
    },
  });

  const cancelPo = async () => {
    setCancelPending(true);
    try {
      const res = await fetch(`/api/customer-po/${id}/cancel`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: cancelReason.trim() || undefined }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error || "فشل إلغاء أمر الشراء");
        return;
      }
      toast.success("تم إلغاء أمر الشراء وتصفير كميات بنوده");
      setConfirmCancel(false);
      setCancelReason("");
      queryClient.invalidateQueries({ queryKey: getGetCustomerPoQueryKey(id) });
      queryClient.invalidateQueries({ queryKey: getListCustomerPosQueryKey() });
    } catch {
      toast.error("فشل إلغاء أمر الشراء");
    } finally {
      setCancelPending(false);
    }
  };

  const reopenPo = async () => {
    setCancelPending(true);
    try {
      const res = await fetch(`/api/customer-po/${id}/reopen`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error || "فشل إعادة تفعيل أمر الشراء");
        return;
      }
      toast.success("تم إعادة تفعيل أمر الشراء، أدخل الكميات من جديد");
      setConfirmReopen(false);
      queryClient.invalidateQueries({ queryKey: getGetCustomerPoQueryKey(id) });
      queryClient.invalidateQueries({ queryKey: getListCustomerPosQueryKey() });
    } catch {
      toast.error("فشل إعادة تفعيل أمر الشراء");
    } finally {
      setCancelPending(false);
    }
  };

  const startEdit = () => {
    if (!po) return;
    setCustomerPoNo(po.customerPoNo);
    setCustomerId(po.customerId ?? null);
    setCustomerName(po.customerName ?? "");
    setPoDate(po.poDate ?? "");
    setBuyerName(po.buyerName ?? "");
    setNotes(po.notes ?? "");
    setItems(
      (po.items ?? []).map((i) => ({
        id: i.id,
        customerRfqId: i.customerRfqId ?? null,
        customerRfqItemId: i.customerRfqItemId ?? null,
        customerRfqNo: i.customerRfqNo ?? "",
        partNo: i.partNo ?? "",
        lineItem: i.lineItem ?? "",
        description: i.description ?? "",
        uom: i.uom ?? "",
        qty: formatQty(i.qty),
        unitPrice: formatQty(i.unitPrice),
        deliveryDate: i.deliveryDate ?? "",
      })),
    );
    setEditing(true);
    setError(null);
  };

  const addItem = () =>
    setItems((prev) => [
      ...prev,
      {
        customerRfqId: null,
        customerRfqItemId: null,
        customerRfqNo: "",
        partNo: "",
        lineItem: "",
        description: "",
        uom: "",
        qty: "",
        unitPrice: "",
        deliveryDate: "",
      },
    ]);
  const removeItem = (i: number) => setItems((prev) => prev.filter((_, idx) => idx !== i));
  const updateItem = (i: number, patch: Partial<ItemRow>) =>
    setItems((prev) => prev.map((row, idx) => (idx === i ? { ...row, ...patch } : row)));

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    if (poNoDuplicate) {
      setError("رقم أمر شراء العميل مستخدم بالفعل — اختر رقماً آخر");
      return;
    }
    if (!customerPoNo.trim()) {
      setError("رقم أمر شراء العميل مطلوب");
      return;
    }
    if (!customerName.trim()) {
      setError("يجب اختيار اسم العميل");
      return;
    }
    const validItems = items
      .filter((it) => (it.partNo.trim() || it.lineItem.trim() || it.description.trim()) && it.qty)
      .map((it) => ({
        // Send the stored line id so the server updates the row in place rather
        // than recreating it (a recreated row loses its supplier-PO/delivery
        // links and was the source of the duplicated-lines bug).
        id: it.id,
        customerRfqId: it.customerRfqId,
        customerRfqItemId: it.customerRfqItemId,
        partNo: it.partNo.trim() || undefined,
        lineItem: it.lineItem ? it.lineItem.replace(/\s+/g, "") : undefined,
        description: it.description.trim() || undefined,
        uom: it.uom.trim() || undefined,
        qty: it.qty ? Number(it.qty) : undefined,
        unitPrice: it.unitPrice ? Number(it.unitPrice) : undefined,
        deliveryDate: it.deliveryDate || undefined,
      }));
    updateMutation.mutate({
      id,
      data: {
        customerPoNo: customerPoNo.trim(),
        customerId: customerId ?? undefined,
        customerName: customerName.trim(),
        poDate: poDate || undefined,
        buyerName: buyerName.trim(),
        notes: notes.trim(),
        items: validItems,
      } as Parameters<typeof updateMutation.mutate>[0]["data"],
    });
  };

  const handleFinalize = () => {
    updateMutation.mutate({
      id,
      data: { status: "sent" } as Parameters<typeof updateMutation.mutate>[0]["data"],
    });
  };

  if (isLoading) {
    return (
      <Layout>
        <div className="p-6 text-center text-muted-foreground text-sm">جارٍ التحميل...</div>
      </Layout>
    );
  }

  if (!po) {
    return (
      <Layout>
        <div className="p-6 text-center">
          <p className="text-muted-foreground text-sm">أمر الشراء غير موجود</p>
          <Link href="/customer-po">
            <a className="text-primary text-sm hover:underline mt-2 inline-block">
              العودة لأوامر الشراء
            </a>
          </Link>
        </div>
      </Layout>
    );
  }

  // The cancelled fields are part of the API response but not of the generated
  // CustomerPo type yet, so read them through a narrow view of the same object
  // instead of widening the generated client by hand.
  const cancelInfo = po as unknown as {
    cancelledAt?: string | null;
    cancelledByName?: string | null;
    cancelReason?: string | null;
  };

  const grandTotalStr = (() => {
    const sum = (po.items ?? []).reduce(
      (acc, it) => acc + Number(formatLineTotal(it.qty, it.unitPrice) || 0),
      0,
    );
    return formatQty(Math.round(sum * 10000) / 10000);
  })();

  return (
    <Layout>
      <div className="w-full p-3 sm:p-5 space-y-5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Link href="/customer-po">
              <a className="text-muted-foreground hover:text-foreground">
                <ArrowLeft size={18} />
              </a>
            </Link>
            <h1 className="text-xl font-bold text-foreground font-mono" dir="ltr">
              {po.internalPoNo}
            </h1>
            <span
              className={`inline-block px-2 py-0.5 rounded text-[10px] font-medium ${
                po.status === "cancelled"
                  ? "bg-red-100 text-red-700 dark:bg-red-950/50 dark:text-red-400"
                  : po.status === "sent"
                    ? "bg-blue-100 text-blue-700 dark:bg-blue-950/50 dark:text-blue-400"
                    : "bg-amber-100 text-amber-700 dark:bg-amber-950/50 dark:text-amber-400"
              }`}
            >
              {po.status === "cancelled" ? "ملغي" : po.status === "sent" ? "تم الإرسال" : "مسودة"}
            </span>
            {po.fulfillmentStatus ? (
              <span
                className={`inline-block px-2 py-0.5 rounded text-[10px] font-medium ${
                  {
                    draft: "bg-amber-100 text-amber-700 dark:bg-amber-950/50 dark:text-amber-400",
                    sent: "bg-blue-100 text-blue-700 dark:bg-blue-950/50 dark:text-blue-400",
                    po_issued:
                      "bg-indigo-100 text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-400",
                    ready_to_deliver:
                      "bg-cyan-100 text-cyan-700 dark:bg-cyan-950/50 dark:text-cyan-400",
                    delivered:
                      "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-400",
                    fulfilled:
                      "bg-green-200 text-green-800 dark:bg-green-900/50 dark:text-green-300",
                    cancelled: "bg-red-100 text-red-700 dark:bg-red-950/50 dark:text-red-400",
                  }[po.fulfillmentStatus.stage] ?? "bg-muted text-muted-foreground"
                }`}
                title={
                  po.fulfillmentStatus.totalItems
                    ? `${po.fulfillmentStatus.receivedItems ?? 0}/${po.fulfillmentStatus.totalItems} مُستلَم · ${po.fulfillmentStatus.deliveredItems ?? 0}/${po.fulfillmentStatus.totalItems} مُسلّم`
                    : undefined
                }
              >
                {po.fulfillmentStatus.label}
              </span>
            ) : null}
          </div>
        </div>

        {po.status === "cancelled" && (
          <div className="flex items-start gap-2 text-sm text-red-700 dark:text-red-400 bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 rounded-lg px-4 py-3">
            <Ban size={16} className="mt-0.5 flex-shrink-0" />
            <div className="space-y-0.5">
              <p className="font-medium">أمر الشراء ملغي، وكميات بنوده مصفّرة</p>
              <p className="text-xs">
                {cancelInfo.cancelledByName ? `ألغاه ${cancelInfo.cancelledByName}` : "ملغي"}
                {cancelInfo.cancelledAt
                  ? ` في ${new Date(cancelInfo.cancelledAt).toLocaleString("ar-EG", {
                      dateStyle: "short",
                      timeStyle: "short",
                    })}`
                  : ""}
                {cancelInfo.cancelReason ? `، السبب: ${cancelInfo.cancelReason}` : ""}
              </p>
            </div>
          </div>
        )}

        {!editing ? (
          <>
            <div className="bg-card border border-border rounded-lg p-5">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                <div className="space-y-1">
                  <Label className="text-muted-foreground text-xs">رقم أمر العميل</Label>
                  <p className="text-sm text-foreground font-mono" dir="ltr">
                    {po.customerPoNo}
                  </p>
                </div>
                <div className="space-y-1">
                  <Label className="text-muted-foreground text-xs">تاريخ الأمر</Label>
                  <p className="text-sm text-foreground" dir="ltr">
                    {po.poDate ?? "—"}
                  </p>
                </div>
                <div className="space-y-1">
                  <Label className="text-muted-foreground text-xs">العميل</Label>
                  <p className="text-sm text-foreground">{po.customerName ?? "—"}</p>
                </div>
                <div className="space-y-1">
                  <Label className="text-muted-foreground text-xs">المشتري</Label>
                  <p className="text-sm text-foreground">{po.buyerName ?? "—"}</p>
                </div>
                <div className="space-y-1">
                  <Label className="text-muted-foreground text-xs">المدخل</Label>
                  <p className="text-sm text-foreground">{po.employeeName ?? "—"}</p>
                </div>
                {po.notes && (
                  <div className="space-y-1 col-span-2 sm:col-span-2">
                    <Label className="text-muted-foreground text-xs">ملاحظات</Label>
                    <p className="text-sm text-foreground whitespace-pre-wrap">{po.notes}</p>
                  </div>
                )}
              </div>
            </div>

            <div className="bg-card border border-border rounded-lg overflow-hidden">
              <div className="px-5 py-3 border-b border-border">
                <h2 className="font-semibold text-sm text-foreground">
                  البنود{" "}
                  <span className="text-muted-foreground font-normal">
                    ({po.items?.length ?? 0})
                  </span>
                </h2>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[1500px] table-fixed text-sm">
                  <colgroup>
                    <col style={{ width: 40 }} />
                    <col style={{ width: 100 }} />
                    <col style={{ width: 100 }} />
                    <col />
                    <col style={{ width: 60 }} />
                    <col style={{ width: 80 }} />
                    <col style={{ width: 90 }} />
                    <col style={{ width: 90 }} />
                    <col style={{ width: 100 }} />
                    <col style={{ width: 100 }} />
                    <col style={{ width: 80 }} />
                  </colgroup>
                  <thead>
                    <tr className="bg-muted/30 border-b border-border text-right">
                      <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium w-8">
                        #
                      </th>
                      <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium">
                        Part No
                      </th>
                      <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium">
                        Line Item
                      </th>
                      <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium">
                        التوصيف
                      </th>
                      <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium">UOM</th>
                      <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium">
                        الكمية
                      </th>
                      <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium">
                        سعر الوحدة
                      </th>
                      <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium">
                        الإجمالي
                      </th>
                      <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium">
                        تاريخ التسليم
                      </th>
                      <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium">
                        طلب التسعير
                      </th>
                      {canHighlight && (
                        <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium">
                          التمييز
                        </th>
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {(po.items ?? []).length === 0 ? (
                      <tr>
                        <td
                          colSpan={canHighlight ? 11 : 10}
                          className="px-4 py-6 text-center text-muted-foreground text-sm"
                        >
                          لا توجد بنود
                        </td>
                      </tr>
                    ) : (
                      (po.items ?? []).map((it, i) => (
                        <tr
                          key={it.id}
                          className="border-b border-border last:border-0 hover:bg-muted/20"
                        >
                          <td className="px-4 py-2.5 text-muted-foreground text-xs text-center">
                            {i + 1}
                          </td>
                          <td
                            className="px-4 py-2.5 font-mono text-xs overflow-hidden text-ellipsis whitespace-nowrap"
                            dir="ltr"
                            title={it.partNo ?? undefined}
                          >
                            {it.partNo ?? "—"}
                          </td>
                          {/* Line Item كامل — يلف بدل ما يتقص */}
                          <td
                            className="px-4 py-2.5 font-mono text-xs break-words whitespace-normal"
                            dir="ltr"
                            title={it.lineItem ?? undefined}
                          >
                            {it.lineItem ?? "—"}
                          </td>
                          <td className="px-4 py-2.5 text-xs">
                            <div className="break-words">{it.description ?? "—"}</div>
                            {it.descriptionTranslation && (
                              <div
                                className="mt-0.5 text-[11px] leading-snug text-muted-foreground"
                                dir="auto"
                              >
                                {it.descriptionTranslation}
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-2.5 text-xs">{it.uom ?? "—"}</td>
                          <td className="px-4 py-2.5 text-xs" dir="ltr">
                            {formatQty(it.qty) || "—"}
                          </td>
                          <td className="px-4 py-2.5 text-xs" dir="ltr">
                            {formatQty(it.unitPrice) || "—"}
                          </td>
                          <td className="px-4 py-2.5 text-xs" dir="ltr">
                            {formatQty(it.total) || "—"}
                          </td>
                          <td className="px-4 py-2.5 text-xs" dir="ltr">
                            {it.deliveryDate ?? "—"}
                          </td>
                          <td className="px-4 py-2.5 text-xs" dir="ltr">
                            {it.customerRfqNo ? (
                              <Link href={`/customer-rfq/${it.customerRfqId}`}>
                                <a className="text-primary hover:underline font-mono">
                                  {it.customerRfqNo}
                                </a>
                              </Link>
                            ) : (
                              "—"
                            )}
                          </td>
                          {canHighlight && (
                            <td className="px-4 py-2.5 text-xs whitespace-nowrap">
                              <button
                                type="button"
                                onClick={() => openHighlight(it)}
                                title={it.highlightNote ?? "تمييز البند بلون"}
                                className={`inline-flex items-center gap-1.5 rounded px-2 py-1 text-[11px] transition-colors ${
                                  it.highlightColor
                                    ? "font-medium"
                                    : "text-muted-foreground hover:text-foreground hover:bg-muted"
                                } ${
                                  it.highlightColor === "yellow"
                                    ? "bg-yellow-200 text-yellow-900"
                                    : it.highlightColor === "orange"
                                      ? "bg-orange-200 text-orange-900"
                                      : it.highlightColor === "green"
                                        ? "bg-green-200 text-green-900"
                                        : it.highlightColor === "blue"
                                          ? "bg-blue-200 text-blue-900"
                                          : it.highlightColor === "red"
                                            ? "bg-red-200 text-red-900"
                                            : it.highlightColor === "purple"
                                              ? "bg-purple-200 text-purple-900"
                                              : ""
                                }`}
                              >
                                <Highlighter size={12} />
                                {it.highlightColor
                                  ? (HIGHLIGHT_COLORS.find((c) => c.key === it.highlightColor)
                                      ?.label ?? it.highlightColor)
                                  : "تمييز"}
                              </button>
                            </td>
                          )}
                        </tr>
                      ))
                    )}
                  </tbody>
                  {(po.items ?? []).length > 0 && (
                    <tfoot>
                      <tr className="bg-muted/20 border-t-2 border-border font-semibold">
                        {/* The total sits in the الإجمالي column, under the
                            values it adds up, with its label in the cell beside
                            it instead of stranded at the table's edge. */}
                        <td colSpan={6} className="px-4 py-2.5" />
                        <td className="px-4 py-2.5 text-xs text-muted-foreground whitespace-nowrap">
                          الإجمالي الكلي
                        </td>
                        <td className="px-4 py-2.5 text-sm" dir="ltr">
                          {grandTotalStr || "—"}
                        </td>
                        <td colSpan={canHighlight ? 3 : 2} className="px-4 py-2.5" />
                      </tr>
                    </tfoot>
                  )}
                </table>
              </div>
              {isDraft && canEdit && (
                <div className="px-5 py-3 border-t border-border flex items-center justify-between gap-3">
                  <p className="text-xs text-muted-foreground flex items-center gap-1.5">
                    <AlertTriangle size={13} className="text-amber-500" />
                    إرسال الأمر يمنع أي تعديل لاحق.
                  </p>
                  {confirmFinalize ? (
                    <div className="flex gap-2">
                      <Button variant="ghost" onClick={() => setConfirmFinalize(false)}>
                        إلغاء
                      </Button>
                      <Button disabled={updateMutation.isPending} onClick={handleFinalize}>
                        {updateMutation.isPending ? "جارٍ الإرسال..." : "تأكيد الإرسال"}
                      </Button>
                    </div>
                  ) : (
                    <Button onClick={() => setConfirmFinalize(true)} className="gap-1.5">
                      <Lock size={15} /> إرسال أمر الشراء
                    </Button>
                  )}
                </div>
              )}
            </div>

            {error && (
              <div className="flex items-center gap-2 text-sm text-destructive bg-destructive/10 border border-destructive/20 rounded px-3 py-2">
                <AlertCircle size={14} />
                <span>{error}</span>
              </div>
            )}

            {po.status === "cancelled" && canEdit && (
              <div className="flex gap-3 justify-end">
                {confirmReopen ? (
                  <>
                    <Button variant="ghost" onClick={() => setConfirmReopen(false)}>
                      إلغاء
                    </Button>
                    <Button disabled={cancelPending} onClick={reopenPo}>
                      {cancelPending ? "جارٍ التنفيذ..." : "تأكيد إعادة التفعيل"}
                    </Button>
                  </>
                ) : (
                  <>
                    <p className="text-xs text-muted-foreground flex items-center gap-1.5">
                      <AlertTriangle size={13} className="text-amber-500" />
                      إعادة التفعيل تعيد الأمر لحالته السابقة، والكميات تبقى صفراً لحد ما تدخلها من
                      جديد.
                    </p>
                    <Button
                      variant="outline"
                      onClick={() => setConfirmReopen(true)}
                      className="gap-1.5"
                    >
                      <RotateCcw size={15} /> إعادة تفعيل الأمر
                    </Button>
                  </>
                )}
              </div>
            )}

            {po.status !== "cancelled" && canEdit && (
              <div className="flex justify-end">
                {confirmCancel ? (
                  <div className="w-full max-w-md space-y-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3">
                    <p className="text-xs text-foreground">
                      الإلغاء يعلّم الأمر «ملغي» ويصفّر كميات كل بنوده، والسجل يبقى محفوظاً.
                    </p>
                    <Textarea
                      value={cancelReason}
                      onChange={(e) => setCancelReason(e.target.value)}
                      placeholder="سبب الإلغاء (اختياري)"
                      className="min-h-[60px] text-sm"
                    />
                    <div className="flex justify-end gap-2">
                      <Button variant="ghost" onClick={() => setConfirmCancel(false)}>
                        رجوع
                      </Button>
                      <Button variant="destructive" disabled={cancelPending} onClick={cancelPo}>
                        {cancelPending ? "جارٍ الإلغاء..." : "تأكيد إلغاء الأمر"}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <Button
                    variant="outline"
                    onClick={() => setConfirmCancel(true)}
                    className="gap-1.5 text-destructive hover:text-destructive"
                  >
                    <Ban size={15} /> إلغاء أمر الشراء
                  </Button>
                )}
              </div>
            )}

            {canFullEdit && canEdit && (
              <div className="flex gap-3 justify-end">
                {confirmDelete ? (
                  <>
                    <Button variant="ghost" onClick={() => setConfirmDelete(false)}>
                      إلغاء
                    </Button>
                    <Button
                      variant="destructive"
                      disabled={deleteMutation.isPending}
                      onClick={() => deleteMutation.mutate({ id })}
                    >
                      {deleteMutation.isPending ? "جارٍ الحذف..." : "تأكيد الحذف"}
                    </Button>
                  </>
                ) : (
                  <>
                    {isDraft && (
                      <Button
                        variant="ghost"
                        onClick={() => setConfirmDelete(true)}
                        className="text-destructive hover:text-destructive"
                      >
                        <Trash2 size={15} className="ml-1" /> حذف
                      </Button>
                    )}
                    <Button variant="outline" onClick={startEdit} className="gap-1.5">
                      <Pencil size={15} /> تعديل
                    </Button>
                  </>
                )}
              </div>
            )}
          </>
        ) : (
          <form onSubmit={handleSave} className="space-y-5">
            <div className="bg-card border border-border rounded-lg p-5 space-y-4">
              <h2 className="font-semibold text-sm text-foreground">بيانات أمر الشراء</h2>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div className="space-y-1.5">
                  <Label>رقم أمر الشراء *</Label>
                  <Input
                    value={customerPoNo}
                    onChange={(e) => setCustomerPoNo(e.target.value)}
                    required
                    dir="ltr"
                  />
                  {poNoDuplicate && (
                    <p className="text-xs text-red-600 dark:text-red-400 flex items-center gap-1">
                      <AlertCircle size={13} className="flex-shrink-0" />
                      رقم أمر شراء العميل مستخدم بالفعل — اختر رقماً آخر.
                    </p>
                  )}
                </div>
                <div className="space-y-1.5">
                  <Label>تاريخ أمر الشراء</Label>
                  <Input
                    type="date"
                    value={poDate}
                    onChange={(e) => setPoDate(e.target.value)}
                    dir="ltr"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label>المشتري (المرجع من العميل)</Label>
                  <Input
                    value={buyerName}
                    onChange={(e) => setBuyerName(e.target.value)}
                    placeholder="اسم المشتري / المرجع"
                  />
                </div>
              </div>
              <div className="space-y-1.5">
                <Label>اسم العميل *</Label>
                <CustomerCombobox
                  value={customerName}
                  onChange={(v) => {
                    setCustomerName(v);
                    setCustomerId(null);
                  }}
                  onPick={(c) => {
                    setCustomerId(c.id);
                    setCustomerName(c.name);
                  }}
                />
              </div>
              <div className="space-y-1.5">
                <Label>ملاحظات</Label>
                <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} />
              </div>
            </div>

            <div className="bg-card border border-border rounded-lg overflow-hidden">
              <div className="flex items-center justify-between px-5 py-3 border-b border-border">
                <h2 className="font-semibold text-sm text-foreground">
                  البنود <span className="text-muted-foreground font-normal">({items.length})</span>
                </h2>
                <Button
                  type="button"
                  onClick={addItem}
                  variant="ghost"
                  size="sm"
                  className="gap-1.5 h-7 text-xs"
                >
                  إضافة بند
                </Button>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-muted/30 border-b border-border text-right">
                      <th className="px-3 py-2 text-muted-foreground text-xs font-medium w-8">#</th>
                      <th className="px-3 py-2 text-muted-foreground text-xs font-medium w-32">
                        Part No
                      </th>
                      <th className="px-3 py-2 text-muted-foreground text-xs font-medium w-36">
                        Line Item
                      </th>
                      <th className="px-3 py-2 text-muted-foreground text-xs font-medium">
                        التوصيف
                      </th>
                      <th className="px-3 py-2 text-muted-foreground text-xs font-medium w-20">
                        UOM
                      </th>
                      <th className="px-3 py-2 text-muted-foreground text-xs font-medium w-24">
                        الكمية
                      </th>
                      <th className="px-3 py-2 text-muted-foreground text-xs font-medium w-24">
                        سعر الوحدة
                      </th>
                      <th className="px-3 py-2 text-muted-foreground text-xs font-medium w-32">
                        تاريخ التسليم
                      </th>
                      <th className="px-3 py-2 text-muted-foreground text-xs font-medium w-36">
                        طلب التسعير
                      </th>
                      <th className="px-3 py-2 w-8" />
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((row, i) => {
                      const total = formatLineTotal(row.qty, row.unitPrice);
                      return (
                        <tr
                          key={i}
                          className="border-b border-border last:border-0 hover:bg-muted/20"
                        >
                          <td className="px-3 py-2 text-muted-foreground text-xs text-center">
                            {i + 1}
                          </td>
                          <td className="px-2 py-1.5">
                            <Input
                              value={row.partNo}
                              onChange={(e) => updateItem(i, { partNo: e.target.value })}
                              className="h-7 text-xs"
                              dir="ltr"
                            />
                          </td>
                          <td className="px-2 py-1.5">
                            <Input
                              value={row.lineItem}
                              onChange={(e) => updateItem(i, { lineItem: e.target.value })}
                              className="h-7 text-xs"
                              dir="ltr"
                            />
                          </td>
                          <td className="px-2 py-1.5">
                            <Input
                              value={row.description}
                              onChange={(e) => updateItem(i, { description: e.target.value })}
                              className="h-7 text-xs"
                            />
                          </td>
                          <td className="px-2 py-1.5">
                            <Input
                              value={row.uom}
                              onChange={(e) => updateItem(i, { uom: e.target.value })}
                              className="h-7 text-xs"
                              placeholder="pc"
                            />
                          </td>
                          <td className="px-2 py-1.5">
                            <Input
                              value={row.qty}
                              onChange={(e) => updateItem(i, { qty: e.target.value })}
                              className="h-7 text-xs"
                              type="number"
                              dir="ltr"
                            />
                          </td>
                          <td className="px-2 py-1.5">
                            <Input
                              value={row.unitPrice}
                              onChange={(e) => updateItem(i, { unitPrice: e.target.value })}
                              className="h-7 text-xs"
                              type="number"
                              dir="ltr"
                            />
                          </td>
                          <td className="px-2 py-1.5">
                            <Input
                              type="date"
                              value={row.deliveryDate}
                              onChange={(e) => updateItem(i, { deliveryDate: e.target.value })}
                              className="h-7 text-xs"
                              dir="ltr"
                            />
                          </td>
                          <td className="px-2 py-1.5 text-xs text-center" dir="ltr">
                            {total || "—"}
                          </td>
                          <td className="px-2 py-1.5">
                            <RfqCellPicker
                              rfqs={rfqOptions?.rfqs}
                              rfqId={row.customerRfqId}
                              rfqNo={row.customerRfqNo}
                              onPick={(rfq) =>
                                updateItem(i, {
                                  customerRfqId: rfq ? rfq.id : null,
                                  customerRfqNo: rfq ? rfq.customerRfqNo : "",
                                  customerRfqItemId: null,
                                })
                              }
                            />
                          </td>
                          <td className="px-2 py-1.5 text-center">
                            {items.length > 1 && (
                              <button
                                type="button"
                                onClick={() => removeItem(i)}
                                className="text-muted-foreground hover:text-destructive"
                              >
                                <Trash2 size={14} />
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            {error && (
              <div className="flex items-center gap-2 text-sm text-destructive bg-destructive/10 border border-destructive/20 rounded px-3 py-2">
                <AlertCircle size={14} />
                <span>{error}</span>
              </div>
            )}

            <div className="flex gap-3 justify-end">
              <Button variant="ghost" onClick={() => setEditing(false)}>
                إلغاء
              </Button>
              <Button type="submit" disabled={updateMutation.isPending}>
                {updateMutation.isPending ? "جارٍ الحفظ..." : "حفظ التعديلات"}
              </Button>
            </div>
          </form>
        )}

        {/* Highlight dialog — pick a color + note for the selected item (the
            note appears on /items in the «السبب» column). */}
        <Dialog
          open={highlightItem !== null}
          onOpenChange={(open) => !open && setHighlightItem(null)}
        >
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>تمييز البند {highlightItem?.label}</DialogTitle>
            </DialogHeader>
            <div className="space-y-4 py-2">
              <div>
                <Label className="mb-2 block text-xs">اللون</Label>
                <div className="flex gap-2 flex-wrap">
                  {HIGHLIGHT_COLORS.map((c) => (
                    <button
                      key={c.key}
                      type="button"
                      onClick={() => setHlColor(hlColor === c.key ? null : c.key)}
                      className={`flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-all ${
                        hlColor === c.key
                          ? "border-primary ring-2 ring-primary/30"
                          : "border-border"
                      }`}
                    >
                      <span className={`h-3 w-3 rounded-full ${c.bg}`} />
                      {c.label}
                    </button>
                  ))}
                </div>
              </div>
              <div>
                <Label htmlFor="hl-note" className="mb-1 block text-xs">
                  ملاحظة (تظهر في عمود «السبب»)
                </Label>
                <Textarea
                  id="hl-note"
                  value={hlNote}
                  onChange={(e) => setHlNote(e.target.value)}
                  placeholder="مثال: متابعة مع العميل بخصوص التسليم"
                  rows={2}
                />
              </div>
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => saveHighlight(highlightItem!.id, null, "", true)}
                  disabled={hlSaving}
                  className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-destructive"
                >
                  <Eraser size={13} /> إزالة التمييز
                </button>
                <div className="flex gap-2">
                  <Button variant="ghost" size="sm" onClick={() => setHighlightItem(null)}>
                    إلغاء
                  </Button>
                  <Button
                    size="sm"
                    disabled={hlSaving || !hlColor}
                    onClick={() => saveHighlight(highlightItem!.id, hlColor, hlNote)}
                  >
                    {hlSaving ? "جارٍ الحفظ..." : "حفظ التمييز"}
                  </Button>
                </div>
              </div>
            </div>
          </DialogContent>
        </Dialog>
      </div>
    </Layout>
  );
}
