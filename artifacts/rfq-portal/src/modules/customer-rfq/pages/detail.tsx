import { CategoryPathCell } from "@/components/CategoryPath";
import { DocumentChain } from "@/components/DocumentChain";
import { useLanguage } from "@/contexts/LanguageContext";
import { useEffect, useState, useCallback } from "react";
import { Link, useLocation, useParams } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import {
  useGetCustomerRfq,
  useUpdateCustomerRfq,
  useDeleteCustomerRfq,
  getGetCustomerRfqQueryKey,
  getListCustomerRfqsQueryKey,
} from "@workspace/api-client-react";
import type { CustomerRfqRequestStatus } from "@workspace/api-client-react";
import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  ArrowLeft,
  Plus,
  Trash2,
  AlertCircle,
  AlertTriangle,
  Pencil,
  Lock,
  CheckCircle2,
  UserCog,
  Printer,
  FileText,
} from "lucide-react";
import { getApiErrorMessage } from "@/lib/api-error";
import { useAuth } from "@/contexts/AuthContext";
import {
  canEditCustomerDoc,
  canPriceCustomerRfq,
  EDIT_PERM,
  hasPermission,
} from "@/lib/permissions";
import { toast } from "sonner";
import { useCustomerRfqNoAvailability } from "../hooks/use-customer-rfq-no-availability";
import { ActionErrorBlock } from "../components/ActionErrorBlock";
import { ItemCodePicker } from "../components/ItemCodePicker";

interface ItemRow {
  id?: number;
  partNo: string;
  lineItem: string;
  description: string;
  uom: string;
  qty: string;
}

// Strip trailing zeros from a NUMERIC qty: "3.0000" → "3", "3.5000" → "3.5".
function formatQty(qty: unknown): string {
  if (qty == null || qty === "") return "";
  const s = String(qty);
  if (!s.includes(".")) return s;
  const trimmed = s.replace(/0+$/, "").replace(/\.$/, "");
  return trimmed === "" ? "0" : trimmed;
}

// Line total = qty * unitPrice, rounded to 4dp and stripped of trailing zeros.
function formatLineTotal(qty: unknown, price: unknown): string {
  const q = Number(qty);
  const p = Number(price);
  if (!isFinite(q) || !isFinite(p) || q === 0 || p === 0) return "";
  const n = Math.round(q * p * 10000) / 10000;
  return formatQty(n);
}

export default function CustomerRfqDetailPage() {
  const params = useParams<{ id: string }>();
  const id = parseInt(params.id, 10);
  const [location, navigate] = useLocation();
  const queryClient = useQueryClient();
  const { t } = useLanguage();

  const { data: rfq, isLoading } = useGetCustomerRfq(id);
  const { employee } = useAuth();
  const canEdit = canEditCustomerDoc(employee?.role, employee?.permissions, EDIT_PERM.customerRfq);
  const isDraft = rfq?.status === "draft";
  // The customer price is set only by employees the manager granted the
  // «تسعير طلب العميل» permission (admins always have it): a single gate covers
  // drafts and finalized RFQs alike — the PATCH endpoint enforces the same.
  const isPricingRole = canPriceCustomerRfq(employee?.role, employee?.permissions);
  // Admins/managers may fully edit a sent (finalized) RFQ; the PATCH endpoint
  // enforces the same role gate.
  const canEditSent = rfq?.status === "sent" && isPricingRole;
  const canFullEdit = (isDraft && canEdit) || canEditSent;
  // Item codes are item-master data: the same permission that edits the item
  // catalogue (`items:edit`) decides who may assign one. The API enforces it.
  const canEditItemCodes = hasPermission(employee?.role, employee?.permissions, "items:edit");
  // A sent (finalized) RFQ is re-priced by writing the item prices alone (the
  // header stays untouched), so the manager is never blocked by a missing or
  // long-passed close date. `canPrice` mirrors the same gate.
  const canRepriceSent = rfq?.status === "sent";
  const canPrice = isPricingRole && (isDraft || canRepriceSent);

  const [editing, setEditing] = useState(false);
  const [customerName, setCustomerName] = useState("");
  const [customerRfqNo, setCustomerRfqNo] = useState("");
  const [entryDate, setEntryDate] = useState("");
  const [expiryDate, setExpiryDate] = useState("");
  const [buyerName, setBuyerName] = useState("");
  const [notes, setNotes] = useState("");
  const [items, setItems] = useState<ItemRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  // A delete refusal carries the reason AND its remedy; showing only the reason
  // left the operator cancelling items that never cleared the blocker.
  const [deleteBlockers, setDeleteBlockers] = useState<
    Array<{ code: string; reason: string; action: string; where?: string }>
  >([]);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const rfqNoAvailability = useCustomerRfqNoAvailability(
    customerRfqNo,
    Number.isFinite(id) ? id : undefined,
  );
  const rfqNoDuplicate = rfqNoAvailability.checked && !rfqNoAvailability.available;

  // Pricing: map of item id → unit price string. Entered after the RFQ is saved;
  // saving prices also finalizes (locks) the RFQ (status → sent).
  const [priceInputs, setPriceInputs] = useState<Record<number, string>>({});
  const [confirmFinalize, setConfirmFinalize] = useState(false);

  // Responsibility per item (source of truth = the customer item). Loaded from
  // the assignments endpoint; edited only through the manual override (audited).
  interface ItemAssignment {
    customerRfqItemId: number;
    categoryId: number | null;
    categoryName: string | null;
    /** «القطاع / العيلة / الفرع» — the whole path, from the API. */
    categoryPath?: string | null;
    employeeId: number | null;
    employeeName: string | null;
    source: string | null;
    /** "pending" until a manager approves the suggestion; drives the tag beside the name. */
    reviewStatus?: "pending" | "approved" | null;
    status: "unclassified" | "classified_unassigned" | "assigned" | "needs_review";
  }
  const [assignments, setAssignments] = useState<Record<number, ItemAssignment>>({});
  // Notes the operator just saved, so the field shows the write without a full
  // refetch (a refetch would drop unsaved price inputs on the same page).
  const [savedNotes, setSavedNotes] = useState<Record<number, string>>({});

  const loadAssignments = useCallback(async () => {
    if (!Number.isFinite(id)) return;
    try {
      const res = await fetch(`/api/customer-rfq/${id}/assignments`, { credentials: "include" });
      if (!res.ok) return;
      const rows = (await res.json()) as ItemAssignment[];
      const m: Record<number, ItemAssignment> = {};
      rows.forEach((r) => (m[r.customerRfqItemId] = r));
      setAssignments(m);
    } catch {
      /* responsibility is advisory on this screen — a failure must not blank the page */
    }
  }, [id]);

  useEffect(() => {
    void loadAssignments();
  }, [loadAssignments, rfq?.id]);

  // The assignment/re-assignment controls live on `/items` → «تصنيفات البنود»
  // (admin/manager only). This page is READ-ONLY for responsibility: it loads the
  // assignments so it can show the category and the responsible employee, and it
  // links to the editing surface — it never offers the change itself.

  // The auto-number warning shows only while the server says the customer RFQ
  // number is still auto-generated. Once the user edits and provides a real
  // number, PATCH clears the flag and the banner disappears.
  const showAutoNumberWarning = rfq?.numberAutoGenerated === true;

  // Populate price inputs from the loaded items (only when the RFQ id changes,
  // so the user's in-progress edits aren't wiped on background refetches).
  useEffect(() => {
    if (!rfq?.items) return;
    const m: Record<number, string> = {};
    rfq.items.forEach((it) => {
      if (it.id != null) m[it.id] = formatQty(it.unitPrice);
    });
    setPriceInputs(m);
  }, [rfq?.id]);

  const updateMutation = useUpdateCustomerRfq({
    mutation: {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: getGetCustomerRfqQueryKey(id) });
        queryClient.invalidateQueries({ queryKey: getListCustomerRfqsQueryKey() });
        setEditing(false);
        setError(null);
        setSuccessMsg("تم حفظ التغييرات بنجاح");
      },
      onError: (err: unknown) => {
        setSuccessMsg(null);
        setError(getApiErrorMessage(err, "فشل تحديث الطلب"));
      },
    },
  });

  const deleteMutation = useDeleteCustomerRfq({
    mutation: {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: getListCustomerRfqsQueryKey() });
        navigate("/customer-rfq");
      },
      onError: (err: unknown) => {
        setError(getApiErrorMessage(err, "فشل حذف الطلب"));
        // The server sends the remedy with each reason; surface it instead of
        // the bare reason, so the operator is told the step that actually works.
        const data = (err as { data?: { blockers?: unknown } })?.data;
        const blockers = Array.isArray(data?.blockers) ? data.blockers : [];
        setDeleteBlockers(blockers as typeof deleteBlockers);
        setConfirmDelete(false);
      },
    },
  });

  const startEdit = () => {
    if (!rfq) return;
    setCustomerName(rfq.customerName);
    setCustomerRfqNo(rfq.customerRfqNo);
    setEntryDate(rfq.entryDate ?? "");
    setExpiryDate(rfq.expiryDate ?? "");
    setBuyerName(rfq.buyerName ?? "");
    setNotes(rfq.notes ?? "");
    setItems(
      (rfq.items ?? []).map((i) => ({
        id: i.id,
        partNo: i.partNo ?? "",
        lineItem: i.lineItem ?? "",
        description: i.description ?? "",
        uom: i.uom ?? "",
        qty: formatQty(i.qty),
      })),
    );
    setEditing(true);
    setError(null);
  };

  const addItem = () =>
    setItems((prev) => [...prev, { partNo: "", lineItem: "", description: "", uom: "", qty: "" }]);
  const removeItem = (i: number) => setItems((prev) => prev.filter((_, idx) => idx !== i));
  const updateItem = (i: number, field: keyof ItemRow, value: string) =>
    setItems((prev) => prev.map((row, idx) => (idx === i ? { ...row, [field]: value } : row)));

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    if (rfqNoDuplicate) {
      setError("رقم طلب تسعير العميل مستخدم بالفعل — اختر رقماً آخر");
      return;
    }
    if (!customerName.trim()) {
      setError("اسم العميل مطلوب");
      return;
    }
    const validItems = items
      // Keep a row identified by any text field — the form has a description
      // column, and dropping description-only rows made items vanish on save.
      .filter((it) => (it.partNo.trim() || it.lineItem.trim() || it.description.trim()) && it.qty)
      .map((it) => ({
        partNo: it.partNo.trim() || undefined,
        lineItem: it.lineItem ? it.lineItem.replace(/\s+/g, "") : undefined,
        description: it.description.trim() || undefined,
        uom: it.uom.trim() || undefined,
        qty: it.qty ? Number(it.qty) : undefined,
      }));
    updateMutation.mutate({
      id,
      data: {
        customerName: customerName.trim(),
        customerRfqNo: customerRfqNo.trim(),
        entryDate: entryDate || undefined,
        expiryDate: expiryDate || undefined,
        buyerName: buyerName.trim(),
        notes: notes.trim(),
        items: validItems,
      } as Parameters<typeof updateMutation.mutate>[0]["data"],
    });
  };

  // Save the entered unit prices and finalize (lock) the RFQ. Re-sends the full
  // item list (with prices) + status:"sent"; the backend requires at least one
  // priced item (partial quotes are allowed — the unpriced items stay open).
  const pricedItemCount = (rfq?.items ?? []).filter((it) => {
    if (it.id == null) return false;
    const p = priceInputs[it.id];
    return p != null && p !== "" && Number(p) > 0;
  }).length;
  const allItemsPriced = pricedItemCount > 0;
  const unpricedItemCount = (rfq?.items ?? []).length - pricedItemCount;

  const grandTotalStr = (() => {
    const sum = (rfq?.items ?? []).reduce((acc, it) => {
      if (it.id == null) return acc;
      const price = priceInputs[it.id] ?? it.unitPrice;
      return acc + Number(formatLineTotal(it.qty, price) || 0);
    }, 0);
    return formatQty(Math.round(sum * 10000) / 10000);
  })();

  const handleFinalize = () => {
    if (!rfq?.items) return;
    setSuccessMsg(null);
    updateMutation.mutate({
      id,
      data: {
        status: "sent",
        items: rfq.items.map((it) => ({
          partNo: it.partNo ?? undefined,
          lineItem: it.lineItem ?? undefined,
          description: it.description ?? undefined,
          uom: it.uom ?? undefined,
          qty: it.qty != null ? Number(it.qty) : undefined,
          unitPrice: it.id != null && priceInputs[it.id] ? Number(priceInputs[it.id]) : undefined,
        })),
      } as Parameters<typeof updateMutation.mutate>[0]["data"],
    });
  };

  // Prices-only save: send each item's id + new unit price. The backend updates
  // unit_price by id (preserving links) without re-running the margin check or
  // changing the status — so a draft can be priced progressively and a sent RFQ
  // re-priced, both without locking/re-finalizing.
  const handleSavePrices = () => {
    if (!rfq?.items) return;
    setSuccessMsg(null);
    updateMutation.mutate({
      id,
      data: {
        items: rfq.items
          .filter((it) => it.id != null)
          .map((it) => ({
            id: it.id,
            unitPrice: it.id != null && priceInputs[it.id] ? Number(priceInputs[it.id]) : undefined,
          })),
      } as Parameters<typeof updateMutation.mutate>[0]["data"],
    });
  };

  if (isLoading) {
    return (
      <Layout>
        <div className="p-6 text-center text-muted-foreground text-sm">جارٍ التحميل...</div>
      </Layout>
    );
  }

  if (!rfq) {
    return (
      <Layout>
        <div className="p-6 text-center">
          <p className="text-muted-foreground text-sm">طلب التسعير غير موجود</p>
          <Link href="/customer-rfq">
            <a className="text-primary text-sm mt-2 inline-block">العودة للقائمة</a>
          </Link>
        </div>
      </Layout>
    );
  }

  return (
    <Layout>
      <div className="w-full p-3 sm:p-5 space-y-5">
        <div className="flex items-center gap-3">
          <Link href="/customer-rfq">
            <a className="text-muted-foreground hover:text-foreground">
              <ArrowLeft size={18} />
            </a>
          </Link>
          <div>
            <h1 className="text-xl font-bold text-foreground flex items-center gap-2">
              <span className="font-mono text-primary">{rfq.internalNo}</span>
              <span
                className={`text-[10px] px-2 py-0.5 rounded font-medium ${
                  isDraft
                    ? "bg-muted text-muted-foreground"
                    : "bg-green-50 text-green-700 dark:bg-green-950/40 dark:text-green-400"
                }`}
              >
                {rfq.status}
              </span>
            </h1>
            <p className="text-muted-foreground text-sm">{rfq.customerName}</p>
          </div>
          <div className="mr-auto flex items-center gap-2">
            {rfq.status === "sent" && (
              <Link href={`/customer-rfq/${rfq.id}/print?view=sent`}>
                <a className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted">
                  <FileText size={14} /> عرض عرض السعر المُرسل
                </a>
              </Link>
            )}
            <Link href={`/customer-rfq/${rfq.id}/print`}>
              <a className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted">
                <Printer size={14} /> طباعة الطلب
              </a>
            </Link>
          </div>
        </div>

        {showAutoNumberWarning && (
          <div className="flex items-start gap-2 text-sm text-amber-700 dark:text-amber-400 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/50 rounded px-3 py-2">
            <AlertTriangle size={15} className="flex-shrink-0 mt-0.5" />
            <span>
              رقم طلب تسعير العميل{" "}
              <span className="font-mono font-semibold">{rfq.customerRfqNo}</span> تم إنشاؤه
              تلقائياً لأن الحقل تُرك فارغاً. عدّل الطلب وأدخل الرقم لإزالة هذا التحذير.
            </span>
          </div>
        )}

        <DocumentChain kind="customer-rfq" id={rfq.id} />

        {editing ? (
          <form onSubmit={handleSave} className="space-y-5">
            <div className="bg-card border border-border rounded-lg p-5 space-y-4">
              <h2 className="font-semibold text-sm text-foreground">تعديل بيانات الطلب</h2>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <Label>اسم العميل *</Label>
                  <Input
                    value={customerName}
                    onChange={(e) => setCustomerName(e.target.value)}
                    required
                  />
                </div>
                <div className="space-y-1.5">
                  <Label>رقم طلب تسعير العميل</Label>
                  <Input
                    value={customerRfqNo}
                    onChange={(e) => setCustomerRfqNo(e.target.value)}
                    dir="ltr"
                  />
                  {rfqNoDuplicate && (
                    <p className="text-xs text-red-600 dark:text-red-400 flex items-center gap-1">
                      <AlertCircle size={13} className="flex-shrink-0" />
                      رقم طلب تسعير العميل مستخدم بالفعل — اختر رقماً آخر.
                    </p>
                  )}
                </div>
                <div className="space-y-1.5">
                  <Label>تاريخ دخول الطلب</Label>
                  <Input
                    type="date"
                    value={entryDate}
                    onChange={(e) => setEntryDate(e.target.value)}
                    dir="ltr"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label>تاريخ انتهاء الطلب</Label>
                  <Input
                    type="date"
                    value={expiryDate}
                    onChange={(e) => setExpiryDate(e.target.value)}
                    dir="ltr"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label>المشتري / الموظف المسئول</Label>
                  <Input value={buyerName} onChange={(e) => setBuyerName(e.target.value)} />
                </div>
                <div className="space-y-1.5 sm:col-span-2">
                  <Label>ملاحظات</Label>
                  <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} />
                </div>
              </div>
            </div>

            <div className="bg-card border border-border rounded-lg overflow-hidden">
              <div className="flex items-center justify-between px-5 py-3 border-b border-border">
                <h2 className="font-semibold text-sm text-foreground">البنود</h2>
                <Button
                  type="button"
                  onClick={addItem}
                  variant="ghost"
                  size="sm"
                  className="gap-1.5 h-7 text-xs"
                >
                  <Plus size={13} /> إضافة بند
                </Button>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[820px] table-fixed text-sm">
                  <colgroup>
                    {/* نفس قواعد جدول العرض: أوزان صريحة، والتوصيف واخد الباقي */}
                    <col style={{ width: 36 }} />
                    <col style={{ width: 150 }} />
                    <col style={{ width: 175 }} />
                    <col style={{ width: 130 }} />
                    <col />
                    <col style={{ width: 80 }} />
                    <col style={{ width: 100 }} />
                    <col style={{ width: 36 }} />
                  </colgroup>
                  <thead>
                    <tr className="bg-muted/30 border-b border-border text-right">
                      <th className="px-3 py-2 text-muted-foreground text-xs font-medium w-8">#</th>
                      <th className="px-3 py-2 text-muted-foreground text-xs font-medium">
                        Part No
                      </th>
                      <th className="px-3 py-2 text-muted-foreground text-xs font-medium">
                        Line Item
                      </th>
                      <th className="px-3 py-2 text-muted-foreground text-xs font-medium">
                        كود الصنف
                      </th>
                      <th className="px-3 py-2 text-muted-foreground text-xs font-medium">
                        التوصيف
                      </th>
                      <th className="px-3 py-2 text-muted-foreground text-xs font-medium">UOM</th>
                      <th className="px-3 py-2 text-muted-foreground text-xs font-medium">
                        الكمية
                      </th>
                      <th className="px-3 py-2 w-8" />
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((row, i) => (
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
                            onChange={(e) => updateItem(i, "partNo", e.target.value)}
                            className="h-7 w-full min-w-0 text-xs"
                            dir="ltr"
                          />
                        </td>
                        <td className="px-2 py-1.5">
                          <Input
                            value={row.lineItem}
                            onChange={(e) => updateItem(i, "lineItem", e.target.value)}
                            className="h-7 w-full min-w-0 text-xs"
                            dir="ltr"
                          />
                        </td>
                        <td className="px-2 py-1.5">
                          {row.id != null && canEditItemCodes ? (
                            <ItemCodePicker
                              itemId={row.id}
                              currentCode={
                                rfq?.items?.find((it) => it.id === row.id)?.itemCode ?? null
                              }
                              description={row.description}
                              onSaved={() => {
                                queryClient.invalidateQueries({
                                  queryKey: getGetCustomerRfqQueryKey(id),
                                });
                              }}
                            />
                          ) : (
                            <span className="text-xs text-muted-foreground">
                              {row.id == null ? "بعد الحفظ" : "—"}
                            </span>
                          )}
                        </td>
                        <td className="px-2 py-1.5">
                          <Input
                            value={row.description}
                            onChange={(e) => updateItem(i, "description", e.target.value)}
                            className="h-7 w-full min-w-0 text-xs"
                            placeholder="توصيف البند"
                          />
                        </td>
                        <td className="px-2 py-1.5">
                          <Input
                            value={row.uom}
                            onChange={(e) => updateItem(i, "uom", e.target.value)}
                            className="h-7 w-full min-w-0 text-xs"
                            dir="ltr"
                          />
                        </td>
                        <td className="px-2 py-1.5">
                          <Input
                            value={row.qty}
                            onChange={(e) => updateItem(i, "qty", e.target.value)}
                            className="h-7 w-full min-w-0 text-xs"
                            type="number"
                            dir="ltr"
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
                    ))}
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
              <Button
                type="button"
                variant="ghost"
                onClick={() => {
                  setEditing(false);
                  setError(null);
                }}
              >
                إلغاء
              </Button>
              <Button type="submit" disabled={updateMutation.isPending}>
                {updateMutation.isPending ? "جارٍ الحفظ..." : "حفظ التعديلات"}
              </Button>
            </div>
          </form>
        ) : (
          <>
            <div className="bg-card border border-border rounded-lg p-5">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <DetailField label="العميل" value={rfq.customerName} />
                <DetailField label="رقم طلب تسعير العميل" value={rfq.customerRfqNo} mono />
                <DetailField label="تاريخ دخول الطلب" value={rfq.entryDate ?? "—"} ltr />
                <DetailField label="تاريخ انتهاء الطلب" value={rfq.expiryDate ?? "—"} ltr />
                <DetailField label="المشتري / الموظف المسئول" value={rfq.buyerName ?? "—"} />
                <DetailField label="المدخل" value={rfq.employeeName ?? "—"} />
                <DetailField
                  label="تاريخ الإنشاء"
                  value={new Date(rfq.createdAt).toLocaleString("ar-EG")}
                />
                <div className="space-y-1">
                  <Label className="text-muted-foreground text-xs">حالة الطلب</Label>
                  <RequestStatusBadge status={rfq.requestStatus} />
                </div>
                {rfq.notes && (
                  <div className="sm:col-span-2 space-y-1">
                    <Label className="text-muted-foreground text-xs">ملاحظات</Label>
                    <p className="text-sm text-foreground whitespace-pre-wrap">{rfq.notes}</p>
                  </div>
                )}
              </div>
            </div>

            {/* Responsibility summary — the AI classifies every item and assigns
                it to the owner of its category the moment the request is saved.
                This banner is where the operator sees the outcome and, if
                authorised, re-runs it. */}
            {(() => {
              const items = rfq.items ?? [];
              const total = items.length;
              if (total === 0) return null;
              const rows = items.map((it) => (it.id != null ? assignments[it.id] : undefined));
              const unclassified = rows.filter((r) => r?.status === "unclassified").length;
              const unassigned = rows.filter((r) => r?.status === "classified_unassigned").length;
              const assigned = total - unclassified - unassigned;
              const allDone = unclassified === 0 && unassigned === 0;
              return (
                <div
                  className={`rounded-lg border p-4 flex flex-wrap items-center gap-x-5 gap-y-2 text-sm ${
                    allDone
                      ? "border-green-200 bg-green-50 dark:border-green-900 dark:bg-green-950/30"
                      : "border-amber-200 bg-amber-50 dark:border-amber-900 dark:bg-amber-950/30"
                  }`}
                >
                  <span className="font-semibold text-foreground flex items-center gap-1.5">
                    {allDone ? <UserCog size={15} /> : <AlertTriangle size={15} />} مسؤولية البنود
                  </span>
                  <span className="text-foreground">
                    أُسند <strong>{assigned}</strong> من <strong>{total}</strong> بند
                  </span>
                  {unclassified > 0 && (
                    <span className="text-amber-700 dark:text-amber-400 flex items-center gap-1">
                      <AlertTriangle size={13} />
                      {unclassified} غير مصنّف
                    </span>
                  )}
                  {unassigned > 0 && (
                    <span className="text-amber-700 dark:text-amber-400 flex items-center gap-1">
                      <AlertTriangle size={13} />
                      {unassigned} بلا مسؤول
                    </span>
                  )}
                  {(unclassified > 0 || unassigned > 0) && (
                    <Link
                      href="/items?tab=categories"
                      className="ms-auto text-xs font-medium text-primary hover:underline"
                    >
                      إدارة التصنيف والمسؤول من «تصنيفات البنود» ←
                    </Link>
                  )}
                </div>
              );
            })()}

            <div className="bg-card border border-border rounded-lg overflow-hidden">
              <div className="px-5 py-3 border-b border-border">
                <h2 className="font-semibold text-sm text-foreground">
                  البنود{" "}
                  <span className="text-muted-foreground font-normal">
                    ({rfq.items?.length ?? 0})
                  </span>
                </h2>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[1900px] table-fixed text-sm">
                  <colgroup>
                    {/* الأوزان صريحة: التوصيف واخد الباقي (≥ 400px على أي شاشة)،
                        والأعمدة القصيرة أوزان ثابتة صغيرة. */}
                    <col style={{ width: 40 }} />
                    <col style={{ width: 110 }} />
                    <col style={{ width: 100 }} />
                    <col style={{ width: 110 }} />
                    <col />
                    <col style={{ width: 110 }} />
                    <col style={{ width: 70 }} />
                    <col style={{ width: 90 }} />
                    <col style={{ width: 90 }} />
                    <col style={{ width: 90 }} />
                    <col style={{ width: 70 }} />
                    <col style={{ width: 200 }} />
                    <col style={{ width: 120 }} />
                  </colgroup>
                  <thead>
                    <tr className="bg-muted/30 border-b border-border text-right">
                      <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium w-8">
                        #
                      </th>
                      <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium whitespace-nowrap">
                        {t("table.itemCode")}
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
                      <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium">
                        ملاحظة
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
                        أمر شراء
                      </th>
                      <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium">
                        التصنيف
                      </th>
                      <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium">
                        الموظف المسند إليه
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {(rfq.items ?? []).length === 0 ? (
                      <tr>
                        <td
                          colSpan={13}
                          className="px-4 py-6 text-center text-muted-foreground text-sm"
                        >
                          لا توجد بنود
                        </td>
                      </tr>
                    ) : (
                      (rfq.items ?? []).map((it, i) => {
                        const price = it.id != null ? (priceInputs[it.id] ?? "") : "";
                        // Highlight rows that already have an issued customer PO.
                        const rowTint = it.hasPo ? "bg-green-50/60 dark:bg-green-950/20" : "";
                        return (
                          <tr
                            key={it.id}
                            className={`border-b border-border last:border-0 hover:bg-muted/20 ${rowTint}`}
                          >
                            <td className="px-4 py-2.5 text-muted-foreground text-xs text-center">
                              {i + 1}
                            </td>
                            <td
                              className="px-4 py-2.5 font-mono text-xs whitespace-nowrap"
                              dir="ltr"
                            >
                              {canEditItemCodes && it.id != null ? (
                                <ItemCodePicker
                                  itemId={it.id}
                                  currentCode={it.itemCode}
                                  state={it.itemCodeState}
                                  description={it.description}
                                  onSaved={() => {
                                    queryClient.invalidateQueries({
                                      queryKey: getGetCustomerRfqQueryKey(id),
                                    });
                                    queryClient.invalidateQueries({
                                      queryKey: getListCustomerRfqsQueryKey(),
                                    });
                                  }}
                                />
                              ) : (
                                (it.itemCode ??
                                (it.itemCodeState === "pending" ? "بانتظار الاعتماد" : "يحتاج كود"))
                              )}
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
                            <td className="px-4 py-2.5">
                              {canFullEdit ? (
                                <input
                                  key={`note-${it.id}-${it.id != null ? (savedNotes[it.id] ?? "") : ""}`}
                                  defaultValue={
                                    it.id != null && it.id in savedNotes
                                      ? savedNotes[it.id]
                                      : (it.notes ?? "")
                                  }
                                  placeholder="ملاحظة"
                                  className="w-full min-w-0 rounded border border-border bg-background px-1.5 py-1 text-xs"
                                  onBlur={async (e) => {
                                    if (it.id == null) return;
                                    const notes = e.target.value.trim();
                                    const current =
                                      it.id in savedNotes ? savedNotes[it.id] : (it.notes ?? "");
                                    if (current === notes) return;
                                    const res = await fetch(
                                      `/api/customer-rfq/items/${it.id}/notes`,
                                      {
                                        method: "PATCH",
                                        headers: { "Content-Type": "application/json" },
                                        credentials: "include",
                                        body: JSON.stringify({ notes }),
                                      },
                                    );
                                    if (res.ok) {
                                      setSavedNotes((prev) => ({ ...prev, [it.id!]: notes }));
                                    }
                                  }}
                                />
                              ) : (
                                <span className="text-xs">{it.notes || "—"}</span>
                              )}
                            </td>
                            <td className="px-4 py-2.5 text-xs">{it.uom ?? "—"}</td>
                            <td className="px-4 py-2.5 text-xs" dir="ltr">
                              {formatQty(it.qty) || "—"}
                            </td>
                            <td className="px-4 py-2.5 text-xs">
                              {canPrice ? (
                                <Input
                                  type="number"
                                  dir="ltr"
                                  inputMode="decimal"
                                  className="w-24 h-8 text-xs"
                                  value={price}
                                  placeholder="0"
                                  onChange={(e) =>
                                    it.id != null &&
                                    setPriceInputs((prev) => ({
                                      ...prev,
                                      [it.id!]: e.target.value,
                                    }))
                                  }
                                />
                              ) : (
                                <span dir="ltr">{formatQty(it.unitPrice) || "—"}</span>
                              )}
                            </td>
                            <td className="px-4 py-2.5 text-xs" dir="ltr">
                              {canPrice
                                ? formatLineTotal(it.qty, price) || "—"
                                : formatQty(it.total) || "—"}
                            </td>
                            <td className="px-4 py-2.5 text-center">
                              {it.hasPo ? (
                                <span
                                  title="صدر أمر شراء لهذا البند"
                                  className="inline-flex items-center justify-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-green-100 text-green-700 dark:bg-green-950/50 dark:text-green-300"
                                >
                                  أمر شراء
                                </span>
                              ) : (
                                <span className="text-muted-foreground">—</span>
                              )}
                            </td>
                            <td className="px-4 py-2.5 text-xs">
                              {(() => {
                                const a = it.id != null ? assignments[it.id] : undefined;
                                // The line's own classification first when no
                                // assignment exists: a classified line without a
                                // responsible employee is «بلا مسؤول», never
                                // «غير مصنّف».
                                const name = a?.categoryName ?? it.categoryName ?? null;
                                if (!name && !a?.categoryPath)
                                  return (
                                    <span className="text-amber-600 dark:text-amber-400">
                                      غير مصنّف
                                    </span>
                                  );
                                // خلية التصنيف الموحّدة: آخر مستويين بالعربي،
                                // والمسار الكامل بالإنجليزي في الـtooltip.
                                return (
                                  <CategoryPathCell
                                    path={a?.categoryPath}
                                    fallback={name}
                                    maxWidth={200}
                                  />
                                );
                              })()}
                            </td>
                            <td className="px-4 py-2.5 text-xs whitespace-nowrap">
                              {(() => {
                                const a = it.id != null ? assignments[it.id] : undefined;
                                if (!a?.employeeName)
                                  return <span className="text-muted-foreground">—</span>;
                                return (
                                  <span className="inline-flex items-center gap-1.5">
                                    <span className="text-foreground">{a.employeeName}</span>
                                    {a.reviewStatus === "pending" && (
                                      <span className="inline-flex px-1.5 py-0.5 rounded text-[10px] font-medium bg-amber-100 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300">
                                        بانتظار الاعتماد
                                      </span>
                                    )}
                                  </span>
                                );
                              })()}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                  {(rfq.items ?? []).length > 0 && (
                    <tfoot>
                      <tr className="bg-muted/20 border-t-2 border-border font-semibold">
                        <td colSpan={8} className="px-4 py-2.5" />
                        <td className="px-4 py-2.5 text-xs text-muted-foreground whitespace-nowrap">
                          الإجمالي الكلي
                        </td>
                        <td className="px-4 py-2.5 text-sm" dir="ltr">
                          {grandTotalStr || "—"}
                        </td>
                        <td colSpan={3} className="px-4 py-2.5" />
                      </tr>
                    </tfoot>
                  )}
                </table>
              </div>
              {isDraft && isPricingRole && (rfq.items ?? []).length > 0 && (
                <div className="px-5 py-3 border-t border-border flex items-center justify-between gap-3">
                  <p className="text-xs text-muted-foreground flex items-center gap-1.5">
                    <AlertTriangle size={13} className="text-amber-500" />
                    {unpricedItemCount > 0
                      ? `${pricedItemCount} من ${(rfq.items ?? []).length} بند مسعَّر — البنود بلا سعر تبقى بدون تسعير. `
                      : ""}
                    تثبيت الطلب يحفظ الأسعار ويمنع أي تعديل لاحق للموظفين. يمكن للمدير تعديل الأسعار
                    وتثبيت الطلب في أي وقت.
                  </p>
                  {confirmFinalize ? (
                    <div className="flex gap-2">
                      <Button variant="ghost" onClick={() => setConfirmFinalize(false)}>
                        إلغاء
                      </Button>
                      <Button disabled={updateMutation.isPending} onClick={handleFinalize}>
                        {updateMutation.isPending ? "جارٍ التثبيت..." : "تأكيد التثبيت"}
                      </Button>
                    </div>
                  ) : (
                    <div className="flex gap-2">
                      <Button
                        variant="outline"
                        disabled={!allItemsPriced || updateMutation.isPending}
                        onClick={handleSavePrices}
                        className="gap-1.5"
                      >
                        حفظ البنود المسعَّرة فقط
                      </Button>
                      <Button
                        disabled={!allItemsPriced}
                        onClick={() => setConfirmFinalize(true)}
                        className="gap-1.5"
                      >
                        <Lock size={15} /> حفظ الأسعار وتثبيت الطلب
                      </Button>
                    </div>
                  )}
                </div>
              )}
              {canRepriceSent && isPricingRole && (rfq.items ?? []).length > 0 && (
                <div className="px-5 py-3 border-t border-border flex items-center justify-between gap-3">
                  <p className="text-xs text-muted-foreground flex items-center gap-1.5">
                    <AlertTriangle size={13} className="text-amber-500" />
                    الطلب مثبَّت — يمكن للمدير تعديل أسعار العميل في أي وقت، حتى بعد تاريخ الانتهاء.
                  </p>
                  <Button
                    disabled={updateMutation.isPending}
                    onClick={handleSavePrices}
                    className="gap-1.5"
                  >
                    {updateMutation.isPending ? "جارٍ الحفظ..." : "حفظ الأسعار"}
                  </Button>
                </div>
              )}
            </div>

            {successMsg && !error && (
              <div className="flex items-center gap-2 text-sm bg-emerald-50 border border-emerald-200 text-emerald-700 rounded px-3 py-2">
                <CheckCircle2 size={14} />
                <span>{successMsg}</span>
              </div>
            )}

            {error && (
              <ActionErrorBlock error={error} blockers={deleteBlockers} testId="delete-error" />
            )}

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
                canFullEdit && (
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
                )
              )}
            </div>
          </>
        )}
      </div>
    </Layout>
  );
}

function DetailField({
  label,
  value,
  mono,
  ltr,
}: {
  label: string;
  value: string;
  mono?: boolean;
  ltr?: boolean;
}) {
  return (
    <div className="space-y-1">
      <Label className="text-muted-foreground text-xs">{label}</Label>
      <p
        className={`text-sm text-foreground ${mono ? "font-mono" : ""}`}
        dir={ltr ? "ltr" : undefined}
      >
        {value}
      </p>
    </div>
  );
}

// Colored badge for the derived request status. Each stage gets a distinct
// color so the status reads at a glance.
function RequestStatusBadge({ status }: { status?: CustomerRfqRequestStatus | null }) {
  if (!status) {
    return <span className="text-xs text-muted-foreground">—</span>;
  }
  const STAGE_STYLES: Record<string, string> = {
    received: "bg-slate-100 text-slate-600 dark:bg-slate-900/50 dark:text-slate-300",
    supplier_priced: "bg-blue-100 text-blue-700 dark:bg-blue-950/50 dark:text-blue-300",
    customer_priced: "bg-amber-100 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300",
    po_issued: "bg-indigo-100 text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300",
    delivered: "bg-green-100 text-green-700 dark:bg-green-950/50 dark:text-green-300",
    failed: "bg-red-100 text-red-700 dark:bg-red-950/50 dark:text-red-300",
    expired: "bg-red-100 text-red-700 dark:bg-red-950/50 dark:text-red-300",
  };
  const cls = STAGE_STYLES[status.stage] ?? STAGE_STYLES.received;
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium ${cls}`}>
      {status.label}
    </span>
  );
}
