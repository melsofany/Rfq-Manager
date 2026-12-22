import { useState } from "react";
import { useDebounced } from "@/hooks/use-debounced";
import { usePagedList } from "@/hooks/use-paged-list";
import { useLocation } from "wouter";
import { listCustomerPos, type CustomerPoFulfillmentStatus } from "@workspace/api-client-react";
import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Plus, Search, ShoppingCart } from "lucide-react";
import CustomerDeliveriesPage from "./deliveries";

const CPO_TABS = ["orders", "deliveries"] as const;

// Status tabs mirror the supplier PO list (كل / مسودة / تم الإرسال / ملغي), so a
// cancelled order is reachable through its own filter instead of sitting in the
// live list as if it were still an order.
const CPO_STATUS_TABS = [
  { value: "all", label: "الكل" },
  { value: "draft", label: "مسودة" },
  { value: "sent", label: "تم الإرسال" },
  { value: "cancelled", label: "ملغي" },
] as const;

// Colored badge for the derived customer-PO fulfillment status. The stage
// reflects: draft → sent → po_issued → ready_to_deliver → delivered → fulfilled.
function FulfillmentStatusBadge({ status }: { status?: CustomerPoFulfillmentStatus | null }) {
  if (!status) {
    return <span className="text-muted-foreground text-[10px]">—</span>;
  }
  const stageStyles: Record<string, string> = {
    draft: "bg-amber-100 text-amber-700 dark:bg-amber-950/50 dark:text-amber-400",
    sent: "bg-blue-100 text-blue-700 dark:bg-blue-950/50 dark:text-blue-400",
    po_issued: "bg-indigo-100 text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-400",
    ready_to_deliver: "bg-cyan-100 text-cyan-700 dark:bg-cyan-950/50 dark:text-cyan-400",
    delivered: "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-400",
    fulfilled: "bg-green-200 text-green-800 dark:bg-green-900/50 dark:text-green-300",
    cancelled: "bg-red-100 text-red-700 dark:bg-red-950/50 dark:text-red-400",
  };
  const cls = stageStyles[status.stage] ?? stageStyles.draft;
  const titleParts: string[] = [];
  if (status.totalItems) {
    titleParts.push(`${status.receivedItems ?? 0}/${status.totalItems} مُستلَم`);
    titleParts.push(`${status.deliveredItems ?? 0}/${status.totalItems} مُسلّم`);
  }
  return (
    <span
      className={`inline-block px-2 py-0.5 rounded text-[10px] font-medium whitespace-nowrap ${cls}`}
      title={titleParts.length ? titleParts.join(" · ") : status.label}
    >
      {status.label}
    </span>
  );
}

export default function CustomerPoPage() {
  const [, navigate] = useLocation();
  const allowedTabs = CPO_TABS;
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<string>("all");
  const [tab, setTab] = useState<string>(allowedTabs[0] ?? "orders");

  const debouncedSearch = useDebounced(search);
  // The server pages the list (loading all 886 POs and their rollups was ~4 s on
  // every open). Every page stays REACHABLE via «تحميل المزيد», so a bounded page
  // can never read as the whole set.
  const {
    rows: pos,
    isLoading,
    hasMore,
    isLoadingMore,
    loadMore,
  } = usePagedList({
    queryKey: ["customer-pos", debouncedSearch, status],
    fetchPage: ({ limit, offset }) =>
      listCustomerPos({
        search: debouncedSearch || undefined,
        status: status !== "all" ? status : undefined,
        limit,
        offset,
      }),
  });

  return (
    <Layout>
      <div className="p-4 sm:p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h1 className="text-xl font-bold text-foreground flex items-center gap-2">
              <ShoppingCart size={20} className="text-primary" />
              أوامر شراء العملاء
            </h1>
            <p className="text-muted-foreground text-sm">إدارة أوامر الشراء الواردة من العملاء</p>
          </div>
          <Button onClick={() => navigate("/customer-po/new")} size="sm" className="gap-1.5">
            <Plus size={15} /> أمر شراء جديد
          </Button>
        </div>

        <Tabs value={tab} onValueChange={setTab}>
          <TabsList>
            {allowedTabs.includes("orders") && (
              <TabsTrigger value="orders" className="text-xs">
                أوامر شراء العملاء
              </TabsTrigger>
            )}
            {allowedTabs.includes("deliveries") && (
              <TabsTrigger value="deliveries" className="text-xs">
                تسليمات العملاء
              </TabsTrigger>
            )}
          </TabsList>
        </Tabs>

        {tab === "deliveries" ? (
          <CustomerDeliveriesPage />
        ) : (
          <>
            <div className="flex flex-col sm:flex-row sm:items-center gap-3">
              <div className="relative max-w-xs flex-1">
                <Search
                  size={15}
                  className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
                />
                <Input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="بحث بالرقم أو المشتري..."
                  className="pl-8 h-8 text-sm"
                />
              </div>
              <Tabs value={status} onValueChange={setStatus}>
                <TabsList>
                  {CPO_STATUS_TABS.map((s) => (
                    <TabsTrigger key={s.value} value={s.value} className="text-xs">
                      {s.label}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>
            </div>

            <div className="bg-card border border-border rounded-lg overflow-hidden">
              {isLoading ? (
                <div className="p-8 text-center text-muted-foreground text-sm">جارٍ التحميل...</div>
              ) : !pos?.length ? (
                <div className="p-12 text-center">
                  <ShoppingCart size={40} className="mx-auto text-muted-foreground/30 mb-3" />
                  <p className="text-muted-foreground text-sm">لا توجد أوامر شراء</p>
                  <Button
                    onClick={() => navigate("/customer-po/new")}
                    size="sm"
                    className="mt-3 gap-1.5"
                  >
                    <Plus size={14} /> إنشاء أول أمر
                  </Button>
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="bg-muted/30 border-b border-border text-right">
                        <th className="px-4 py-3 text-muted-foreground text-xs font-medium">
                          الرقم الداخلي
                        </th>
                        <th className="px-4 py-3 text-muted-foreground text-xs font-medium">
                          رقم أمر العميل
                        </th>
                        <th className="px-4 py-3 text-muted-foreground text-xs font-medium">
                          العميل
                        </th>
                        <th className="px-4 py-3 text-muted-foreground text-xs font-medium">
                          التاريخ
                        </th>
                        <th className="px-4 py-3 text-muted-foreground text-xs font-medium">
                          المشتري
                        </th>
                        <th className="px-4 py-3 text-muted-foreground text-xs font-medium">
                          المدخل
                        </th>
                        <th className="px-4 py-3 text-muted-foreground text-xs font-medium text-center">
                          البنود
                        </th>
                        <th className="px-4 py-3 text-muted-foreground text-xs font-medium text-center">
                          الحالة
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {pos.map((po) => (
                        <tr
                          key={po.id}
                          className={`border-b border-border last:border-0 hover:bg-muted/20 cursor-pointer ${
                            po.status === "cancelled" ? "bg-red-50/50 dark:bg-red-950/10" : ""
                          }`}
                          onClick={() => navigate(`/customer-po/${po.id}`)}
                        >
                          <td className="px-4 py-3">
                            <span className="font-mono text-xs text-primary font-medium">
                              {po.internalPoNo}
                            </span>
                          </td>
                          <td className="px-4 py-3">
                            <span className="font-mono text-xs text-foreground">
                              {po.customerPoNo}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-foreground text-xs">
                            {po.customerName ?? "—"}
                          </td>
                          <td className="px-4 py-3 text-muted-foreground text-xs" dir="ltr">
                            {po.poDate ?? "—"}
                          </td>
                          <td className="px-4 py-3 text-muted-foreground text-xs">
                            {po.buyerName ?? "—"}
                          </td>
                          <td className="px-4 py-3 text-muted-foreground text-xs">
                            {po.employeeName ?? "—"}
                          </td>
                          <td className="px-4 py-3 text-center">
                            <span className="inline-flex items-center justify-center w-6 h-6 bg-muted rounded text-xs font-medium text-foreground">
                              {po.itemCount ?? 0}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-center">
                            {po.status === "cancelled" ? (
                              <span className="inline-block px-2 py-0.5 rounded text-[10px] font-medium whitespace-nowrap bg-red-100 text-red-700 dark:bg-red-950/50 dark:text-red-400">
                                ملغي
                              </span>
                            ) : (
                              <FulfillmentStatusBadge status={po.fulfillmentStatus} />
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {hasMore && (
                    <div className="p-3 text-center border-t border-border">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={loadMore}
                        disabled={isLoadingMore}
                      >
                        {isLoadingMore ? "جارٍ التحميل..." : "تحميل المزيد"}
                      </Button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </Layout>
  );
}
