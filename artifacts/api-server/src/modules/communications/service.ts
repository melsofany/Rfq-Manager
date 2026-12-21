import { WhatsAppAPI } from "whatsapp-api-js";
import {
  Text,
  Template,
  Language,
  HeaderComponent,
  HeaderParameter,
  BodyComponent,
  BodyParameter,
  URLComponent,
  PayloadComponent,
  Interactive,
  ActionButtons,
  Button,
  Body,
  ActionList,
  ListSection,
  Row,
  Document as WADocument,
  Image as WAImage,
} from "whatsapp-api-js/messages";
import { logger } from "../../shared/logger";
import { generateRfqPdf } from "../rfq/rfq-pdf";
import { generatePoPdf } from "../po/po-pdf";
import { generatePayslipPdf } from "../hr/payslip-pdf";
import { generateQuotationPdf } from "../customer-rfq/quotation-pdf";
import {
  GREETING_TIER_LABEL,
  type GreetingTier,
  SUPPLIER_GREETING_BODY_PRELIMINARY,
  SUPPLIER_GREETING_BODY_REGISTERED,
} from "../../shared/supplier-greeting";
import { loadSupplierGuide, loadSupplierGuideCover } from "../../shared/supplier-guide";

// ─── Official WhatsApp Business (Meta) Cloud API client ──────────────────────
// This module is built on top of the open-source "whatsapp-api-js" library
// (https://github.com/Secreto31126/whatsapp-api-js), a TypeScript wrapper
// around Meta's official WhatsApp Cloud API. It replaces the previous
// hand-rolled `fetch()` calls to graph.facebook.com with typed message
// builders and a single authenticated client.

export const PHONE_NUMBER_ID =
  process.env.WHATSAPP_PHONE_NUMBER_ID || process.env.WHATSAPP_PHONE_NUMBER || "";
const TOKEN = process.env.WHATSAPP_TOKEN || "";
/**
 * The company's dialable number in international form (e.g. +2010…), taken from
 * the WhatsApp sender. Meta accepts a template's call button only for a number
 * in this form — the display number printed on documents («432-972-587») is
 * rejected with `(#192) … is not a valid phone number`.
 */
const COMPANY_WHATSAPP_NUMBER = process.env.WHATSAPP_PHONE_NUMBER || "";
// Optional but recommended: enables verification of Meta's X-Hub-Signature-256
// header on incoming webhooks. Without it the client runs in "insecure" mode
// (still functional, just skips signature verification).
const APP_SECRET = process.env.WHATSAPP_APP_SECRET;
export const WEBHOOK_VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN;

const TEMPLATE_TEXT = process.env.WHATSAPP_TEMPLATE_TEXT || "rfq_send_ar";
const TEMPLATE_UTILITY = process.env.WHATSAPP_TEMPLATE_UTILITY || "rfq_utility_ar";
const TEMPLATE_PDF = process.env.WHATSAPP_TEMPLATE_PDF || "rfq_pdf_ar";
const TEMPLATE_PO_PDF = process.env.WHATSAPP_TEMPLATE_PO_PDF || "po_pdf_ar";
/** Employee payslip — a document header plus name/period/net. See ensurePayslipTemplate(). */
const TEMPLATE_PAYSLIP = process.env.WHATSAPP_TEMPLATE_PAYSLIP || "payslip_pdf_ar";
export const TEMPLATE_WORK_ORDER =
  process.env.WHATSAPP_TEMPLATE_WORK_ORDER || "representative_work_order_ar_v2";
const TEMPLATE_PO_CANCEL = process.env.WHATSAPP_TEMPLATE_PO_CANCEL || "po_cancel_ar";
const TEMPLATE_PO_CANCEL_ITEM = process.env.WHATSAPP_TEMPLATE_PO_CANCEL_ITEM || "po_cancel_item_ar";
/** عرض سعر — DOCUMENT header + 4 body params + a call button. See ensureQuotationTemplate(). */
const TEMPLATE_QUOTATION = process.env.WHATSAPP_TEMPLATE_QUOTATION || "quotation_offer_ar";
/** استكمال بيانات المورد — the one-time self-registration link. */
const TEMPLATE_SUPPLIER_REGISTRATION =
  process.env.WHATSAPP_TEMPLATE_SUPPLIER_REGISTRATION || "supplier_registration_ar";
const TEMPLATE_SUPPLIER_REGISTRATION_MISMATCH =
  process.env.WHATSAPP_TEMPLATE_SUPPLIER_REGISTRATION_MISMATCH ||
  "supplier_registration_mismatch_ar";
/**
 * الترحيب بالمورد — the welcome that accompanies the pricing guide. TWO approved
 * templates, because Meta does not allow an approved body to be edited and the
 * registered/preliminary distinction changes the wording. See
 * `supplier-greeting.ts` for the decision and the exact text.
 */
const TEMPLATE_SUPPLIER_GREETING =
  process.env.WHATSAPP_TEMPLATE_SUPPLIER_GREETING || "supplier_greeting_ar";
const TEMPLATE_SUPPLIER_GREETING_PRELIMINARY =
  process.env.WHATSAPP_TEMPLATE_SUPPLIER_GREETING_PRELIMINARY || "supplier_greeting_preliminary_ar";
const TEMPLATE_LANG = process.env.WHATSAPP_TEMPLATE_LANG || "ar";
/**
 * The cover image that follows the greeting, so the supplier sees a picture in
 * the thread rather than a bare PDF icon. WhatsApp does not preview a PDF: a
 * document message is a file bubble you have to tap. This template carries the
 * cover as its IMAGE header, which IS rendered inline.
 *
 * It has to be its own template because the customer-service window is closed
 * until the supplier replies, and outside that window only pre-approved
 * templates may be sent.
 */
const TEMPLATE_SUPPLIER_GREETING_GUIDE_IMAGE =
  process.env.WHATSAPP_TEMPLATE_SUPPLIER_GREETING_GUIDE_IMAGE || "supplier_greeting_guide_image_ar";

/** Body of the cover template. No variables — one fixed line. */
export const SUPPLIER_GREETING_GUIDE_IMAGE_BODY =
  "دي أول صفحة من دليل التسعير — الملف كامل في الرسالة اللي فوق.";

/** The cover template's name, read from config so it can be swapped. */
export function supplierGuideImageTemplateName(): string {
  return TEMPLATE_SUPPLIER_GREETING_GUIDE_IMAGE;
}

/**
 * The approved welcome template the create flow sends. Read from config so a
 * new approved template is a configuration change, not a code change.
 */
export function supplierGreetingTemplateName(): string {
  return TEMPLATE_SUPPLIER_GREETING;
}

/**
 * Body of `supplier_registration_ar`. Exported so the operator's required
 * wording is directly testable — it must open with «يسرنا بأن نبلغكم…» and close
 * with «حتى يتسنى لنا سداد مستحقاتكم المالية», and it must carry the URL button
 * that opens the one-time link.
 *
 * {{1}} document clause · {{2}} supplier name · {{3}} required fields · {{4}} expiry
 */
export const SUPPLIER_REGISTRATION_BODY =
  "يسرنا بأن نبلغكم بأنه تم إصدار {{1}} لصالحكم.\n\nالمورد: {{2}}\nالبيانات المطلوبة:\n{{3}}\n\nيرجى إدخال بياناتكم مرتين متطابقتين عبر زر «إدخال البيانات» أدناه.\n\nتنبيه: مسؤولية صحة البيانات المدخلة تقع على عاتق المورد.\nالرابط صالح حتى: {{4}}\n\nنشكر لكم حسن تعاونكم، حتى يتسنى لنا سداد مستحقاتكم المالية في الموعد.";

/**
 * Body of `supplier_registration_mismatch_ar` — sent when the supplier's second
 * entry did not match the first and NOTHING was recorded.
 * {{1}} supplier name · {{2}} mismatched fields
 */
export const SUPPLIER_REGISTRATION_MISMATCH_BODY =
  "نأسف لإبلاغكم بأن البيانات التي أدخلتموها في المرة الثانية غير مطابقة لما أدخلتموه في المرة الأولى، ولذلك لم يتم تسجيلها.\n\nالمورد: {{1}}\nالحقول غير المطابقة: {{2}}\n\nيرجى إعادة الدخول على الرابط وإدخال البيانات بعناية مرتين متطابقتين، حتى يتسنى لنا سداد مستحقاتكم المالية.";

/**
 * Body of `quotation_offer_ar` — the covering message sent with the quotation
 * PDF. The operator approved this wording, so it is a REQUIREMENT: Meta does not
 * allow an approved template's body to be edited, so a wording change here means
 * publishing a NEW template name.
 *
 * {{1}} customer / contact name · {{2}} quotation number ·
 * {{3}} validity date · {{4}} company contact number
 *
 * Meta refuses a body whose LAST characters are a variable (`error_subcode
 * 2388299` — «يجب ألا تكون المتغيرات في بداية القالب أو نهايته»), so the contact
 * line is not last: the body closes with the closing sentence.
 */
export const QUOTATION_OFFER_BODY =
  "السيد/{{1}} المحترم،\n\nيسر شركة قرطبة للتوريدات أن تقدم لسيادتكم عرض سعر رقم {{2}}، صالح حتى {{3}}.\n\nلأي استفسار يُرجى التواصل معنا على {{4}}.\n\nتجدون بالمستند المرفق تفاصيل البنود والأسعار، ونأمل أن تنال رضاكم.";

/**
 * Footer of `quotation_offer_ar` — the company's own address, so it is not a
 * parameter. Meta caps a template footer at **60 characters**; the full postal
 * address is 73 and was rejected live (`error_subcode 2388040`), so the footer
 * carries the short form.
 */
export const QUOTATION_OFFER_FOOTER = "قرطبة للتوريدات — مرسي مطروح — 432-972-587";

const BUSINESS_ACCOUNT_ID = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || "";
/** Meta app id — required only to auto-create templates that carry a document header. */
const APP_ID = process.env.WHATSAPP_APP_ID || "";
export const isWhatsAppConfigured = Boolean(PHONE_NUMBER_ID && TOKEN);

export async function ensureWorkOrderTemplate(): Promise<void> {
  if (!TOKEN || !BUSINESS_ACCOUNT_ID) {
    logger.warn("WhatsApp template provisioning skipped: missing token or business account id");
    return;
  }
  const base = `https://graph.facebook.com/v22.0/${BUSINESS_ACCOUNT_ID}/message_templates`;
  const existing = await fetch(`${base}?name=${encodeURIComponent(TEMPLATE_WORK_ORDER)}`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  if (!existing.ok)
    throw new Error(`Template lookup failed: ${existing.status} ${await existing.text()}`);
  const found = (await existing.json()) as { data?: Array<{ name?: string; status?: string }> };
  if (found.data?.some((t) => t.name === TEMPLATE_WORK_ORDER)) {
    logger.info({ template: TEMPLATE_WORK_ORDER }, "WhatsApp work-order template already exists");
    return;
  }
  const response = await fetch(base, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      name: TEMPLATE_WORK_ORDER,
      language: TEMPLATE_LANG,
      category: "UTILITY",
      components: [
        {
          type: "BODY",
          text: "أمر شغل جديد من قرطبة للتوريدات.\nالمندوب: {{1}}\nرقم أمر الشراء: {{2}}\nالمورد: {{3}}\nهاتف المورد: {{4}}\nعنوان المورد: {{5}}\nالأصناف: {{6}}\nموعد الاستلام: {{7}}\nيرجى اختيار أحد الأزرار أدناه لتأكيد الاستلام أو الرفض.",
          example: {
            body_text: [
              [
                "أحمد محمد علي",
                "PO-2026-000001",
                "شركة النور",
                "+201000000000",
                "القاهرة، مصر",
                "1. صنف x2",
                "2026-08-15",
              ],
            ],
          },
        },
        {
          type: "BUTTONS",
          buttons: [
            { type: "QUICK_REPLY", text: "تم الاستلام" },
            { type: "QUICK_REPLY", text: "مرفوض" },
          ],
        },
      ],
    }),
  });
  if (!response.ok)
    throw new Error(`Template creation failed: ${response.status} ${await response.text()}`);
  logger.info(
    { template: TEMPLATE_WORK_ORDER },
    "WhatsApp work-order template submitted to Meta for approval",
  );
}

/**
 * Ensures the approved Meta template `po_cancel_ar` exists so we can notify a
 * supplier when a dispatched purchase order is cancelled. The template carries
 * 3 body parameters (supplier name, PO number, optional reason). Idempotent.
 */
export async function ensurePoCancelTemplate(): Promise<void> {
  if (!TOKEN || !BUSINESS_ACCOUNT_ID) {
    logger.warn(
      "WhatsApp po_cancel template provisioning skipped: missing token or business account id",
    );
    return;
  }
  const base = `https://graph.facebook.com/v22.0/${BUSINESS_ACCOUNT_ID}/message_templates`;
  const existing = await fetch(`${base}?name=${encodeURIComponent(TEMPLATE_PO_CANCEL)}`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  if (!existing.ok)
    throw new Error(`Template lookup failed: ${existing.status} ${await existing.text()}`);
  const found = (await existing.json()) as { data?: Array<{ name?: string; status?: string }> };
  if (found.data?.some((t) => t.name === TEMPLATE_PO_CANCEL)) {
    logger.info({ template: TEMPLATE_PO_CANCEL }, "WhatsApp po_cancel template already exists");
    return;
  }
  const response = await fetch(base, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      name: TEMPLATE_PO_CANCEL,
      language: TEMPLATE_LANG,
      category: "UTILITY",
      components: [
        {
          type: "BODY",
          text: "تم إلغاء أمر التوريد التالي من قرطبة للتوريدات.\nالمورد: {{1}}\nرقم أمر الشراء: {{2}}\nسبب الإلغاء: {{3}}\nيرجى عدم تنفيذ أو شحن أي بند متعلق بهذا الأمر.",
          example: { body_text: [["شركة النور", "PO-2026-000001", "إلغاء بناءً على طلب العميل"]] },
        },
      ],
    }),
  });
  if (!response.ok)
    throw new Error(`Template creation failed: ${response.status} ${await response.text()}`);
  logger.info(
    { template: TEMPLATE_PO_CANCEL },
    "WhatsApp po_cancel template submitted to Meta for approval",
  );
}

/**
 * Ensures the Meta template `po_cancel_item_ar` exists — used when only SOME
 * items of a supplier's PO lines are cancelled (per-item cancel), so the
 * supplier sees the cancelled items' full details. Body params:
 * {{1}} supplier/contact name, {{2}} PO number, {{3}} line number,
 * {{4}} part number, {{5}} description, {{6}} qty+UOM, {{7}} reason.
 * Idempotent.
 */
export async function ensurePoCancelItemTemplate(): Promise<void> {
  if (!TOKEN || !BUSINESS_ACCOUNT_ID) {
    logger.warn(
      "WhatsApp po_cancel_item template provisioning skipped: missing token or business account id",
    );
    return;
  }
  const base = `https://graph.facebook.com/v22.0/${BUSINESS_ACCOUNT_ID}/message_templates`;
  const existing = await fetch(`${base}?name=${encodeURIComponent(TEMPLATE_PO_CANCEL_ITEM)}`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  if (!existing.ok)
    throw new Error(`Template lookup failed: ${existing.status} ${await existing.text()}`);
  const found = (await existing.json()) as { data?: Array<{ name?: string; status?: string }> };
  if (found.data?.some((t) => t.name === TEMPLATE_PO_CANCEL_ITEM)) {
    logger.info(
      { template: TEMPLATE_PO_CANCEL_ITEM },
      "WhatsApp po_cancel_item template already exists",
    );
    return;
  }
  const response = await fetch(base, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      name: TEMPLATE_PO_CANCEL_ITEM,
      language: TEMPLATE_LANG,
      category: "UTILITY",
      components: [
        {
          type: "BODY",
          text: "تنبيه من قرطبة للتوريدات: تم إلغاء بند من أمر توريد.\nالمورد: {{1}}\nرقم أمر الشراء: {{2}}\nرقم البند: {{3}}\nرقم القطعة: {{4}}\nالوصف: {{5}}\nالكمية: {{6}}\nسبب الإلغاء: {{7}}\nيرجى عدم تنفيذ أو شحن هذا البند، والاستمرار في باقي بنود الأمر.",
          example: {
            body_text: [
              [
                "شركة النور",
                "PO-2026-000001",
                "3",
                "PN-A100",
                "قابض هيدروليك 2 بوصة",
                "5 قطعة",
                "إلغاء بناءً على طلب العميل",
              ],
            ],
          },
        },
      ],
    }),
  });
  if (!response.ok)
    throw new Error(`Template creation failed: ${response.status} ${await response.text()}`);
  logger.info(
    { template: TEMPLATE_PO_CANCEL_ITEM },
    "WhatsApp po_cancel_item template submitted to Meta for approval",
  );
}

/**
 * Ensures the Meta template `supplier_registration_ar` exists — the message that
 * tells a supplier a purchase order has been issued for him and carries the
 * one-time self-registration link he must complete so we can pay him.
 *
 * A UTILITY template with a URL button whose single path segment is the token
 * (same shape as the RFQ link templates), so the supplier taps it directly.
 *
 * Body parameters: {{1}} the document clause («أمر شراء رقم P26E…» or, for a
 * manual request, «طلب استكمال بيانات موردكم»), {{2}} supplier name,
 * {{3}} the list of required fields, {{4}} the expiry date. Idempotent.
 *
 * NOTE: Meta does NOT allow an approved template's body to be edited, so a text
 * change requires a NEW template name (plus an env override) — the lookup below
 * would otherwise keep the old one forever.
 */
export async function ensureSupplierRegistrationTemplate(): Promise<void> {
  if (!TOKEN || !BUSINESS_ACCOUNT_ID) {
    logger.warn(
      "WhatsApp supplier_registration template provisioning skipped: missing token or business account id",
    );
    return;
  }
  const base = `https://graph.facebook.com/v22.0/${BUSINESS_ACCOUNT_ID}/message_templates`;
  const existing = await fetch(
    `${base}?name=${encodeURIComponent(TEMPLATE_SUPPLIER_REGISTRATION)}`,
    {
      headers: { Authorization: `Bearer ${TOKEN}` },
    },
  );
  if (!existing.ok)
    throw new Error(`Template lookup failed: ${existing.status} ${await existing.text()}`);
  const found = (await existing.json()) as { data?: Array<{ name?: string; status?: string }> };
  if (found.data?.some((t) => t.name === TEMPLATE_SUPPLIER_REGISTRATION)) {
    logger.info(
      { template: TEMPLATE_SUPPLIER_REGISTRATION },
      "WhatsApp supplier_registration template already exists",
    );
    return;
  }
  const response = await fetch(base, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      name: TEMPLATE_SUPPLIER_REGISTRATION,
      language: TEMPLATE_LANG,
      category: "UTILITY",
      components: [
        {
          type: "BODY",
          text: SUPPLIER_REGISTRATION_BODY,
          example: {
            body_text: [
              [
                "أمر شراء رقم PO-2026-000042",
                "شركة النور للتوريدات",
                "اسم البنك، رقم الحساب البنكي، رقم IBAN، السويف كود",
                "2026-11-03",
              ],
            ],
          },
        },
        {
          type: "BUTTONS",
          buttons: [
            {
              type: "URL",
              text: "إدخال البيانات",
              url: "https://cortoba-rfq.onrender.com/s/{{1}}",
              example: ["https://cortoba-rfq.onrender.com/s/AbCdEf123456"],
            },
          ],
        },
      ],
    }),
  });
  if (!response.ok)
    throw new Error(`Template creation failed: ${response.status} ${await response.text()}`);
  logger.info(
    { template: TEMPLATE_SUPPLIER_REGISTRATION },
    "WhatsApp supplier_registration template submitted to Meta for approval",
  );
}

/**
 * Ensures the Meta template `supplier_registration_mismatch_ar` exists — the
 * notice sent when the second (confirmation) entry does not match the first, so
 * nothing is recorded. Body: {{1}} supplier/contact name, {{2}} the mismatched
 * fields. Idempotent.
 */
export async function ensureSupplierRegistrationMismatchTemplate(): Promise<void> {
  if (!TOKEN || !BUSINESS_ACCOUNT_ID) {
    logger.warn(
      "WhatsApp supplier_registration_mismatch template provisioning skipped: missing token or business account id",
    );
    return;
  }
  const base = `https://graph.facebook.com/v22.0/${BUSINESS_ACCOUNT_ID}/message_templates`;
  const existing = await fetch(
    `${base}?name=${encodeURIComponent(TEMPLATE_SUPPLIER_REGISTRATION_MISMATCH)}`,
    { headers: { Authorization: `Bearer ${TOKEN}` } },
  );
  if (!existing.ok)
    throw new Error(`Template lookup failed: ${existing.status} ${await existing.text()}`);
  const found = (await existing.json()) as { data?: Array<{ name?: string; status?: string }> };
  if (found.data?.some((t) => t.name === TEMPLATE_SUPPLIER_REGISTRATION_MISMATCH)) {
    logger.info(
      { template: TEMPLATE_SUPPLIER_REGISTRATION_MISMATCH },
      "WhatsApp supplier_registration_mismatch template already exists",
    );
    return;
  }
  const response = await fetch(base, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      name: TEMPLATE_SUPPLIER_REGISTRATION_MISMATCH,
      language: TEMPLATE_LANG,
      category: "UTILITY",
      components: [
        {
          type: "BODY",
          text: SUPPLIER_REGISTRATION_MISMATCH_BODY,
          example: {
            body_text: [["شركة النور للتوريدات", "رقم الحساب البنكي، رقم IBAN"]],
          },
        },
      ],
    }),
  });
  if (!response.ok)
    throw new Error(`Template creation failed: ${response.status} ${await response.text()}`);
  logger.info(
    { template: TEMPLATE_SUPPLIER_REGISTRATION_MISMATCH },
    "WhatsApp supplier_registration_mismatch template submitted to Meta for approval",
  );
}

/**
 * The two greeting templates share everything but the body, so they share one
 * provisioner. `name` + `body` are the only differences — duplicating the
 * function would let the two drift in the DOCUMENT header or the button, which
 * is the half that makes the guide arrive at all.
 *
 * Both carry the pricing guide as a DOCUMENT header so the supplier receives the
 * guide as a file he can keep, and a UTILITY category so the message is
 * deliverable outside the 24-hour window (a plain document send is accepted by
 * the API but never delivered).
 */
async function provisionGreetingTemplate(name: string, body: string): Promise<void> {
  if (!TOKEN || !BUSINESS_ACCOUNT_ID) {
    logger.warn(
      "WhatsApp supplier_greeting template provisioning skipped: missing token or business account id",
    );
    return;
  }
  const base = `https://graph.facebook.com/v22.0/${BUSINESS_ACCOUNT_ID}/message_templates`;
  const existing = await fetch(`${base}?name=${encodeURIComponent(name)}`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  if (!existing.ok)
    throw new Error(`Template lookup failed: ${existing.status} ${await existing.text()}`);
  const found = (await existing.json()) as { data?: Array<{ name?: string; status?: string }> };
  if (found.data?.some((t) => t.name === name)) {
    logger.info({ template: name }, "WhatsApp supplier_greeting template already exists");
    return;
  }
  // A DOCUMENT header needs a REAL sample to upload; without the app id (or the
  // bundled guide) Meta cannot accept the template, so say exactly what to do
  // rather than failing the boot.
  const guide = loadSupplierGuide();
  if (!APP_ID || !guide) {
    logger.warn(
      { template: name, hasAppId: Boolean(APP_ID), hasGuide: Boolean(guide) },
      "WhatsApp supplier_greeting template NOT created: a DOCUMENT header needs both WHATSAPP_APP_ID and the bundled supplier-pricing-guide.pdf. Create it once in Business Manager with a DOCUMENT header (the guide) and the body from shared/supplier-greeting.ts.",
    );
    return;
  }
  const handle = await uploadTemplateHeaderSample(guide, "supplier-pricing-guide.pdf");
  const response = await fetch(base, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      name,
      language: TEMPLATE_LANG,
      category: "UTILITY",
      components: [
        { type: "HEADER", format: "DOCUMENT", example: { header_handle: [handle] } },
        {
          type: "BODY",
          text: body,
          example: { body_text: [["شركة النور للتوريدات", "مورد مسجَّل"]] },
        },
      ],
    }),
  });
  if (!response.ok)
    throw new Error(`Template creation failed: ${response.status} ${await response.text()}`);
  logger.info({ template: name }, "WhatsApp supplier_greeting template submitted to Meta");
}

/** الترحيب بمورد مسجَّل — carries the pricing guide as its document header. */
export async function ensureSupplierGreetingTemplate(): Promise<void> {
  await provisionGreetingTemplate(TEMPLATE_SUPPLIER_GREETING, SUPPLIER_GREETING_BODY_REGISTERED);
}

/**
 * The cover template: an IMAGE header (the guide's cover) and one fixed line.
 *
 * Submitted once, like the other templates — Meta reviews it. Until it is
 * approved, a send fails with a template error the caller swallows: the greeting
 * must still go out, and the operator must never see an error for a message he
 * did not ask for.
 */
export async function ensureSupplierGreetingGuideImageTemplate(): Promise<void> {
  const name = TEMPLATE_SUPPLIER_GREETING_GUIDE_IMAGE;
  if (!TOKEN || !BUSINESS_ACCOUNT_ID) {
    logger.warn(
      { template: name },
      "WhatsApp guide-cover template skipped: missing token or WABA id",
    );
    return;
  }
  const base = `https://graph.facebook.com/v22.0/${BUSINESS_ACCOUNT_ID}/message_templates`;
  const existing = await fetch(`${base}?name=${encodeURIComponent(name)}`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  if (!existing.ok)
    throw new Error(`Template lookup failed: ${existing.status} ${await existing.text()}`);
  const found = (await existing.json()) as { data?: Array<{ name?: string; status?: string }> };
  if (found.data?.some((t) => t.name === name)) {
    logger.info({ template: name }, "WhatsApp guide-cover template already exists");
    return;
  }
  const cover = loadSupplierGuideCover();
  if (!APP_ID || !cover) {
    logger.warn(
      { template: name, hasAppId: Boolean(APP_ID), hasCover: Boolean(cover) },
      "WhatsApp guide-cover template NOT created: an IMAGE header needs WHATSAPP_APP_ID and the bundled supplier-guide-cover.jpg",
    );
    return;
  }
  const handle = await uploadTemplateHeaderSample(cover, "supplier-guide-cover.jpg");
  const response = await fetch(base, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      name,
      language: TEMPLATE_LANG,
      category: "UTILITY",
      components: [
        { type: "HEADER", format: "IMAGE", example: { header_handle: [handle] } },
        { type: "BODY", text: SUPPLIER_GREETING_GUIDE_IMAGE_BODY },
      ],
    }),
  });
  if (!response.ok)
    throw new Error(`Template creation failed: ${response.status} ${await response.text()}`);
  logger.info({ template: name }, "WhatsApp guide-cover template submitted to Meta");
}

/**
 * The cover, right after the greeting. Returns the message id, or null when the
 * template is not approved yet — a null here is not a failure, it is the normal
 * state until Meta reviews it.
 */
export async function sendSupplierGuideImageWhatsApp(opts: {
  phone: string;
}): Promise<string | null> {
  requireConfigured();
  const to = normalizePhone(opts.phone);
  const cover = loadSupplierGuideCover();
  if (!cover) {
    logger.warn({ to }, "Guide cover: the bundled image is missing, so no cover is sent");
    return null;
  }
  try {
    const mediaId = await uploadWhatsAppMedia(cover, "supplier-guide-cover.jpg", "image/jpeg");
    const template = new Template(
      TEMPLATE_SUPPLIER_GREETING_GUIDE_IMAGE,
      new Language(TEMPLATE_LANG),
      new HeaderComponent(new HeaderParameter(new WAImage(mediaId, true))),
    );
    const waId = await sendTemplate(to, template, "[دليل التسعير — صورة]");
    logger.info({ to, waId }, "Guide cover sent after the welcome");
    return waId || null;
  } catch (err) {
    // Not approved yet (132001/132000), or any other provider answer: the
    // supplier already has the guide as a document, so this is skipped quietly.
    logger.info({ to, err }, "Guide cover skipped — the image template is not usable yet");
    return null;
  }
}

/** الترحيب بمورد مبدئي — same shape, different wording. */
export async function ensureSupplierGreetingPreliminaryTemplate(): Promise<void> {
  await provisionGreetingTemplate(
    TEMPLATE_SUPPLIER_GREETING_PRELIMINARY,
    SUPPLIER_GREETING_BODY_PRELIMINARY,
  );
}

/**
 * Upload a sample document to Meta and return its header handle, which the
 * template-create call needs for a DOCUMENT header. Two steps, as Meta's own
 * SDK does: open a resumable upload session against the app, then push the
 * bytes to the returned session id.
 *
 * `fileName` is a parameter because the greeting template carries the pricing
 * guide while the payslip template carries a sample payslip — a hardcoded name
 * would make Meta report the guide under a payslip's name.
 */
async function uploadTemplateHeaderSample(
  pdf: Buffer,
  fileName = "payslip-sample.pdf",
): Promise<string> {
  const start = await fetch(
    `https://graph.facebook.com/v22.0/${APP_ID}/uploads` +
      `?file_name=${encodeURIComponent(fileName)}` +
      `&file_length=${pdf.length}&file_type=application/pdf`,
    { method: "POST", headers: { Authorization: `OAuth ${TOKEN}` } },
  );
  if (!start.ok)
    throw new Error(`Template sample upload start failed: ${start.status} ${await start.text()}`);
  const { id: sessionId } = (await start.json()) as { id?: string };
  if (!sessionId) throw new Error("Template sample upload start returned no session id");
  const push = await fetch(`https://graph.facebook.com/v22.0/${sessionId}`, {
    method: "POST",
    headers: { Authorization: `OAuth ${TOKEN}`, file_offset: "0" },
    body: new Uint8Array(pdf),
  });
  if (!push.ok)
    throw new Error(`Template sample upload failed: ${push.status} ${await push.text()}`);
  const { h } = (await push.json()) as { h?: string };
  if (!h) throw new Error("Template sample upload returned no header handle");
  return h;
}

/**
 * Ensures the Meta template `payslip_pdf_ar` exists so an approved payroll run
 * can send each employee their own payslip as a PDF document. A document header
 * is what makes the payslip arrive as a file the employee can keep, and a
 * UTILITY template is what lets it be delivered outside the 24-hour window
 * (a plain document send is accepted by the API but never delivered).
 *
 * Body parameters: {{1}} employee name, {{2}} period (MM/YYYY), {{3}} net pay.
 * The header must be a DOCUMENT header for the send to work — a text header
 * would make `sendPayslipWhatsApp` fail with a parameter-mismatch error.
 *
 * Idempotent: returns early when the template already exists. Creating a
 * document-header template needs a real header sample, so this requires
 * WHATSAPP_APP_ID; without it the template must be created once by hand in
 * Business Manager (the exact definition is logged).
 */
export async function ensurePayslipTemplate(): Promise<void> {
  if (!TOKEN || !BUSINESS_ACCOUNT_ID) {
    logger.warn(
      "WhatsApp payslip template provisioning skipped: missing token or business account id",
    );
    return;
  }
  const base = `https://graph.facebook.com/v22.0/${BUSINESS_ACCOUNT_ID}/message_templates`;
  const existing = await fetch(`${base}?name=${encodeURIComponent(TEMPLATE_PAYSLIP)}`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  if (!existing.ok)
    throw new Error(`Template lookup failed: ${existing.status} ${await existing.text()}`);
  const found = (await existing.json()) as { data?: Array<{ name?: string; status?: string }> };
  if (found.data?.some((t) => t.name === TEMPLATE_PAYSLIP)) {
    logger.info({ template: TEMPLATE_PAYSLIP }, "WhatsApp payslip template already exists");
    return;
  }
  if (!APP_ID) {
    logger.warn(
      { template: TEMPLATE_PAYSLIP },
      "WhatsApp payslip template NOT created: WHATSAPP_APP_ID is not set, so no document header sample can be uploaded. Create it once in Business Manager with a DOCUMENT header and body: كشف مرتب {{1}} عن شهر {{2}}. صافي المستحق: {{3}} جنيه.",
    );
    return;
  }
  const handle = await uploadTemplateHeaderSample(
    await generatePayslipPdf({
      period: new Date().toISOString().slice(0, 7),
      employeeNo: "EMP-0000",
      fullName: "اسم الموظف",
      basic: 0,
      allowances: 0,
      bonuses: 0,
      incentives: 0,
      deductions: 0,
      absenceDays: 0,
      absenceAmount: 0,
      finesApplied: 0,
      finesDeferred: 0,
      socialEmployee: 0,
      healthEmployee: 0,
      incomeTax: 0,
      gross: 0,
      net: 0,
    }),
  );
  const response = await fetch(base, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      name: TEMPLATE_PAYSLIP,
      language: TEMPLATE_LANG,
      category: "UTILITY",
      components: [
        { type: "HEADER", format: "DOCUMENT", example: { header_handle: [handle] } },
        {
          type: "BODY",
          text: "كشف مرتب {{1}} عن شهر {{2}}.\nصافي المستحق: {{3}} جنيه.\nالمستند مرفق بهذا الرقم ولا يطلع عليه إلا صاحب المرتب. للاستفسار يُرجى مراجعة إدارة الموارد البشرية.",
          example: { body_text: [["محمد أحمد", "07/2026", "7,450.00"]] },
        },
      ],
    }),
  });
  if (!response.ok)
    throw new Error(`Template creation failed: ${response.status} ${await response.text()}`);
  logger.info(
    { template: TEMPLATE_PAYSLIP },
    "WhatsApp payslip template submitted to Meta for approval",
  );
}

export const Whatsapp = APP_SECRET
  ? new WhatsAppAPI({
      token: TOKEN || "unconfigured",
      appSecret: APP_SECRET,
      webhookVerifyToken: WEBHOOK_VERIFY_TOKEN,
      secure: true,
    })
  : new WhatsAppAPI({
      token: TOKEN || "unconfigured",
      webhookVerifyToken: WEBHOOK_VERIFY_TOKEN,
      secure: false,
    });

class WhatsAppApiError extends Error {
  waCode?: number;
  constructor(message: string, waCode?: number) {
    super(message);
    this.name = "WhatsAppApiError";
    this.waCode = waCode;
  }
}

function requireConfigured(): void {
  if (!isWhatsAppConfigured) {
    throw new Error(
      "WhatsApp credentials not configured (WHATSAPP_PHONE_NUMBER_ID / WHATSAPP_TOKEN)",
    );
  }
}

function normalizePhone(phone: string): string {
  // Strip invisible Unicode directional/formatting marks that paste in from WhatsApp/browsers
  // eslint-disable-next-line no-control-regex
  let cleaned = phone.replace(
    /[\u2066\u2067\u2068\u2069\u200e\u200f\u202a\u202b\u202c\u202d\u202e]/g,
    "",
  );
  cleaned = cleaned.replace(/[\s\-()]/g, "").replace(/\+/g, "");
  if (cleaned.startsWith("00")) cleaned = cleaned.slice(2);
  if (cleaned.length === 11 && cleaned.startsWith("0")) cleaned = "2" + cleaned;
  if (cleaned.length === 10 && cleaned.startsWith("1")) cleaned = "20" + cleaned;
  return cleaned;
}

function extractPricingToken(pricingUrl: string): string {
  const parts = pricingUrl.split("/");
  return parts[parts.length - 1] || pricingUrl;
}

/** Trim a NUMERIC qty string so "3.0000" → "3", "3.50" → "3.5". */
export function formatQty(qty: string | null | undefined): string | null {
  if (qty == null) return null;
  const s = String(qty).trim();
  if (s === "") return null;
  if (!s.includes(".")) return s;
  const trimmed = s.replace(/0+$/, "").replace(/\.$/, "");
  return trimmed === "" ? "0" : trimmed;
}

// Uploads a media buffer to Meta's Cloud API and returns the resulting media ID.
// The library doesn't expose a typed multipart-form helper for uploadMedia, so
// we use its authenticated `$$apiFetch$$` escape hatch — still the official,
// token-authenticated client, just for an operation the wrapper leaves generic.
/**
 * Media types WhatsApp's upload endpoint accepts. Anything else is rejected with
 * `(#100) Param file must be a file with one of the following types`, and the
 * send then fails — so the file never reaches the operator. Notably absent:
 * `text/csv`, which is exactly what a CSV export looks like.
 */
const WHATSAPP_UPLOAD_MIMES = new Set([
  "audio/aac",
  "audio/mp4",
  "audio/mpeg",
  "audio/amr",
  "audio/ogg",
  "audio/opus",
  "application/vnd.ms-powerpoint",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/pdf",
  "text/plain",
  "application/vnd.ms-excel",
  "image/jpeg",
  "image/png",
  "image/webp",
  "video/mp4",
  "video/3gpp",
]);

/**
 * Coerce a media type into one WhatsApp accepts.
 *
 * A rejected upload is an invisible failure: the operator asked for a file and
 * simply never receives it. Mapping the near-misses (CSV → text/plain, unknown
 * → text/plain) keeps the file deliverable, and the `.csv`/`.xlsx` filename is
 * what tells the recipient's device how to open it.
 *
 * The final fallback is deliberately `text/plain` and NOT
 * `application/octet-stream`: octet-stream is itself absent from WhatsApp's
 * accepted list, so using it would leave the file just as undeliverable.
 */
export function whatsappSafeMime(mimeType: string): string {
  const mime = (mimeType || "").trim().toLowerCase();
  if (WHATSAPP_UPLOAD_MIMES.has(mime)) return mime;
  return "text/plain";
}

export async function uploadWhatsAppMedia(
  buffer: Buffer,
  filename: string,
  mimeType: string,
): Promise<string> {
  requireConfigured();
  const safeMime = whatsappSafeMime(mimeType);
  if (safeMime !== mimeType) {
    logger.warn(
      { filename, requested: mimeType, sent: safeMime },
      "WhatsApp media: unsupported type remapped so the file is still delivered",
    );
  }
  const blob = new Blob([new Uint8Array(buffer)], { type: safeMime });
  const form = new FormData();
  form.append("messaging_product", "whatsapp");
  form.append("type", safeMime);
  form.append("file", blob, filename);

  const res = await Whatsapp.$$apiFetch$$(
    `https://graph.facebook.com/v22.0/${PHONE_NUMBER_ID}/media`,
    { method: "POST", body: form },
  );
  const json = (await res.json()) as { id?: string; error?: object };
  if (!res.ok || !json.id) {
    throw new Error(`WhatsApp media upload error ${res.status}: ${JSON.stringify(json)}`);
  }
  logger.info({ mediaId: json.id, filename }, "WhatsApp media uploaded");
  return json.id;
}

export interface SendRfqOpts {
  phone: string;
  toName: string;
  rfqNo: string;
  customerRfqNo: string;
  rfqDate?: string | null;
  items: Array<{
    lineItem?: string | null;
    partNo?: string | null;
    description: string;
    qty?: string | null;
    uom?: string | null;
  }>;
  pricingUrl: string;
  closeDate: string;
  employeeName: string;
  employeePhone?: string | null;
  notes?: string | null;
}

function sanitizeWaParam(text: string): string {
  return text
    .replace(/[\r\n\t]/g, " ")
    .replace(/ {5,}/g, "    ")
    .trim();
}

function buildItemsSummary(opts: SendRfqOpts): string {
  const suffix = opts.items.length > 5 ? `، وغيرها (${opts.items.length} صنف)` : "";
  const summary =
    opts.items
      .slice(0, 5)
      .map((item, i) => {
        const line = item.lineItem || String(i + 1);
        const qty = item.qty ? ` x${item.qty}` : "";
        return `${line}. ${sanitizeWaParam(item.description)}${qty}`;
      })
      .join("، ") + suffix;
  const full = sanitizeWaParam(summary);
  // WhatsApp template params must stay well under 1024-char limit
  if (full.length <= 800) return full;
  return full.slice(0, 800 - suffix.length).trimEnd() + "…" + suffix;
}

function buildContactText(opts: SendRfqOpts): string {
  return sanitizeWaParam(
    `${opts.employeeName}${opts.employeePhone ? " — " + opts.employeePhone : ""}`,
  );
}

/**
 * The raw template send. Split out so a caller can suppress the shared-inbox
 * record — a payslip must not be published to `/whatsapp`, which every
 * colleague can open.
 */
async function sendTemplateNoRecord(to: string, template: Template): Promise<string> {
  requireConfigured();
  const result = await Whatsapp.sendMessage(PHONE_NUMBER_ID, to, template);
  if ("error" in result && result.error) {
    throw new WhatsAppApiError(`WhatsApp API error: ${JSON.stringify(result.error)}`);
  }
  return result.messages?.[0]?.id ?? "";
}

async function sendTemplate(to: string, template: Template, body?: string): Promise<string> {
  const waId = await sendTemplateNoRecord(to, template);
  // Every approved template goes through here — the greeting that carries the
  // «طلبات التسعير» list button, the RFQ, the PO, the cancellation. The
  // greeting in particular was NEVER recorded (0 rows in the table), so the
  // supplier's reply to it could never be quoted.
  await recordOutboundMessage({
    phone: normalizePhone(to),
    waMessageId: waId || null,
    body: body ?? `[قالب: ${template.name}]`,
  });
  return waId;
}

// ─── Outbound message persistence ────────────────────────────────────────────
// Meta returns the sent message's own `wamid`; that id is what the supplier's
// reply quotes back in `context.id`. If we never store it, the reply's quote
// can never be resolved and the console shows «رسالة غير موجودة» — which is
// exactly what happened for the 2,980 outbound rows (as of 2026-11) that were
// written without a `wa_message_id`, including EVERY interactive menu and
// button message. Chatwoot solves the same problem by writing the id at send
// time (`message.update!(source_id: message_id)`), and that is the layer this
// helper adds: one description of an outbound row, called from ONE place.

/** The columns an outbound row needs. `waMessageId` is the reply-quote key. */
export interface OutboundChatRecord {
  /** The phone the message was sent to (already normalised by the caller). */
  phone: string;
  /** The `wamid` Meta returned. Without it the row cannot be quoted. */
  waMessageId: string | null;
  /** What the operator should read in the console (never a raw payload). */
  body: string;
  /** Set when the message carries media, so the console renders it. */
  mediaType?: string | null;
  filename?: string | null;
  /** Links the row to a supplier, so the console shows the name not the number. */
  supplierId?: number | null;
}

/**
 * Persist an outbound WhatsApp message so its id can be resolved later when a
 * supplier replies to it. Best-effort by design: the message is already sent,
 * so a bookkeeping failure must never turn a delivered message into an error.
 * The `@workspace/db` import is lazy because many route tests mock that module
 * partially — importing it at module load breaks them (same trap as
 * `db-tools.ts`'s lazy registry).
 *
 * `overwrite` is how a caller that knows the real content upgrades the generic
 * row `sendTemplate` wrote a moment earlier. Without it the first writer would
 * win the UNIQUE `wa_message_id` and the console would show «[قالب: rfq_pdf_ar]»
 * instead of the message the supplier actually received. The default is
 * insert-only: a caller must opt IN to replacing another writer's row.
 */
export async function recordOutboundMessage(
  rec: OutboundChatRecord,
  opts?: { overwrite?: boolean },
): Promise<void> {
  if (!rec.waMessageId) return;
  // A conversation with the ASSISTANT is private, and a REPRESENTATIVE's thread
  // is internal — neither belongs in the shared supplier inbox `/whatsapp`
  // renders. `recordInboundOnce` guards the inbound half; without the same
  // guard here, recording outbound rows would leak those threads into it (one
  // rep already has 189 rows there). A read error answers "not private" so a
  // real supplier message is never silently dropped.
  if (await isPrivatePhone(rec.phone)) return;
  try {
    const { db, whatsappChatsTable } = await import("@workspace/db");
    const values: typeof whatsappChatsTable.$inferInsert = {
      waMessageId: rec.waMessageId,
      direction: "outbound",
      phone: rec.phone,
      body: rec.body,
      mediaType: rec.mediaType ?? null,
      filename: rec.filename ?? null,
      supplierId: rec.supplierId ?? null,
      isRead: true,
    };
    // The row id is what the RFQ link is keyed on, so both writes return it. A
    // conflict that inserts nothing returns no row: the message is already
    // recorded, and whoever recorded it first also linked it.
    const linkRow = async (rows: Array<{ id: number }>) => {
      const row = rows[0];
      if (!row) return;
      // Lazy for the same reason as `@workspace/db` above: the link module pulls
      // the schema in at module load, and route tests mock that module partially.
      const { linkOutboundMessage } = await import("./rfq-links");
      await linkOutboundMessage(row.id, rec.body);
    };

    if (opts?.overwrite) {
      // Only the descriptive fields are replaced; direction/phone/createdAt
      // belong to the row that was already written.
      const rows = await db
        .insert(whatsappChatsTable)
        .values(values)
        .onConflictDoUpdate({
          target: whatsappChatsTable.waMessageId,
          set: {
            body: values.body,
            mediaType: values.mediaType,
            filename: values.filename,
            supplierId: values.supplierId,
          },
        })
        .returning({ id: whatsappChatsTable.id });
      await linkRow(rows);
      return;
    }
    const rows = await db
      .insert(whatsappChatsTable)
      .values(values)
      .onConflictDoNothing({ target: whatsappChatsTable.waMessageId })
      .returning({ id: whatsappChatsTable.id });
    await linkRow(rows);
  } catch (err) {
    logger.warn(
      { err, phone: rec.phone, waMessageId: rec.waMessageId },
      "WhatsApp outbound record failed (non-fatal)",
    );
  }
}

/**
 * Phones whose conversation must NOT appear in the shared supplier inbox: the
 * AI assistant's allowlisted operators, and registered representatives (whose
 * bot thread is an internal conversation). Mirrors the inbound guard so the two
 * halves of a conversation are classified identically.
 */
async function isPrivatePhone(phone: string): Promise<boolean> {
  try {
    const { isAiAssistantPhone } = await import("../ai-assistant/config");
    if (await isAiAssistantPhone(phone)) return true;
    const { db, representativesTable } = await import("@workspace/db");
    const { canonicalPhone } = await import("./supplier-requests");
    const target = canonicalPhone(phone);
    if (!target) return false;
    const reps = await db
      .select({ phone: representativesTable.phone, isActive: representativesTable.isActive })
      .from(representativesTable);
    return reps.some((r) => r.isActive !== false && canonicalPhone(r.phone ?? "") === target);
  } catch {
    return false;
  }
}

async function sendRfqTemplateUtility(to: string, opts: SendRfqOpts): Promise<string> {
  const pricingToken = extractPricingToken(opts.pricingUrl);
  const template = new Template(
    TEMPLATE_UTILITY,
    new Language(TEMPLATE_LANG),
    new BodyComponent(
      new BodyParameter(opts.toName),
      new BodyParameter(opts.rfqNo),
      new BodyParameter(buildItemsSummary(opts)),
      new BodyParameter(opts.closeDate),
      new BodyParameter(buildContactText(opts)),
    ),
    new URLComponent(pricingToken),
  );
  const waId = await sendTemplate(to, template, `[RFQ ${opts.rfqNo}] طلب عرض سعر`);
  logger.info(
    { to, rfqNo: opts.rfqNo, waMessageId: waId },
    "RFQ UTILITY template sent via WhatsApp",
  );
  return waId;
}

async function sendRfqTemplateWithPdf(to: string, opts: SendRfqOpts): Promise<string> {
  const pdfBuffer = await Promise.race<Buffer>([
    generateRfqPdf({
      rfqNo: opts.rfqNo,
      customerRfqNo: opts.customerRfqNo,
      rfqDate: opts.rfqDate,
      closeDate: opts.closeDate,
      supplierName: opts.toName,
      items: opts.items,
      pricingUrl: opts.pricingUrl,
      employeeName: opts.employeeName,
      employeePhone: opts.employeePhone,
      notes: opts.notes,
    }),
    new Promise<Buffer>((_, rej) =>
      setTimeout(() => rej(new Error("PDF generation timed out")), 12000),
    ),
  ]);
  const filename = `RFQ-${opts.rfqNo}.pdf`;
  const mediaId = await uploadWhatsAppMedia(pdfBuffer, filename, "application/pdf");
  const pricingToken = extractPricingToken(opts.pricingUrl);
  const template = new Template(
    TEMPLATE_PDF,
    new Language(TEMPLATE_LANG),
    new HeaderComponent(new HeaderParameter(new WADocument(mediaId, true, undefined, filename))),
    new BodyComponent(
      new BodyParameter(opts.toName),
      new BodyParameter(opts.rfqNo),
      new BodyParameter(opts.closeDate),
      new BodyParameter(buildContactText(opts)),
    ),
    new URLComponent(pricingToken),
  );
  const waId = await sendTemplate(to, template, `[RFQ ${opts.rfqNo}] طلب عرض سعر — PDF`);
  logger.info({ to, rfqNo: opts.rfqNo, waMessageId: waId }, "RFQ PDF template sent via WhatsApp");
  return waId;
}

async function sendRfqTemplateTextOnly(to: string, opts: SendRfqOpts): Promise<string> {
  const pricingToken = extractPricingToken(opts.pricingUrl);
  const template = new Template(
    TEMPLATE_TEXT,
    new Language(TEMPLATE_LANG),
    new BodyComponent(
      new BodyParameter(opts.toName),
      new BodyParameter(opts.rfqNo),
      new BodyParameter(buildItemsSummary(opts)),
      new BodyParameter(opts.closeDate),
      new BodyParameter(buildContactText(opts)),
    ),
    new URLComponent(pricingToken),
  );
  const waId = await sendTemplate(to, template, `[RFQ ${opts.rfqNo}] طلب عرض سعر — نص`);
  logger.info(
    { to, rfqNo: opts.rfqNo, waMessageId: waId },
    "RFQ text-only template sent via WhatsApp",
  );
  return waId;
}

export async function sendRfqWhatsApp(
  opts: SendRfqOpts,
): Promise<{ pdfSent: boolean; usedTemplate: boolean; waMessageId: string | null }> {
  const to = normalizePhone(opts.phone);
  const methodErrors: string[] = [];

  // Primary: rfq_pdf_ar (PDF attachment + button)
  try {
    const waId = await sendRfqTemplateWithPdf(to, opts);
    logger.info({ to, rfqNo: opts.rfqNo, waMessageId: waId }, "RFQ sent via rfq_pdf_ar template");
    return { pdfSent: true, usedTemplate: true, waMessageId: waId || null };
  } catch (pdfErr) {
    const msg = pdfErr instanceof Error ? pdfErr.message : String(pdfErr);
    methodErrors.push(`rfq_pdf_ar: ${msg}`);
    logger.warn({ err: pdfErr, to, rfqNo: opts.rfqNo }, "rfq_pdf_ar failed — trying rfq_send_ar");
  }

  // Fallback 1: rfq_send_ar (text only + button)
  try {
    const waId = await sendRfqTemplateTextOnly(to, opts);
    logger.info({ to, rfqNo: opts.rfqNo, waMessageId: waId }, "RFQ sent via rfq_send_ar template");
    return { pdfSent: false, usedTemplate: true, waMessageId: waId || null };
  } catch (textErr) {
    const msg = textErr instanceof Error ? textErr.message : String(textErr);
    methodErrors.push(`rfq_send_ar: ${msg}`);
    logger.warn(
      { err: textErr, to, rfqNo: opts.rfqNo },
      "rfq_send_ar failed — trying rfq_utility_ar",
    );
  }

  // Fallback 2: rfq_utility_ar
  try {
    const waId = await sendRfqTemplateUtility(to, opts);
    logger.info(
      { to, rfqNo: opts.rfqNo, waMessageId: waId },
      "RFQ sent via rfq_utility_ar template",
    );
    return { pdfSent: false, usedTemplate: true, waMessageId: waId || null };
  } catch (utilErr) {
    const msg = utilErr instanceof Error ? utilErr.message : String(utilErr);
    methodErrors.push(`rfq_utility_ar: ${msg}`);
    logger.warn({ err: utilErr, to, rfqNo: opts.rfqNo }, "All 3 templates failed");
  }

  // All templates failed.
  // NOTE: We intentionally do NOT fall back to plain text — plain text messages
  // are silently accepted by the WhatsApp API (returns a wamid) but are NEVER
  // delivered to recipients who haven't opened a conversation in the last 24 hours.
  // This creates a false "✓ أُرسل" in the UI while the supplier receives nothing.
  // Instead we throw so the UI correctly shows "✗ فشل" with the real error.
  const combined = methodErrors.join(" | ");
  logger.error(
    { to, rfqNo: opts.rfqNo, methodErrors },
    "All WhatsApp templates failed — message NOT sent",
  );
  throw new Error(`فشل إرسال واتساب. الأخطاء: ${combined}`);
}

// ─── PO dispatch via WhatsApp ─────────────────────────────────────────────────
export interface SendPoOpts {
  phone: string;
  supplierName: string;
  contactPerson?: string | null;
  poNo: string;
  poDate?: string | null;
  receiverName?: string | null;
  receiverPhone?: string | null;
  employeeName: string;
  employeePhone?: string | null;
  notes?: string | null;
  items: Array<{
    lineItem?: string | null;
    partNo?: string | null;
    description: string;
    qty?: string | number | null;
    uom?: string | null;
    unitPrice?: string | number | null;
  }>;
}

function buildPoContactText(opts: SendPoOpts): string {
  return sanitizeWaParam(
    `${opts.employeeName}${opts.employeePhone ? " — " + opts.employeePhone : ""}`,
  );
}

/**
 * Sends a PO PDF to a supplier via WhatsApp using the `po_pdf_ar` approved template.
 * Template structure:
 *   Header  : DOCUMENT (PDF attachment)
 *   Body    : {{1}} supplier name, {{2}} PO number, {{3}} employee contact
 * Falls back to a plain document message if the template call fails
 * (works within 24-hour conversation window).
 */
export async function sendPoWhatsApp(opts: SendPoOpts): Promise<string | null> {
  requireConfigured();
  const to = normalizePhone(opts.phone);

  // Generate PDF once — shared by template attempt and fallback
  const pdfBuffer = await Promise.race<Buffer>([
    generatePoPdf({
      poNo: opts.poNo,
      poDate: opts.poDate,
      supplierName: opts.supplierName,
      contactPerson: opts.contactPerson,
      receiverName: opts.receiverName,
      receiverPhone: opts.receiverPhone,
      employeeName: opts.employeeName,
      employeePhone: opts.employeePhone,
      notes: opts.notes,
      items: opts.items,
    }),
    new Promise<Buffer>((_, rej) =>
      setTimeout(() => rej(new Error("PO PDF generation timed out")), 12000),
    ),
  ]);

  const filename = `PO-${opts.poNo}.pdf`;
  const mediaId = await uploadWhatsAppMedia(pdfBuffer, filename, "application/pdf");

  // Use || (not ??) so empty strings fall through to supplierName
  const toName = sanitizeWaParam(opts.contactPerson?.trim() || opts.supplierName);

  // Primary: po_pdf_ar approved template (works outside 24h window)
  // Template body has exactly 3 parameters:
  //   {{1}} = supplier / contact name
  //   {{2}} = PO number
  //   {{3}} = employee contact info
  try {
    const template = new Template(
      TEMPLATE_PO_PDF,
      new Language(TEMPLATE_LANG),
      new HeaderComponent(new HeaderParameter(new WADocument(mediaId, true, undefined, filename))),
      new BodyComponent(
        new BodyParameter(toName), // {{1}} supplier / contact name
        new BodyParameter(opts.poNo), // {{2}} PO number
        new BodyParameter(buildPoContactText(opts)), // {{3}} employee contact
      ),
    );
    const waId = await sendTemplate(to, template, `[أمر شراء PDF: ${opts.poNo}]`);
    logger.info({ to, poNo: opts.poNo, waId }, "PO sent via po_pdf_ar template");
    return waId || null;
  } catch (templateErr) {
    const msg = templateErr instanceof Error ? templateErr.message : String(templateErr);
    logger.error(
      { err: templateErr, to, poNo: opts.poNo },
      "po_pdf_ar template failed — message NOT sent",
    );
    // NOTE: We intentionally do NOT fall back to a direct document send.
    // Direct document messages are silently accepted by the WhatsApp API
    // (returns a wamid) but are NEVER delivered to recipients who haven't
    // had an active conversation in the last 24 hours.
    // This creates a false "✓ أُرسل" in the UI while the supplier receives nothing.
    // Instead we throw so the UI correctly shows "✗ فشل" with the real error.
    throw new Error(`فشل إرسال واتساب — قالب ${TEMPLATE_PO_PDF} فشل: ${msg}`);
  }
}

/**
 * Notifies a supplier that a previously dispatched purchase order has been
 * cancelled. Uses the approved `po_cancel_ar` Meta template (works outside the
 * 24h window). Returns the WhatsApp message id (or "" if the send was skipped).
 */
export interface SendPoCancelOpts {
  phone: string;
  supplierName: string;
  contactPerson?: string | null;
  poNo: string;
  reason?: string | null;
}

export async function sendPoCancelWhatsApp(opts: SendPoCancelOpts): Promise<string | null> {
  requireConfigured();
  const to = normalizePhone(opts.phone);
  const toName = sanitizeWaParam(opts.contactPerson?.trim() || opts.supplierName);
  const reason = sanitizeWaParam(opts.reason?.trim() || "إلغاء أمر الشراء");
  const template = new Template(
    TEMPLATE_PO_CANCEL,
    new Language(TEMPLATE_LANG),
    new BodyComponent(
      new BodyParameter(toName), // {{1}} supplier / contact name
      new BodyParameter(opts.poNo), // {{2}} PO number
      new BodyParameter(reason), // {{3}} cancellation reason
    ),
  );
  const waId = await sendTemplate(to, template, `[إلغاء أمر شراء: ${opts.poNo}]`);
  logger.info({ to, poNo: opts.poNo, waId }, "PO cancellation sent via po_cancel_ar template");
  return waId || null;
}

/**
 * Notifies a supplier that a specific ITEM of a previously dispatched purchase
 * order was cancelled (per-item cancel), with the item's full details in the
 * message body. Uses the approved `po_cancel_item_ar` template (works outside
 * the 24h window). One item per send — the caller loops for multiple items.
 */
export interface SendPoCancelItemOpts {
  phone: string;
  supplierName: string;
  contactPerson?: string | null;
  poNo: string;
  item: {
    lineItem?: string | null;
    partNo?: string | null;
    description?: string | null;
    qty?: string | null;
    uom?: string | null;
  };
  reason?: string | null;
}

export async function sendPoCancelItemWhatsApp(opts: SendPoCancelItemOpts): Promise<string | null> {
  requireConfigured();
  const to = normalizePhone(opts.phone);
  const toName = sanitizeWaParam(opts.contactPerson?.trim() || opts.supplierName);
  const reason = sanitizeWaParam(opts.reason?.trim() || "إلغاء البند");
  const it = opts.item;
  const qtyUom = sanitizeWaParam(
    [formatQty(it.qty) ?? "—", it.uom?.trim() || "قطعة"].filter(Boolean).join(" "),
  );
  const template = new Template(
    TEMPLATE_PO_CANCEL_ITEM,
    new Language(TEMPLATE_LANG),
    new BodyComponent(
      new BodyParameter(toName), // {{1}} supplier / contact name
      new BodyParameter(opts.poNo), // {{2}} PO number
      new BodyParameter(sanitizeWaParam(it.lineItem?.trim() || "—")), // {{3}} line number
      new BodyParameter(sanitizeWaParam(it.partNo?.trim() || "—")), // {{4}} part number
      new BodyParameter(sanitizeWaParam(it.description?.trim() || "—")), // {{5}} description
      new BodyParameter(qtyUom), // {{6}} qty + UOM
      new BodyParameter(reason), // {{7}} cancellation reason
    ),
  );
  const waId = await sendTemplate(to, template);
  logger.info(
    { to, poNo: opts.poNo, waId },
    "PO item cancellation sent via po_cancel_item_ar template",
  );
  return waId || null;
}

export interface SendSupplierRegistrationOpts {
  phone: string;
  supplierName: string;
  contactPerson?: string | null;
  /** The one-time token; it becomes the template's URL-button path segment. */
  token: string;
  /**
   * The document clause that opens the message, e.g. «أمر شراء رقم PO-2026-000042».
   * Passed in full (not just the number) because a manually-requested link has no
   * purchase order, and the sentence must stay true in both cases.
   */
  documentLabel: string;
  /** Arabic labels of the fields the supplier must fill. */
  requiredFields: string[];
  /** Human-readable expiry, e.g. "2026-11-01". */
  expiresAt: string;
}

/**
 * الترحيب بالمورد — sends the welcome with the pricing guide as its document
 * header. Throws on failure, for the same reason the registration send does: a
 * direct message outside the 24-hour window is accepted and never delivered.
 *
 * The guide bytes are re-uploaded per send so the header always matches the
 * published guide. Meta allows a media id or a link; the bytes are used because
 * the send must not depend on our own portal being reachable from Meta's side.
 */
export interface SendSupplierGreetingOpts {
  phone: string;
  /** Contact person when we know it, otherwise the company name. */
  name: string;
  tier: GreetingTier;
  /** Whether the guide is really attached — decides the body's wording. */
  guideAttached: boolean;
}

export async function sendSupplierGreetingWhatsApp(
  opts: SendSupplierGreetingOpts,
): Promise<string | null> {
  requireConfigured();
  const to = normalizePhone(opts.phone);
  const templateName =
    opts.tier === "registered"
      ? TEMPLATE_SUPPLIER_GREETING
      : TEMPLATE_SUPPLIER_GREETING_PRELIMINARY;
  const components: (HeaderComponent | BodyComponent)[] = [
    new BodyComponent(
      new BodyParameter(sanitizeWaParam(opts.name)), // {{1}} supplier / contact name
      new BodyParameter(GREETING_TIER_LABEL[opts.tier]), // {{2}} «مورد مسجَّل» / «مورد مبدئي»
    ),
  ];

  // The header is optional in the send call but MANDATORY when the approved
  // template declares one — omitting it fails with a parameter-count mismatch,
  // so it is attached whenever we actually have the file.
  const guide = loadSupplierGuide();
  if (guide) {
    const filename = "supplier-pricing-guide.pdf";
    const mediaId = await uploadWhatsAppMedia(guide, filename, "application/pdf");
    components.unshift(
      new HeaderComponent(new HeaderParameter(new WADocument(mediaId, true, undefined, filename))),
    );
  } else {
    logger.warn(
      { to },
      "Supplier greeting: guide file is missing — the greeting is sent without its document header, so the body must not promise one",
    );
  }

  const template = new Template(templateName, new Language(TEMPLATE_LANG), ...components);
  const waId = await sendTemplate(to, template, `[ترحيب مورد: ${opts.name}]`);
  logger.info(
    { to, tier: opts.tier, template: templateName, guideAttached: Boolean(guide), waId },
    "Supplier greeting sent via WhatsApp",
  );
  return waId || null;
}

/**
 * Sends the supplier his one-time self-registration link via the approved
 * `supplier_registration_ar` template. Throws on failure — no direct-send
 * fallback, because the API accepts a direct message it never delivers outside
 * the 24-hour window (the false "✓ أُرسل" this repo has already been bitten by).
 */
export async function sendSupplierRegistrationWhatsApp(
  opts: SendSupplierRegistrationOpts,
): Promise<string | null> {
  requireConfigured();
  const to = normalizePhone(opts.phone);
  const documentLabel = sanitizeWaParam(opts.documentLabel?.trim() || "طلب استكمال بيانات موردكم");
  const toName = sanitizeWaParam(opts.contactPerson?.trim() || opts.supplierName);
  const fields = sanitizeWaParam(opts.requiredFields.join("، ") || "البيانات البنكية");
  const template = new Template(
    TEMPLATE_SUPPLIER_REGISTRATION,
    new Language(TEMPLATE_LANG),
    new BodyComponent(
      new BodyParameter(documentLabel), // {{1}} document clause
      new BodyParameter(toName), // {{2}} supplier / contact name
      new BodyParameter(fields), // {{3}} required fields
      new BodyParameter(opts.expiresAt), // {{4}} expiry
    ),
    new URLComponent(opts.token),
  );
  const waId = await sendTemplate(to, template, `[استكمال بيانات المورد: ${opts.supplierName}]`);
  logger.info({ to, waId }, "Supplier registration link sent via supplier_registration_ar");
  return waId || null;
}

export interface SendSupplierRegistrationMismatchOpts {
  phone: string;
  supplierName: string;
  contactPerson?: string | null;
  /** Arabic labels of the fields whose two entries disagreed. */
  mismatchedFields: string[];
}

/**
 * Tells the supplier his confirmation entry did not match the first, so nothing
 * was recorded. The point of the notice is that the refusal is not silent — he
 * must know the data was NOT saved before he leaves the page.
 */
export async function sendSupplierRegistrationMismatchWhatsApp(
  opts: SendSupplierRegistrationMismatchOpts,
): Promise<string | null> {
  requireConfigured();
  const to = normalizePhone(opts.phone);
  const toName = sanitizeWaParam(opts.contactPerson?.trim() || opts.supplierName);
  const fields = sanitizeWaParam(opts.mismatchedFields.join("، ") || "البيانات المدخلة");
  const template = new Template(
    TEMPLATE_SUPPLIER_REGISTRATION_MISMATCH,
    new Language(TEMPLATE_LANG),
    new BodyComponent(
      new BodyParameter(toName), // {{1}} supplier / contact name
      new BodyParameter(fields), // {{2}} mismatched fields
    ),
  );
  const waId = await sendTemplate(to, template, `[عدم تطابق بيانات المورد: ${opts.supplierName}]`);
  logger.info({ to, waId }, "Supplier registration mismatch notice sent");
  return waId || null;
}

export interface SendPayslipOpts {
  phone: string;
  employeeName: string;
  /** Payroll period, YYYY-MM. */
  period: string;
  net: number;
  /** The rendered payslip PDF, sent as the template's document header. */
  pdf: Buffer;
}

/** «2026-07» → «07/2026». Western digits: Arabic-Indic numerals reverse in PDFKit. */
function payslipPeriodLabel(period: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(period);
  return m ? `${m[2]}/${m[1]}` : period;
}

/**
 * Sends one employee their payslip as a PDF document via the approved
 * `payslip_pdf_ar` template. Goes only to that employee's own number — the
 * payroll caller must never fan this out to the shared procurement inbox.
 *
 * Throws on failure so the caller can record `delivery_status = 'failed'` with
 * the real reason; there is deliberately NO fallback to a direct document send
 * (the API accepts it but never delivers outside the 24-hour window, which
 * would show a false "sent" in the payroll screen).
 */
export async function sendPayslipWhatsApp(opts: SendPayslipOpts): Promise<string | null> {
  requireConfigured();
  const to = normalizePhone(opts.phone);
  const filename = `Payslip-${opts.period}-${opts.employeeName.replace(/[\\/:*?"<>|]/g, "_")}.pdf`;
  const mediaId = await uploadWhatsAppMedia(opts.pdf, filename, "application/pdf");
  const net = opts.net.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const template = new Template(
    TEMPLATE_PAYSLIP,
    new Language(TEMPLATE_LANG),
    new HeaderComponent(new HeaderParameter(new WADocument(mediaId, true, undefined, filename))),
    new BodyComponent(
      new BodyParameter(sanitizeWaParam(opts.employeeName)), // {{1}} employee name
      new BodyParameter(payslipPeriodLabel(opts.period)), // {{2}} period MM/YYYY
      new BodyParameter(net), // {{3}} net pay
    ),
  );
  // `sendTemplate` records every template it sends; a payslip must NOT be
  // recorded — the console `/whatsapp` is a SHARED inbox, so a payslip row
  // would publish one employee's net pay to every colleague who opens it.
  // The send still happens; only the shared record is suppressed.
  const waId = await sendTemplateNoRecord(to, template);
  logger.info(
    { to, period: opts.period, waId },
    "Payslip sent to employee via payslip_pdf_ar template",
  );
  return waId || null;
}

// Returns the WhatsApp message ID (wamid) so callers can store it for later deletion.
export interface SendRepresentativeWorkOrderOpts {
  phone: string;
  representativeName: string;
  poNo: string;
  supplierName: string;
  receiverName?: string | null;
  receiverPhone?: string | null;
  itemsSummary: string;
  deliveryDate?: string | null;
  supplierPhone?: string | null;
  supplierAddress?: string | null;
}

/** Sends the approved Meta template with quick-reply buttons. The template must be approved first. */
export async function sendRepresentativeWorkOrderWhatsApp(
  opts: SendRepresentativeWorkOrderOpts,
): Promise<string | null> {
  requireConfigured();
  const to = normalizePhone(opts.phone);
  const template = new Template(
    TEMPLATE_WORK_ORDER,
    new Language(TEMPLATE_LANG),
    new BodyComponent(
      new BodyParameter(opts.representativeName),
      new BodyParameter(opts.poNo),
      new BodyParameter(sanitizeWaParam(opts.supplierName)),
      new BodyParameter(sanitizeWaParam(opts.supplierPhone || "غير مسجل")),
      new BodyParameter(sanitizeWaParam(opts.supplierAddress || "غير مسجل")),
      new BodyParameter(sanitizeWaParam(opts.itemsSummary)),
      new BodyParameter(sanitizeWaParam(opts.deliveryDate || "غير محدد")),
    ),
    new PayloadComponent(`work_order:${opts.poNo}:received`),
    new PayloadComponent(`work_order:${opts.poNo}:rejected`),
  );
  const waId = await sendTemplate(to, template);
  logger.info({ to, poNo: opts.poNo, waId }, "Representative work order sent via WhatsApp");
  return waId || null;
}

export async function sendWhatsAppInteractiveConfirmation(
  phone: string,
  poNo: string,
  action: "received" | "rejected",
): Promise<string | null> {
  requireConfigured();
  const to = normalizePhone(phone);
  const title = action === "received" ? "تأكيد الاستلام" : "تأكيد الرفض";
  const body =
    action === "received" ? `هل تؤكد استلام أمر الشغل ${poNo}؟` : `هل تؤكد رفض أمر الشغل ${poNo}؟`;
  const message = new Interactive(
    new ActionButtons(
      new Button(`work_order:${poNo}:${action}:confirm`, title),
      new Button(`work_order:${poNo}:${action}:cancel`, "تراجع"),
    ),
    new Body(body),
  );
  const result = await Whatsapp.sendMessage(PHONE_NUMBER_ID, to, message);
  if ("error" in result && result.error) {
    throw new WhatsAppApiError(`WhatsApp API error: ${JSON.stringify(result.error)}`);
  }
  return result.messages?.[0]?.id ?? null;
}

/**
 * Consolidated per-PO representative dispatch notification. Sends ONE interactive
 * message listing the supplier (name / address / phone), the PO number, and ALL
 * its pending line items (with clean quantities). A single «بدء الاستلام» button
 * opens the rep-bot receipt menu (payload rep_menu:receipt), where the PO picker
 * → item picker shows every pending item. This replaces the old per-item prompts
 * (which could drop items when a rapid second WhatsApp send was rate-limited) and
 * guarantees all items appear because the assignment rows are created up front by
 * the dispatch route regardless of send success.
 */
export async function sendRepPoDispatchWhatsApp(opts: {
  phone: string;
  poNo: string;
  supplierName: string;
  supplierAddress?: string | null;
  supplierPhone?: string | null;
  items: Array<{
    lineItem?: string | null;
    description?: string | null;
    qty?: string | null;
    uom?: string | null;
  }>;
}): Promise<string | null> {
  requireConfigured();
  const to = normalizePhone(opts.phone);
  const lines: string[] = [];
  lines.push(`أمر شراء جديد للمندوب`);
  lines.push(`رقم الأمر: ${opts.poNo}`);
  lines.push(`المورد: ${opts.supplierName}`);
  if (opts.supplierAddress?.trim()) lines.push(`عنوان المورد: ${opts.supplierAddress.trim()}`);
  if (opts.supplierPhone?.trim()) lines.push(`هاتف المورد: ${opts.supplierPhone.trim()}`);
  lines.push("");
  lines.push("البنود:");
  opts.items.slice(0, 20).forEach((it, i) => {
    const label =
      [it.lineItem || String(i + 1), it.description].filter(Boolean).join(" — ") || `بند ${i + 1}`;
    const qty = formatQty(it.qty);
    const qtyText = qty ? ` × ${qty}${it.uom ? " " + it.uom : ""}` : "";
    lines.push(`${i + 1}. ${label}${qtyText}`);
  });
  if (opts.items.length > 20) lines.push(`…و ${opts.items.length - 20} بند آخر`);
  lines.push("");
  lines.push("اضغط «بدء الاستلام» لتأكيد استلام البنود.");
  const body = lines.join("\n");
  const message = new Interactive(
    new ActionButtons(new Button("rep_menu:receipt", "بدء الاستلام")),
    new Body(body),
  );
  const result = await Whatsapp.sendMessage(PHONE_NUMBER_ID, to, message);
  if ("error" in result && result.error) {
    throw new WhatsAppApiError(`WhatsApp API error: ${JSON.stringify(result.error)}`);
  }
  return result.messages?.[0]?.id ?? null;
}

/**
 * Per-item goods-receipt prompt. Sends a simple interactive-button message for
 * ONE supplier PO line so the representative can confirm receipt or rejection
 * directly from WhatsApp. The payload encodes the poItemId so the inbound
 * handler can record the receipt against the exact line:
 *   work_order_item:<poNo>:<poItemId>:received
 *   work_order_item:<poNo>:<poItemId>:rejected
 */
export async function sendRepresentativeItemReceiptWhatsApp(opts: {
  phone: string;
  poNo: string;
  poItemId: number;
  lineLabel: string; // e.g. "بند 3 - وصف البند"
  qty?: string | null;
}): Promise<string | null> {
  requireConfigured();
  const to = normalizePhone(opts.phone);
  const qtyText = opts.qty ? ` — الكمية: ${opts.qty}` : "";
  const body = `استلام التوريدات\nأمر الشراء: ${opts.poNo}\n${opts.lineLabel}${qtyText}\nهل تم الاستلام؟`;
  const message = new Interactive(
    new ActionButtons(
      new Button(`work_order_item:${opts.poNo}:${opts.poItemId}:received`, "تم الاستلام"),
      new Button(`work_order_item:${opts.poNo}:${opts.poItemId}:rejected`, "رفض"),
    ),
    new Body(body),
  );
  const result = await Whatsapp.sendMessage(PHONE_NUMBER_ID, to, message);
  if ("error" in result && result.error) {
    throw new WhatsAppApiError(`WhatsApp API error: ${JSON.stringify(result.error)}`);
  }
  return result.messages?.[0]?.id ?? null;
}

/**
 * Sends the rejection-reason picker as an interactive list after the
 * representative taps "رفض" on a line. Payload per option:
 *   work_order_reason:<poNo>:<poItemId>:<reason>
 */
export async function sendRejectionReasonOptions(
  phone: string,
  poNo: string,
  poItemId: number,
  reasons: readonly string[],
): Promise<string | null> {
  requireConfigured();
  const to = normalizePhone(phone);
  const rows = reasons.map(
    (r, i) =>
      new Row(
        `work_order_reason:${poNo}:${poItemId}:${encodeURIComponent(r)}`,
        `${i + 1}. ${r}`,
        "",
      ),
  );
  // ListSection expects AtLeastOne<Row> ([T, ...T[]]); split into a guaranteed
  // non-empty tuple so the spread type-checks.
  const [firstRow, ...restRows] = rows;
  const message = new Interactive(
    new ActionList("اختر سبب الرفض", new ListSection("أسباب الرفض", firstRow, ...restRows)),
    new Body(`تم اختيار الرفض لبند في أمر الشراء ${poNo}.\nاختر سبب الرفض:`),
  );
  const result = await Whatsapp.sendMessage(PHONE_NUMBER_ID, to, message);
  if ("error" in result && result.error) {
    throw new WhatsAppApiError(`WhatsApp API error: ${JSON.stringify(result.error)}`);
  }
  return result.messages?.[0]?.id ?? null;
}

export async function sendWhatsAppText(phone: string, text: string): Promise<string | null> {
  requireConfigured();
  const to = normalizePhone(phone);
  const result = await Whatsapp.sendMessage(PHONE_NUMBER_ID, to, new Text(text));
  if ("error" in result && result.error) {
    throw new WhatsAppApiError(`WhatsApp API error: ${JSON.stringify(result.error)}`);
  }
  logger.info({ to }, "WhatsApp text sent");
  return result.messages?.[0]?.id ?? null;
}

/**
 * Clips a title to the limit WhatsApp enforces for that element, without cutting
 * a surrogate pair in half. Over-limit titles are REJECTED by Meta, so clipping
 * is the difference between a working button and a failed send.
 */
function clipTitle(value: string, max: number): string {
  if (value.length <= max) return value;
  const cut = value.slice(0, Math.max(0, max - 1)).replace(/[\uD800-\uDBFF]$/, "");
  return `${cut}…`;
}

/**
 * Sends a question with tappable answers: reply buttons for up to 3 options,
 * a list message beyond that (WhatsApp's own limits).
 *
 * The payloads are supplied by the caller, so this module stays ignorant of who
 * is asking and what the answer means — it only knows how WhatsApp shapes a
 * choice.
 */
export async function sendWhatsAppChoices(
  phone: string,
  body: string,
  options: Array<{ label: string; description?: string; payload: string }>,
  listTitle = "اختر من القائمة",
): Promise<string | null> {
  requireConfigured();
  const to = normalizePhone(phone);
  if (options.length === 0) throw new WhatsAppApiError("sendWhatsAppChoices: no options");

  let message: Interactive;
  if (options.length <= 3) {
    // Reply-button titles are capped at 20 characters by Meta — a 24-character
    // row label (valid in a LIST) would be rejected here, so the button shape
    // gets its own limit. The full label is still what the caller receives back.
    const buttons = options.map((o) => new Button(o.payload, clipTitle(o.label, 20)));
    const [first, ...rest] = buttons;
    message = new Interactive(new ActionButtons(first, ...rest), new Body(body));
  } else {
    const rows = options.map((o) => new Row(o.payload, o.label, o.description ?? ""));
    const [first, ...rest] = rows;
    message = new Interactive(
      new ActionList(listTitle, new ListSection(listTitle, first, ...rest)),
      new Body(body),
    );
  }

  const result = await Whatsapp.sendMessage(PHONE_NUMBER_ID, to, message);
  if ("error" in result && result.error) {
    throw new WhatsAppApiError(`WhatsApp API error: ${JSON.stringify(result.error)}`);
  }
  logger.info({ to, options: options.length }, "WhatsApp choices sent");
  return result.messages?.[0]?.id ?? null;
}

export async function markWhatsAppRead(messageId: string): Promise<void> {
  if (!isWhatsAppConfigured) return;
  try {
    await Whatsapp.markAsRead(PHONE_NUMBER_ID, messageId);
  } catch {
    // non-critical
  }
}

/**
 * Download an inbound media object from Meta by its media id. Returns null when
 * WhatsApp is unconfigured or the media has expired. Used by the AI assistant
 * to read images/documents/voice notes the operator sends.
 */
export async function downloadInboundMedia(
  mediaId: string,
): Promise<{ buffer: Buffer; mimeType: string } | null> {
  if (!isWhatsAppConfigured) return null;
  try {
    const metaRes = await Whatsapp.$$apiFetch$$(`https://graph.facebook.com/v22.0/${mediaId}`);
    if (!metaRes.ok) {
      logger.warn({ mediaId, status: metaRes.status }, "WhatsApp media metadata request failed");
      return null;
    }
    const metaData = (await metaRes.json()) as { url?: string; mime_type?: string };
    if (!metaData.url) {
      logger.warn({ mediaId }, "WhatsApp media metadata has no download url");
      return null;
    }
    const mediaRes = await Whatsapp.$$apiFetch$$(metaData.url);
    if (!mediaRes.ok) {
      logger.warn({ mediaId, status: mediaRes.status }, "WhatsApp media download request failed");
      return null;
    }
    const buffer = Buffer.from(await mediaRes.arrayBuffer());
    const mimeType = metaData.mime_type ?? "application/octet-stream";
    logger.info({ mediaId, mimeType, bytes: buffer.length }, "WhatsApp media downloaded");
    return { buffer, mimeType };
  } catch (err) {
    logger.warn({ err, mediaId }, "WhatsApp media download failed");
    return null;
  }
}

/** Send a media document (PDF etc.) to a phone via an uploaded media id. */
export async function sendWhatsAppDocument(
  phone: string,
  buffer: Buffer,
  filename: string,
  mimeType: string,
  caption?: string,
): Promise<string | null> {
  requireConfigured();
  const mediaId = await uploadWhatsAppMedia(buffer, filename, mimeType);
  const to = normalizePhone(phone);
  const message = new WADocument(mediaId, true, caption, filename);
  const result = await Whatsapp.sendMessage(PHONE_NUMBER_ID, to, message);
  if ("error" in result && result.error) {
    throw new WhatsAppApiError(`WhatsApp API error: ${JSON.stringify(result.error)}`);
  }
  logger.info({ to, filename }, "WhatsApp document sent");
  return result.messages?.[0]?.id ?? null;
}

// ─── Representative bot (interactive list menus) ───────────────────────────
// The rep bot is a menu-driven conversation: the rep opens the WhatsApp list
// (or sends any text), gets a main menu, then drills into POs → items → action.
// Payloads are prefixed `rep_` so they never collide with work_order_* flows.

/** Main menu shown when a registered representative sends any text/taps the list.
 * Two action buttons: استلام (receipt from supplier) / تسليم (delivery to customer). */
export async function sendRepMainMenu(
  phone: string,
  counts?: {
    receipt: number;
    delivery: number;
  },
): Promise<string | null> {
  requireConfigured();
  const to = normalizePhone(phone);
  const r = counts?.receipt ?? 0;
  const d = counts?.delivery ?? 0;
  const body = `مرحباً 👋\nاختر المهمة للبدء.${r || d ? `\nاستلام: ${r} — تسليم: ${d}` : ""}`;
  const message = new Interactive(
    new ActionButtons(
      new Button("rep_menu:receipt", "استلام"),
      new Button("rep_menu:delivery", "تسليم"),
    ),
    new Body(body),
  );
  const result = await Whatsapp.sendMessage(PHONE_NUMBER_ID, to, message);
  if ("error" in result && result.error) {
    throw new WhatsAppApiError(`WhatsApp API error: ${JSON.stringify(result.error)}`);
  }
  return result.messages?.[0]?.id ?? null;
}

/**
 * List the POs assigned to this representative that still have pending lines
 * of the given kind. Each row opens the item picker for that PO. A «رجوع» row
 * returns to the main menu. Uses buttons (≤3 POs) or a list (4–10 POs).
 */
export async function sendRepPoPicker(
  phone: string,
  kind: "receipt" | "delivery",
  pos: Array<{ id: number; no: string; label: string; pendingItems: number }>,
): Promise<string | null> {
  requireConfigured();
  const to = normalizePhone(phone);
  const emptyMsg =
    kind === "receipt"
      ? "لا توجد أوامر شراء بانتظار الاستلام حالياً."
      : "لا توجد بنود بانتظار التسليم للعميل حالياً.";
  if (pos.length === 0) {
    return sendWhatsAppText(phone, emptyMsg);
  }
  const title =
    kind === "receipt" ? "أوامر شراء بانتظار الاستلام" : "أوامر شراء العميل بانتظار التسليم";
  // ≤2 POs → buttons (plus a رجوع button = max 3 total WhatsApp allows).
  if (pos.length <= 2) {
    const back = new Button("rep_back:menu", "رجوع");
    const p0 = new Button(`rep_po:${kind}:${pos[0].id}`, pos[0].no.slice(0, 20));
    const message =
      pos.length === 1
        ? new Interactive(new ActionButtons(p0, back), new Body(`${title}:\nاختر الأمر.`))
        : new Interactive(
            new ActionButtons(
              p0,
              new Button(`rep_po:${kind}:${pos[1].id}`, pos[1].no.slice(0, 20)),
              back,
            ),
            new Body(`${title}:\nاختر الأمر.`),
          );
    const result = await Whatsapp.sendMessage(PHONE_NUMBER_ID, to, message);
    if ("error" in result && result.error)
      throw new WhatsAppApiError(`WhatsApp API error: ${JSON.stringify(result.error)}`);
    return result.messages?.[0]?.id ?? null;
  }
  // >2 POs → list (each row tappable) + a رجوع row.
  const rows = pos
    .slice(0, 9)
    .map(
      (p) =>
        new Row(`rep_po:${kind}:${p.id}`, `${p.no} — ${p.label}`, `${p.pendingItems} بند بانتظار`),
    );
  rows.push(new Row("rep_back:menu", "رجوع للقائمة الرئيسية", ""));
  const [first, ...rest] = rows;
  const message = new Interactive(
    new ActionList("اختر أمر شغل", new ListSection(title, first, ...rest)),
    new Body(`اختر الأمر الذي تريد العمل عليه:`),
  );
  const result = await Whatsapp.sendMessage(PHONE_NUMBER_ID, to, message);
  if ("error" in result && result.error) {
    throw new WhatsAppApiError(`WhatsApp API error: ${JSON.stringify(result.error)}`);
  }
  return result.messages?.[0]?.id ?? null;
}

/**
 * List the line items of one PO awaiting the representative's action. A «رجوع»
 * row returns to the PO picker. Buttons (≤2 items) or a list (3–10 items).
 */
export async function sendRepItemPicker(
  phone: string,
  kind: "receipt" | "delivery",
  poId: number,
  items: Array<{ id: number; label: string; qty: string | null; statusHint: string }>,
): Promise<string | null> {
  requireConfigured();
  const to = normalizePhone(phone);
  if (items.length === 0) {
    return sendWhatsAppText(phone, "لا توجد بنود بانتظار الإجراء في هذا الأمر.");
  }
  const title = kind === "receipt" ? "بنود بانتظار الاستلام" : "بنود بانتظار التسليم";
  if (items.length <= 2) {
    const back = new Button(`rep_back:po:${kind}`, "رجوع");
    const i0 = new Button(`rep_item:${kind}:${poId}:${items[0].id}`, items[0].label.slice(0, 20));
    const message =
      items.length === 1
        ? new Interactive(new ActionButtons(i0, back), new Body(`${title}:\nاختر البند.`))
        : new Interactive(
            new ActionButtons(
              i0,
              new Button(`rep_item:${kind}:${poId}:${items[1].id}`, items[1].label.slice(0, 20)),
              back,
            ),
            new Body(`${title}:\nاختر البند.`),
          );
    const result = await Whatsapp.sendMessage(PHONE_NUMBER_ID, to, message);
    if ("error" in result && result.error)
      throw new WhatsAppApiError(`WhatsApp API error: ${JSON.stringify(result.error)}`);
    return result.messages?.[0]?.id ?? null;
  }
  const rows = items
    .slice(0, 9)
    .map(
      (it) =>
        new Row(
          `rep_item:${kind}:${poId}:${it.id}`,
          it.label.slice(0, 24),
          `${it.qty ? `الكمية: ${it.qty} — ` : ""}${it.statusHint}`,
        ),
    );
  rows.push(new Row(`rep_back:po:${kind}`, "رجوع لقائمة الأوامر", ""));
  const [first, ...rest] = rows;
  const message = new Interactive(
    new ActionList("اختر بند", new ListSection(title, first, ...rest)),
    new Body("اختر البند الذي تريد تسجيل إجراء له:"),
  );
  const result = await Whatsapp.sendMessage(PHONE_NUMBER_ID, to, message);
  if ("error" in result && result.error) {
    throw new WhatsAppApiError(`WhatsApp API error: ${JSON.stringify(result.error)}`);
  }
  return result.messages?.[0]?.id ?? null;
}

/**
 * Action buttons for a single line item:
 *  - receipt: «تم الاستلام» / «رفض» / «رجوع»
 *  - delivery: «تم التسليم» / «رفض العميل» / «رجوع»
 * Payloads reuse work_order_item: (receipt) / work_order_delivery: (delivery)
 * so the existing handlers record them. The «رجوع» button re-sends the item
 * picker for the same PO (payload rep_back:item:<kind>:<poId>).
 */
export async function sendRepItemAction(
  phone: string,
  opts: {
    kind: "receipt" | "delivery";
    no: string; // poNo (receipt) or customerPoNo (delivery)
    itemId: number; // poItemId (receipt) or customerPoItemId (delivery)
    poId: number; // for the رجوع button (re-send item picker)
    label: string;
    qty?: string | null;
    supplierName?: string | null;
    supplierAddress?: string | null;
    supplierPhone?: string | null;
  },
): Promise<string | null> {
  requireConfigured();
  const to = normalizePhone(phone);
  const qtyText = opts.qty ? ` — الكمية: ${opts.qty}` : "";
  const back = new Button(`rep_back:item:${opts.kind}:${opts.poId}`, "رجوع");
  if (opts.kind === "receipt") {
    const supplierLines: string[] = [];
    if (opts.supplierName) supplierLines.push(`المورد: ${opts.supplierName}`);
    if (opts.supplierAddress) supplierLines.push(`عنوان المورد: ${opts.supplierAddress}`);
    if (opts.supplierPhone) supplierLines.push(`هاتف المورد: ${opts.supplierPhone}`);
    const supplierBlock = supplierLines.length ? `\n${supplierLines.join("\n")}` : "";
    const body = `استلام من مورد\nأمر الشراء: ${opts.no}${supplierBlock}\n${opts.label}${qtyText}\nهل تم الاستلام؟`;
    const message = new Interactive(
      new ActionButtons(
        new Button(`work_order_item:${opts.no}:${opts.itemId}:received`, "تم الاستلام"),
        new Button(`work_order_item:${opts.no}:${opts.itemId}:rejected`, "رفض"),
        back,
      ),
      new Body(body),
    );
    const result = await Whatsapp.sendMessage(PHONE_NUMBER_ID, to, message);
    if ("error" in result && result.error) {
      throw new WhatsAppApiError(`WhatsApp API error: ${JSON.stringify(result.error)}`);
    }
    return result.messages?.[0]?.id ?? null;
  }
  // delivery
  const body = `تسليم للعميل\nأمر شراء العميل: ${opts.no}\n${opts.label}${qtyText}\nهل تم التسليم للعميل؟`;
  const message = new Interactive(
    new ActionButtons(
      new Button(`work_order_delivery:${opts.no}:${opts.itemId}:delivered`, "تم التسليم"),
      new Button(`work_order_delivery:${opts.no}:${opts.itemId}:customer_rejected`, "رفض العميل"),
      back,
    ),
    new Body(body),
  );
  const result = await Whatsapp.sendMessage(PHONE_NUMBER_ID, to, message);
  if ("error" in result && result.error) {
    throw new WhatsAppApiError(`WhatsApp API error: ${JSON.stringify(result.error)}`);
  }
  return result.messages?.[0]?.id ?? null;
}

/**
 * Confirmation message for a receipt/delivery action: «تأكيد» records the
 * action, «تراجع» returns to the item's action buttons (re-sent by the
 * cancel handler, which looks up the PO from the item id).
 *   receipt:  work_order_confirm_item:<poNo>:<poItemId>:received / work_order_cancel_item:<poNo>:<poItemId>
 *   delivery: work_order_confirm_delivery:<customerPoNo>:<customerPoItemId>:delivered / work_order_cancel_delivery:<customerPoNo>:<customerPoItemId>
 */
export async function sendRepConfirm(
  phone: string,
  opts: {
    kind: "receipt" | "delivery";
    no: string;
    itemId: number;
    action: "received" | "delivered";
  },
): Promise<string | null> {
  requireConfigured();
  const to = normalizePhone(phone);
  const body =
    opts.kind === "receipt"
      ? `هل تؤكد استلام البند في أمر الشراء ${opts.no}؟`
      : `هل تؤكد تسليم البند للعميل في أمر شراء العميل ${opts.no}؟`;
  const confirmPayload =
    opts.kind === "receipt"
      ? `work_order_confirm_item:${opts.no}:${opts.itemId}:${opts.action}`
      : `work_order_confirm_delivery:${opts.no}:${opts.itemId}:${opts.action}`;
  const cancelPayload =
    opts.kind === "receipt"
      ? `work_order_cancel_item:${opts.no}:${opts.itemId}`
      : `work_order_cancel_delivery:${opts.no}:${opts.itemId}`;
  const message = new Interactive(
    new ActionButtons(new Button(confirmPayload, "تأكيد"), new Button(cancelPayload, "تراجع")),
    new Body(body),
  );
  const result = await Whatsapp.sendMessage(PHONE_NUMBER_ID, to, message);
  if ("error" in result && result.error) {
    throw new WhatsAppApiError(`WhatsApp API error: ${JSON.stringify(result.error)}`);
  }
  return result.messages?.[0]?.id ?? null;
}

/**
 * Delivery rejection-reason picker (reasons the *customer* refused), shown after
 * the rep taps "رفض العميل". Payload per option:
 *   work_order_delivery_reason:<customerPoNo>:<customerPoItemId>:<reason>
 */
export const CUSTOMER_REJECTION_REASONS = [
  "تالف",
  "خطأ في الصنف",
  "كمية أقل",
  "متأخر عن الموعد",
  "مواصفات غير مطابقة",
] as const;

export async function sendDeliveryRejectionReasonOptions(
  phone: string,
  customerPoNo: string,
  customerPoItemId: number,
  reasons: readonly string[] = CUSTOMER_REJECTION_REASONS,
): Promise<string | null> {
  requireConfigured();
  const to = normalizePhone(phone);
  const rows = reasons.map(
    (r, i) =>
      new Row(
        `work_order_delivery_reason:${customerPoNo}:${customerPoItemId}:${encodeURIComponent(r)}`,
        `${i + 1}. ${r}`,
        "",
      ),
  );
  const [firstRow, ...restRows] = rows;
  const message = new Interactive(
    new ActionList("اختر سبب الرفض", new ListSection("أسباب رفض العميل", firstRow, ...restRows)),
    new Body(`تم اختيار رفض العميل لبند في أمر شراء العميل ${customerPoNo}.\nاختر سبب الرفض:`),
  );
  const result = await Whatsapp.sendMessage(PHONE_NUMBER_ID, to, message);
  if ("error" in result && result.error) {
    throw new WhatsAppApiError(`WhatsApp API error: ${JSON.stringify(result.error)}`);
  }
  return result.messages?.[0]?.id ?? null;
}

// ─── Customer quotation (عرض سعر) via WhatsApp ───────────────────────────────
// Sends the quotation PDF with the approved `quotation_offer_ar` template: a
// DOCUMENT header, four body params ({{1}} customer name, {{2}} quotation
// number, {{3}} validity date, {{4}} company contact) and a call button.
export async function sendQuotationWhatsApp(opts: {
  phone: string;
  toName: string;
  quotationNo: string;
  validityDate: string;
  pdfBuffer: Buffer;
}): Promise<string | null> {
  requireConfigured();
  const to = normalizePhone(opts.phone);
  const filename = `Quotation-${opts.quotationNo}.pdf`;
  const mediaId = await uploadWhatsAppMedia(opts.pdfBuffer, filename, "application/pdf");
  const template = new Template(
    TEMPLATE_QUOTATION,
    new Language(TEMPLATE_LANG),
    new HeaderComponent(new HeaderParameter(new WADocument(mediaId, true, undefined, filename))),
    new BodyComponent(
      new BodyParameter(sanitizeWaParam(opts.toName)),
      new BodyParameter(sanitizeWaParam(opts.quotationNo)),
      new BodyParameter(sanitizeWaParam(opts.validityDate)),
      new BodyParameter(sanitizeWaParam(COMPANY_PHONE_DISPLAY)),
    ),
  );
  const waId = await sendTemplate(to, template);
  logger.info(
    { to, quotationNo: opts.quotationNo, validityDate: opts.validityDate, waId },
    "Quotation sent via WhatsApp template",
  );
  return waId || null;
}

/**
 * The company's published contact number, shown on the quotation and used as the
 * `{{4}}` body parameter. It is the number printed on every document
 * (po-pdf / rfq-pdf / quotation-pdf), so it is a display number, not a dialable
 * one — the template's call button therefore dials WHATSAPP_QUOTATION_CALL_NUMBER
 * (see ensureQuotationTemplate).
 */
export const COMPANY_PHONE_DISPLAY = "432-972-587";

/**
 * Ensures the Meta template `quotation_offer_ar` exists — the covering message
 * sent with a customer quotation PDF. A UTILITY template with a DOCUMENT header
 * so the offer arrives as a file outside the 24-hour window.
 *
 * Idempotent: returns early when the template already exists. Creating a
 * document-header template needs a real header sample, so this requires
 * WHATSAPP_APP_ID; without it the template must be created once by hand in
 * Business Manager (the exact definition is logged).
 */
export async function ensureQuotationTemplate(): Promise<void> {
  if (!TOKEN || !BUSINESS_ACCOUNT_ID) {
    logger.warn(
      "WhatsApp quotation template provisioning skipped: missing token or business account id",
    );
    return;
  }
  const base = `https://graph.facebook.com/v22.0/${BUSINESS_ACCOUNT_ID}/message_templates`;
  const existing = await fetch(`${base}?name=${encodeURIComponent(TEMPLATE_QUOTATION)}`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  if (!existing.ok)
    throw new Error(`Template lookup failed: ${existing.status} ${await existing.text()}`);
  const found = (await existing.json()) as { data?: Array<{ name?: string; status?: string }> };
  if (found.data?.some((t) => t.name === TEMPLATE_QUOTATION)) {
    logger.info({ template: TEMPLATE_QUOTATION }, "WhatsApp quotation template already exists");
    return;
  }
  if (!APP_ID) {
    logger.warn(
      { template: TEMPLATE_QUOTATION },
      "WhatsApp quotation template NOT created: WHATSAPP_APP_ID is not set, so no document header sample can be uploaded. Create it once in Business Manager with a DOCUMENT header, the body in QUOTATION_OFFER_BODY, footer «" +
        QUOTATION_OFFER_FOOTER +
        "» and a call button.",
    );
    return;
  }
  const handle = await uploadTemplateHeaderSample(
    await generateQuotationPdf({
      quotationNo: "CRFQ-2026-000000",
      customerRfqNo: "SAMPLE",
      entryDate: new Date().toISOString().slice(0, 10),
      expiryDate: new Date().toISOString().slice(0, 10),
      customerName: "اسم العميل",
      customerAddress: "عنوان العميل",
      customerPhone: COMPANY_PHONE_DISPLAY,
      contactPerson: "الشخص المسؤول",
      showPrices: true,
      items: [
        {
          partNo: "PN-0001",
          lineItem: "1",
          description: "وصف البند",
          uom: "قطعة",
          qty: 1,
          unitPrice: 100,
        },
      ],
      terms: ["الأسعار المذكورة بالجنيه المصري."],
    }),
  );
  const response = await fetch(base, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      name: TEMPLATE_QUOTATION,
      language: TEMPLATE_LANG,
      category: "UTILITY",
      components: [
        { type: "HEADER", format: "DOCUMENT", example: { header_handle: [handle] } },
        {
          type: "BODY",
          text: QUOTATION_OFFER_BODY,
          example: {
            body_text: [["م. أحمد محمد", "CRFQ-2026-000123", "17/11/2026", COMPANY_PHONE_DISPLAY]],
          },
        },
        { type: "FOOTER", text: QUOTATION_OFFER_FOOTER },
        ...(QUOTATION_CALL_NUMBER
          ? [
              {
                type: "BUTTONS",
                buttons: [
                  {
                    type: "PHONE_NUMBER",
                    text: "اتصال",
                    phone_number: QUOTATION_CALL_NUMBER,
                  },
                ],
              },
            ]
          : []),
      ],
    }),
  });
  if (!response.ok)
    throw new Error(`Template creation failed: ${response.status} ${await response.text()}`);
  logger.info(
    { template: TEMPLATE_QUOTATION },
    "WhatsApp quotation template submitted to Meta for approval",
  );
}

/**
 * The dialable number behind the quotation's call button, in the international
 * form Meta requires (`+20…`). `COMPANY_PHONE_DISPLAY` (432-972-587) is a
 * document form and is REJECTED by Meta (`(#192) … is not a valid phone
 * number`), so it must never be used here. Resolution order:
 *   1. WHATSAPP_QUOTATION_CALL_NUMBER (explicit override);
 *   2. the WhatsApp sender number (WHATSAPP_PHONE_NUMBER) — a real dialable line.
 * When neither is a valid international number the button is omitted rather than
 * failing the whole template.
 */
const QUOTATION_CALL_NUMBER = normalizeIntlPhone(
  process.env.WHATSAPP_QUOTATION_CALL_NUMBER || COMPANY_WHATSAPP_NUMBER,
);

/**
 * Normalises a number to the form Meta accepts on a template button
 * (`+` followed by 10–15 digits), or returns "" when it is not a dialable
 * international number.
 *
 * An explicit international marker (`+` or `00`) is REQUIRED: a bare
 * document/local number must never be sent as if it were dialable. The company's
 * document number `432-972-587` is exactly that trap — Meta answered
 * `(#192) … phone_number is not a valid phone number`.
 */
export function normalizeIntlPhone(value: string): string {
  const trimmed = (value || "").trim();
  if (!trimmed) return "";
  let digits: string;
  if (trimmed.startsWith("+")) digits = trimmed.replace(/[^0-9]/g, "");
  else if (trimmed.startsWith("00")) digits = trimmed.slice(2).replace(/[^0-9]/g, "");
  else return "";
  if (digits.length < 10 || digits.length > 15) return "";
  return `+${digits}`;
}

// ─── Supplier review decisions ───────────────────────────────────────────────
// A decision the supplier never hears about leaves them waiting for an answer
// that was already given. Each supplier-facing decision has its OWN template,
// because Meta does not allow an approved body to be edited — one template with
// a variable "decision" word would put «تم اعتماد» and «مرفوض» in one body.

export const SUPPLIER_REVIEW_TEMPLATES = {
  approved: "supplier_review_approved_ar",
  rejected: "supplier_review_rejected_ar",
  info: "supplier_review_info_request_ar",
  docs: "supplier_review_docs_request_ar",
  suspended: "supplier_review_suspended_ar",
} as const;

/**
 * Bodies of the review templates. Exported so the required wording is directly
 * testable — the operator approves this copy, and Meta cannot edit it later.
 *
 * {{1}} supplier name · {{2}} reference · {{3}} detail (reason / requested
 * items / deadline) · {{4}} signer.
 *
 * EVERY body ends with literal text after {{4}}, and that is load-bearing:
 * Meta rejects a template whose body starts or ends with a variable
 * (`error_subcode 2388299`). The first cut ended on `{{4}}`, so all five
 * submissions were refused — and because provisioning is wrapped in a
 * try/catch at boot, the only trace was a warning nobody reads. Measured
 * against the live WABA, then fixed and submitted.
 */
export const SUPPLIER_REVIEW_BODIES: Record<keyof typeof SUPPLIER_REVIEW_TEMPLATES, string> = {
  approved:
    "السادة {{1}}،\n\nيسرنا إبلاغكم بأنه تم اعتماد تسجيلكم كمورد لدى شركة قرطبة للتوريدات.\nرقم الطلب: {{2}}\n\nيمكنكم الآن استلام طلبات التسعير وأوامر التوريد من خلال القنوات المعتادة.\n\n{{3}}\n\nمع تحيات {{4}}\nشركة قرطبة للتوريدات",
  rejected:
    "السادة {{1}}،\n\nنأسف لإبلاغكم بأنه تعذّر اعتماد طلب تسجيلكم لدى شركة قرطبة للتوريدات.\nرقم الطلب: {{2}}\n\nالسبب: {{3}}\n\nيمكنكم التواصل معنا لمراجعة الموقف أو تقديم طلب جديد مستوفٍ للبيانات.\n\nمع تحيات {{4}}\nشركة قرطبة للتوريدات",
  info: "السادة {{1}}،\n\nبرجاء استكمال البيانات التالية لاستكمال مراجعة تسجيلكم لدى شركة قرطبة للتوريدات.\nرقم الطلب: {{2}}\n\nالمطلوب:\n{{3}}\n\nنشكر لكم حسن تعاونكم.\n\nمع تحيات {{4}}\nشركة قرطبة للتوريدات",
  docs: "السادة {{1}}،\n\nبرجاء إرسال المستندات التالية لاستكمال مراجعة تسجيلكم لدى شركة قرطبة للتوريدات.\nرقم الطلب: {{2}}\n\nالمطلوب:\n{{3}}\n\nنشكر لكم حسن تعاونكم.\n\nمع تحيات {{4}}\nشركة قرطبة للتوريدات",
  suspended:
    "السادة {{1}}،\n\nنفيدكم بأنه تم إيقاف حسابكم مؤقتًا لدى شركة قرطبة للتوريدات.\nرقم الطلب: {{2}}\n\nالسبب: {{3}}\n\nبرجاء التواصل معنا لمراجعة الموقف.\n\nمع تحيات {{4}}\nشركة قرطبة للتوريدات",
};

/** The template key for a review status, or null when the status is internal. */
export function reviewTemplateKey(status: string): keyof typeof SUPPLIER_REVIEW_TEMPLATES | null {
  switch (status) {
    case "approved":
      return "approved";
    case "rejected":
      return "rejected";
    case "needs_information":
      return "info";
    case "needs_documents":
      return "docs";
    case "suspended":
      return "suspended";
    default:
      return null;
  }
}

export interface SendSupplierReviewOpts {
  to: string;
  template: string;
  supplierName: string;
  reference: string;
  note?: string | null;
  requestedItems?: string[];
  deadline?: string | null;
  signer?: string | null;
}

/**
 * Send one review decision to the supplier.
 *
 * Returns the WhatsApp message id, or an empty string when nothing was sent —
 * the caller must treat an empty id as NOT delivered (the false «✓ أُرسل» class).
 */
export async function sendSupplierReviewWhatsApp(opts: SendSupplierReviewOpts): Promise<string> {
  requireConfigured();
  const to = normalizePhone(opts.to);
  if (!to) throw new Error("رقم هاتف المورد غير صالح");

  const detailParts = [
    ...(opts.requestedItems ?? []).map((s) => `• ${s.trim()}`).filter((s) => s !== "•"),
    opts.note?.trim() ? `ملاحظات: ${opts.note.trim()}` : "",
    opts.deadline?.trim() ? `مهلة الرد: ${opts.deadline.trim()}` : "",
  ].filter(Boolean);
  const detail = sanitizeWaParam(
    detailParts.join("\n") || "لا توجد ملاحظات إضافية. ونحن على استعداد لأي استفسار.",
  );
  const signer = sanitizeWaParam(opts.signer?.trim() || "إدارة المشتريات — قرطبة للتوريدات");

  const template = new Template(
    opts.template,
    new Language(TEMPLATE_LANG),
    new BodyComponent(
      new BodyParameter(sanitizeWaParam(opts.supplierName)), // {{1}}
      new BodyParameter(sanitizeWaParam(opts.reference)), // {{2}}
      new BodyParameter(detail), // {{3}}
      new BodyParameter(signer), // {{4}}
    ),
  );
  const waId = await sendTemplate(
    to,
    template,
    `[قرار مراجعة المورد: ${opts.supplierName} — ${opts.template}]`,
  );
  logger.info({ to, waId, template: opts.template }, "Supplier review decision sent via WhatsApp");
  return waId || "";
}

/**
 * Ensure the five review templates exist. Idempotent, best-effort: a template
 * that Meta has not yet approved still lets the send path report the real
 * outcome instead of failing the decision.
 */
export async function ensureSupplierReviewTemplates(): Promise<void> {
  if (!TOKEN || !BUSINESS_ACCOUNT_ID) {
    logger.warn(
      "WhatsApp supplier review template provisioning skipped: missing token or business account id",
    );
    return;
  }
  const base = `https://graph.facebook.com/v22.0/${BUSINESS_ACCOUNT_ID}/message_templates`;
  for (const [key, name] of Object.entries(SUPPLIER_REVIEW_TEMPLATES)) {
    try {
      const existing = await fetch(`${base}?name=${encodeURIComponent(name)}`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      if (!existing.ok) {
        logger.warn({ template: name, status: existing.status }, "review template lookup failed");
        continue;
      }
      const found = (await existing.json()) as { data?: Array<{ name?: string }> };
      if (found.data?.some((t) => t.name === name)) {
        logger.info({ template: name }, "WhatsApp review template already exists");
        continue;
      }
      const response = await fetch(base, {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          language: TEMPLATE_LANG,
          category: "UTILITY",
          components: [
            {
              type: "BODY",
              text: SUPPLIER_REVIEW_BODIES[key as keyof typeof SUPPLIER_REVIEW_TEMPLATES],
              example: {
                body_text: [
                  [
                    "شركة النور للتوريدات",
                    "APP-2026-000009",
                    "صورة السجل التجاري سارية — مهلة الرد: 2026-11-30",
                    "إدارة المشتريات — قرطبة للتوريدات",
                  ],
                ],
              },
            },
          ],
        }),
      });
      if (!response.ok) {
        logger.warn(
          { template: name, status: response.status, body: await response.text() },
          "review template creation failed",
        );
        continue;
      }
      logger.info({ template: name }, "WhatsApp review template submitted to Meta for approval");
    } catch (err) {
      logger.warn({ err, template: name }, "review template provisioning error");
    }
  }
}
