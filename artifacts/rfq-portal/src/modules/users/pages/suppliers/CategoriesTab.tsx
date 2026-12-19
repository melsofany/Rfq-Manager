import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { AlertTriangle, ChevronDown, ChevronLeft, Inbox, Search, Tag, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useLanguage } from "@/contexts/LanguageContext";
import { cn } from "@/lib/utils";
import { TradeCategoryManager } from "./TradeCategoryManager";

/**
 * «التصنيفات» — the supplier category tree.
 *
 * Rebuilt around the tree that actually exists now: main categories from the
 * UNSPSC families, their sub-categories below them, and «يحتاج للمراجعة» as a
 * working state rather than a trade.
 *
 * What the previous screen got wrong, in the operator's words («مش فاهم حاجة»):
 * it printed one headline number that added two unrelated lists together —
 * suppliers parked on «يحتاج للمراجعة» and suppliers sitting on a main category —
 * so nobody could tell what the number counted. Here every list has its own
 * count, every row on the attention list says why it is there, and no number is
 * ever the sum of two different things.
 */

interface SupplierLite {
  id: number;
  name: string;
}

interface TreeNode {
  id: number;
  name: string;
  isBrand: boolean;
  suppliers: SupplierLite[];
  supplierCount: number;
  subtreeSupplierCount: number;
  children: TreeNode[];
}

interface LeafIndexEntry {
  id: number;
  name: string;
  path: string;
  parentId: number | null;
  parentName: string | null;
  isBrand: boolean;
}

interface AttentionRow {
  supplierId: number;
  supplierName: string;
  reason: "review-bucket" | "on-parent";
  categoryId: number;
  categoryName: string;
  parentId: number | null;
  parentName: string | null;
}

interface TreeReport {
  roots: TreeNode[];
  reviewBucket: {
    count: number;
    buckets: Array<{
      id: number;
      parentId: number | null;
      parentName: string | null;
      suppliers: SupplierLite[];
      count: number;
    }>;
  };
  needsAttention: AttentionRow[];
  leafIndex: LeafIndexEntry[];
  totals: {
    parents: number;
    leaves: number;
    brandLeaves: number;
    onLeaf: number;
    onParent: number;
  };
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, {
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    ...init,
  });
  const text = await res.text();
  const body = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
  return body as T;
}

function useTreeReport() {
  return useQuery<TreeReport>({
    queryKey: ["supplier-category-tree"],
    queryFn: () => api<TreeReport>("/categories/supplier-tree"),
    staleTime: 60 * 1000,
  });
}

/**
 * One supplier, one action: pick a sub-category and file him there.
 *
 * The search runs over the WHOLE tree, not just the branch he is in — the right
 * leaf is often under another main category, and the operator should not have
 * to hunt for it branch by branch.
 */
function MoveToLeaf({
  supplierId,
  supplierName,
  leaves,
  canManage,
  onMoved,
}: {
  supplierId: number;
  supplierName: string;
  leaves: LeafIndexEntry[];
  /** Filing is an admin/manager write — the API refuses anyone else, so the
   * control must not be offered to them either. */
  canManage: boolean;
  onMoved: (supplierName: string, categoryName: string) => void;
}) {
  const { t } = useLanguage();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const results = useMemo(() => {
    const q = search.trim().toLowerCase();
    // The operator types the trade they know («عدد»), not the branch it hangs
    // under. Ranking, in order:
    //   0. the LEAF's own name matches — the row he is looking for;
    //   1. only the PARENT name matches — a fallback, never mixed in above it;
    //   brands last, and a brand is dropped unless the term matches the brand
    //   itself: a manufacturer is not a trade, and it must not sit in the same
    //   list as one when a general supplier is being filed.
    const scored = leaves
      .map((leaf) => {
        const name = leaf.name.toLowerCase();
        const parent = (leaf.parentName ?? "").toLowerCase();
        const ownName = q === "" || name.includes(q);
        const tier = q === "" || ownName ? 0 : parent.includes(q) ? 1 : -1;
        return { leaf, tier, ownName };
      })
      .filter((x) => x.tier >= 0 && (!x.leaf.isBrand || x.ownName));
    scored.sort(
      (a, b) =>
        a.tier - b.tier ||
        Number(a.leaf.isBrand) - Number(b.leaf.isBrand) ||
        a.leaf.name.localeCompare(b.leaf.name, "ar"),
    );
    return scored.slice(0, q ? 12 : 6).map((x) => x.leaf);
  }, [leaves, search]);

  const move = async (leaf: LeafIndexEntry) => {
    setBusy(true);
    setError(null);
    try {
      await api("/categories/supplier-tree/move", {
        method: "POST",
        body: JSON.stringify({ supplierId, categoryId: leaf.id }),
      });
      await qc.invalidateQueries({ queryKey: ["supplier-category-tree"] });
      await qc.invalidateQueries({ queryKey: ["suppliers"] });
      setOpen(false);
      setSearch("");
      onMoved(supplierName, leaf.name);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!canManage) return null;

  if (!open) {
    return (
      <Button
        size="sm"
        variant="outline"
        className="h-7 gap-1 px-2 text-xs"
        onClick={() => setOpen(true)}
      >
        <Tag size={12} aria-hidden />
        {t("sup.tree.move")}
      </Button>
    );
  }

  return (
    <div className="w-full rounded-md border border-border bg-card p-2">
      <div className="flex items-center gap-2">
        <div className="relative flex-1">
          <Search
            size={13}
            aria-hidden
            className="absolute top-1/2 start-2 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            autoFocus
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t("sup.tree.moveSearch")}
            aria-label={t("sup.tree.moveSearch")}
            className="h-8 ps-7 text-sm"
          />
        </div>
        <Button
          size="sm"
          variant="ghost"
          className="h-8 px-2 text-xs"
          onClick={() => {
            setOpen(false);
            setError(null);
          }}
          disabled={busy}
        >
          {t("sup.tree.cancel")}
        </Button>
      </div>
      {error && <p className="mt-1 text-xs text-destructive">{error}</p>}
      <ul className="mt-1 max-h-56 overflow-y-auto">
        {results.map((leaf) => (
          <li key={leaf.id}>
            <button
              type="button"
              disabled={busy}
              onClick={() => void move(leaf)}
              className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-start text-xs hover:bg-muted disabled:opacity-50"
            >
              {/* The LEAF first, the branch second: the leaf is what he is
                  choosing, the parent is only context. */}
              <span className="min-w-0 flex-1 truncate text-foreground">{leaf.name}</span>
              {leaf.parentName && (
                <span className="shrink-0 truncate text-[10px] text-muted-foreground">
                  {leaf.parentName}
                </span>
              )}
              {leaf.isBrand && (
                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  {t("sup.tree.brand")}
                </span>
              )}
            </button>
          </li>
        ))}
        {results.length === 0 && (
          <li className="px-2 py-2 text-xs text-muted-foreground">{t("sup.tree.noMatch")}</li>
        )}
      </ul>
    </div>
  );
}

/** A count chip. `tone` is the ONLY difference between a neutral and a warning count. */
function CountChip({ value, label, tone }: { value: number; label: string; tone?: "warn" }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs tabular-nums",
        tone === "warn"
          ? "bg-amber-100 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300"
          : "bg-muted text-muted-foreground",
      )}
    >
      <span className="font-semibold">{value}</span>
      {label}
    </span>
  );
}

/**
 * One node of the tree. A main category expands to its sub-categories; a
 * sub-category expands to the suppliers filed on it. The count on the row is
 * that node's own count — for a main category, the whole subtree.
 */
function TreeNodeRow({
  node,
  depth,
  forceOpen,
  onOpenSupplier,
  leaves,
  canManage,
  onMoved,
}: {
  node: TreeNode;
  depth: number;
  forceOpen: boolean;
  onOpenSupplier: (id: number) => void;
  leaves: LeafIndexEntry[];
  canManage: boolean;
  onMoved: (supplierName: string, categoryName: string) => void;
}) {
  const { t } = useLanguage();
  const [open, setOpen] = useState(forceOpen);
  const hasChildren = node.children.length > 0;
  const hasSuppliers = node.suppliers.length > 0;
  const expandable = hasChildren || hasSuppliers;
  const isOpen = forceOpen || open;

  return (
    <li className="border-b border-border last:border-0">
      <div
        className="flex items-center gap-2 py-2 pe-3"
        style={{ paddingInlineStart: 12 + depth * 20 }}
      >
        {expandable ? (
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={isOpen}
            aria-label={isOpen ? t("sup.tree.collapse") : t("sup.tree.expand")}
            className="flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            {isOpen ? (
              <ChevronDown size={14} />
            ) : (
              <ChevronLeft size={14} className="rtl:rotate-180" />
            )}
          </button>
        ) : (
          <span className="size-6 shrink-0" aria-hidden />
        )}

        <span
          className={cn(
            "min-w-0 flex-1 truncate text-sm",
            depth === 0 ? "font-semibold text-foreground" : "text-foreground",
          )}
        >
          {node.name}
          {node.isBrand && (
            <span className="ms-2 rounded bg-muted px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">
              {t("sup.tree.brand")}
            </span>
          )}
        </span>

        {hasChildren ? (
          <span className="flex shrink-0 items-center gap-1">
            <CountChip value={node.children.length} label={t("sup.tree.subCount")} />
            <CountChip value={node.subtreeSupplierCount} label={t("sup.tree.supplierCount")} />
          </span>
        ) : (
          <CountChip
            value={node.supplierCount}
            label={t("sup.tree.supplierCount")}
            tone={node.supplierCount === 0 ? "warn" : undefined}
          />
        )}
      </div>

      {isOpen && hasSuppliers && (
        <ul className="pb-2" style={{ paddingInlineStart: 12 + depth * 20 + 32 }}>
          {node.suppliers.map((s) => (
            <li key={s.id} className="flex items-center gap-2 py-1 pe-3">
              <button
                type="button"
                onClick={() => onOpenSupplier(s.id)}
                className="min-w-0 flex-1 truncate text-start text-sm text-muted-foreground hover:text-foreground hover:underline"
              >
                {s.name}
              </button>
              <MoveToLeaf
                supplierId={s.id}
                supplierName={s.name}
                leaves={leaves}
                canManage={canManage}
                onMoved={onMoved}
              />
            </li>
          ))}
        </ul>
      )}

      {isOpen && hasChildren && (
        <ul>
          {node.children.map((child) => (
            <TreeNodeRow
              key={`${child.id}-${forceOpen ? "open" : "closed"}`}
              node={child}
              depth={depth + 1}
              forceOpen={forceOpen}
              onOpenSupplier={onOpenSupplier}
              leaves={leaves}
              canManage={canManage}
              onMoved={onMoved}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

/** Keep a node when it, one of its suppliers, or a descendant matches. */
function filterTree(nodes: TreeNode[], q: string): TreeNode[] {
  if (!q) return nodes;
  const out: TreeNode[] = [];
  for (const node of nodes) {
    const children = filterTree(node.children, q);
    const hit =
      node.name.toLowerCase().includes(q) ||
      node.suppliers.some((s) => s.name.toLowerCase().includes(q));
    if (hit || children.length > 0) out.push({ ...node, children });
  }
  return out;
}

export function CategoriesTab({ canManage }: { canManage: boolean }) {
  const { t } = useLanguage();
  const [, navigate] = useLocation();
  const { data, isLoading, error } = useTreeReport();
  const [search, setSearch] = useState("");
  const [flash, setFlash] = useState<string | null>(null);

  const q = search.trim().toLowerCase();
  const roots = useMemo(() => filterTree(data?.roots ?? [], q), [data, q]);
  const attention = useMemo(() => {
    if (!data) return [];
    if (!q) return data.needsAttention;
    return data.needsAttention.filter(
      (r) => r.supplierName.toLowerCase().includes(q) || r.categoryName.toLowerCase().includes(q),
    );
  }, [data, q]);

  const onMoved = (supplierName: string, categoryName: string) => {
    setFlash(t("sup.tree.moved", { name: supplierName, category: categoryName }));
    setTimeout(() => setFlash(null), 4000);
  };

  const onOpenSupplier = (id: number) => navigate(`/suppliers/${id}`);

  if (isLoading) {
    return <p className="py-10 text-center text-sm text-muted-foreground">{t("sup.loading")}</p>;
  }
  if (error || !data) {
    return <p className="py-10 text-center text-sm text-destructive">{t("sup.tree.loadFailed")}</p>;
  }

  const parked = data.needsAttention.filter((r) => r.reason === "review-bucket").length;
  const onParent = data.needsAttention.filter((r) => r.reason === "on-parent").length;

  return (
    <div className="space-y-4 px-4 py-4 sm:px-6">
      {flash && (
        <p className="rounded-md border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-300">
          {flash}
        </p>
      )}

      {/* Counts that belong to different things, each on its own. */}
      <div className="flex flex-wrap items-center gap-2">
        <CountChip value={data.totals.onLeaf} label={t("sup.tree.onLeaf")} />
        <CountChip value={data.totals.parents} label={t("sup.tree.mainCategories")} />
        <CountChip value={data.totals.leaves} label={t("sup.tree.subCategories")} />
        {data.totals.brandLeaves > 0 && (
          <CountChip value={data.totals.brandLeaves} label={t("sup.tree.brandCount")} />
        )}
      </div>

      {/* ONE attention list. Every row carries its own reason; the two counts
          below are shown separately and are never added together. */}
      <section className="overflow-hidden rounded-lg border border-amber-300 bg-amber-50/60 dark:border-amber-900 dark:bg-amber-950/20">
        <header className="border-b border-amber-200 px-4 py-3 dark:border-amber-900">
          <h2 className="flex items-center gap-1.5 text-sm font-semibold text-amber-900 dark:text-amber-200">
            <AlertTriangle size={14} aria-hidden />
            {t("sup.tree.attention.title")}
          </h2>
          <p className="mt-0.5 text-xs leading-relaxed text-amber-800 dark:text-amber-300">
            {t("sup.tree.attention.body")}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <CountChip value={parked} label={t("sup.tree.attention.reviewReason")} tone="warn" />
            <CountChip value={onParent} label={t("sup.tree.attention.parentReason")} tone="warn" />
          </div>
        </header>
        {attention.length === 0 ? (
          <p className="px-4 py-4 text-xs text-muted-foreground">{t("sup.tree.attention.none")}</p>
        ) : (
          <ul>
            {attention.map((row) => (
              <li
                key={`${row.supplierId}-${row.reason}`}
                className="flex flex-wrap items-center gap-2 border-b border-amber-200/60 px-4 py-2 last:border-0 dark:border-amber-900/60"
              >
                <button
                  type="button"
                  onClick={() => onOpenSupplier(row.supplierId)}
                  className="min-w-0 max-w-[16rem] truncate text-start text-sm font-medium text-foreground hover:underline"
                >
                  {row.supplierName}
                </button>
                <span className="rounded bg-amber-200/70 px-1.5 py-0.5 text-[10px] text-amber-900 dark:bg-amber-900/50 dark:text-amber-200">
                  {row.reason === "review-bucket"
                    ? t("sup.tree.attention.reviewReason")
                    : t("sup.tree.attention.parentReason")}
                </span>
                <span className="text-[11px] text-muted-foreground">
                  {row.parentName && row.parentName !== row.categoryName
                    ? `${row.parentName} / ${row.categoryName}`
                    : row.categoryName}
                </span>
                <span className="ms-auto">
                  <MoveToLeaf
                    supplierId={row.supplierId}
                    supplierName={row.supplierName}
                    leaves={data.leafIndex}
                    canManage={canManage}
                    onMoved={onMoved}
                  />
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* The review bucket: its own section, its own count, its own action. */}
      <section className="overflow-hidden rounded-lg border border-border bg-card">
        <header className="border-b border-border px-4 py-3">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <Inbox size={14} className="text-amber-600" aria-hidden />
            {t("sup.tree.review.title")}
            <CountChip value={data.reviewBucket.count} label={t("sup.tree.supplierCount")} />
          </h2>
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
            {t("sup.tree.review.body")}
          </p>
        </header>
        {data.reviewBucket.buckets.length === 0 ? (
          <p className="px-4 py-4 text-xs text-muted-foreground">{t("sup.tree.review.empty")}</p>
        ) : (
          <div className="divide-y divide-border">
            {data.reviewBucket.buckets.map((bucket) => (
              <div key={bucket.id} className="px-4 py-3">
                <p className="flex items-center gap-2 text-xs font-semibold text-foreground">
                  {bucket.parentName ?? "—"}
                  <CountChip value={bucket.count} label={t("sup.tree.supplierCount")} tone="warn" />
                </p>
                <ul className="mt-1.5 space-y-1">
                  {bucket.suppliers.map((s) => (
                    <li key={s.id} className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => onOpenSupplier(s.id)}
                        className="min-w-0 max-w-[16rem] truncate text-start text-sm text-muted-foreground hover:text-foreground hover:underline"
                      >
                        {s.name}
                      </button>
                      <MoveToLeaf
                        supplierId={s.id}
                        supplierName={s.name}
                        leaves={data.leafIndex}
                        canManage={canManage}
                        onMoved={onMoved}
                      />
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* The tree as it is. */}
      <section className="overflow-hidden rounded-lg border border-border bg-card">
        <header className="border-b border-border px-4 py-3">
          <h2 className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
            <Tag size={14} className="text-primary" aria-hidden />
            {t("sup.tree.title")}
          </h2>
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
            {t("sup.tree.body")}
          </p>
          <div className="relative mt-2 max-w-xs">
            <Search
              size={14}
              aria-hidden
              className="absolute top-1/2 start-2.5 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("sup.tree.search")}
              aria-label={t("sup.tree.search")}
              className="h-8 ps-8 text-sm"
            />
          </div>
        </header>
        {roots.length === 0 ? (
          <p className="py-10 text-center text-sm text-muted-foreground">{t("sup.tree.empty")}</p>
        ) : (
          <ul>
            {roots.map((node) => (
              <TreeNodeRow
                key={`${node.id}-${q ? "search" : "browse"}`}
                node={node}
                depth={0}
                forceOpen={Boolean(q)}
                onOpenSupplier={onOpenSupplier}
                leaves={data.leafIndex}
                canManage={canManage}
                onMoved={onMoved}
              />
            ))}
          </ul>
        )}
      </section>

      {canManage && (
        <details className="overflow-hidden rounded-lg border border-border bg-card">
          <summary className="cursor-pointer px-4 py-3 text-sm font-semibold text-foreground">
            {t("sup.tree.manage")}
          </summary>
          <p className="px-4 pb-2 text-xs leading-relaxed text-muted-foreground">
            {t("sup.tree.manageHint")}
          </p>
          <TradeCategoryManager />
        </details>
      )}

      <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
        <Users size={12} aria-hidden />
        {t("sup.tree.footer")}
      </p>
    </div>
  );
}
