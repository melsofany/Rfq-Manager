import { describe, it, expect } from "vitest";
import {
  annualLeaveUsedDays,
  remainingBalance,
  workingDays,
  workingDaysInYear,
  isWorkingDay,
  type WorkingCalendar,
} from "../modules/hr/leave-logic";
import { attendanceState, presentCount } from "../modules/hr/attendance-summary";
import { decidedInPeriod, cairoPeriod, computePayslip } from "../modules/hr/payroll-logic";

/** Friday + Saturday off, plus one declared public holiday. */
const CAL: WorkingCalendar = {
  weeklyOffDays: [5, 6],
  holidays: new Set(["2026-03-04"]),
};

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
    { leaveTypeId: ANNUAL, startDate: "2026-03-02", endDate: "2026-03-06" }, // Mon–Fri, holiday inside
    { leaveTypeId: SICK, startDate: "2026-04-01", endDate: "2026-04-03" }, // 3 days
    { leaveTypeId: UNPAID, startDate: "2026-05-04", endDate: "2026-05-05" }, // 2 days
    { leaveTypeId: ANNUAL, startDate: "2026-12-30", endDate: "2027-01-02" },
  ];

  it("counts only annual leave, and only its working days", () => {
    // Mon 2 – Fri 6 March: Mon, Tue, Thu (Wed 4 is a declared holiday, Fri is
    // off) = 3 working days; plus Wed 30 and Thu 31 December = 2.
    expect(annualLeaveUsedDays(requests, ANNUAL, 2026, CAL)).toBe(5);
  });

  it("splits a request that crosses a year boundary", () => {
    // 30–31 Dec are working days; 1–2 Jan are Friday and Saturday (off).
    expect(workingDaysInYear("2026-12-30", "2027-01-02", 2026, CAL)).toBe(2);
    expect(workingDaysInYear("2026-12-30", "2027-01-02", 2027, CAL)).toBe(0);
  });

  it("leaves the remainder at the full allocation when only other leave was taken", () => {
    const onlySick = requests.filter((r) => r.leaveTypeId !== ANNUAL);
    expect(annualLeaveUsedDays(onlySick, ANNUAL, 2026, CAL)).toBe(0);
    expect(remainingBalance(21, annualLeaveUsedDays(onlySick, ANNUAL, 2026, CAL))).toBe(21);
  });

  it("is zero when the company has no annual leave type configured", () => {
    expect(annualLeaveUsedDays(requests, null, 2026, CAL)).toBe(0);
    expect(annualLeaveUsedDays(requests, undefined, 2026, CAL)).toBe(0);
  });
});

/**
 * A day of leave is a working day: the weekly day off and a declared public
 * holiday are not leave, so they neither use the balance nor get paid out.
 */
describe("working days", () => {
  it("excludes the weekly days off and the declared holidays", () => {
    // Sun 1 – Sat 7 March 2026: Sun–Thu = 5, Fri/Sat off, 4 March is a holiday.
    expect(workingDays("2026-03-01", "2026-03-07", CAL)).toBe(4);
  });

  it("counts every day when the company has no day off configured", () => {
    const none: WorkingCalendar = { weeklyOffDays: [], holidays: new Set() };
    expect(workingDays("2026-03-01", "2026-03-07", none)).toBe(7);
  });

  it("returns 0 for a range of non-working days", () => {
    // Friday 6 and Saturday 7 March.
    expect(workingDays("2026-03-06", "2026-03-07", CAL)).toBe(0);
  });

  it("treats a single declared holiday as non-working", () => {
    expect(isWorkingDay("2026-03-04", CAL)).toBe(false);
    expect(isWorkingDay("2026-03-03", CAL)).toBe(true);
  });

  it("returns 0 when the range is backwards", () => {
    expect(workingDays("2026-03-07", "2026-03-01", CAL)).toBe(0);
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

/**
 * Approved unpaid leave is granted, so it is not absence — but it carries no
 * pay, so it comes off the salary at the daily rate on its own line.
 */
describe("unpaid leave on a payslip", () => {
  const settings = {
    social: { employeeRatePct: 11, employerRatePct: 18.75, capAmount: null },
    health: { employeeRatePct: 1, employerRatePct: 1, capAmount: null },
    tax: {
      brackets: [
        { upTo: 30000, ratePct: 0 },
        { upTo: null, ratePct: 10 },
      ],
    },
    absence: { dailyDivisor: 30, weeklyOffDays: [5, 6] },
    fines: { monthlyCapDays: null },
  };
  const base = {
    basic: 9000,
    allowances: 1000,
    bonuses: 0,
    incentives: 0,
    deductions: 0,
    absenceDays: 0,
    finesTotal: 0,
  };

  it("deducts unpaid days at the daily rate", () => {
    const slip = computePayslip({ ...base, unpaidLeaveDays: 3 }, settings);
    expect(slip.dailyRate).toBe(300);
    expect(slip.unpaidLeaveDays).toBe(3);
    expect(slip.unpaidLeaveAmount).toBe(900);
  });

  it("takes the unpaid days off the net, and off the taxable income", () => {
    const paid = computePayslip(base, settings);
    const unpaid = computePayslip({ ...base, unpaidLeaveDays: 3 }, settings);
    expect(paid.unpaidLeaveAmount).toBe(0);
    expect(paid.net - unpaid.net).toBe(900);
    expect(unpaid.net).toBeLessThan(paid.net);
    // Unpaid salary is not income, so the tax base shrinks with it.
    expect(unpaid.incomeTax).toBeLessThanOrEqual(paid.incomeTax);
  });

  it("keeps absence and unpaid leave on separate lines", () => {
    const slip = computePayslip({ ...base, absenceDays: 2, unpaidLeaveDays: 3 }, settings);
    expect(slip.absenceAmount).toBe(600);
    expect(slip.unpaidLeaveAmount).toBe(900);
    expect(slip.absenceDays).toBe(2);
    expect(slip.unpaidLeaveDays).toBe(3);
  });

  it("treats a payslip without the field as having no unpaid leave", () => {
    const slip = computePayslip(base, settings);
    expect(slip.unpaidLeaveDays).toBe(0);
    expect(slip.unpaidLeaveAmount).toBe(0);
  });
});
