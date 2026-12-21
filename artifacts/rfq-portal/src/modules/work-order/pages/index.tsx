import { useMemo, useState } from "react";
import { Link } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DataTable } from "@/components/DataTable";
import { CategoryPathCell } from "@/components/CategoryPath";
import { useAuth } from "@/contexts/AuthContext";
import { useDebounced } from "@/hooks/use-debounced";
import { cn } from "@/lib/utils";
import {
  Search,
  FileSpreadsheet,
  Printer,
  ExternalLink,
  ListFilter,
  RefreshCw,
} from "lucide-react";

/**
 * أمر الشغل — the signed-in employee's own work order.
 *
 * Every customer-RFQ line whose open responsibility period is theirs, with the
 * customer, the RFQ numbers and the category path, plus what has happened to the
 * line so far (offers received, converted to a purchase order). Read-only: the
 * page shows the work, it never changes an assignment or a category.
 *
 * The employee comes from the session on the server — there is no employee
 * picker here, by design.
 */

interface WorkOrderRow {
  itemId: number;
  customerRfqId: number;
  itemCode: string | null;
  partNo: string | null;
  lineItem: string | null;
  description: string | null;
  descriptionTranslation: string | null;
  uom: string | null;
  qty: string | null;
  customerName: string | null;
  customerRfqNo: string | null;
  internalNo: string | null;
  rfqStatus: string | null;
  entryDate: string | null;
  categoryId: number | null;
  categoryName: string | null;
  categoryPath: string | null;
  reviewStatus: string;
  offers: number;
  converted: boolean;
  isCancelled: boolean;
}

interface WorkOrderKpis {
  lines: number;
  rfqs: number;
  pending: number;
  withOffers: number;
  converted: number;
}

interface WorkOrderResponse {
  employee: { id: number; name: string | null };
  kpis: WorkOrderKpis;
  rows: WorkOrderRow[];
}

async function fetchWorkOrder(params: {
  search: string;
  pending: boolean;
  includeCancelled: boolean;
}): Promise<WorkOrderResponse> {
  const qs = new URLSearchParams();
  if (params.search.trim()) qs.set("search", params.search.trim());
  if (params.pending) qs.set("pending", "1");
  if (params.includeCancelled) qs.set("includeCancelled", "1");
  const res = await fetch(`/api/work-order/mine?${qs.toString()}`, { credentials: "include" });
  if (!res.ok) throw new Error(`تعذّر تحميل أمر الشغل (${res.status})`);
  return (await res.json()) as WorkOrderResponse;
}

/** One KPI card — same shape as the dashboard/analytics cards. */
function KpiCard({
  label,
  value,
  tone = "default",
  hint,
}: {
  label: string;
  value: number | string;
  tone?: "default" | "warning" | "positive";
  hint?: string;
}) {
  const toneClass =
    tone === "warning"
      ? "text-amber-600 dark:text-amber-400"
      : tone === "positive"
        ? "text-green-600 dark:text-green-400"
        : "text-foreground";
  return (
    <div className="rounded-lg border border-border bg-card px-4 py-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className={cn("mt-1 text-2xl font-bold tabular-nums", toneClass)}>{value}</p>
      {hint && <p className="mt-0.5 text-[11px] text-muted-foreground">{hint}</p>}
    </div>
  );
}

function fmtQty(v: string | null) {
  if (v == null || v === "") return "—";
  const n = Number(v);
  if (!Number.isFinite(n)) return v;
  return n.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

export default function WorkOrderPage() {
  const { employee } = useAuth();
  const [search, setSearch] = useState("");
  const debouncedSearch = useDebounced(search);
  const [pendingOnly, setPendingOnly] = useState(false);
  const [includeCancelled, setIncludeCancelled] = useState(false);

  const { data, isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: ["work-order", debouncedSearch, pendingOnly, includeCancelled],
    queryFn: () =>
      fetchWorkOrder({
        search: debouncedSearch,
        pending: pendingOnly,
        includeCancelled,
      }),
  });

  const rows = data?.rows ?? [];
  const kpis = data?.kpis;

  const exportRows = useMemo(() => {
    const header = [
      "كود الصنف",
      "Part No",
      "LINE ITEM",
      "التوصيف",
      "وحدة القياس",
      "الكمية",
      "العميل",
      "رقم طلب العميل",
      "رقم الطلب الداخلي",
      "التصنيف",
      "العروض",
      "أمر شراء",
      "الحالة",
    ];
    const body = rows.map((r) => [
      r.itemCode ?? "",
      r.partNo ?? "",
      r.lineItem ?? "",
      r.description ?? "",
      r.uom ?? "",
      r.qty != null ? Number(r.qty) : "",
      r.customerName ?? "",
      r.customerRfqNo ?? "",
      r.internalNo ?? "",
      r.categoryPath ?? "",
      r.offers,
      r.converted ? "نعم" : "لا",
      r.reviewStatus === "pending" ? "بانتظار الاعتماد" : "معتمد",
    ]);
    return [header, ...body];
  }, [rows]);

  async function exportExcel() {
    const { downloadXlsx } = await import("@/lib/spreadsheet");
    const stamp = new Date().toISOString().slice(0, 10);
    const title = `أمر الشغل — ${data?.employee?.name ?? employee?.name ?? ""} — ${stamp}`;
    const width = exportRows[0].length;
    await downloadXlsx(`work-order-${stamp}.xlsx`, [
      {
        sheetName: "أمر الشغل",
        rows: [
          [title],
          [],
          ...exportRows,
          [],
          [
            `البنود: ${kpis?.lines ?? 0}`,
            `طلبات العملاء: ${kpis?.rfqs ?? 0}`,
            `بانتظار الاعتماد: ${kpis?.pending ?? 0}`,
            `وصلها عروض: ${kpis?.withOffers ?? 0}`,
            `اتحولت لأمر شراء: ${kpis?.converted ?? 0}`,
          ],
        ],
        columnWidths: [16, 22, 14, 44, 10, 10, 26, 18, 18, 30, 9, 10, 16],
        boldRows: [1, 3],
        merges: [`A1:${String.fromCharCode(64 + width)}1`],
      },
    ]);
  }

  return (
    <Layout>
      {/* The printed work order is the page itself: the sidebar and the toolbar
          are hidden, the table keeps the KPI header above it. */}
      <style>{`
        @media print {
          aside, header, .no-print { display: none !important; }
          .work-order-print { padding: 0 !important; }
          @page { size: A4 landscape; margin: 8mm; }
          body { background: #fff !important; }
          table { font-size: 10px !important; }
        }
      `}</style>

      <div className="work-order-print space-y-5 p-4 sm:p-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <h1 className="text-xl font-bold text-foreground">أمر الشغل</h1>
            <p className="text-sm text-muted-foreground">
              البنود المسندة إليك
              {data?.employee?.name ? ` — ${data.employee.name}` : ""}
            </p>
          </div>
          <div className="no-print flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => void exportExcel()}>
              <FileSpreadsheet size={15} className="me-1.5" />
              تصدير Excel
            </Button>
            <Button variant="outline" size="sm" onClick={() => window.print()}>
              <Printer size={15} className="me-1.5" />
              طباعة / PDF
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void refetch()}
              disabled={isFetching}
              title="تحديث"
            >
              <RefreshCw size={15} className={cn(isFetching && "animate-spin")} />
            </Button>
          </div>
        </div>

        {/* KPIs — this employee's own numbers */}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
          <KpiCard label="بنودي" value={kpis?.lines ?? 0} hint="بنود مسندة إليك" />
          <KpiCard label="طلبات العملاء" value={kpis?.rfqs ?? 0} hint="طلبات مختلفة" />
          <KpiCard
            label="بانتظار الاعتماد"
            value={kpis?.pending ?? 0}
            tone={kpis && kpis.pending > 0 ? "warning" : "default"}
          />
          <KpiCard label="وصلها عروض" value={kpis?.withOffers ?? 0} tone="positive" />
          <KpiCard label="اتحولت لأمر شراء" value={kpis?.converted ?? 0} tone="positive" />
        </div>

        {/* Toolbar */}
        <div className="no-print flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div className="relative w-full sm:max-w-xs">
            <Search
              size={15}
              className="absolute start-3 top-1/2 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="بحث بالكود أو التوصيف أو العميل…"
              className="ps-9"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={pendingOnly}
                onChange={(e) => setPendingOnly(e.target.checked)}
                className="size-3.5 accent-primary"
              />
              بانتظار الاعتماد فقط
            </label>
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={includeCancelled}
                onChange={(e) => setIncludeCancelled(e.target.checked)}
                className="size-3.5 accent-primary"
              />
              إظهار البنود الملغاة
            </label>
            {/*
              TODO(أحمد): القائمة المنسدلة — مكانها محجوز هنا. أحمد هيقول
              وظيفتها، ولسه مفيش أي منطق وراها. متشيلهاش قبل ما يتحدد.
            */}
            <span
              className="inline-flex items-center gap-1.5 rounded border border-dashed border-border px-2 py-1 text-xs text-muted-foreground"
              title="قائمة قيد التحديد — في انتظار تحديد وظيفتها"
            >
              <ListFilter size={13} />
              قائمة (قيد التحديد)
              <select
                disabled
                aria-label="قائمة قيد التحديد"
                className="bg-transparent text-xs text-muted-foreground outline-none"
              >
                <option>—</option>
              </select>
            </span>
          </div>
        </div>

        {/* Table */}
        <div className="rounded-lg border border-border bg-card">
          {isLoading ? (
            <p className="p-6 text-sm text-muted-foreground">جارٍ التحميل…</p>
          ) : isError ? (
            <p className="p-6 text-sm text-red-600">
              {(error as Error)?.message ?? "تعذّر تحميل أمر الشغل"}
            </p>
          ) : rows.length === 0 ? (
            <p className="p-6 text-sm text-muted-foreground">لا توجد بنود مسندة إليك حالياً.</p>
          ) : (
            <DataTable minWidth={1250} fixed>
              <colgroup>
                <col style={{ width: 36 }} />
                <col style={{ width: 130 }} />
                <col style={{ width: 150 }} />
                <col style={{ width: 90 }} />
                <col style={{ width: 260 }} />
                <col style={{ width: 70 }} />
                <col style={{ width: 80 }} />
                <col style={{ width: 150 }} />
                <col style={{ width: 110 }} />
                <col style={{ width: 120 }} />
                <col style={{ width: 170 }} />
                <col style={{ width: 130 }} />
                <col style={{ width: 40 }} />
              </colgroup>
              <thead>
                <tr className="bg-muted/40 text-xs text-muted-foreground">
                  <th className="px-2 py-2.5 text-center font-medium">#</th>
                  <th className="px-3 py-2.5 text-start font-medium">كود الصنف</th>
                  <th className="px-3 py-2.5 text-start font-medium">Part No</th>
                  <th className="px-3 py-2.5 text-start font-medium">LINE ITEM</th>
                  <th className="px-3 py-2.5 text-start font-medium">التوصيف</th>
                  <th className="px-3 py-2.5 text-center font-medium">الوحدة</th>
                  <th className="px-3 py-2.5 text-center font-medium">الكمية</th>
                  <th className="px-3 py-2.5 text-start font-medium">العميل</th>
                  <th className="px-3 py-2.5 text-start font-medium">رقم طلب العميل</th>
                  <th className="px-3 py-2.5 text-start font-medium">رقم الطلب الداخلي</th>
                  <th className="px-3 py-2.5 text-start font-medium">التصنيف</th>
                  <th className="px-3 py-2.5 text-start font-medium">الحالة</th>
                  <th className="px-2 py-2.5" />
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr
                    key={r.itemId}
                    className={cn(
                      "border-t border-border/60 align-top hover:bg-muted/20",
                      r.isCancelled && "opacity-60",
                    )}
                  >
                    <td className="px-2 py-2.5 text-center text-xs text-muted-foreground">
                      {i + 1}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-xs" dir="ltr">
                      {r.itemCode ?? "—"}
                    </td>
                    <td
                      className="px-3 py-2.5 font-mono text-xs truncate"
                      dir="ltr"
                      title={r.partNo ?? undefined}
                    >
                      {r.partNo ?? "—"}
                    </td>
                    <td
                      className="px-3 py-2.5 font-mono text-xs truncate"
                      dir="ltr"
                      title={r.lineItem ?? undefined}
                    >
                      {r.lineItem ?? "—"}
                    </td>
                    <td className="px-3 py-2.5 text-xs">
                      <div className="break-words">{r.description ?? "—"}</div>
                      {r.descriptionTranslation && (
                        <div className="mt-0.5 text-[11px] leading-snug text-muted-foreground">
                          {r.descriptionTranslation}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-center text-xs">{r.uom ?? "—"}</td>
                    <td className="px-3 py-2.5 text-center text-xs" dir="ltr">
                      {fmtQty(r.qty)}
                    </td>
                    <td className="px-3 py-2.5 text-xs">{r.customerName ?? "—"}</td>
                    <td className="px-3 py-2.5 font-mono text-xs" dir="ltr">
                      {r.customerRfqNo ?? "—"}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-xs" dir="ltr">
                      {r.internalNo ?? "—"}
                    </td>
                    <td className="px-3 py-2.5 text-xs">
                      <CategoryPathCell
                        path={r.categoryPath}
                        fallback={r.categoryName}
                        maxWidth={160}
                      />
                    </td>
                    <td className="px-3 py-2.5 text-xs">
                      <div className="flex flex-wrap items-center gap-1">
                        <span
                          className={cn(
                            "inline-flex rounded px-1.5 py-0.5 text-[10px] font-medium",
                            r.offers > 0
                              ? "bg-green-100 text-green-700 dark:bg-green-950/50 dark:text-green-300"
                              : "bg-muted text-muted-foreground",
                          )}
                        >
                          {r.offers > 0 ? `${r.offers} عرض` : "بدون عروض"}
                        </span>
                        {r.converted && (
                          <span className="inline-flex rounded bg-blue-100 px-1.5 py-0.5 text-[10px] font-medium text-blue-700 dark:bg-blue-950/50 dark:text-blue-300">
                            أمر شراء
                          </span>
                        )}
                        {r.reviewStatus === "pending" && (
                          <span className="inline-flex rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-950/50 dark:text-amber-300">
                            بانتظار الاعتماد
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-2 py-2.5 text-center">
                      <Link
                        href={`/customer-rfq/${r.customerRfqId}`}
                        className="no-print inline-flex text-muted-foreground hover:text-primary"
                        title="افتح طلب العميل"
                      >
                        <ExternalLink size={14} />
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </DataTable>
          )}
        </div>

        <p className="text-[11px] text-muted-foreground">
          البنود تظهر هنا طالما الإسناد مفتوح باسمك. تغيير المسؤول ينقل البند إلى أمر شغل الموظف
          الجديد، ويفضل تاريخ الإسناد محفوظاً في سجل التدقيق.
        </p>
      </div>
    </Layout>
  );
}
