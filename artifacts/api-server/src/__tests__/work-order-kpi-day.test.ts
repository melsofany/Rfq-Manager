import { describe, it, expect } from "vitest";
import { cairoDay, cairoDayStart } from "../modules/customer-rfq/work-order";

/**
 * The work-order KPI cards count «today» — and today is the company's day in
 * Cairo, not UTC's. Egypt runs at UTC+2 in winter and UTC+3 in summer, so the
 * boundary moves twice a year. Getting it wrong shifts a whole day of counters
 * by an hour: lines assigned just after midnight would be filed under yesterday
 * and the cards would read zero while the employee's work order is not empty.
 */
describe("the work-order day is Cairo's", () => {
  it("reads the Cairo date, not the UTC one, around midnight", () => {
    // 21:59 UTC on 21 Dec is 23:59 in Cairo — still the 21st.
    expect(cairoDay(new Date("2026-12-21T21:59:00Z"))).toBe("2026-12-21");
    // 22:00 UTC is 00:00 on the 22nd in Cairo.
    expect(cairoDay(new Date("2026-12-21T22:00:00Z"))).toBe("2026-12-22");
  });

  it("starts a winter day at 22:00 UTC the evening before", () => {
    expect(cairoDayStart(new Date("2026-12-21T16:48:00Z")).toISOString()).toBe(
      "2026-12-20T22:00:00.000Z",
    );
  });

  it("starts a summer day at 21:00 UTC the evening before", () => {
    expect(cairoDayStart(new Date("2026-07-15T12:00:00Z")).toISOString()).toBe(
      "2026-07-14T21:00:00.000Z",
    );
  });

  it("follows the switch to summer time on the night it happens", () => {
    // Cairo moves to +03 at 00:00 on 2026-04-24. 21:30 UTC that evening is
    // 00:30 on the 25th, so the day starts at 21:00 UTC on the 24th, not 22:00.
    expect(cairoDayStart(new Date("2026-04-24T21:30:00Z")).toISOString()).toBe(
      "2026-04-24T21:00:00.000Z",
    );
  });

  it("counts a line assigned just after midnight as today's", () => {
    const now = new Date("2026-12-21T22:30:00Z"); // 00:30 on the 22nd in Cairo
    const dayStart = cairoDayStart(now);
    const assignedJustAfterMidnight = new Date("2026-12-21T22:05:00Z"); // 00:05, the 22nd
    const assignedBeforeMidnight = new Date("2026-12-21T21:59:00Z"); // 23:59, the 21st
    expect(assignedJustAfterMidnight.getTime() >= dayStart.getTime()).toBe(true);
    expect(assignedBeforeMidnight.getTime() >= dayStart.getTime()).toBe(false);
  });
});
