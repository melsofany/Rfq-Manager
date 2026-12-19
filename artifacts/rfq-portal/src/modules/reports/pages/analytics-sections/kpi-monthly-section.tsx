/**
 * عدادات KPI الشهرية — لكل موظف، لكل تصنيف، لكل شهر.
 *
 * أربعة أرقام فقط، وكل رقم حقيقة مقروءة من الداتابيز (مش معادلة):
 *   • بنود وردت      — بنود طلبات العملاء المسندة للموظف؛
 *   • بنود اتسعرت    — من البنود دي، اللي عليها سعر اتبعت للعميل؛
 *   • أسعار اتجابت   — أسعار موردين وصلت على البنود دي؛
 *   • بقى أمر شراء   — البنود اللي وصلت لأمر شراء عميل.
 *
 * الشهر هو شهر ورود البند (تاريخ إدخال طلب العميل)، والتصنيف هو الأب اللي
 * شايل المسؤولية — فالفرعي بيتحسب تحت أبوه. حساب «Migration» (استيراد أغسطس)
 * مستبعد من كل عدد، ومكتوب على الشاشة إنه مستبعد.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { RefreshCw, Table2, UserCog } from "lucide-react";
import { toast } from "sonner";
import { getApiErrorMessage } from "@/lib/api-error";

export interface KpiMonthlyRow {
  employeeId: number;
  employeeName: string;
  categoryId: number | null;
  categoryName: string | null;
  month: string;
  received: number;
  priced: number;
  linesWithPrices: number;
  pricesObtained: number;
  poLines: number;
}

export interface KpiMonthlyEmployee {
  employeeId: number;
  employeeName: string;
  received: number;
  priced: number;
  linesWithPrices: number;
  pricesObtained: number;
  poLines: number;
  categories: Array<{
    categoryId: number | null;
    categoryName: string;
    received: number;
    priced: number;
    pricesObtained: number;
    poLines: number;
  }>;
}

export interface KpiMonthlyResponse {
  range: { from: string; to: string };
  months: string[];
  rows: KpiMonthlyRow[];
  employees: KpiMonthlyEmployee[];
  totals: {
    received: number;
    priced: number;
    linesWithPrices: number;
    pricesObtained: number;
    poLines: number;
  };
  coverage: {
    linesInRange: number;
    assigned: number;
    withoutOwner: number;
    /** بلا صف إسناد لكن تصنيفهم له مسؤول — ناقصهم تسوية، مش مسؤولية. */
    ownerAvailable: number;
    /** تصنيفهم قائم لكن الأب اللي فوقه بلا مسؤول. */
    noOwner: number;
    withoutCategory: number;
    noOwnerParents: Array<{ name: string; lines: number }>;
    excludedImportLines: number;
  };
  definitions: Record<string, string>;
}

const MONTH_FMT = new Intl.DateTimeFormat("ar-EG-u-nu-latn", { month: "long", year: "numeric" });

/** «2026-11» ← «نوفمبر 2026» */
export function monthLabel(month: string): string {
  const [y, m] = month.split("-").map((v) => Number.parseInt(v, 10));
  if (!y || !m) return month;
  return MONTH_FMT.format(new Date(y, m - 1, 1));
}

const num = (n: number): string => n.toLocaleString("en-US");

const pct = (part: number, whole: number): number => (whole ? Math.round((part / whole) * 100) : 0);

function Stat({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: string;
  hint?: string;
  tone: string;
}) {
  return (
    <div className="bg-card border border-border rounded-lg p-3">
      <div className={`text-lg font-semibold ${tone}`}>{value}</div>
      <div className="text-[11px] text-muted-foreground">{label}</div>
      {hint ? <div className="text-[10px] text-muted-foreground/80 mt-0.5">{hint}</div> : null}
    </div>
  );
}

export function KpiMonthlySection() {
  const [data, setData] = useState<KpiMonthlyResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [period, setPeriod] = useState("6");
  const [employeeFilter, setEmployeeFilter] = useState("all");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const now = new Date();
      const to = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
      const monthsBack = Number.parseInt(period, 10);
      const fromDate = new Date(now.getFullYear(), now.getMonth() - (monthsBack - 1), 1);
      const from = `${fromDate.getFullYear()}-${String(fromDate.getMonth() + 1).padStart(2, "0")}`;
      const res = await fetch(`/api/analytics/procurement/kpi-monthly?from=${from}&to=${to}`, {
        credentials: "include",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setData((await res.json()) as KpiMonthlyResponse);
    } catch (e) {
      toast.error(getApiErrorMessage(e, "فشل تحميل عدادات الموظفين"));
    } finally {
      setLoading(false);
    }
  }, [period]);

  useEffect(() => {
    void load();
  }, [load]);

  const rows = useMemo(() => {
    const all = data?.rows ?? [];
    return employeeFilter === "all"
      ? all
      : all.filter((r) => String(r.employeeId) === employeeFilter);
  }, [data, employeeFilter]);

  const totals = data?.totals;
  const coverage = data?.coverage;
  const employees = data?.employees ?? [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-semibold text-base text-foreground flex items-center gap-2">
            <Table2 size={18} className="text-teal-500" />
            عدادات الموظفين — لكل تصنيف ولكل شهر
          </h2>
          <p className="text-xs text-muted-foreground mt-0.5">
            بنود وردت، بنود اتسعرت، أسعار اتجابت، وبقت أمر شراء — شهر ورود البند، والتصنيف الأب اللي
            شايل المسؤولية
          </p>
        </div>
        <div className="flex items-center gap-2">
          <select
            aria-label="الفترة"
            className="text-xs border border-border rounded-md bg-card px-2 py-1 text-foreground"
            value={period}
            onChange={(e) => setPeriod(e.target.value)}
          >
            <option value="3">آخر 3 شهور</option>
            <option value="6">آخر 6 شهور</option>
            <option value="12">آخر 12 شهر</option>
            <option value="24">آخر 24 شهر</option>
          </select>
          <select
            aria-label="الموظف"
            className="text-xs border border-border rounded-md bg-card px-2 py-1 text-foreground"
            value={employeeFilter}
            onChange={(e) => setEmployeeFilter(e.target.value)}
          >
            <option value="all">كل الموظفين</option>
            {employees.map((e) => (
              <option key={e.employeeId} value={String(e.employeeId)}>
                {e.employeeName}
              </option>
            ))}
          </select>
          <button
            onClick={() => void load()}
            className="text-xs text-muted-foreground hover:text-foreground flex items-center gap-1"
          >
            <RefreshCw size={12} /> تحديث
          </button>
        </div>
      </div>

      {loading ? (
        <div className="text-sm text-muted-foreground animate-pulse">جارٍ التحميل…</div>
      ) : !data || rows.length === 0 ? (
        <div className="bg-card border border-border rounded-lg p-6 text-center text-sm text-muted-foreground">
          مفيش بنود مسندة لموظفين في الفترة دي.
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <Stat
              label="بنود وردت"
              value={num(totals?.received ?? 0)}
              tone="text-teal-600"
              hint={
                data.range ? `${monthLabel(data.range.from)} — ${monthLabel(data.range.to)}` : ""
              }
            />
            <Stat
              label="بنود اتسعرت"
              value={num(totals?.priced ?? 0)}
              tone="text-blue-600"
              hint={`${pct(totals?.priced ?? 0, totals?.received ?? 0)}% من اللي ورد`}
            />
            <Stat
              label="أسعار اتجابت"
              value={num(totals?.pricesObtained ?? 0)}
              tone="text-indigo-600"
              hint={`على ${num(totals?.linesWithPrices ?? 0)} بند`}
            />
            <Stat
              label="بقى أمر شراء"
              value={num(totals?.poLines ?? 0)}
              tone="text-emerald-600"
              hint={`${pct(totals?.poLines ?? 0, totals?.received ?? 0)}% من اللي ورد`}
            />
          </div>

          {employees.length > 0 && (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
              {employees
                .filter((e) => employeeFilter === "all" || String(e.employeeId) === employeeFilter)
                .map((e) => (
                  <div key={e.employeeId} className="bg-card border border-border rounded-lg p-4">
                    <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                      <UserCog size={14} className="text-teal-500" />
                      <span className="truncate">{e.employeeName}</span>
                    </div>
                    <div className="grid grid-cols-4 gap-2 mt-3 text-center">
                      <div>
                        <div className="text-sm font-semibold text-teal-600">{num(e.received)}</div>
                        <div className="text-[10px] text-muted-foreground">وردت</div>
                      </div>
                      <div>
                        <div className="text-sm font-semibold text-blue-600">{num(e.priced)}</div>
                        <div className="text-[10px] text-muted-foreground">اتسعرت</div>
                      </div>
                      <div>
                        <div className="text-sm font-semibold text-indigo-600">
                          {num(e.pricesObtained)}
                        </div>
                        <div className="text-[10px] text-muted-foreground">أسعار اتجابت</div>
                      </div>
                      <div>
                        <div className="text-sm font-semibold text-emerald-600">
                          {num(e.poLines)}
                        </div>
                        <div className="text-[10px] text-muted-foreground">أمر شراء</div>
                      </div>
                    </div>
                    <div className="mt-2 text-[11px] text-muted-foreground truncate">
                      {e.categories
                        .slice(0, 3)
                        .map((c) => `${c.categoryName} (${num(c.received)})`)
                        .join("، ")}
                      {e.categories.length > 3 ? ` +${e.categories.length - 3}` : ""}
                    </div>
                  </div>
                ))}
            </div>
          )}

          <div className="bg-card border border-border rounded-lg overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-muted/30 border-b border-border text-right">
                  <th className="px-3 py-2 text-xs font-medium text-muted-foreground">الموظف</th>
                  <th className="px-3 py-2 text-xs font-medium text-muted-foreground">التصنيف</th>
                  <th className="px-3 py-2 text-xs font-medium text-muted-foreground">الشهر</th>
                  <th className="px-3 py-2 text-xs font-medium text-muted-foreground text-center">
                    بنود وردت
                  </th>
                  <th className="px-3 py-2 text-xs font-medium text-muted-foreground text-center">
                    بنود اتسعرت
                  </th>
                  <th className="px-3 py-2 text-xs font-medium text-muted-foreground text-center">
                    أسعار اتجابت
                  </th>
                  <th className="px-3 py-2 text-xs font-medium text-muted-foreground text-center">
                    بقى أمر شراء
                  </th>
                  <th className="px-3 py-2 text-xs font-medium text-muted-foreground text-center">
                    نسبة التسعير
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const pricing = pct(r.priced, r.received);
                  return (
                    <tr
                      key={`${r.employeeId}:${r.categoryId ?? "none"}:${r.month}`}
                      className="border-b border-border last:border-0"
                    >
                      <td className="px-3 py-2 text-foreground text-xs whitespace-nowrap">
                        {r.employeeName}
                      </td>
                      <td className="px-3 py-2 text-xs text-muted-foreground whitespace-nowrap">
                        {r.categoryName ?? "غير مصنّف"}
                      </td>
                      <td className="px-3 py-2 text-xs text-muted-foreground whitespace-nowrap">
                        {monthLabel(r.month)}
                      </td>
                      <td className="px-3 py-2 text-center text-xs text-foreground tabular-nums">
                        {num(r.received)}
                      </td>
                      <td className="px-3 py-2 text-center text-xs text-blue-700 tabular-nums">
                        {num(r.priced)}
                      </td>
                      <td className="px-3 py-2 text-center text-xs text-indigo-700 tabular-nums">
                        {num(r.pricesObtained)}
                      </td>
                      <td className="px-3 py-2 text-center text-xs text-emerald-700 tabular-nums">
                        {num(r.poLines)}
                      </td>
                      <td className="px-3 py-2 text-center">
                        <span
                          className={`text-[11px] px-2 py-0.5 rounded tabular-nums ${
                            pricing >= 50
                              ? "bg-emerald-100 text-emerald-700"
                              : pricing >= 20
                                ? "bg-amber-100 text-amber-700"
                                : "bg-muted text-muted-foreground"
                          }`}
                        >
                          {pricing}%
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr className="border-t bg-muted/40 font-medium">
                  <td className="px-3 py-2 text-xs text-foreground" colSpan={3}>
                    الإجمالي
                  </td>
                  <td className="px-3 py-2 text-center text-xs text-foreground tabular-nums">
                    {num(totals?.received ?? 0)}
                  </td>
                  <td className="px-3 py-2 text-center text-xs text-blue-700 tabular-nums">
                    {num(totals?.priced ?? 0)}
                  </td>
                  <td className="px-3 py-2 text-center text-xs text-indigo-700 tabular-nums">
                    {num(totals?.pricesObtained ?? 0)}
                  </td>
                  <td className="px-3 py-2 text-center text-xs text-emerald-700 tabular-nums">
                    {num(totals?.poLines ?? 0)}
                  </td>
                  <td className="px-3 py-2 text-center text-xs text-muted-foreground tabular-nums">
                    {pct(totals?.priced ?? 0, totals?.received ?? 0)}%
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>

          {coverage && (
            <div className="bg-card border border-border rounded-lg p-3 text-[11px] text-muted-foreground space-y-1">
              <div>
                في الفترة:{" "}
                <span className="text-foreground font-medium">{num(coverage.linesInRange)}</span>{" "}
                بند — <span className="text-teal-700 font-medium">{num(coverage.assigned)}</span>{" "}
                ليهم صف إسناد (وداخلين في العدادات)، و{" "}
                <span className="text-amber-600 font-medium">{num(coverage.withoutOwner)}</span> بلا
                صف إسناد. من الـ{num(coverage.withoutOwner)} دول:{" "}
                <span className="text-foreground font-medium">{num(coverage.ownerAvailable)}</span>{" "}
                تصنيفهم له مسؤول فعلاً (ناقصهم تسوية إسناد)، و{" "}
                <span className="text-amber-700 font-medium">{num(coverage.noOwner)}</span> تصنيفهم
                بلا مسؤول، و{" "}
                <span className="text-foreground font-medium">{num(coverage.withoutCategory)}</span>{" "}
                بلا تصنيف.
              </div>
              {coverage.noOwnerParents.length > 0 && (
                <div>
                  تصنيفات بلا مسؤول:{" "}
                  {coverage.noOwnerParents
                    .slice(0, 8)
                    .map((p) => `${p.name} (${num(p.lines)})`)
                    .join("، ")}
                </div>
              )}
              <div>
                مستبعد من كل الأعداد: حساب «Migration» —{" "}
                <span className="text-foreground font-medium">
                  {num(coverage.excludedImportLines)}
                </span>{" "}
                بند من استيراد أغسطس.
              </div>
              <div>
                «اتسعرت»: بند عليه السعر اللي اتبعت للعميل. «أسعار اتجابت»: أسعار موردين وصلت على
                البند. «بقى أمر شراء»: البند وصل لأمر شراء عميل.
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
