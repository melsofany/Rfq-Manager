import type { Router, Request, Response, NextFunction } from "express";

/**
 * A path segment that names a row id must BE an id.
 *
 * `/api/customer-rfq/classification-repair` is a POST-only path. A GET to it
 * matches no route, so Express falls through to `GET /customer-rfq/:id` with
 * `id = "classification-repair"`, `parseInt` turns that into NaN, and the NaN
 * reaches Postgres as a parameter: a request for a page that does not exist came
 * back as a 500. `/api/suppliers/categories` and `/api/suppliers/category-list`
 * were the same bug, fixed in #636.
 *
 * `router.param("id", …)` is the right place for the guard because it runs for
 * EVERY `:id` route of that router, including ones added later, so no handler
 * can forget it. Each handler keeps its own `parseInt`; this only refuses a
 * segment that could never be an id.
 *
 * 400, not 404, because that is the decision this codebase already made for the
 * same input: `GET /api/rfq/:id` answers «Invalid RFQ id — expected a number»
 * for a word, an empty segment or a negative number, and `rfq-id-guard.test.ts`
 * locks it. A second convention on the same kind of route would be worse than
 * either one, so the message is a parameter: the RFQ router passes its own
 * wording, every other router takes the default.
 */
export function requireNumericIdParam(
  router: Router,
  message = "Invalid id — expected a number",
): void {
  router.param("id", (_req: Request, res: Response, next: NextFunction, value: string) => {
    if (!/^\d+$/.test(String(value))) {
      res.status(400).json({ error: message });
      return;
    }
    next();
  });
}
