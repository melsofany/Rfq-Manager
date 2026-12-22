import { useMemo, useState } from "react";
import { Link } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DataTable } from "@/components/DataTable";
import { CategoryPathCell } from "@/components/CategoryPath";
import { useAuth } from "@/contexts/AuthContext";
import { EmployeeKpiPanel } from "@/modules/reports/components/EmployeeKpiPanel";
import { useDebounced } from "@/hooks/use-debounced";
import { cn } from "@/lib/utils";
import {
  BarChart3,
  ClipboardCheck,
  Clock3,
  ExternalLink,
  FileSpreadsheet,
  Inbox,
  ListFilter,
  PackageSearch,
  Printer,
  RefreshCw,
  Search,
  ShoppingCart,
  TrendingUp,
  Users,
  X,
} from "lucide-react";

/**
 * أمر الشغل — the signed-in employee's own work order.
 *
 * Every customer-RFQ line whose open responsibility period is theirs, with the
 * customer, the RFQ numbers and the category path, plus what has happened to the
 * line so far (offers received, converted to a purchase order). Read-only: the
 * page shows the work, it never changes an assignment or a category.
 *
 * The counters at the top are TODAY's — they start at 00:00 Cairo, so the page
 * answers «إيه شغلي النهاردة» and not «إيه كل شغلي». The table below is the work
 * order itself: every open line that is theirs. The toggle on the KPI panel
 * widens the counters to all periods when the total is what he wants.
 *
 * The employee comes from the session on the server — there is no employee
 * picker here, by design.
 */

type KpiScope = "today" | "all";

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
  /** When the responsibility period started — the day the line became theirs. */
  assignedAt: string | null;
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
  kpiScope: { scope: KpiScope; today: string; from: string | null };
  kpis: WorkOrderKpis;
  /** open = كل بنوده المفتوحة · today = اللي اتسند النهاردة · filtered = اللي في الجدول */
  counts: { open: number; today: number; filtered: number };
  rows: WorkOrderRow[];
}

async function fetchWorkOrder(params: {
  search: string;
  pending: boolean;
  includeCancelled: boolean;
  scope: KpiScope;
}): Promise<WorkOrderResponse> {
  const qs = new URLSearchParams();
  if (params.search.trim()) qs.set("search", params.search.trim());
  if (params.pending) qs.set("pending", "1");
  if (params.includeCancelled) qs.set("includeCancelled", "1");
  if (params.scope === "all") qs.set("kpiScope", "all");
  const res = await fetch(`/api/work-order/mine?${qs.toString()}`, { credentials: "include" });
  if (!res.ok) throw new Error(`تعذّر تحميل أمر الشغل (${res.status})`);
  return (await res.json()) as WorkOrderResponse;
}

const num = (n: number): string => n.toLocaleString("en-US");

/** «2026-12-21» ← «21 ديسمبر» — the day the counters start from. */
function dayLabel(ymd: string | null | undefined): string {
  if (!ymd) return "";
  const d = new Date(`${ymd}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return ymd;
  return new Intl.DateTimeFormat("ar-EG-u-nu-latn", { day: "numeric", month: "long" }).format(d);
}

/** A timestamp as the Cairo calendar day the operator reads, not the UTC one. */
function cairoDate(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" }).format(d);
}

type Tone = "default" | "warning" | "positive" | "info";

const TONE_BOX: Record<Tone, string> = {
  default: "bg-muted text-muted-foreground",
  warning: "bg-amber-100 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300",
  positive: "bg-green-100 text-green-700 dark:bg-green-950/50 dark:text-green-300",
  info: "bg-blue-100 text-blue-700 dark:bg-blue-950/50 dark:text-blue-300",
};

const TONE_VALUE: Record<Tone, string> = {
  default: "text-foreground",
  warning: "text-amber-600 dark:text-amber-400",
  positive: "text-green-600 dark:text-green-400",
  info: "text-blue-600 dark:text-blue-400",
};

/** The table's header cell: sticky, so a long work order keeps its columns. */
const TH = "sticky top-0 z-10 bg-muted px-3 py-2.5 text-start font-medium";

/** One KPI card — same card shape the dashboard and the analytics use. */
function KpiCard({
  label,
  value,
  hint,
  icon: Icon,
  tone = "default",
  title,
}: {
  label: string;
  value: number | string;
  hint?: string;
  icon: React.ComponentType<{ size?: number }>;
  tone?: Tone;
  title?: string;
}) {
  return (
    <div className="rounded-lg border border-border bg-card px-3 py-2.5" title={title}>
      <div className="flex items-start justify-between gap-2">
        <p className="text-xs text-muted-foreground">{label}</p>
        <span className={cn("rounded-md p-1", TONE_BOX[tone])}>
          <Icon size={13} />
        </span>
      </div>
      <p className={cn("mt-1 text-2xl font-bold leading-none tabular-nums", TONE_VALUE[tone])}>
        {value}
      </p>
      {hint ? <p className="mt-1 text-[11px] leading-tight text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

/** A filter as a chip instead of a bare checkbox, so its state is readable. */
function FilterChip({
  active,
  onClick,
  icon: Icon,
  children,
}: {
  active: boolean;
  onClick: () => void;
  icon?: React.ComponentType<{ size?: number }>;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors",
        active
          ? "border-primary/40 bg-primary/10 font-medium text-primary"
          : "border-border bg-card text-muted-foreground hover:bg-muted",
      )}
    >
      {Icon ? <Icon size={13} /> : null}
      {children}
    </button>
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
  const [scope, setScope] = useState<KpiScope>("today");

  const { data, isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: ["work-order", debouncedSearch, pendingOnly, includeCancelled, scope],
    queryFn: () =>
      fetchWorkOrder({
        search: debouncedSearch,
        pending: pendingOnly,
        includeCancelled,
        scope,
      }),
  });

  const rows = data?.rows ?? [];
  const kpis = data?.kpis;
  const counts = data?.counts;
  const employeeName = data?.employee?.name ?? employee?.name ?? null;
  const isToday = scope === "today";
  const today = data?.kpiScope?.today;
  const filtersActive = Boolean(debouncedSearch.trim()) || pendingOnly || includeCancelled;

  function clearFilters() {
    setSearch("");
    setPendingOnly(false);
    setIncludeCancelled(false);
  }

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
      "تاريخ الإسناد",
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
      cairoDate(r.assignedAt),
      r.offers,
      r.converted ? "نعم" : "لا",
      r.reviewStatus === "pending" ? "بانتظار الاعتماد" : "معتمد",
    ]);
    return [header, ...body];
  }, [rows]);

  async function exportExcel() {
    const { downloadXlsx } = await import("@/lib/spreadsheet");
    const stamp = cairoDate(new Date().toISOString());
    const title = `أمر الشغل — ${employeeName ?? ""} — ${stamp}`;
    const width = exportRows[0].length;
    const kpiRow = 4 + rows.length + 2;
    await downloadXlsx(`work-order-${stamp}.xlsx`, [
      {
        sheetName: "أمر الشغل",
        rows: [
          [title],
          [],
          ...exportRows,
          [],
          [`المؤشرات: ${isToday ? `النهاردة ${dayLabel(today)}` : "كل الفترات"}`],
          [
            `بنودي: ${kpis?.lines ?? 0}`,
            `طلبات العملاء: ${kpis?.rfqs ?? 0}`,
            `بانتظار الاعتماد: ${kpis?.pending ?? 0}`,
            `وصلها عروض: ${kpis?.withOffers ?? 0}`,
            `اتحولت لأمر شراء: ${kpis?.converted ?? 0}`,
          ],
        ],
        columnWidths: [16, 22, 14, 44, 10, 10, 26, 18, 18, 30, 14, 9, 10, 16],
        boldRows: [1, 3, kpiRow],
        merges: [`A1:${String.fromCharCode(64 + width)}1`],
      },
    ]);
  }

  return (
    <Layout>
      {/* The printed work order is the page itself: the sidebar, the toolbar and
          the filters are hidden, and the KPI header stays above the table. */}
      <style>{`
        @media print {
          aside, header, .no-print { display: none !important; }
          .work-order-print { padding: 0 !important; }
          .work-order-card { border: 0 !important; }
          @page { size: A4 landscape; margin: 8mm; }
          body { background: #fff !important; }
          table { font-size: 10px !important; }
          thead th { position: static !important; }
          /* A bounded, scrolling table would print one screenful and lose the
             rest of the work order. */
          .data-table-scroll { max-height: none !important; overflow: visible !important; }
        }
      `}</style>

      <div className="work-order-print space-y-4 p-3 sm:p-5">
        {/* ── Page header ─────────────────────────────────────────────── */}
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex items-start gap-3">
            <span className="rounded-lg bg-primary/10 p-2 text-primary">
              <ClipboardCheck size={20} />
            </span>
            <div>
              <h1 className="text-xl font-bold leading-tight text-foreground">أمر الشغل</h1>
              <p className="mt-0.5 text-sm text-muted-foreground">
                {employeeName ? (
                  <>
                    البنود المسندة إلى{" "}
                    <span className="font-medium text-foreground">{employeeName}</span>
                  </>
                ) : (
                  "البنود المسندة إليك"
                )}
              </p>
            </div>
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

        {/* ── KPI panel — today's numbers ─────────────────────────────── */}
        <section className="work-order-card overflow-hidden rounded-lg border border-border bg-card">
          <div className="flex flex-col gap-2 border-b border-border px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-wrap items-center gap-2">
              <BarChart3 size={15} className="text-muted-foreground" />
              <h2 className="text-sm font-semibold text-foreground">
                {isToday ? "مؤشرات النهاردة" : "مؤشرات كل الفترات"}
              </h2>
              <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                {isToday ? `من 00:00 ${dayLabel(today)} — بتوقيت القاهرة` : "إجمالي شغلك المفتوح"}
              </span>
            </div>
            <div
              className="no-print inline-flex self-start rounded-md border border-border p-0.5"
              role="group"
              aria-label="فترة المؤشرات"
            >
              {[
                { key: "today" as KpiScope, label: "النهاردة" },
                { key: "all" as KpiScope, label: "كل الفترات" },
              ].map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  onClick={() => setScope(opt.key)}
                  aria-pressed={isToday === (opt.key === "today")}
                  className={cn(
                    "rounded px-2.5 py-1 text-xs transition-colors",
                    isToday === (opt.key === "today")
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:bg-muted",
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2.5 p-3 sm:grid-cols-3 lg:grid-cols-5">
            <KpiCard
              label="بنودي"
              value={num(kpis?.lines ?? 0)}
              hint={isToday ? "اتسندت لك النهاردة" : "بند مفتوح باسمك"}
              icon={PackageSearch}
              title="بنود طلبات العملاء اللي إسنادها بدأ في الفترة المختارة"
            />
            <KpiCard
              label="طلبات العملاء"
              value={num(kpis?.rfqs ?? 0)}
              hint="طلب مختلف"
              icon={Users}
              title="عدد طلبات العملاء المختلفة اللي فيها بنود من الفترة المختارة"
            />
            <KpiCard
              label="بانتظار الاعتماد"
              value={num(kpis?.pending ?? 0)}
              hint="لسه محتاجة اعتماد"
              icon={Clock3}
              tone={(kpis?.pending ?? 0) > 0 ? "warning" : "default"}
              title="من بنود الفترة، اللي إسنادها لسه بانتظار اعتماد المدير"
            />
            <KpiCard
              label="وصلها عروض"
              value={num(kpis?.withOffers ?? 0)}
              hint="عليها عروض موردين"
              icon={TrendingUp}
              tone="positive"
              title="من بنود الفترة، اللي وصلها عرض مورد واحد على الأقل"
            />
            <KpiCard
              label="اتحولت لأمر شراء"
              value={num(kpis?.converted ?? 0)}
              hint="بقى عليها أمر شراء"
              icon={ShoppingCart}
              tone="info"
              title="من بنود الفترة، اللي اتعمل عليها أمر شراء"
            />
          </div>

          <p className="border-t border-border px-3 py-2 text-[11px] leading-relaxed text-muted-foreground">
            {isToday
              ? `المؤشرات بتعدّ البنود اللي إسنادها بدأ النهاردة (${dayLabel(today)} من 00:00 بتوقيت القاهرة) — ${num(counts?.today ?? 0)} بند.`
              : `المؤشرات بتعدّ كل بنودك المفتوحة — ${num(counts?.open ?? 0)} بند.`}{" "}
            الجدول تحت بيعرض كل بنودك المفتوحة
            {filtersActive
              ? `، وبعد الفلاتر: ${num(rows.length)} بند`
              : ` (${num(counts?.open ?? 0)} بند)`}
            .
          </p>
        </section>

        {/* ── عدادات الفترة: البنود اللي جاتله / أسعار جابها / بقت أوامر شراء ── */}
        {employee?.id != null && (
          <div className="no-print">
            <EmployeeKpiPanel employeeId={employee.id} title="عدادات الفترة" />
          </div>
        )}

        {/* ── Search + filters ────────────────────────────────────────── */}
        <section className="no-print rounded-lg border border-border bg-card p-3">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
            <div className="w-full lg:max-w-sm">
              <label
                htmlFor="work-order-search"
                className="mb-1 block text-xs font-medium text-muted-foreground"
              >
                بحث
              </label>
              <div className="relative">
                <Search
                  size={15}
                  className="absolute start-3 top-1/2 -translate-y-1/2 text-muted-foreground"
                />
                <Input
                  id="work-order-search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="كود الصنف، التوصيف، العميل، رقم الطلب…"
                  className="ps-9 pe-9"
                />
                {search ? (
                  <button
                    type="button"
                    onClick={() => setSearch("")}
                    title="مسح البحث"
                    aria-label="مسح البحث"
                    className="absolute end-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  >
                    <X size={14} />
                  </button>
                ) : null}
              </div>
            </div>

            <div className="flex flex-wrap items-end gap-3">
              <div>
                <p className="mb-1 text-xs font-medium text-muted-foreground">فلاتر</p>
                <div className="flex flex-wrap items-center gap-1.5">
                  <FilterChip
                    active={pendingOnly}
                    onClick={() => setPendingOnly((v) => !v)}
                    icon={Clock3}
                  >
                    بانتظار الاعتماد
                  </FilterChip>
                  <FilterChip
                    active={includeCancelled}
                    onClick={() => setIncludeCancelled((v) => !v)}
                    icon={X}
                  >
                    إظهار الملغاة
                  </FilterChip>
                </div>
              </div>

              {/*
                TODO(أحمد): القائمة المنسدلة — مكانها محجوز هنا. أحمد هيقول
                وظيفتها، ولسه مفيش أي منطق وراها. متشيلهاش قبل ما يتحدد.
              */}
              <div>
                <p className="mb-1 text-xs font-medium text-muted-foreground">قائمة</p>
                <span
                  className="inline-flex items-center gap-1.5 rounded-md border border-dashed border-border px-2 py-1.5 text-xs text-muted-foreground"
                  title="قائمة قيد التحديد — في انتظار تحديد وظيفتها"
                >
                  <ListFilter size={13} />
                  <select
                    disabled
                    aria-label="قائمة قيد التحديد"
                    className="bg-transparent text-xs text-muted-foreground outline-none"
                  >
                    <option>قيد التحديد</option>
                  </select>
                </span>
              </div>
            </div>
          </div>

          {filtersActive ? (
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2 text-[11px] text-muted-foreground">
              <span>
                النتايج بعد الفلاتر:{" "}
                <span className="font-medium text-foreground">{num(rows.length)}</span> من{" "}
                {num(counts?.open ?? 0)} بند
              </span>
              <button
                type="button"
                onClick={clearFilters}
                className="text-primary underline-offset-2 hover:underline"
              >
                مسح الفلاتر
              </button>
            </div>
          ) : null}
        </section>

        {/* ── The work order itself ───────────────────────────────────── */}
        <section className="work-order-card overflow-hidden rounded-lg border border-border bg-card">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2.5">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-foreground">بنودي</h2>
              <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                {num(rows.length)} بند
              </span>
            </div>
            <span className="text-[11px] text-muted-foreground">مرتبة بالأحدث طلباً</span>
          </div>

          {isLoading ? (
            <p className="px-4 py-10 text-center text-sm text-muted-foreground">جارٍ التحميل…</p>
          ) : isError ? (
            <p className="px-4 py-10 text-center text-sm text-red-600">
              {(error as Error)?.message ?? "تعذّر تحميل أمر الشغل"}
            </p>
          ) : rows.length === 0 ? (
            <div className="flex flex-col items-center gap-2 px-6 py-12 text-center">
              <span className="rounded-full bg-muted p-3 text-muted-foreground">
                <Inbox size={22} />
              </span>
              <p className="text-sm font-medium text-foreground">
                {filtersActive ? "مفيش بنود مطابقة للفلاتر" : "لا توجد بنود مسندة إليك حالياً"}
              </p>
              <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
                {filtersActive
                  ? "جرّب تشيل الفلاتر أو تغيّر كلمة البحث."
                  : "لما يتسند لك بند في طلب عميل، هيظهر هنا تلقائياً ببيانات العميل والتصنيف وحالة العروض."}
              </p>
              {filtersActive ? (
                <Button variant="outline" size="sm" className="mt-1" onClick={clearFilters}>
                  مسح الفلاتر
                </Button>
              ) : null}
            </div>
          ) : (
            <DataTable minWidth={1250} fixed maxHeight="65vh">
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
                <tr className="text-xs text-muted-foreground">
                  <th className={TH}>#</th>
                  <th className={TH}>كود الصنف</th>
                  <th className={TH}>Part No</th>
                  <th className={TH}>LINE ITEM</th>
                  <th className={TH}>التوصيف</th>
                  <th className={cn(TH, "text-center")}>الوحدة</th>
                  <th className={cn(TH, "text-center")}>الكمية</th>
                  <th className={TH}>العميل</th>
                  <th className={TH}>رقم طلب العميل</th>
                  <th className={TH}>رقم الطلب الداخلي</th>
                  <th className={TH}>التصنيف</th>
                  <th className={TH}>الحالة</th>
                  <th className="sticky top-0 z-10 bg-muted px-2 py-2.5" />
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr
                    key={r.itemId}
                    className={cn(
                      "border-t border-border/60 align-top even:bg-muted/20 hover:bg-muted/40",
                      r.isCancelled && "opacity-60",
                    )}
                  >
                    <td
                      className="px-2 py-3 text-center text-xs text-muted-foreground"
                      title={r.assignedAt ? `مسند في ${cairoDate(r.assignedAt)}` : undefined}
                    >
                      {i + 1}
                    </td>
                    <td className="px-3 py-3 font-mono text-xs" dir="ltr">
                      {r.itemCode ?? "—"}
                    </td>
                    <td
                      className="truncate px-3 py-3 font-mono text-xs"
                      dir="ltr"
                      title={r.partNo ?? undefined}
                    >
                      {r.partNo ?? "—"}
                    </td>
                    <td
                      className="px-3 py-3 font-mono text-xs break-words whitespace-normal"
                      dir="ltr"
                      title={r.lineItem ?? undefined}
                    >
                      {r.lineItem ?? "—"}
                    </td>
                    <td className="px-3 py-3 text-xs">
                      <div className="break-words">{r.description ?? "—"}</div>
                      {r.descriptionTranslation ? (
                        <div className="mt-0.5 text-[11px] leading-snug text-muted-foreground">
                          {r.descriptionTranslation}
                        </div>
                      ) : null}
                    </td>
                    <td className="px-3 py-3 text-center text-xs">{r.uom ?? "—"}</td>
                    <td className="px-3 py-3 text-center text-xs tabular-nums" dir="ltr">
                      {fmtQty(r.qty)}
                    </td>
                    <td className="px-3 py-3 text-xs">
                      <div className="font-medium text-foreground">{r.customerName ?? "—"}</div>
                      {r.entryDate ? (
                        <div className="mt-0.5 text-[11px] text-muted-foreground" dir="ltr">
                          {r.entryDate}
                        </div>
                      ) : null}
                    </td>
                    <td className="px-3 py-3 font-mono text-xs" dir="ltr">
                      {r.customerRfqNo ?? "—"}
                    </td>
                    <td className="px-3 py-3 font-mono text-xs" dir="ltr">
                      {r.internalNo ?? "—"}
                    </td>
                    <td className="px-3 py-3 text-xs">
                      <CategoryPathCell
                        path={r.categoryPath}
                        fallback={r.categoryName}
                        maxWidth={160}
                      />
                    </td>
                    <td className="px-3 py-3 text-xs">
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
                        {r.converted ? (
                          <span className="inline-flex rounded bg-blue-100 px-1.5 py-0.5 text-[10px] font-medium text-blue-700 dark:bg-blue-950/50 dark:text-blue-300">
                            أمر شراء
                          </span>
                        ) : null}
                        {r.reviewStatus === "pending" ? (
                          <span className="inline-flex rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-950/50 dark:text-amber-300">
                            بانتظار الاعتماد
                          </span>
                        ) : null}
                      </div>
                    </td>
                    <td className="px-2 py-3 text-center">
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
        </section>

        <p className="text-[11px] leading-relaxed text-muted-foreground">
          البنود تظهر هنا طالما الإسناد مفتوح باسمك. تغيير المسؤول ينقل البند إلى أمر شغل الموظف
          الجديد، ويفضل تاريخ الإسناد محفوظاً في سجل التدقيق.
        </p>
      </div>
    </Layout>
  );
}
