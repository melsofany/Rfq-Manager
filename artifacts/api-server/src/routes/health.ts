import { Router, type IRouter } from "express";
import { HealthCheckResponse } from "@workspace/api-zod";
import { verifyEmailConnection } from "../shared/email";
import { requireAuth } from "../middlewares/auth";
import { BOOT_INCOMPLETE_MESSAGE, getBootState } from "../shared/boot-state";

const router: IRouter = Router();

router.get("/healthz", (_req, res) => {
  const boot = getBootState();
  // A server that started WITHOUT its migration chain is not healthy, however
  // well it answers. This endpoint is the one place a monitor, a deploy check and
  // an operator already look, so the boot state is published here rather than
  // only in the log (see shared/boot-state.ts for the outage that made this
  // necessary: the chain was abandoned at 20:40 and the app served for 40
  // minutes with no migration and no template provisioning).
  if (!boot.complete) {
    res.status(503).json({
      status: "boot_incomplete",
      boot_complete: false,
      boot_failed: boot.failed,
      boot_error: boot.error,
      error: BOOT_INCOMPLETE_MESSAGE,
    });
    return;
  }
  const data = HealthCheckResponse.parse({ status: "ok" });
  res.json({ ...data, boot_complete: true, boot_completed_at: boot.completedAt });
});

router.get("/healthz/email", requireAuth, async (_req, res): Promise<void> => {
  const result = await verifyEmailConnection();
  res.status(result.ok ? 200 : 500).json({
    smtp_host: process.env.SMTP_HOST || "smtp.gmail.com",
    smtp_port: process.env.SMTP_PORT || "587",
    smtp_user: process.env.SMTP_USER || "(not set)",
    smtp_pass_set: !!process.env.SMTP_PASS,
    connected: result.ok,
    error: result.error ?? null,
  });
});

// No auth — diagnostic only, reveals no secrets
router.get("/healthz/whatsapp", async (_req, res): Promise<void> => {
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const waToken = process.env.WHATSAPP_TOKEN;
  const waBaId = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
  const apiVersion = "v22.0";

  if (!phoneNumberId || !waToken) {
    res.status(500).json({
      ok: false,
      error: "WHATSAPP_PHONE_NUMBER_ID or WHATSAPP_TOKEN not set",
    });
    return;
  }

  try {
    const phoneRes = await fetch(
      `https://graph.facebook.com/${apiVersion}/${phoneNumberId}?fields=display_phone_number,verified_name,quality_rating,status`,
      { headers: { Authorization: `Bearer ${waToken}` } },
    );
    const phoneJson = (await phoneRes.json()) as Record<string, unknown>;

    let templates: unknown = null;
    let templatesOk = true;
    if (waBaId) {
      const tplRes = await fetch(
        `https://graph.facebook.com/${apiVersion}/${waBaId}/message_templates?fields=name,status,language,category`,
        { headers: { Authorization: `Bearer ${waToken}` } },
      );
      const { data, error } = (await tplRes.json()) as { data?: unknown; error?: unknown };
      templatesOk = tplRes.ok && !error && Array.isArray(data);
      // Do not expose Graph pagination URLs or unfiltered provider errors.
      if (templatesOk) templates = data;
    }

    res.json({
      ok: phoneRes.ok && !phoneJson.error && templatesOk,
      phone_details: phoneRes.ok && !phoneJson.error ? phoneJson : null,
      template_pdf: process.env.WHATSAPP_TEMPLATE_PDF || "rfq_pdf_ar",
      template_text: process.env.WHATSAPP_TEMPLATE_TEXT || "rfq_send_ar",
      templates,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
