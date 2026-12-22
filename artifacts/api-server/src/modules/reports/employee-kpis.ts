/**
 * Employee KPIs — عدادات الموظف على الإسناد الموجود
 *
 * Three numbers per employee, over a window the page can switch:
 *   1. البنود اللي جاتله      — customer_rfq_items lines created in the window
 *                                whose responsibility period (customer_rfq_item_assignments)
 *                                covers the window and points at him.
 *   2. أسعار جابها             — distinct supplier-priced items (offer_items, not
 *                                rejected) on offers recorded against him
 *                                (offers.employee_id) in the window.
 *   3. بقت أوامر شراء          — customer-PO lines created in the window for the
 *                                lines that are his.
 *
 * The assignment rows are read, never written: this module has no INSERT,
 * UPDATE or DELETE anywhere. Whatever Ahmed set from the users page is the
 * source of truth.
 *
 * What cannot be computed is reported, not approximated: a supplier offer with
 * no `employee_id` carries no owner, so its prices land in `gaps` with the
 * count of offers and items they cover.
 *
 * Route (behind requireAuth + the /analytics permission guard):
 *   GET /analytics/employee-kpis?period=today|month|custom&from=YYYY-MM-DD&to=YYYY-MM-DD
 *
 * Days are Cairo-local (the company's working day), and every figure is one
 * aggregate query — no rows are loaded into memory.
 */
import { Router } from "express";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { requireAuth } from "../../middlewares/auth";
import { allowsAny, requestAccess } from "../../shared/permissions";

const router = Router();

const TZ = "Africa/Cairo";

export const EMPLOYEE_KPI_DEFINITIONS = {
  assignedLines:
    "البنود اللي جاتله = بنود طلبات العملاء اللي اتعملت في الفترة، وفترة مسؤوليته عليها بتغطي الفترة",
  pricesObtained:
    "أسعار جابها = بنود مختلفة جالها سعر مورد (غير مرفوض) من عروض مسجّلة باسمه في الفترة",
  poLines: "بقت أوامر شراء = بنود أوامر شراء العملاء اللي اتعملت في الفترة وبتخص بنود مسؤوليته",
} as const;

interface Period {
  preset: "today" | "month" | "custom";
  from: string;
  to: string;
}

function cairoToday(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function parseDay(v: unknown): string | null {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  return v;
}

function resolvePeriod(query: Record<string, unknown>): Period | { error: string } {
  const presetRaw = String(query.period ?? "month");
  const today = cairoToday(new Date());

  if (presetRaw === "today") return { preset: "today", from: today, to: today };
  if (presetRaw === "month") return { preset: "month", from: `${today.slice(0, 7)}-01`, to: today };
  if (presetRaw === "custom") {
    const from = parseDay(query.from);
    const to = parseDay(query.to);
    if (!from || !to) return { error: "from و to مطلوبين بصيغة YYYY-MM-DD" };
    if (from > to) return { error: "from لازم يكون قبل أو يساوي to" };
    return { preset: "custom", from, to };
  }
  return { error: "period لازم تكون today أو month أو custom" };
}

function num(v: unknown): number {
  const n = typeof v === "string" ? parseInt(v, 10) : Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

router.get("/analytics/employee-kpis", requireAuth, async (req, res): Promise<void> => {
  const access = await requestAccess(req);
  if (!access) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  // A manager who can open the employees screen (or analytics) sees the whole
  // roster; everyone else sees their own three numbers and nothing else — the
  // employee's own page must work without the analytics permission.
  const seesEveryone = allowsAny(access.access, ["analytics", "employees"]);

  const period = resolvePeriod(req.query as Record<string, unknown>);
  if ("error" in period) {
    res.status(400).json({ error: period.error });
    return;
  }

  // The window as Cairo-local day boundaries, handed to Postgres as timestamptz.
  const startExpr = sql`(${period.from}::date::timestamp AT TIME ZONE ${TZ})`;
  const endExpr = sql`((${period.to}::date + 1)::timestamp AT TIME ZONE ${TZ})`;

  // Every employee that holds at least one assignment row — the roster the
  // table lists even when the window is quiet.
  const roster = await db.execute(sql`
    SELECT e.id AS employee_id, e.name AS employee_name
    FROM employees e
    WHERE EXISTS (
      SELECT 1 FROM customer_rfq_item_assignments a WHERE a.employee_id = e.id
    )
    ORDER BY e.name
  `);

  // 1) lines that came to him: created in the window, his period covers it.
  const assigned = await db.execute(sql`
    SELECT a.employee_id, count(*)::int AS n
    FROM customer_rfq_item_assignments a
    JOIN customer_rfq_items i ON i.id = a.customer_rfq_item_id
    WHERE a.employee_id IS NOT NULL
      AND COALESCE(i.is_cancelled, false) = false
      AND i.created_at >= ${startExpr}
      AND i.created_at < ${endExpr}
      AND a.valid_from < ${endExpr}
      AND (a.valid_to IS NULL OR a.valid_to > ${startExpr})
    GROUP BY a.employee_id
  `);

  // 2) prices he obtained: supplier prices recorded against him in the window.
  const priced = await db.execute(sql`
    SELECT o.employee_id, count(DISTINCT oi.rfq_item_id)::int AS n
    FROM offers o
    JOIN offer_items oi ON oi.offer_id = o.id
    WHERE o.employee_id IS NOT NULL
      AND oi.rejected_at IS NULL
      AND o.created_at >= ${startExpr}
      AND o.created_at < ${endExpr}
    GROUP BY o.employee_id
  `);

  // 2b) the part that cannot be attributed: offers with no employee.
  const unownedOffers = await db.execute(sql`
    SELECT count(DISTINCT o.id)::int AS offers,
           count(DISTINCT oi.rfq_item_id)::int AS items
    FROM offers o
    LEFT JOIN offer_items oi ON oi.offer_id = o.id AND oi.rejected_at IS NULL
    WHERE o.employee_id IS NULL
      AND o.created_at >= ${startExpr}
      AND o.created_at < ${endExpr}
  `);

  // 2c) the same gap over the whole history — a standing caveat, not a window figure.
  const unownedOffersAllTime = await db.execute(sql`
    SELECT count(*)::int AS offers
    FROM offers o
    WHERE o.employee_id IS NULL
  `);

  // 3) became purchase orders: customer-PO lines created in the window on his lines.
  const converted = await db.execute(sql`
    SELECT a.employee_id, count(*)::int AS n
    FROM customer_po_items poi
    JOIN customer_rfq_item_assignments a ON a.customer_rfq_item_id = poi.customer_rfq_item_id
    WHERE a.employee_id IS NOT NULL
      AND poi.created_at >= ${startExpr}
      AND poi.created_at < ${endExpr}
      AND a.valid_from < ${endExpr}
      AND (a.valid_to IS NULL OR a.valid_to > ${startExpr})
    GROUP BY a.employee_id
  `);

  const byEmployee = new Map<
    number,
    { assignedLines: number; pricesObtained: number; poLines: number }
  >();
  const bucket = (id: number) => {
    let b = byEmployee.get(id);
    if (!b) {
      b = { assignedLines: 0, pricesObtained: 0, poLines: 0 };
      byEmployee.set(id, b);
    }
    return b;
  };
  for (const r of assigned.rows as Array<{ employee_id: number; n: number }>) {
    bucket(num(r.employee_id)).assignedLines = num(r.n);
  }
  for (const r of priced.rows as Array<{ employee_id: number; n: number }>) {
    bucket(num(r.employee_id)).pricesObtained = num(r.n);
  }
  for (const r of converted.rows as Array<{ employee_id: number; n: number }>) {
    bucket(num(r.employee_id)).poLines = num(r.n);
  }

  const rosterRows = (roster.rows as Array<{ employee_id: number; employee_name: string }>).filter(
    (e) => seesEveryone || num(e.employee_id) === access.employeeId,
  );

  const employees = rosterRows.map((e) => {
    const b = byEmployee.get(num(e.employee_id)) ?? {
      assignedLines: 0,
      pricesObtained: 0,
      poLines: 0,
    };
    return {
      employeeId: num(e.employee_id),
      employeeName: e.employee_name,
      assignedLines: b.assignedLines,
      pricesObtained: b.pricesObtained,
      poLines: b.poLines,
    };
  });

  const totals = employees.reduce(
    (acc, e) => ({
      assignedLines: acc.assignedLines + e.assignedLines,
      pricesObtained: acc.pricesObtained + e.pricesObtained,
      poLines: acc.poLines + e.poLines,
    }),
    { assignedLines: 0, pricesObtained: 0, poLines: 0 },
  );

  const gapRow = (unownedOffers.rows[0] ?? {}) as { offers?: number; items?: number };
  const allTimeRow = (unownedOffersAllTime.rows[0] ?? {}) as { offers?: number };
  const gaps = [] as Array<{
    metric: string;
    missingField: string;
    count: number;
    items: number;
    allTimeCount: number;
    message: string;
  }>;
  const unownedInWindow = num(gapRow.offers);
  const unownedAllTime = num(allTimeRow.offers);
  if (unownedInWindow > 0 || unownedAllTime > 0) {
    gaps.push({
      metric: "pricesObtained",
      missingField: "offers.employee_id",
      count: unownedInWindow,
      items: num(gapRow.items),
      allTimeCount: unownedAllTime,
      message:
        unownedInWindow > 0
          ? "فيه عروض موردين في الفترة دي مش مسجّل عليها الموظف اللي جابها، فأسعارها مش محسوبة على حد. تتوزع أول ما employee_id يتسجّل على العرض."
          : "مفيش عروض بدون موظف في الفترة دي، لكن على مستوى التاريخ فيه عروض موردين من غير employee_id فأسعارها مش محسوبة على حد.",
    });
  }

  res.json({
    scope: seesEveryone ? "all" : "self",
    period: { ...period, timezone: TZ },
    definitions: EMPLOYEE_KPI_DEFINITIONS,
    employees,
    totals,
    gaps,
  });
});

export default router;
