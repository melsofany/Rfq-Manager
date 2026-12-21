import type { Request, Response, NextFunction } from "express";
import { hasRole, requestAccess } from "../shared/permissions";

/**
 * Requires a signed-in employee whose row is still active.
 *
 * The employee is read from the database on every request (cached for the rest
 * of the request by `requestAccess`), so:
 *  - a disabled employee is refused immediately instead of keeping their access
 *    until the session cookie expires, and
 *  - the session's cached `role` is refreshed from the row, so a role change
 *    applies without a logout.
 */
export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const access = await requestAccess(req);
    if (!access) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Requires one of the given roles. The role comes from the database, never from
 * the session copy: a demoted manager loses the gate on their next request.
 */
export function requireRole(...roles: string[]) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const access = await requestAccess(req);
      if (!access) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
      if (!(await hasRole(req, ...roles))) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}
