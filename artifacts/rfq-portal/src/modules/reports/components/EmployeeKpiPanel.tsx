/**
 * EmployeeKpiPanel — عدادات الموظف على الإسناد الموجود
 *
 * بيقرا من /api/analytics/employee-kpis ومابيكتبش أي حاجة: الإسناد اللي
 * اتعمل من صفحة الموظفين هو المصدر الوحيد.
 *
 * الفترة بتتغيّر من نفس البانل: اليوم / الشهر / مخصص (من - إلى).
 * لما الباك إند يقول إن رقم مش قابل للحساب (عرض مورد بدون موظف) بيظهر تنبيه
 * بالعدد والحقل الناقص بدل ما الرقم يتقدّر.
 */
import { useEffect, useMemo, useState } from "react";
import { CalendarRange, UserCog } from "lucide-react";

interface EmployeeKpiRow {
  employeeId: number;
  employeeName: string;
  assignedLines: number;
  pricesObtained: number;
  poLines: number;
}

interface KpiGap {
  metric: string;
  missingField: string;
  count: number;
  items: number;
  allTimeCount: number;
  message: string;
}

interface EmployeeKpiResponse {
  period: { preset: string; from: string; to: string; timezone: string };
  definitions: Record<string, string>;
  employees: EmployeeKpiRow[];
  totals: { assignedLines: number; pricesObtained: number; poLines: number };
  gaps: KpiGap[];
}

type Preset = "today" | "month" | "custom";

const fmt = (n: number) => n.toLocaleString("en-US");

function todayCairo(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Cairo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function PeriodSwitch({
  preset,
  from,
  to,
  onChange,
}: {
  preset: Preset;
  from: string;
  to: string;
  onChange: (p: Preset, from: string, to: string) => void;
}) {
  const btn = (active: boolean) =>
    `px-3 py-1.5 text-xs rounded-md border ${
      active
        ? "bg-primary text-primary-foreground border-primary"
        : "bg-background text-muted-foreground border-border hover:bg-muted/40"
    }`;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <CalendarRange size={15} className="text-muted-foreground" />
      <button className={btn(preset === "today")} onClick={() => onChange("today", from, to)}>
        اليوم
      </button>
      <button className={btn(preset === "month")} onClick={() => onChange("month", from, to)}>
        هذا الشهر
      </button>
      <button className={btn(preset === "custom")} onClick={() => onChange("custom", from, to)}>
        مخصص
      </button>
      {preset === "custom" && (
        <span className="flex items-center gap-1.5 text-xs">
          <input
            type="date"
            value={from}
            onChange={(e) => onChange("custom", e.target.value, to)}
            className="rounded border border-border bg-background px-2 py-1 text-xs"
            dir="ltr"
          />
          <span className="text-muted-foreground">إلى</span>
          <input
            type="date"
            value={to}
            onChange={(e) => onChange("custom", from, e.target.value)}
            className="rounded border border-border bg-background px-2 py-1 text-xs"
            dir="ltr"
          />
        </span>
      )}
    </div>
  );
}

export function EmployeeKpiPanel({
  employeeId,
  title = "عدادات الموظفين",
}: {
  /** When set, only this employee's three numbers are shown (the employee's own view). */
  employeeId?: number;
  title?: string;
}) {
  const today = todayCairo();
  const [preset, setPreset] = useState<Preset>("month");
  const [from, setFrom] = useState(`${today.slice(0, 7)}-01`);
  const [to, setTo] = useState(today);
  const [data, setData] = useState<EmployeeKpiResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const qs = new URLSearchParams({ period: preset });
    if (preset === "custom") {
      qs.set("from", from);
      qs.set("to", to);
    }
    setLoading(true);
    setError(null);
    fetch(`/api/analytics/employee-kpis?${qs.toString()}`, { credentials: "include" })
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return (await r.json()) as EmployeeKpiResponse;
      })
      .then((json) => {
        if (!cancelled) setData(json);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [preset, from, to]);

  const rows = useMemo(() => {
    const all = data?.employees ?? [];
    return employeeId != null ? all.filter((e) => e.employeeId === employeeId) : all;
  }, [data, employeeId]);

  const mine = rows[0];
  const cards = mine
    ? [
        {
          label: "البنود اللي جاتله",
          value: mine.assignedLines,
          hint: "بنود دخلت في الفترة وهو مسؤول عنها",
        },
        {
          label: "أسعار جابها",
          value: mine.pricesObtained,
          hint: "بنود جالها سعر مورد من عروض باسمه",
        },
        { label: "بقت أوامر شراء", value: mine.poLines, hint: "بنود أوامر شراء العملاء في الفترة" },
      ]
    : [];

  return (
    <div className="bg-card border border-border rounded-lg p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <UserCog size={16} className="text-primary" />
          <h2 className="text-sm font-semibold text-foreground">{title}</h2>
          {data?.period && (
            <span className="text-[11px] text-muted-foreground" dir="ltr">
              {data.period.from} → {data.period.to}
            </span>
          )}
        </div>
        <PeriodSwitch
          preset={preset}
          from={from}
          to={to}
          onChange={(p, f, t) => {
            setPreset(p);
            setFrom(f);
            setTo(t);
          }}
        />
      </div>

      {error && (
        <div className="rounded border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          تعذّر تحميل العدادات ({error})
        </div>
      )}

      {loading && !data && (
        <div className="py-6 text-center text-xs text-muted-foreground">جارٍ التحميل…</div>
      )}

      {employeeId != null ? (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {cards.map((c) => (
            <div key={c.label} className="rounded-lg border border-border bg-background p-3">
              <div className="text-xs text-muted-foreground">{c.label}</div>
              <div className="text-2xl font-bold text-foreground" dir="ltr">
                {fmt(c.value)}
              </div>
              <div className="text-[11px] text-muted-foreground">{c.hint}</div>
            </div>
          ))}
          {!loading && !mine && (
            <div className="col-span-full text-xs text-muted-foreground">
              مفيش إسناد مسجّل على الموظف ده، فالعدادات فاضية.
            </div>
          )}
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] text-sm">
            <thead>
              <tr className="border-b border-border text-right">
                <th className="px-3 py-2 text-xs font-medium text-muted-foreground">الموظف</th>
                <th className="px-3 py-2 text-xs font-medium text-muted-foreground">
                  البنود اللي جاتله
                </th>
                <th className="px-3 py-2 text-xs font-medium text-muted-foreground">أسعار جابها</th>
                <th className="px-3 py-2 text-xs font-medium text-muted-foreground">
                  بقت أوامر شراء
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 && !loading && (
                <tr>
                  <td colSpan={4} className="px-3 py-6 text-center text-xs text-muted-foreground">
                    مفيش موظفين عليهم إسناد لسه.
                  </td>
                </tr>
              )}
              {rows.map((e) => (
                <tr key={e.employeeId} className="border-b border-border last:border-0">
                  <td className="px-3 py-2 text-foreground">{e.employeeName}</td>
                  <td className="px-3 py-2 font-mono" dir="ltr">
                    {fmt(e.assignedLines)}
                  </td>
                  <td className="px-3 py-2 font-mono" dir="ltr">
                    {fmt(e.pricesObtained)}
                  </td>
                  <td className="px-3 py-2 font-mono" dir="ltr">
                    {fmt(e.poLines)}
                  </td>
                </tr>
              ))}
            </tbody>
            {data && rows.length > 1 && (
              <tfoot>
                <tr className="bg-muted/30 font-semibold">
                  <td className="px-3 py-2 text-xs">الإجمالي</td>
                  <td className="px-3 py-2 font-mono text-xs" dir="ltr">
                    {fmt(data.totals.assignedLines)}
                  </td>
                  <td className="px-3 py-2 font-mono text-xs" dir="ltr">
                    {fmt(data.totals.pricesObtained)}
                  </td>
                  <td className="px-3 py-2 font-mono text-xs" dir="ltr">
                    {fmt(data.totals.poLines)}
                  </td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      )}

      {(data?.gaps?.length ?? 0) > 0 && (
        <div className="rounded border border-amber-300 bg-amber-50 dark:border-amber-900 dark:bg-amber-950/40 px-3 py-2 space-y-1">
          {data!.gaps.map((g) => (
            <p
              key={g.metric + g.missingField}
              className="text-[11px] text-amber-800 dark:text-amber-300"
            >
              {g.message} (في الفترة: {fmt(g.count)} عرض / {fmt(g.items)} بند — إجمالي التاريخ:{" "}
              {fmt(g.allTimeCount)} عرض — الحقل الناقص:{" "}
              <span dir="ltr" className="font-mono">
                {g.missingField}
              </span>
              )
            </p>
          ))}
        </div>
      )}
    </div>
  );
}

export default EmployeeKpiPanel;
