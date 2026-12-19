import { describe, it, expect } from "vitest";
import { NOT_ON_WHATSAPP_CODE, whatsappErrorCode } from "../shared/supplier-welcome";

// Only the provider's own «not on WhatsApp» answer (131026) may refuse a
// registration. Everything else is a transient fault and must leave the
// supplier saved as «لسه ما اتأكدش» — this test pins that distinction, because
// getting it wrong either loses a real supplier or registers a dead number.
describe("whatsappErrorCode", () => {
  it("reads 131026 out of the wrapped Meta payload", () => {
    const err = new Error(
      'WhatsApp API error: {"message":"Message undeliverable","type":"OAuthException","code":131026,"error_data":{"details":"Receiver is not a WhatsApp user"}}',
    );
    expect(whatsappErrorCode(err)).toBe(NOT_ON_WHATSAPP_CODE);
  });

  it("reads a code carried on the error object", () => {
    expect(whatsappErrorCode(Object.assign(new Error("boom"), { waCode: 131047 }))).toBe(131047);
  });

  it("returns null for a transport failure with no provider code", () => {
    expect(whatsappErrorCode(new Error("fetch failed: ECONNRESET"))).toBeNull();
    expect(whatsappErrorCode("timeout")).toBeNull();
    expect(whatsappErrorCode(undefined)).toBeNull();
  });

  it("does not mistake another Meta code for the not-on-WhatsApp one", () => {
    const err = new Error('WhatsApp API error: {"code":132000,"message":"param mismatch"}');
    expect(whatsappErrorCode(err)).toBe(132000);
    expect(whatsappErrorCode(err)).not.toBe(NOT_ON_WHATSAPP_CODE);
  });
});
