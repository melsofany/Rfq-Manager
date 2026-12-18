/** Pure leave rules — kept free of DB access so they can be unit-tested. */

const DAY_MS = 86_400_000;

function toUtc(ymd: string): number {
  const [y, m, d] = ymd.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}

/** Inclusive calendar-day count between two YYYY-MM-DD dates; 0 if end < start. */
export function inclusiveDays(startYmd: string, endYmd: string): number {
  const diff = Math.round((toUtc(endYmd) - toUtc(startYmd)) / DAY_MS);
  return diff < 0 ? 0 : diff + 1;
}

/** Two inclusive date ranges overlap? */
export function rangesOverlap(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  return aStart <= bEnd && bStart <= aEnd;
}

/** Remaining annual balance; never negative. */
export function remainingBalance(annualDays: number, usedDays: number): number {
  return Math.max(0, annualDays - usedDays);
}

export function isValidYmd(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = toUtc(s);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
}

/**
 * The days the company does not work: the weekly day(s) off and the declared
 * public holidays. Read from Settings, never assumed — a company that works
 * Fridays and rests Sundays must get the same answer from the same rule.
 */
export interface WorkingCalendar {
  weeklyOffDays: number[];
  /** Declared public holidays; a Map or a Set both satisfy this. */
  holidays: { has(ymd: string): boolean };
}

/** Is this calendar date a working day for the company? */
export function isWorkingDay(ymd: string, calendar: WorkingCalendar): boolean {
  const weekday = new Date(`${ymd}T00:00:00Z`).getUTCDay();
  if (calendar.weeklyOffDays.includes(weekday)) return false;
  return !calendar.holidays.has(ymd);
}

/**
 * Working days in an inclusive range: weekends and public holidays are not days
 * of leave, so they neither use up an annual balance nor get paid out at exit.
 * Counting them (the old behaviour) burned a 21-day allowance in three calendar
 * weeks and paid for fewer unused days than were owed.
 */
export function workingDays(startYmd: string, endYmd: string, calendar: WorkingCalendar): number {
  if (endYmd < startYmd) return 0;
  const cursor = new Date(`${startYmd}T00:00:00Z`);
  const end = new Date(`${endYmd}T00:00:00Z`);
  let n = 0;
  while (cursor <= end) {
    if (isWorkingDay(cursor.toISOString().slice(0, 10), calendar)) n += 1;
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return n;
}

/** Working days of a range that fall inside one calendar year. */
export function workingDaysInYear(
  startYmd: string,
  endYmd: string,
  year: number,
  calendar: WorkingCalendar,
): number {
  const ys = `${year}-01-01`;
  const ye = `${year}-12-31`;
  const s = startYmd > ys ? startYmd : ys;
  const e = endYmd < ye ? endYmd : ye;
  return workingDays(s, e, calendar);
}

/** Days in a range that fall inside a given calendar year. */
export function daysInYear(startYmd: string, endYmd: string, year: number): number {
  const ys = `${year}-01-01`;
  const ye = `${year}-12-31`;
  const s = startYmd > ys ? startYmd : ys;
  const e = endYmd < ye ? endYmd : ye;
  return inclusiveDays(s, e);
}

/**
 * Days of ANNUAL leave consumed in a year.
 *
 * The annual balance belongs to the annual leave type: a sick, unpaid or
 * casual day does not eat into it. Filtering by the type is the rule, and it
 * has to be applied wherever a balance is reported — the balance screen, the
 * leave report and the end-of-service payout — or the same employee shows
 * three different remainders.
 */
export function annualLeaveUsedDays(
  requests: { leaveTypeId: number; startDate: string; endDate: string }[],
  annualLeaveTypeId: number | null | undefined,
  year: number,
  calendar: WorkingCalendar,
): number {
  if (annualLeaveTypeId === null || annualLeaveTypeId === undefined) return 0;
  return requests
    .filter((r) => r.leaveTypeId === annualLeaveTypeId)
    .reduce((sum, r) => sum + workingDaysInYear(r.startDate, r.endDate, year, calendar), 0);
}
