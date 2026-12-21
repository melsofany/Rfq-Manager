import { useState, useEffect } from "react";
import { Layout } from "@/components/Layout";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import DashboardTab from "./DashboardTab";
import FinancialStatementsTab from "./FinancialStatementsTab";
import JournalsTab from "./JournalsTab";
import AgingTab from "./AgingTab";
import TaxesTab from "./TaxesTab";
import InvoicesTab from "./InvoicesTab";
import MonthlyClosingTab from "./MonthlyClosingTab";
import ChartOfAccountsTab from "./ChartOfAccountsTab";
import SyncStatusTab from "./SyncStatusTab";

/**
 * نظام الحسابات — the accounts section.
 *
 * Every page reads from Odoo through the accounts bridge; the old RFQ ledger is
 * not consulted. The tab set mirrors the requested pages:
 *
 *   لوحة الحسابات · القوائم المالية · القيود والدفاتر · أعمار الديون ·
 *   الضرائب · الفواتير والمدفوعات · الإقفال الشهري والهوامش · دليل الحسابات ·
 *   حالة المزامنة
 *
 * Tabs follow the page: whoever may open «الحسابات» sees every tab. Actions
 * inside a tab stay gated by their own keys (`accounts:posting` for posting,
 * `accounts:expenses` for expenses), and the API enforces them. The selected tab
 * is mirrored to `?tab=` so a link can deep-link into a page.
 */
const TABS = [
  { id: "dashboard", label: "لوحة الحسابات", Component: DashboardTab },
  { id: "statements", label: "القوائم المالية", Component: FinancialStatementsTab },
  { id: "journals", label: "القيود والدفاتر", Component: JournalsTab },
  { id: "aging", label: "أعمار الديون", Component: AgingTab },
  { id: "taxes", label: "الضرائب", Component: TaxesTab },
  { id: "invoices", label: "الفواتير والمدفوعات", Component: InvoicesTab },
  { id: "closing", label: "الإقفال الشهري والهوامش", Component: MonthlyClosingTab },
  { id: "coa", label: "دليل الحسابات", Component: ChartOfAccountsTab },
  { id: "sync", label: "حالة المزامنة", Component: SyncStatusTab },
];

function tabFromUrl(): string {
  const t = new URLSearchParams(window.location.search).get("tab");
  return t ?? "dashboard";
}

export default function AccountsPage() {
  const [tab, setTab] = useState(tabFromUrl);

  // Tabs follow the page — no tab-level permission. (This used to filter by the
  // `accounts:*` child keys, which a manager never held, so the fallback below
  // was the only thing keeping the page alive.)
  const visible = TABS;
  const activeId = visible.some((t) => t.id === tab) ? tab : (visible[0]?.id ?? "");
  const Active = visible.find((t) => t.id === activeId)?.Component;

  useEffect(() => {
    // Keep the URL in sync so a refresh (or a shared link) reopens the same tab.
    const url = new URL(window.location.href);
    if (activeId && url.searchParams.get("tab") !== activeId) {
      url.searchParams.set("tab", activeId);
      window.history.replaceState(null, "", url.toString());
    }
  }, [activeId]);

  return (
    <Layout>
      <div className="space-y-4 px-4 sm:px-6 py-4 sm:py-6">
        <div>
          <h1 className="text-xl font-bold text-foreground">نظام الحسابات</h1>
          <p className="text-muted-foreground text-sm">
            المصدر: Odoo — الفواتير والقيود والقوائم المالية
          </p>
        </div>

        <Tabs value={activeId} onValueChange={setTab}>
          <TabsList className="flex-wrap h-auto">
            {visible.map((t) => (
              <TabsTrigger key={t.id} value={t.id}>
                {t.label}
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent value={activeId} className="mt-4">
            {Active ? <Active /> : null}
          </TabsContent>
        </Tabs>
      </div>
    </Layout>
  );
}
