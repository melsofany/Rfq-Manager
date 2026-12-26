/**
 * HR API — الموظفون والأجهزة والحضور اليومي.
 *
 *   GET    /api/hr/employees              list HR employees
 *   POST   /api/hr/employees              create
 *   PATCH  /api/hr/employees/:id          update
 *   GET    /api/hr/devices                list fingerprint devices (incl. pending)
 *   PATCH  /api/hr/devices/:sn            name / location / activate
 *   GET    /api/hr/attendance?date=&shiftStart=   daily attendance per employee
 *   GET    /api/hr/punches/recent?limit=  latest raw punches
 *
 * Access: admin always; others need the `hr` permission (role default: manager).
 */
import { validateEmployeeNames } from "./employee-names";
import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import { requireNumericIdParam } from "../../shared/route-params";
import {
  db,
  employeesTable,
  hrEmployeesTable,
  hrAttendanceDevicesTable,
  hrAttendancePunchesTable,
  hrSettingsTable,
  hrMissionsTable,
  hrAttendanceExceptionsTable,
  hrPublicHolidaysTable,
} from "@workspace/db";
import { and, eq, gte, inArray, lt, lte, desc, asc, sql } from "drizzle-orm";
import { requireAuth } from "../../middlewares/auth";
import { hrLeaveRequestsTable, hrLeaveTypesTable } from "@workspace/db";
import { missionExcusal, withinMissionWindow } from "./missions-logic";
import { resolveEmployeeShift, lateMinutesFor, isAbsent } from "./attendance-exception-logic";
import { pairDayPunches } from "./punch-pairing";
import { attendanceState, presentCount } from "./attendance-summary";

const router: IRouter = Router();
// Every `:id` on this router is a row id: a non-numeric segment is a 404, not
// a NaN that reaches Postgres as a 500.
requireNumericIdParam(router);

type Session = { employeeId?: number; role?: string };

/** Role defaults for `hr` (mirrors portal permissions.ts: manager has all pages). */
const HR_ROLE_DEFAULT = new Set(["manager"]);

/**
 * Role defaults for WRITING in HR. The portal models the page (`hr`) and its
 * write action (`hr:edit`) separately, so an admin can grant HR read-only; the
 * manager role default grants both.
 */
const HR_EDIT_ROLE_DEFAULT = new Set(["manager"]);

/** Mirrors portal resolvePermissions for the single `hr` key. */
function hasHrPermission(role: string, permissions: Record<string, boolean> | null): boolean {
  if (role === "admin") return true;
  const explicit = permissions && typeof permissions === "object" ? permissions : null;
  if (explicit && Object.keys(explicit).length) return explicit["hr"] === true;
  return HR_ROLE_DEFAULT.has(role);
}

/** Mirrors portal resolvePermissions for the `hr:edit` key. */
function hasHrEditPermission(role: string, permissions: Record<string, boolean> | null): boolean {
  if (role === "admin") return true;
  const explicit = permissions && typeof permissions === "object" ? permissions : null;
  if (explicit && Object.keys(explicit).length) return explicit["hr:edit"] === true;
  return HR_EDIT_ROLE_DEFAULT.has(role);
}

/** Resolved once per request and shared by every HR router mounted below. */
interface HrAccess {
  canWrite: boolean;
}

/** Mirrors the portal's resolvePermissions: explicit map wins, else role default. */
export async function requireHr(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    // Every HR router mounts this guard, so a request crosses it several times;
    // the answer is the same within one request, so resolve it once.
    const cached = (req as Request & { hrAccess?: HrAccess }).hrAccess;
    if (cached) {
      next();
      return;
    }
    const session = (req as Request & { session?: Session }).session;
    if (!session?.employeeId) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const [emp] = await db
      .select({
        role: employeesTable.role,
        permissions: employeesTable.permissions,
        isActive: employeesTable.isActive,
      })
      .from(employeesTable)
      .where(eq(employeesTable.id, session.employeeId))
      .limit(1);
    if (!emp || !emp.isActive) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    if (!hasHrPermission(emp.role, emp.permissions)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    (req as Request & { hrAccess?: HrAccess }).hrAccess = {
      canWrite: hasHrEditPermission(emp.role, emp.permissions),
    };
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Refuse every write without `hr:edit`. Reading the HR page is not permission
 * to change a salary or approve a payroll: those are separate grants in the
 * permissions editor, and until this gate existed the server ignored the
 * difference — a read-only HR user could still change pay.
 */
const HR_WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export async function requireHrWrite(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    if (!HR_WRITE_METHODS.has(req.method.toUpperCase())) {
      next();
      return;
    }
    const access = (req as Request & { hrAccess?: HrAccess }).hrAccess;
    if (!access?.canWrite) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    next();
  } catch (err) {
    next(err);
  }
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const EMPNO_RE = /^[A-Za-z0-9_-]{1,32}$/;
const PIN_RE = /^[A-Za-z0-9_-]{1,32}$/;

function str(v: unknown, max = 200): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t ? t.slice(0, max) : null;
}

function minutesOf(hhmmss: string): number {
  const [h, m] = hhmmss.split(":").map(Number);
  return h * 60 + m;
}

/** Today on the company calendar (Cairo) as YYYY-MM-DD — not the server's UTC day. */
function cairoTodayYmd(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" }).format(new Date());
}

/**
 * Was this employee on the books on `date`?
 *
 * Someone hired on the 24th was not absent on the 1st. Payroll has always
 * started its absence window at the hire date (`absenceDates`), so attendance
 * that counted from the start of the month reported a brand-new hire as absent
 * for every working day before they joined — and the screen and the payroll
 * disagreed about the same person. A record with no hire date predates the
 * field and is treated as always employed.
 */
function employedOn(hireDate: string | null, date: string): boolean {
  return !hireDate || hireDate <= date;
}

router.use("/hr", requireAuth, requireHr, requireHrWrite);

// ── Employees ───────────────────────────────────────────────────────────────
router.get("/hr/employees", async (_req, res): Promise<void> => {
  const rows = await db.select().from(hrEmployeesTable).orderBy(asc(hrEmployeesTable.employeeNo));
  res.json(rows);
});

router.post("/hr/employees", async (req, res): Promise<void> => {
  const employeeNo = str(req.body?.employeeNo, 32);
  const names = validateEmployeeNames(req.body?.fullName, req.body?.fullNameEn);
  const biometricPin = str(req.body?.biometricPin, 32);
  // Payroll charges absence from the hire date; without one the employee would
  // be charged from the 1st of the month, including days before they started.
  const hireDate = DATE_RE.test(String(req.body?.hireDate ?? ""))
    ? String(req.body.hireDate)
    : null;
  if (!employeeNo || !EMPNO_RE.test(employeeNo)) {
    res.status(400).json({ error: "رقم الموظف مطلوب ويجب أن يكون بالصيغة الصحيحة" });
    return;
  }
  if ("error" in names) {
    res.status(400).json({ error: names.error });
    return;
  }
  if (!hireDate) {
    res.status(400).json({ error: "تاريخ التعيين مطلوب" });
    return;
  }
  if (biometricPin && !PIN_RE.test(biometricPin)) {
    res.status(400).json({ error: "رقم البصمة غير صالح" });
    return;
  }
  try {
    const [row] = await db
      .insert(hrEmployeesTable)
      .values({
        employeeNo,
        fullName: names.fullName,
        fullNameEn: names.fullNameEn,
        jobTitle: str(req.body?.jobTitle),
        department: str(req.body?.department),
        hireDate,
        biometricPin,
        phone: str(req.body?.phone, 40),
        notes: str(req.body?.notes, 2000),
      })
      .returning();
    res.status(201).json(row);
  } catch (err) {
    const msg = String((err as Error)?.message ?? "");
    if (msg.includes("duplicate") || msg.includes("unique")) {
      res.status(409).json({ error: "رقم الموظف أو رقم البصمة مستخدم بالفعل" });
      return;
    }
    throw err;
  }
});

router.patch("/hr/employees/:id", async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "معرف غير صالح" });
    return;
  }
  const patch: Record<string, unknown> = { updatedAt: new Date() };
  if (req.body?.fullName !== undefined || req.body?.fullNameEn !== undefined) {
    const [current] = await db
      .select({ fullName: hrEmployeesTable.fullName, fullNameEn: hrEmployeesTable.fullNameEn })
      .from(hrEmployeesTable)
      .where(eq(hrEmployeesTable.id, id))
      .limit(1);
    if (!current) {
      res.status(404).json({ error: "غير موجود" });
      return;
    }
    const names = validateEmployeeNames(
      req.body?.fullName ?? current.fullName,
      req.body?.fullNameEn ?? current.fullNameEn ?? "",
    );
    if ("error" in names) {
      res.status(400).json({ error: names.error });
      return;
    }
    patch.fullName = names.fullName;
    patch.fullNameEn = names.fullNameEn;
  }
  if (req.body?.hireDate !== undefined) {
    // تاريخ التعيين الجديد عند إعادة تعيين موظف مستقيل
    if (!DATE_RE.test(String(req.body.hireDate))) {
      res.status(400).json({ error: "تاريخ التعيين غير صالح" });
      return;
    }
    patch.hireDate = req.body.hireDate;
  }
  if (req.body?.procurementEmployeeId !== undefined) {
    // حساب المشتريات اللي البنود المسندة له بتحسب حافز الإنتاج لهذا الموظف. null = غير مرتبط.
    const raw = req.body.procurementEmployeeId;
    if (raw === null || raw === "") {
      patch.procurementEmployeeId = null;
    } else {
      const linkId = Number(raw);
      if (!Number.isInteger(linkId) || linkId <= 0) {
        res.status(400).json({ error: "حساب المشتريات غير صالح" });
        return;
      }
      const [account] = await db
        .select({ id: employeesTable.id })
        .from(employeesTable)
        .where(and(eq(employeesTable.id, linkId), eq(employeesTable.isActive, true)))
        .limit(1);
      if (!account) {
        res.status(400).json({ error: "حساب المشتريات غير موجود أو غير نشط" });
        return;
      }
      const [taken] = await db
        .select({ id: hrEmployeesTable.id })
        .from(hrEmployeesTable)
        .where(
          and(
            eq(hrEmployeesTable.procurementEmployeeId, linkId),
            sql`${hrEmployeesTable.id} <> ${id}`,
          ),
        )
        .limit(1);
      if (taken) {
        res.status(409).json({ error: "حساب المشتريات ده مربوط بموظف تاني بالفعل" });
        return;
      }
      patch.procurementEmployeeId = linkId;
    }
  }
  if (req.body?.keepFixedIncentive !== undefined) {
    // استثناء: الموظف غير المربوط بحساب مشتريات يحتفظ بالحافز الثابت من العقد بدل 0
    patch.keepFixedIncentive = req.body.keepFixedIncentive === true;
  }
  if (req.body?.jobTitle !== undefined) patch.jobTitle = str(req.body.jobTitle);
  if (req.body?.department !== undefined) patch.department = str(req.body.department);
  if (req.body?.phone !== undefined) patch.phone = str(req.body.phone, 40);
  if (req.body?.notes !== undefined) patch.notes = str(req.body.notes, 2000);
  if (req.body?.status !== undefined) {
    if (!["active", "resigned", "terminated"].includes(req.body.status)) {
      res.status(400).json({ error: "حالة غير صالحة" });
      return;
    }
    patch.status = req.body.status;
  }
  if (req.body?.biometricPin !== undefined) {
    const pin = req.body.biometricPin === null ? null : str(req.body.biometricPin, 32);
    if (pin && !PIN_RE.test(pin)) {
      res.status(400).json({ error: "رقم البصمة غير صالح" });
      return;
    }
    patch.biometricPin = pin;
  }
  try {
    const [row] = await db
      .update(hrEmployeesTable)
      .set(patch)
      .where(eq(hrEmployeesTable.id, id))
      .returning();
    if (!row) {
      res.status(404).json({ error: "غير موجود" });
      return;
    }
    res.json(row);
  } catch (err) {
    const msg = String((err as Error)?.message ?? "");
    if (msg.includes("duplicate") || msg.includes("unique")) {
      res.status(409).json({ error: "رقم البصمة مستخدم بالفعل" });
      return;
    }
    throw err;
  }
});

// ── Devices ─────────────────────────────────────────────────────────────────
router.get("/hr/devices", async (_req, res): Promise<void> => {
  const rows = await db
    .select()
    .from(hrAttendanceDevicesTable)
    .orderBy(desc(hrAttendanceDevicesTable.lastSeenAt));
  res.json(rows);
});

router.patch("/hr/devices/:sn", async (req, res): Promise<void> => {
  const sn = String(req.params.sn ?? "");
  const patch: Record<string, unknown> = {};
  if (req.body?.name !== undefined) patch.name = str(req.body.name, 100);
  if (req.body?.location !== undefined) patch.location = str(req.body.location, 200);
  if (typeof req.body?.isActive === "boolean") patch.isActive = req.body.isActive;
  if (!Object.keys(patch).length) {
    res.status(400).json({ error: "لا توجد تغييرات" });
    return;
  }
  const [row] = await db
    .update(hrAttendanceDevicesTable)
    .set(patch)
    .where(eq(hrAttendanceDevicesTable.sn, sn))
    .returning();
  if (!row) {
    res.status(404).json({ error: "الجهاز غير موجود" });
    return;
  }
  res.json(row);
});

// ── Attendance ──────────────────────────────────────────────────────────────

export interface WorkShift {
  start: string;
  end: string;
  lateGraceMinutes: number;
}

/**
 * Work shift configured under HR settings (`work_shift`).
 * Returns null when it has not been configured yet, so callers fall back to
 * the historical 09:00 default.
 */
export async function loadWorkShift(): Promise<WorkShift | null> {
  const rows = await db
    .select()
    .from(hrSettingsTable)
    .where(eq(hrSettingsTable.key, "work_shift"))
    .limit(1);
  const value = rows[0]?.value as Partial<WorkShift> | undefined;
  const start = typeof value?.start === "string" ? value.start : null;
  if (!start || !TIME_RE.test(start)) return null;
  const grace = Number(value?.lateGraceMinutes);
  return {
    start,
    end: typeof value?.end === "string" && TIME_RE.test(value.end) ? value.end : "17:00",
    lateGraceMinutes: Number.isFinite(grace) && grace >= 0 ? grace : 0,
  };
}

/**
 * Non-working days: the weekly day(s) off from Settings → Absence, the declared
 * holidays in `hr_public_holidays`, and anything added by hand in Settings →
 * Holidays. A non-working day is never absence, and it is never a day of leave
 * either (see `workingDays` in leave-logic).
 *
 * The table is the seeded calendar (national dates plus the lunar occasions with
 * their provisional flag); the Settings list stays as the manual override so an
 * operator can add a day without a deploy. Both feed ONE set, so the attendance
 * screen, the leave balance, the reports and the settlement all agree.
 */
export async function loadCalendar(): Promise<{
  weeklyOffDays: number[];
  holidays: Map<string, string>;
}> {
  const rows = await db
    .select()
    .from(hrSettingsTable)
    .where(inArray(hrSettingsTable.key, ["absence", "holidays"]));
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const absence = byKey.get("absence") as { weeklyOffDays?: number[] } | null | undefined;
  const holidayList = (byKey.get("holidays") as { date: string; name: string }[] | null) ?? [];
  const declared = await db.select().from(hrPublicHolidaysTable);
  const holidays = new Map<string, string>();
  // A stale row is kept in the table but never silently removed; it is excluded
  // here so a withdrawn holiday stops counting without losing its record.
  for (const h of declared) {
    if (!h.isStale) holidays.set(h.holidayDate, h.nameAr);
  }
  for (const h of holidayList) {
    if (!holidays.has(h.date)) holidays.set(h.date, h.name);
  }
  return {
    weeklyOffDays: Array.isArray(absence?.weeklyOffDays) ? absence.weeklyOffDays : [],
    holidays,
  };
}

export type AttendanceOutcome =
  { ok: true; body: Record<string, unknown> } | { ok: false; error: string };

/**
 * Attendance for one calendar date. The single source of the absence rule:
 * the attendance screen and the monthly payroll both call this.
 */
export async function buildAttendance(date: string): Promise<AttendanceOutcome> {
  const configured = await loadWorkShift();
  // The shift comes from Settings, never from the caller: the attendance screen
  // and payroll must read lateness against the same cutoff, or the same day has
  // two different answers.
  const shiftStart = configured?.start ?? "09:00";
  if (!DATE_RE.test(date) || !TIME_RE.test(shiftStart)) {
    return { ok: false, error: "تاريخ أو وقت الوردية غير صالح" };
  }
  const calendar = await loadCalendar();
  const holidayName = calendar.holidays.get(date) ?? null;
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  const dayOff: { kind: "holiday" | "weekly"; name: string | null } | null = holidayName
    ? { kind: "holiday", name: holidayName }
    : calendar.weeklyOffDays.includes(weekday)
      ? { kind: "weekly", name: null }
      : null;
  const next = new Date(`${date}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  const nextDate = next.toISOString().slice(0, 10);

  const employees = (
    await db
      .select()
      .from(hrEmployeesTable)
      .where(eq(hrEmployeesTable.status, "active"))
      .orderBy(asc(hrEmployeesTable.employeeNo))
  ).filter((e) => employedOn(e.hireDate, date));
  const punches = await db
    .select()
    .from(hrAttendancePunchesTable)
    .where(
      and(
        gte(hrAttendancePunchesTable.punchedAt, `${date} 00:00:00`),
        lt(hrAttendancePunchesTable.punchedAt, `${nextDate} 00:00:00`),
      ),
    )
    .orderBy(asc(hrAttendancePunchesTable.punchedAt));

  // Approved leave covering this date → employee is "on leave", not absent.
  const onLeaveRows = await db
    .select({
      employeeId: hrLeaveRequestsTable.employeeId,
      nameAr: hrLeaveTypesTable.nameAr,
      paid: hrLeaveTypesTable.paid,
    })
    .from(hrLeaveRequestsTable)
    .innerJoin(hrLeaveTypesTable, eq(hrLeaveTypesTable.id, hrLeaveRequestsTable.leaveTypeId))
    .where(
      and(
        eq(hrLeaveRequestsTable.status, "approved"),
        lte(hrLeaveRequestsTable.startDate, date),
        gte(hrLeaveRequestsTable.endDate, date),
      ),
    );
  // A leave type marked unpaid grants the day off but does not pay it, so the
  // row carries the flag as well as the name — payroll deducts it.
  const leaveByEmp = new Map(
    onLeaveRows.map((r) => [r.employeeId, { nameAr: r.nameAr, paid: r.paid }]),
  );

  // Approved missions for this date → the employee is out on company business.
  // A full-day mission excuses the whole day; a timed one excuses only its
  // window. Pending/rejected missions change nothing (manager approval is what
  // makes a mission valid).
  const missionRows = await db
    .select()
    .from(hrMissionsTable)
    .where(and(eq(hrMissionsTable.status, "approved"), eq(hrMissionsTable.missionDate, date)));
  const missionsByEmp = new Map<number, typeof missionRows>();
  for (const m of missionRows) {
    const list = missionsByEmp.get(m.employeeId) ?? [];
    list.push(m);
    missionsByEmp.set(m.employeeId, list);
  }

  // Per-employee attendance exceptions (استثناءات الحضور) — a standing policy
  // that overrides the company shift for one employee.
  const exceptionRows = await db.select().from(hrAttendanceExceptionsTable);
  const exceptionByEmp = new Map(exceptionRows.map((r) => [r.employeeId, r]));

  const byPin = new Map<string, { time: string; status: string | null }[]>();
  for (const p of punches) {
    const list = byPin.get(p.pin) ?? [];
    list.push({ time: p.punchedAt.slice(11, 19), status: p.status });
    byPin.set(p.pin, list);
  }
  const graceMin = configured?.lateGraceMinutes ?? 0;

  const rows = employees.map((e) =>
    buildDayRow({
      employee: e,
      punches: e.biometricPin ? (byPin.get(e.biometricPin) ?? []) : [],
      shiftStart,
      shiftEnd: configured?.end ?? "17:00",
      graceMin,
      exception: exceptionByEmp.get(e.id) ?? null,
      missions: missionsByEmp.get(e.id) ?? [],
      leave: leaveByEmp.get(e.id) ?? null,
      dayOff,
    }),
  );

  return {
    ok: true,
    body: {
      date,
      dayOff,
      shiftStart,
      shiftEnd: configured?.end ?? null,
      lateGraceMinutes: graceMin,
      totals: {
        employees: rows.length,
        // At work: not absent, not on leave, not on a mission, not a day off,
        // and with a complete punch pair. The same rule the range report uses —
        // "not absent" counted a leave day and a day off as present too.
        present: presentCount(rows),
        absent: rows.filter((r) => r.absent).length,
        onLeave: rows.filter((r) => r.onLeave).length,
        onMission: rows.filter((r) => r.onMission).length,
        late: rows.filter((r) => r.lateMinutes > 0).length,
        incomplete: rows.filter((r) => r.incomplete).length,
      },
      rows,
    },
  };
}

export interface AttendanceDayRow {
  employeeId: number;
  employeeNo: string;
  fullName: string;
  department: string | null;
  biometricPin: string | null;
  firstIn: string | null;
  lastOut: string | null;
  punchCount: number;
  incomplete: boolean;
  missingPunch: "in" | "out" | null;
  lateMinutes: number;
  onLeave: boolean;
  leaveName: string | null;
  /** Approved leave of an UNPAID type: granted, and not paid. */
  unpaidLeave: boolean;
  onMission: boolean;
  missionFullDay: boolean;
  missionWindows: string[];
  missingPunchWarning: boolean;
  absent: boolean;
  dayOffName: string | null;
  dayOffKind: "holiday" | "weekly" | null;
  shiftStart: string;
  lateGraceMinutes: number;
  hasException: boolean;
  exemptFromPunch: boolean;
}

interface DayOff {
  kind: "holiday" | "weekly";
  name: string | null;
}

/**
 * One employee's attendance for one day. Pure apart from the caller-supplied
 * data, so the daily screen and the range report share the exact same rules —
 * a second copy is how the two ends drift apart.
 */
function buildDayRow(input: {
  employee: {
    id: number;
    employeeNo: string;
    fullName: string;
    department: string | null;
    biometricPin: string | null;
  };
  punches: { time: string; status: string | null }[];
  shiftStart: string;
  shiftEnd: string;
  graceMin: number;
  exception: {
    startTime: string | null;
    lateGraceMinutes: number | null;
    exemptFromPunch: boolean;
    isActive: boolean;
  } | null;
  missions: {
    missionType: string;
    status: string;
    startTime: string | null;
    endTime: string | null;
  }[];
  leave: { nameAr: string; paid: boolean } | null;
  dayOff: DayOff | null;
}): AttendanceDayRow {
  const { employee: e, punches, dayOff } = input;
  // The device records a direction with every punch, so an arrival is a
  // check-in and a departure a check-out. A lone check-out must NOT be read as
  // an arrival at the departure time.
  const day = pairDayPunches(punches);
  const firstIn = day.firstIn;
  const lastOut = day.lastOut;

  const excusal = missionExcusal(input.missions);
  const onMission = excusal.fullDay || excusal.windows.length > 0;

  // Fold the company shift with this employee's exception: their own start
  // time, their own grace, and whether a punch is required at all.
  const resolved = resolveEmployeeShift(
    { start: input.shiftStart, end: input.shiftEnd, lateGraceMinutes: input.graceMin },
    input.exception,
  );

  // A punch inside an approved mission window is not lateness.
  const firstInMin = firstIn ? minutesOf(firstIn) : null;
  const coveredByMission = firstInMin !== null && withinMissionWindow(excusal.windows, firstInMin);
  const late = coveredByMission
    ? 0
    : lateMinutesFor(
        {
          start: resolved.start,
          lateGraceMinutes: resolved.lateGraceMinutes,
          exemptFromPunch: resolved.exemptFromPunch,
        },
        firstIn,
      );

  // No punches is only absence when nothing excuses the day: a full-day
  // mission, an approved leave, or an exemption from punching at all.
  // A day with only ONE side of the pair is not complete — it is neither
  // "present" (the other half was never punched) nor silently absent; it is
  // flagged for the operator to settle with an exception or a mission.
  const absent = dayOff
    ? false
    : isAbsent({
        punchCount: day.punchCount,
        exemptFromPunch: resolved.exemptFromPunch,
        fullDayMission: excusal.fullDay,
        onLeave: input.leave !== null,
      });

  // A timed mission with no punch at all is worth flagging: the window was
  // excused but there is no evidence the employee was ever on site.
  const missingPunchWarning =
    excusal.windows.length > 0 && !excusal.fullDay && day.punchCount === 0;

  return {
    employeeId: e.id,
    employeeNo: e.employeeNo,
    fullName: e.fullName,
    department: e.department,
    biometricPin: e.biometricPin,
    firstIn,
    lastOut,
    punchCount: day.punchCount,
    incomplete: !dayOff && !absent && day.incomplete && !resolved.exemptFromPunch,
    missingPunch: day.missing,
    lateMinutes: late,
    onLeave: input.leave !== null,
    leaveName: input.leave?.nameAr ?? null,
    unpaidLeave: input.leave !== null && !input.leave.paid,
    onMission,
    missionFullDay: excusal.fullDay,
    missionWindows: excusal.windows.map((w) => `${w.startTime}-${w.endTime}`),
    missingPunchWarning,
    absent,
    dayOffName: dayOff?.name ?? null,
    dayOffKind: dayOff?.kind ?? null,
    shiftStart: resolved.start,
    lateGraceMinutes: resolved.lateGraceMinutes,
    hasException: resolved.hasException,
    exemptFromPunch: resolved.exemptFromPunch,
  };
}

/**
 * Attendance for a DATE RANGE — تقرير الحضور والانصراف.
 *
 * Built for the printable report: one row per employee per working day over a
 * period, plus per-employee totals. All the punches, leaves, missions and
 * exceptions for the whole range are loaded ONCE and grouped by day, so a month
 * for the whole team is a fixed number of queries — not one per day per person.
 */
export async function buildAttendanceRange(
  from: string,
  to: string,
  employeeIds?: number[],
): Promise<AttendanceOutcome> {
  if (!DATE_RE.test(from) || !DATE_RE.test(to)) {
    return { ok: false, error: "تاريخ البداية أو النهاية غير صالح" };
  }
  if (from > to) return { ok: false, error: "تاريخ البداية بعد تاريخ النهاية" };
  const requestedDays = daysBetween(from, to);
  if (requestedDays.length > 62) {
    return { ok: false, error: "المدة أطول من 62 يوم — قسّم التقرير لفترات أقصر" };
  }
  // A day that has not happened yet cannot be missed. The window stops at
  // today, the same rule payroll's absenceDates() applies — asking for the
  // whole of a month that is still running must not charge the rest of it.
  const days = requestedDays.filter((d) => d <= cairoTodayYmd());
  if (!days.length) {
    return { ok: true, body: { from, to, rows: [], employees: [], totals: emptyRangeTotals() } };
  }
  const lastDay = days[days.length - 1];

  const configured = await loadWorkShift();
  const shiftStart = configured?.start ?? "09:00";
  const shiftEnd = configured?.end ?? "17:00";
  const graceMin = configured?.lateGraceMinutes ?? 0;
  const calendar = await loadCalendar();
  const nextOf = (d: string) => {
    const n = new Date(`${d}T00:00:00Z`);
    n.setUTCDate(n.getUTCDate() + 1);
    return n.toISOString().slice(0, 10);
  };

  const employees = await db
    .select()
    .from(hrEmployeesTable)
    .where(
      employeeIds && employeeIds.length > 0
        ? and(eq(hrEmployeesTable.status, "active"), inArray(hrEmployeesTable.id, employeeIds))
        : eq(hrEmployeesTable.status, "active"),
    )
    .orderBy(asc(hrEmployeesTable.employeeNo));
  // Nobody hired after the last day of the report belongs in it.
  const onBooks = employees.filter((e) => employedOn(e.hireDate, lastDay));
  if (!onBooks.length) {
    return { ok: true, body: { from, to, rows: [], employees: [], totals: emptyRangeTotals() } };
  }

  const punches = await db
    .select()
    .from(hrAttendancePunchesTable)
    .where(
      and(
        gte(hrAttendancePunchesTable.punchedAt, `${from} 00:00:00`),
        lt(hrAttendancePunchesTable.punchedAt, `${nextOf(to)} 00:00:00`),
      ),
    )
    .orderBy(asc(hrAttendancePunchesTable.punchedAt));
  const punchesByPinDay = new Map<string, { time: string; status: string | null }[]>();
  for (const p of punches) {
    const key = `${p.pin}|${p.punchedAt.slice(0, 10)}`;
    const list = punchesByPinDay.get(key) ?? [];
    list.push({ time: p.punchedAt.slice(11, 19), status: p.status });
    punchesByPinDay.set(key, list);
  }

  const leaveRows = await db
    .select({
      employeeId: hrLeaveRequestsTable.employeeId,
      nameAr: hrLeaveTypesTable.nameAr,
      paid: hrLeaveTypesTable.paid,
      startDate: hrLeaveRequestsTable.startDate,
      endDate: hrLeaveRequestsTable.endDate,
    })
    .from(hrLeaveRequestsTable)
    .innerJoin(hrLeaveTypesTable, eq(hrLeaveTypesTable.id, hrLeaveRequestsTable.leaveTypeId))
    .where(
      and(
        eq(hrLeaveRequestsTable.status, "approved"),
        lte(hrLeaveRequestsTable.startDate, to),
        gte(hrLeaveRequestsTable.endDate, from),
      ),
    );

  const missionRows = await db
    .select()
    .from(hrMissionsTable)
    .where(
      and(
        eq(hrMissionsTable.status, "approved"),
        gte(hrMissionsTable.missionDate, from),
        lte(hrMissionsTable.missionDate, to),
      ),
    );
  const missionsByEmpDay = new Map<string, typeof missionRows>();
  for (const m of missionRows) {
    const key = `${m.employeeId}|${m.missionDate}`;
    const list = missionsByEmpDay.get(key) ?? [];
    list.push(m);
    missionsByEmpDay.set(key, list);
  }

  const exceptionRows = await db.select().from(hrAttendanceExceptionsTable);
  const exceptionByEmp = new Map(exceptionRows.map((r) => [r.employeeId, r]));

  const byEmployee = new Map<number, (AttendanceDayRow & { date: string })[]>();
  for (const e of onBooks) {
    const perDay: (AttendanceDayRow & { date: string })[] = [];
    for (const date of days) {
      // A day before the hire date is not this employee's day at all: no row,
      // and no absence.
      if (!employedOn(e.hireDate, date)) continue;
      const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
      const holidayName = calendar.holidays.get(date) ?? null;
      const dayOff: DayOff | null = holidayName
        ? { kind: "holiday", name: holidayName }
        : calendar.weeklyOffDays.includes(weekday)
          ? { kind: "weekly", name: null }
          : null;
      const leave = leaveRows.find(
        (l) => l.employeeId === e.id && l.startDate <= date && l.endDate >= date,
      );
      perDay.push({
        ...buildDayRow({
          employee: e,
          punches: e.biometricPin ? (punchesByPinDay.get(`${e.biometricPin}|${date}`) ?? []) : [],
          shiftStart,
          shiftEnd,
          graceMin,
          exception: exceptionByEmp.get(e.id) ?? null,
          missions: missionsByEmpDay.get(`${e.id}|${date}`) ?? [],
          leave: leave ? { nameAr: leave.nameAr, paid: leave.paid } : null,
          dayOff,
        }),
        date,
      });
    }
    byEmployee.set(e.id, perDay);
  }

  const employeeSummaries = onBooks.map((e) => {
    const perDay = byEmployee.get(e.id) ?? [];
    const worked = perDay.filter((r) => !r.absent && !r.dayOffKind);
    return {
      employeeId: e.id,
      employeeNo: e.employeeNo,
      fullName: e.fullName,
      department: e.department,
      presentDays: worked.filter((r) => !r.onLeave && !r.onMission && !r.incomplete).length,
      absentDays: perDay.filter((r) => r.absent).length,
      leaveDays: perDay.filter((r) => r.onLeave).length,
      missionDays: perDay.filter((r) => r.onMission).length,
      lateDays: perDay.filter((r) => r.lateMinutes > 0).length,
      lateMinutes: perDay.reduce((acc, r) => acc + r.lateMinutes, 0),
      incompleteDays: perDay.filter((r) => r.incomplete).length,
    };
  });

  // Each row carries its own date already (a range can skip days before a
  // hire); keep only working days — a weekly day off / holiday is reported at
  // the summary level.
  const datedRows: (AttendanceDayRow & { date: string })[] = [];
  for (const e of onBooks) {
    for (const row of byEmployee.get(e.id) ?? []) {
      if (!row.dayOffKind) datedRows.push(row);
    }
  }

  return {
    ok: true,
    body: {
      from,
      to,
      days: days.length,
      shiftStart,
      shiftEnd,
      lateGraceMinutes: graceMin,
      employees: employeeSummaries,
      rows: datedRows,
      totals: {
        employees: employeeSummaries.length,
        presentDays: employeeSummaries.reduce((a, s) => a + s.presentDays, 0),
        absentDays: employeeSummaries.reduce((a, s) => a + s.absentDays, 0),
        leaveDays: employeeSummaries.reduce((a, s) => a + s.leaveDays, 0),
        missionDays: employeeSummaries.reduce((a, s) => a + s.missionDays, 0),
        lateDays: employeeSummaries.reduce((a, s) => a + s.lateDays, 0),
        lateMinutes: employeeSummaries.reduce((a, s) => a + s.lateMinutes, 0),
        incompleteDays: employeeSummaries.reduce((a, s) => a + s.incompleteDays, 0),
      },
    },
  };
}

function emptyRangeTotals() {
  return {
    employees: 0,
    presentDays: 0,
    absentDays: 0,
    leaveDays: 0,
    missionDays: 0,
    lateDays: 0,
    lateMinutes: 0,
    incompleteDays: 0,
  };
}

/** Comma-separated employee ids from a query string; empty/invalid entries are ignored. */
function parseEmployeeIds(raw: unknown): number[] | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const ids = String(raw)
    .split(",")
    .map((s) => parseInt(s.trim(), 10))
    .filter((n) => Number.isInteger(n) && n > 0);
  return ids.length > 0 ? ids : undefined;
}

/** Every calendar date from `from` to `to` inclusive. */
export function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  const cursor = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (cursor <= end) {
    out.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return out;
}

router.get("/hr/attendance", async (req, res): Promise<void> => {
  const outcome = await buildAttendance(String(req.query.date ?? ""));
  if (!outcome.ok) {
    res.status(400).json({ error: outcome.error });
    return;
  }
  res.json(outcome.body);
});

router.get("/hr/attendance/range", async (req, res): Promise<void> => {
  const outcome = await buildAttendanceRange(
    String(req.query.from ?? ""),
    String(req.query.to ?? ""),
    parseEmployeeIds(req.query.employees),
  );
  if (!outcome.ok) {
    res.status(400).json({ error: outcome.error });
    return;
  }
  res.json(outcome.body);
});

function csvCell(v: unknown): string {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

router.get("/hr/attendance/range.csv", async (req, res): Promise<void> => {
  const outcome = await buildAttendanceRange(
    String(req.query.from ?? ""),
    String(req.query.to ?? ""),
    parseEmployeeIds(req.query.employees),
  );
  if (!outcome.ok) {
    res.status(400).json({ error: outcome.error });
    return;
  }
  const body = outcome.body as {
    employees: {
      employeeNo: string;
      fullName: string;
      department: string | null;
      presentDays: number;
      absentDays: number;
      leaveDays: number;
      missionDays: number;
      lateDays: number;
      lateMinutes: number;
      incompleteDays: number;
    }[];
    rows: {
      date: string;
      employeeNo: string;
      fullName: string;
      firstIn: string | null;
      lastOut: string | null;
      lateMinutes: number;
      absent: boolean;
      incomplete: boolean;
      onLeave: boolean;
      onMission: boolean;
    }[];
  };
  const header = [
    "employee_no",
    "name",
    "department",
    "present_days",
    "absent_days",
    "leave_days",
    "mission_days",
    "late_days",
    "late_minutes",
    "incomplete_days",
  ];
  const lines = [header.join(",")];
  for (const s of body.employees) {
    lines.push(
      [
        s.employeeNo,
        s.fullName,
        s.department,
        s.presentDays,
        s.absentDays,
        s.leaveDays,
        s.missionDays,
        s.lateDays,
        s.lateMinutes,
        s.incompleteDays,
      ]
        .map(csvCell)
        .join(","),
    );
  }
  lines.push("");
  lines.push(
    ["date", "employee_no", "name", "first_in", "last_out", "late_minutes", "state"].join(","),
  );
  for (const r of body.rows) {
    const state = attendanceState({
      absent: r.absent,
      onLeave: r.onLeave,
      onMission: r.onMission,
      incomplete: r.incomplete,
      dayOffKind: null,
    });
    lines.push(
      [r.date, r.employeeNo, r.fullName, r.firstIn ?? "", r.lastOut ?? "", r.lateMinutes, state]
        .map(csvCell)
        .join(","),
    );
  }
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="attendance-${req.query.from}-${req.query.to}.csv"`,
  );
  res.send("\ufeff" + lines.join("\r\n") + "\r\n");
});

router.get("/hr/punches/recent", async (req, res): Promise<void> => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
  const rows = await db
    .select()
    .from(hrAttendancePunchesTable)
    .orderBy(desc(hrAttendancePunchesTable.punchedAt))
    .limit(limit);
  res.json(rows);
});

export default router;
