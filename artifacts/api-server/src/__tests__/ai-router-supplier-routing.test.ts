import { describe, expect, it } from "vitest";
import { routeQuestion } from "../modules/ai-assistant/router";

describe("router: supplier wording vs document questions", () => {
  it("does not send a purchase-order question that names a supplier to the supplier lookup", () => {
    const plan = routeQuestion("ايه اخر امر شراء صادر لمورد");
    expect(plan.intent).not.toBe("supplier_lookup");
  });

  it("still routes a named single-supplier question to the supplier lookup", () => {
    const plan = routeQuestion("ابحث عن مورد هاي فولت");
    expect(plan.intent).toBe("supplier_lookup");
  });

  it("tells a supplier follow-up without a name to resolve it from the displayed document", () => {
    const plan = routeQuestion("مين المورد والبيانات ايه");
    expect(plan.intent).toBe("supplier_lookup");
    expect(plan.hint).toContain("lookup_document");
    expect(plan.hint).toContain("ولا تسأل عن المورد");
  });
});
