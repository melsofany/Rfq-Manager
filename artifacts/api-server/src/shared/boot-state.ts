/**
 * Boot state: did this process finish the chain that starts it?
 *
 * `index.ts` opens the HTTP listener in `.finally()`, so a failed `initDb()`
 * still serves traffic. On 2026-12-19 a single statement inside `initDb` raised
 * 21000 (two rows named «كهرباء»), the chain was abandoned, and the app answered
 * requests for forty minutes while no migration and no WhatsApp template
 * provisioning ran. The log said so at error level and nobody was watching it.
 *
 * So the fact is kept in memory and published where a monitor already looks:
 * `GET /api/healthz` answers 503 until this flag is set. Only the END of the
 * boot chain sets it, never the `listen` call, so the flag can never describe a
 * boot that did not happen.
 */
export interface BootState {
  complete: boolean;
  failed: boolean;
  error: string | null;
  completedAt: string | null;
}

const EMPTY: BootState = { complete: false, failed: false, error: null, completedAt: null };

let state: BootState = { ...EMPTY };

/** The one sentence the log, the health response and an operator all use. */
export const BOOT_INCOMPLETE_MESSAGE =
  "BOOT INCOMPLETE — migrations and template provisioning did not run";

export function markBootComplete(now: Date = new Date()): void {
  state = { complete: true, failed: false, error: null, completedAt: now.toISOString() };
}

export function markBootFailed(err: unknown): void {
  state = {
    complete: false,
    failed: true,
    error: err instanceof Error ? err.message : String(err ?? "unknown error"),
    completedAt: null,
  };
}

export function getBootState(): BootState {
  return { ...state };
}

/** Test-only: back to "still booting", so one test cannot inherit another's flag. */
export function resetBootState(): void {
  state = { ...EMPTY };
}
