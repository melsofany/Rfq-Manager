import { useCallback, useEffect, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AlertCircle, Link2, Plus, Search, Trash2 } from "lucide-react";
import { toast } from "sonner";

/** The server's own Arabic message, so a refusal reads as a reason. */
async function readError(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: string };
    return body?.error ?? `HTTP ${res.status}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

/**
 * كود الصنف — the Item Code of ONE RFQ line.
 *
 * The code is not typed: it belongs to the item master, and a line carries it by
 * being LINKED to an item (`customer_rfq_items.item_master_id`). So the cell
 * offers two honest paths and nothing else:
 *
 *   • «صنف موجود»  — link the line to an active item that already has a code
 *   • «كود جديد»   — create the item for this line and let the server allocate
 *                    the next suffix for the chosen UNSPSC commodity
 *
 * A typed number never becomes a code by itself: only a committed choice does.
 */

interface MasterItem {
  id: number;
  code: string | null;
  status: string;
  displayDescription: string;
  partNo: string | null;
  uom: string | null;
  score?: number;
}

interface UnspscCode {
  code: string;
  title: string;
  classTitle?: string | null;
}

interface SuggestionPayload {
  line: {
    id: number;
    description: string | null;
    partNo: string | null;
    lineItem: string | null;
    uom: string | null;
    qty: string | null;
  };
  linked: { id: number; code: string | null; status: string; displayDescription: string } | null;
  pending: { id: number; code: string | null } | null;
  candidates: MasterItem[];
  unspsc: { code: string; title: string; score: number }[];
}

export function ItemCodePicker({
  itemId,
  currentCode,
  description,
  state,
  onSaved,
}: {
  itemId: number;
  currentCode?: string | null;
  description?: string | null;
  /** The server's verdict on this line's code: coded, pending approval, or missing. */
  state?: "coded" | "pending" | "missing" | null;
  onSaved: (code: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"existing" | "new">("existing");
  const [data, setData] = useState<SuggestionPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<MasterItem[] | null>(null);
  const [unspscQuery, setUnspscQuery] = useState("");
  const [unspscResults, setUnspscResults] = useState<UnspscCode[] | null>(null);
  const [chosenUnspsc, setChosenUnspsc] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/customer-rfq/items/${itemId}/item-code`, {
        credentials: "include",
      });
      if (!res.ok) throw new Error(await readError(res));
      const payload = (await res.json()) as SuggestionPayload;
      setData(payload);
      setChosenUnspsc(payload.unspsc[0]?.code ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "تعذّر تحميل الاقتراحات");
    } finally {
      setLoading(false);
    }
  }, [itemId]);

  useEffect(() => {
    if (!open) return;
    void load();
  }, [open, load]);

  /**
   * رفض الاقتراح — the other exit for a pending proposal.
   *
   * Approval was the only way out of the review queue: a proposal made by a
   * mistake, or one whose line was deleted, stayed in the catalogue for ever.
   * The server refuses anything that has a code or is still in use, so this
   * button can never delete a real item.
   */
  const rejectProposal = useCallback(async () => {
    const master = data?.linked;
    if (!master || master.code) return;
    setRejecting(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/customer-rfq/item-code/proposals/${master.id}?lineId=${itemId}`,
        {
          method: "DELETE",
          credentials: "include",
        },
      );
      if (!res.ok) {
        setError(await readError(res));
        return;
      }
      toast.success("تم رفض الاقتراح");
      setOpen(false);
      onSaved("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "تعذّر رفض الاقتراح");
    } finally {
      setRejecting(false);
    }
  }, [data, itemId, onSaved]);

  // Item-master search (English terms work best: the master is stored in English).
  useEffect(() => {
    if (!open || query.trim().length < 2) {
      setResults(null);
      return;
    }
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(
          `/api/customer-rfq/item-code/items?q=${encodeURIComponent(query.trim())}`,
          { credentials: "include" },
        );
        if (!res.ok) return;
        const payload = (await res.json()) as { items: MasterItem[] };
        setResults(payload.items ?? []);
      } catch {
        setResults([]);
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [query, open]);

  useEffect(() => {
    if (!open || unspscQuery.trim().length < 2) {
      setUnspscResults(null);
      return;
    }
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(
          `/api/customer-rfq/item-code/unspsc?q=${encodeURIComponent(unspscQuery.trim())}`,
          { credentials: "include" },
        );
        if (!res.ok) return;
        const payload = (await res.json()) as { codes: UnspscCode[] };
        setUnspscResults(payload.codes ?? []);
      } catch {
        setUnspscResults([]);
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [unspscQuery, open]);

  const commit = async (body: Record<string, unknown>) => {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/customer-rfq/items/${itemId}/item-code`, {
        method: "PATCH",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(await readError(res));
      const payload = (await res.json()) as { itemCode: string };
      onSaved(payload.itemCode);
      toast.success(`كود الصنف: ${payload.itemCode}`);
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "تعذّر حفظ كود الصنف");
    } finally {
      setSaving(false);
    }
  };

  const shown = results ?? data?.candidates ?? [];

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="font-mono text-xs whitespace-nowrap text-primary hover:underline"
        dir="ltr"
        title={currentCode ? "تغيير كود الصنف" : "إسناد كود صنف لهذا البند"}
      >
        {currentCode ||
          (state === "pending" ? (
            <span className="text-amber-600 dark:text-amber-400">بانتظار الاعتماد</span>
          ) : (
            // A line with no catalogue row is not the same as a dash: it NEEDS a
            // code, and saying so is the point of this cell.
            <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[11px] text-amber-800 dark:bg-amber-950 dark:text-amber-200">
              يحتاج كود
            </span>
          ))}
      </button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle className="text-sm">كود الصنف</DialogTitle>
          </DialogHeader>

          <div className="space-y-3 text-sm">
            <div className="rounded-md border border-border bg-muted/30 px-3 py-2">
              <div className="text-xs text-muted-foreground">البند</div>
              <div className="break-words">{description || "—"}</div>
              {data?.linked && (
                <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
                  <span>
                    مرتبط حالياً بـ{" "}
                    <span className="font-mono" dir="ltr">
                      {data.linked.code ?? "صنف بلا كود (بانتظار الاعتماد)"}
                    </span>
                  </span>
                  {!data.linked.code && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-6 gap-1 px-2 text-[11px] text-destructive"
                      onClick={() => void rejectProposal()}
                      disabled={rejecting}
                    >
                      <Trash2 size={12} /> رفض الاقتراح
                    </Button>
                  )}
                </div>
              )}
            </div>

            <div className="flex gap-2">
              <Button
                type="button"
                size="sm"
                variant={tab === "existing" ? "default" : "outline"}
                onClick={() => setTab("existing")}
                className="gap-1.5"
              >
                <Link2 size={14} /> صنف موجود
              </Button>
              <Button
                type="button"
                size="sm"
                variant={tab === "new" ? "default" : "outline"}
                onClick={() => setTab("new")}
                className="gap-1.5"
              >
                <Plus size={14} /> كود جديد
              </Button>
            </div>

            {error && (
              <div className="flex items-start gap-2 rounded border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                <AlertCircle size={14} className="mt-0.5 flex-shrink-0" />
                <span>{error}</span>
              </div>
            )}

            {tab === "existing" ? (
              <div className="space-y-2">
                <div className="relative">
                  <Search
                    size={14}
                    className="absolute start-2 top-1/2 -translate-y-1/2 text-muted-foreground"
                  />
                  <Input
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="بحث بالكود أو التوصيف أو رقم القطعة (إنجليزي)"
                    className="h-8 ps-7 text-xs"
                  />
                </div>
                <div className="max-h-72 overflow-y-auto rounded border border-border">
                  {loading && <div className="px-3 py-2 text-xs text-muted-foreground">…</div>}
                  {!loading && shown.length === 0 && (
                    <div className="px-3 py-2 text-xs text-muted-foreground">
                      لا توجد أصناف مطابقة — جرّب كلمات إنجليزية أو أنشئ كوداً جديداً.
                    </div>
                  )}
                  {shown.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-start gap-2 border-b border-border px-3 py-2 last:border-0"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="font-mono text-xs" dir="ltr">
                          {item.code ?? "—"}
                        </div>
                        <div className="text-xs break-words">{item.displayDescription}</div>
                        {item.partNo && (
                          <div className="text-[11px] text-muted-foreground" dir="ltr">
                            P/N: {item.partNo}
                          </div>
                        )}
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 text-xs"
                        disabled={saving}
                        onClick={() => void commit({ itemMasterId: item.id })}
                      >
                        ربط
                      </Button>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                <div className="text-xs text-muted-foreground">
                  الكود بيتكوّن من تصنيف UNSPSC + رقم مسلسل داخل نفس التصنيف. اختر التصنيف الصح
                  للبند، والنظام يعطي الكود التالي.
                </div>
                <div className="relative">
                  <Search
                    size={14}
                    className="absolute start-2 top-1/2 -translate-y-1/2 text-muted-foreground"
                  />
                  <Input
                    value={unspscQuery}
                    onChange={(e) => setUnspscQuery(e.target.value)}
                    placeholder="بحث في دليل UNSPSC (كود أو عنوان)"
                    className="h-8 ps-7 text-xs"
                  />
                </div>
                <div className="max-h-60 overflow-y-auto rounded border border-border">
                  {(
                    unspscResults ??
                    (data?.unspsc ?? []).map((c) => ({ code: c.code, title: c.title })) ??
                    []
                  ).map((c) => (
                    <button
                      key={c.code}
                      type="button"
                      onClick={() => setChosenUnspsc(c.code)}
                      className={`flex w-full items-start gap-2 border-b border-border px-3 py-2 text-start last:border-0 hover:bg-muted/40 ${
                        chosenUnspsc === c.code ? "bg-primary/10" : ""
                      }`}
                    >
                      <span className="font-mono text-xs" dir="ltr">
                        {c.code}
                      </span>
                      <span className="min-w-0 flex-1 text-xs break-words">{c.title}</span>
                    </button>
                  ))}
                  {unspscResults && unspscResults.length === 0 && (
                    <div className="px-3 py-2 text-xs text-muted-foreground">لا نتائج</div>
                  )}
                </div>
                <div className="flex items-center justify-end gap-2">
                  <span className="text-xs text-muted-foreground">
                    التصنيف المختار:{" "}
                    <span className="font-mono" dir="ltr">
                      {chosenUnspsc ?? "—"}
                    </span>
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    disabled={!chosenUnspsc || saving}
                    onClick={() => void commit({ unspscCode: chosenUnspsc, newItem: true })}
                  >
                    إنشاء واعتماد الكود
                  </Button>
                </div>
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
