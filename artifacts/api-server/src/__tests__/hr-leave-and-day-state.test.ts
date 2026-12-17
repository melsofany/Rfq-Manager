import { describe, it, expect } from "vitest";
import { annualLeaveUsedDays, remainingBalance } from "../modules/hr/leave-logic";
import { attendanceState, presentCount } from "../modules/hr/attendance-summary";
import { decidedInPeriod, cairoPeriod } from "../modules/hr/payroll-logic";

const ANNUAL = 1;
const SICK = 2;
const UNPAID = 3;

/**
 * The annual balance belongs to the annual leave type. Counting every approved
 * request against it made the end-of-service payout and the leave report
 * disagree with the balance screen for the same employee.
 */
describe("annual leave consumed", () => {
  const requests = [
    { leaveTypeId: ANNUAL, startDate: "2026-03-02", endDate: "2026-03-06" }, // 5 days
    { leaveTypeId: SICK, startDate: "2026-04-01", endDate: "2026-04-03" }, // 3 days
    { leaveTypeId: UNPAID, startDate: "2026-05-04", endDate: "2026-05-05" }, // 2 days
    { leaveTypeId: ANNUAL, startDate: "2026-12-30", endDate: "2027-01-02" }, // 2 in 2026, 2 in 2027
  ];

  it("counts only annual leave in the year", () => {
    expect(annualLeaveUsedDays(requests, ANNUAL, 2026)).toBe(7);
    expect(annualLeaveUsedDays(requests, ANNUAL, 2027)).toBe(2);
  });

  it("leaves the remainder at the full allocation when only other leave was taken", () => {
    const onlySick = requests.filter((r) => r.leaveTypeId !== ANNUAL);
    expect(annualLeaveUsedDays(onlySick, ANNUAL, 2026)).toBe(0);
    expect(remainingBalance(21, annualLeaveUsedDays(onlySick, ANNUAL, 2026))).toBe(21);
  });

  it("is zero when the company has no annual leave type configured", () => {
    expect(annualLeaveUsedDays(requests, null, 2026)).toBe(0);
    expect(annualLeaveUsedDays(requests, undefined, 2026)).toBe(0);
  });
});

/**
 * The daily attendance screen and its export describe the same rows. "Not
 * absent" counted a leave day, a mission, half a punch and a weekly day off as
 * present, so the headline number double-counted and a day off reported the
 * whole team at work.
 */
describe("attendance state", () => {
  const base = {
    absent: false,
    onLeave: false,
    onMission: false,
    incomplete: false,
    dayOffKind: null as "holiday" | "weekly" | null,
  };

  it("reports a plain working day with a punch pair as present", () => {
    expect(attendanceState(base)).toBe("present");
  });

  it("does not report a leave, a mission or half a punch as present", () => {
    expect(attendanceState({ ...base, onLeave: true })).toBe("leave");
    expect(attendanceState({ ...base, onMission: true })).toBe("mission");
    expect(attendanceState({ ...base, incomplete: true })).toBe("incomplete");
  });

  it("counts nobody present on a weekly day off or a holiday", () => {
    const dayOff = [
      { ...base, dayOffKind: "weekly" as const },
      { ...base, dayOffKind: "weekly" as const },
    ];
    expect(presentCount(dayOff)).toBe(0);
    expect(presentCount([{ ...base, dayOffKind: "holiday" as const }])).toBe(0);
  });

  it("counts only the employees actually at work", () => {
    const rows = [
      base,
      base,
      { ...base, onLeave: true },
      { ...base, onMission: true },
      { ...base, incomplete: true },
      { ...base, absent: true },
    ];
    expect(presentCount(rows)).toBe(2);
  });

  it("keeps absence ahead of everything else", () => {
    expect(attendanceState({ ...base, absent: true, onLeave: true })).toBe("absent");
  });
});

/**
 * A fine is deducted in the month it was DECIDED, on the company's calendar.
 * Slicing an ISO string filed a decision taken at 01:00 Cairo on the 1st under
 * the previous month.
 */
describe("the payroll month of a decided fine", () => {
  it("uses the Cairo month, not UTC", () => {
    const justAfterMidnight = new Date("2026-11-01T01:00:00+02:00"); // 31 Oct 23:00 UTC
    expect(cairoPeriod(justAfterMidnight)).toBe("2026-11");
    expect(decidedInPeriod(justAfterMidnight, "2026-11")).toBe(true);
    expect(decidedInPeriod(justAfterMidnight, "2026-10")).toBe(false);
  });

  it("still lands a late-evening decision in its own month", () => {
    const lateEvening = new Date("2026-10-31T23:30:00+02:00"); // 21:30 UTC, still October
    expect(decidedInPeriod(lateEvening, "2026-10")).toBe(true);
    expect(decidedInPeriod(lateEvening, "2026-11")).toBe(false);
  });

  it("ignores an undecided case", () => {
    expect(decidedInPeriod(null, "2026-11")).toBe(false);
    expect(decidedInPeriod(undefined, "2026-11")).toBe(false);
  });
});
