// Force IPv4 DNS resolution — Render does not support IPv6 outbound (ENETUNREACH)
import { setDefaultResultOrder } from "dns";
setDefaultResultOrder("ipv4first");

import app from "./app";
import { logger } from "./shared/logger";
import { runFullSync } from "./shared/sheet-sync";
import { verifyMirrorSheetAccess } from "./shared/google-sheets";
import { initDb } from "./shared/init-db";
import { BOOT_INCOMPLETE_MESSAGE, markBootComplete, markBootFailed } from "./shared/boot-state";
import { initItemMasterSchema } from "./shared/init-item-master";
import { retryUnconfirmedWelcomes } from "./shared/supplier-welcome";
import {
  ensureWorkOrderTemplate,
  ensurePoCancelTemplate,
  ensurePoCancelItemTemplate,
  ensurePayslipTemplate,
  ensureSupplierRegistrationTemplate,
  ensureSupplierReviewTemplates,
  ensureSupplierRegistrationMismatchTemplate,
  ensureSupplierGreetingTemplate,
  ensureSupplierGreetingGuideImageTemplate,
  ensureSupplierGreetingPreliminaryTemplate,
  ensureQuotationTemplate,
} from "./modules/communications/service";
import { scheduleDailyBackup } from "./modules/backup/service";
import { verifySenderIdentity } from "./shared/mail-identity";
import { logReadMailboxes } from "./modules/ai-assistant/mailboxes";
import { logProviderCapacity } from "./modules/ai-assistant/config";
import { engineName } from "./modules/ai-assistant/engine";
import type { Request } from "express";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error("PORT environment variable is required but was not provided.");
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

// Prevent uncaught exceptions (e.g. corrupt PNG in PDF) from crashing the server
process.on("uncaughtException", (err) => {
  logger.error({ err }, "Uncaught exception — keeping server alive");
});
process.on("unhandledRejection", (reason) => {
  logger.error({ reason }, "Unhandled promise rejection — keeping server alive");
});

// Initialize DB schema and seed before starting server
initDb()
  .then(async () => {
    logger.info("DB initialized successfully");
    // The migrations are IN. Set the flag here, not at the end of this chain:
    // the flag answers "did the migration chain run", and a later step that
    // throws (a sender-identity check with no SMTP configured, for instance)
    // must not make a migrated database report itself as an unmigrated one.
    // `/api/healthz` answers 503 until this line runs.
    markBootComplete();
    logger.info("Boot chain complete: migrations applied");
    // Item master + UNSPSC tables: every statement is IF NOT EXISTS, so this is
    // a no-op on a database that already has them.
    await initItemMasterSchema();
    // A welcome that failed for a transient reason is retried here — at most
    // three attempts per supplier, never for one the provider already answered.
    await retryUnconfirmedWelcomes().catch((err) => {
      logger.warn({ err }, "Supplier welcome retry pass failed");
    });
    // Fail loudly HERE rather than in a supplier's spam folder: a sender that
    // does not match the authenticated account silently breaks DKIM alignment.
    verifySenderIdentity();
    logReadMailboxes();
    // A `running` job row whose process died (deploy/crash) would otherwise
    // promise work forever — and block a re-issued request from starting.
    const { markOrphanedJobs } = await import("./modules/ai-assistant/jobs");
    await markOrphanedJobs().catch((err) =>
      logger.warn({ err }, "AI assistant: orphan-job sweep failed (non-fatal)"),
    );
    // Sweep inactive suppliers ONCE at boot instead of on every GET /suppliers
    // (that read carried an 8.9 s UPDATE). Best-effort and idempotent.
    const { deactivateInactiveSuppliers } = await import("./modules/users/suppliers");
    await deactivateInactiveSuppliers()
      .then((n) => {
        if (n > 0) logger.info({ suppliers: n }, "suppliers: auto-deactivated unanswered");
      })
      .catch((err) => logger.warn({ err }, "suppliers: auto-deactivate sweep failed (non-fatal)"));
    // Repair the historical backlog of unclassified customer items with the
    // SAME deterministic rules as new items, and remember each decision by
    // identity. Idempotent (only NULL categories) and model-free, so it is safe
    // on every boot and never spends the LLM quota.
    const { backfillItemClassification } = await import("./modules/rfq/customer-assignment");
    await backfillItemClassification()
      .then((r) => {
        if (r.repairedItems > 0) {
          logger.info(
            { identities: r.repairedIdentities, items: r.repairedItems },
            "item classification conflicts unified",
          );
        }
        if (r.classified > 0) {
          logger.info(
            { scanned: r.scanned, classified: r.classified },
            "item classification backfill applied",
          );
        }
      })
      .catch((err) => logger.warn({ err }, "item classification backfill failed (non-fatal)"));
    // The item-code backlog: lines saved while the item-master INSERT was being
    // rejected never got a link at all. Link the ones whose catalogue item is
    // already active and coded. Creates nothing, idempotent, bounded.
    const { backfillItemCodes } = await import("./modules/rfq/item-master");
    await backfillItemCodes()
      .then((r) => {
        if (r.linked > 0) {
          logger.info(
            { scanned: r.scanned, linked: r.linked },
            "item codes backfill: lines linked to their catalogue item",
          );
        }
      })
      .catch((err) => logger.error({ err }, "item codes backfill FAILED"));
    const { runCategoryCleanupAtBoot } = await import("./modules/rfq/category-cleanup");
    await runCategoryCleanupAtBoot().catch((err) =>
      logger.warn({ err }, "category cleanup (non-fatal)"),
    );
    const { runAssignmentRepairAtBoot } = await import("./modules/rfq/assignment-repair");
    await runAssignmentRepairAtBoot().catch((err) =>
      logger.warn({ err }, "assignment repair (non-fatal)"),
    );
    logProviderCapacity();
    // Which tool-loop engine this process will use.
    //
    // There is only ONE engine now (`engine.ts` — the Mastra loop was removed
    // with its dependencies), so this reports the real engine name rather than a
    // switch that no longer exists. The old line printed "mastra" whenever the
    // vestigial enablement flag was true — and that flag had been reduced to a
    // constant `true` — so the deploy log claimed a Mastra engine while the
    // bundle contained no `@mastra` code at all. A misleading log is not harmless
    // here: it sent a verification of the reasoning-token fix to the wrong place
    // before the code path was confirmed by hand.
    logger.info(
      { engine: engineName(), env: process.env.AI_AGENT_ENGINE ?? null },
      "AI assistant: agent engine selected",
    );
    // Each template is provisioned independently: one failing (e.g. Meta
    // rejecting a call-button number) must not skip the ones after it.
    for (const [name, ensure] of [
      ["work_order", ensureWorkOrderTemplate],
      ["po_cancel", ensurePoCancelTemplate],
      ["po_cancel_item", ensurePoCancelItemTemplate],
      ["payslip", ensurePayslipTemplate],
      ["supplier_registration", ensureSupplierRegistrationTemplate],
      ["supplier_registration_mismatch", ensureSupplierRegistrationMismatchTemplate],
      ["supplier_greeting", ensureSupplierGreetingTemplate],
      ["supplier_greeting_preliminary", ensureSupplierGreetingPreliminaryTemplate],
      ["supplier_greeting_guide_image", ensureSupplierGreetingGuideImageTemplate],
      ["quotation", ensureQuotationTemplate],
      ["supplier_review", ensureSupplierReviewTemplates],
    ] as const) {
      try {
        await ensure();
      } catch (err) {
        logger.warn({ err, template: name }, "WhatsApp template provisioning failed (non-fatal)");
      }
    }
  })
  .catch((err) => {
    // The migrations are idempotent, so a failure is never "the tables already
    // exist" — it is a real problem (e.g. a SQL syntax error rolling back a
    // whole multi-statement block). Log at error level so it is visible in the
    // Render logs instead of silently leaving a column in the wrong shape.
    logger.error({ err }, "DB init FAILED — a migration did not apply");
    markBootFailed(err);
    // One sentence, at error level, that cannot be mistaken for a transient
    // warning: the server is up and will serve, but nothing after the failed
    // statement ran. `/api/healthz` answers 503 from now on.
    logger.error(BOOT_INCOMPLETE_MESSAGE);
  })
  .finally(() => {
    const server = app.listen(port, () => {
      logger.info({ port }, "Server listening");

      if (process.env.GOOGLE_MIRROR_SHEET_ID) {
        const INTERVAL_MS = 5 * 60 * 1000;
        setTimeout(async () => {
          const reachable = await verifyMirrorSheetAccess();
          if (!reachable.ok) {
            logger.error(
              { error: reachable.error, sheetId: process.env.GOOGLE_MIRROR_SHEET_ID },
              "Mirror sheet unreachable — auto-sync disabled. Check GOOGLE_MIRROR_SHEET_ID " +
                "and share the spreadsheet with the service account.",
            );
            return;
          }
          runFullSync().catch((err) => logger.error({ err }, "Initial sheet sync failed"));
          setInterval(() => {
            runFullSync().catch((err) => logger.error({ err }, "Scheduled sheet sync failed"));
          }, INTERVAL_MS);
          logger.info({ intervalMinutes: 5 }, "Sheet auto-sync scheduled");
        }, 30_000);
      }

      scheduleDailyBackup();
    });

    server.on("error", (err: NodeJS.ErrnoException) => {
      logger.error({ err }, "Failed to start server");
      process.exit(1);
    });
  });
