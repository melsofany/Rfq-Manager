/**
 * One employee's state for one day — الحالة اليومية.
 *
 * The attendance screen, its CSV export and the per-day totals all describe the
 * same rows, so they must agree. They did not: the export derived the state with
 * a nested ternary, and the totals counted every row that was not absent as
 * «present» — so a person on approved leave, on a mission or with half a punch
 * was counted present as well as in their own counter, and on a weekly day off
 * the headline number said the whole team was present.
 *
 * One ordering, stated once:
 *   absent → leave → mission → day off → incomplete → present
 */

export type AttendanceState = "absent" | "leave" | "mission" | "off" | "incomplete" | "present";

export interface AttendanceStateInput {
  absent: boolean;
  onLeave: boolean;
  onMission: boolean;
  incomplete: boolean;
  dayOffKind: "holiday" | "weekly" | null;
}

export function attendanceState(r: AttendanceStateInput): AttendanceState {
  if (r.absent) return "absent";
  if (r.onLeave) return "leave";
  if (r.onMission) return "mission";
  if (r.dayOffKind) return "off";
  if (r.incomplete) return "incomplete";
  return "present";
}

/** How many of these rows are actually at work on the day. */
export function presentCount(rows: AttendanceStateInput[]): number {
  return rows.filter((r) => attendanceState(r) === "present").length;
}
