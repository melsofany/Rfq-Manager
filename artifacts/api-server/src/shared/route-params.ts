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
 * segment that could never be an id, and answers 404 like any other missing
 * path rather than letting a NaN become a database error.
 */
export function requireNumericIdParam(router: Router): void {
  router.param("id", (_req: Request, res: Response, next: NextFunction, value: string) => {
    if (!/^\d+$/.test(String(value))) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    next();
  });
}
