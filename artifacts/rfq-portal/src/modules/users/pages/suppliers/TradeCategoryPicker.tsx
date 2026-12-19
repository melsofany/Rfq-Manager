import { useMemo, useState } from "react";
import { Check, ChevronDown, ChevronLeft, Search, X } from "lucide-react";
import { useLanguage } from "@/contexts/LanguageContext";
import {
  leafCategoryIds,
  rankCategoryMatches,
  type CategoryNode,
  type RankableLeaf,
} from "@/lib/category-tree";
import { cn } from "@/lib/utils";

/** A catalogue row as the API returns it: `isBrand` comes from the item tree. */
export interface PickerCategory extends CategoryNode {
  isBrand?: boolean;
}

/**
 * Picks SEVERAL trade categories for one supplier — as a TREE, not a cloud.
 *
 * The Add Supplier form used to print ~50 pill buttons in one flat wrap, every
 * grouping category stamped «Group», with no structure and no search: the
 * operator could not tell a trade from a branch, and could not find one. This
 * is the same tree the Categories screen shows, so the two read the same:
 *
 *   • a MAIN category is a row that expands to its sub-categories, and it is
 *     never selectable (the server refuses a supplier on a grouping category);
 *   • a sub-category is a checkbox row; several may be picked;
 *   • the picks are chips above the tree, each removable;
 *   • the search ranks a leaf whose OWN name matches above leaves that only
 *     match through their parent, and a brand is marked «ماركة» and sorts last —
 *     a general supplier should not be filed on «Dewalt».
 *
 * The same component is used by the Add form and the edit form: two pickers
 * would drift, and this screen already suffered from that.
 */
export function TradeCategoryPicker({
  options,
  selected,
  onToggle,
}: {
  options: PickerCategory[];
  selected: string[];
  onToggle: (name: string) => void;
}) {
  const { t } = useLanguage();
  const [query, setQuery] = useState("");
  // An explicit chevron press wins over the default (open when it holds a
  // pick), so collapsing a branch that holds a selection still works.
  const [opened, setOpened] = useState<Set<number>>(new Set());
  const [closed, setClosed] = useState<Set<number>>(new Set());

  const leaves = useMemo(() => leafCategoryIds(options), [options]);
  const selectedSet = useMemo(() => new Set(selected), [selected]);

  const { roots, childrenOf, byId } = useMemo(() => {
    const byId = new Map(options.map((c) => [c.id, c]));
    const childrenOf = new Map<number, PickerCategory[]>();
    const roots: PickerCategory[] = [];
    for (const c of options) {
      if (c.parentId == null || !byId.has(c.parentId)) {
        roots.push(c);
        continue;
      }
      const list = childrenOf.get(c.parentId) ?? [];
      list.push(c);
      childrenOf.set(c.parentId, list);
    }
    // Trades first, brands last, each alphabetical in Arabic collation — the
    // same order the search uses, so the two views never disagree.
    const order = (list: PickerCategory[]) =>
      [...list].sort(
        (a, b) =>
          Number(Boolean(a.isBrand)) - Number(Boolean(b.isBrand)) ||
          a.name.localeCompare(b.name, "ar"),
      );
    for (const [id, list] of childrenOf) childrenOf.set(id, order(list));
    return { roots: order(roots), childrenOf, byId };
  }, [options]);

  /** Every leaf with the branch above it, which is what the search ranks. */
  const rankable = useMemo<RankableLeaf[]>(
    () =>
      options
        .filter((c) => leaves.has(c.id))
        .map((c) => ({
          id: c.id,
          name: c.name,
          parentName: c.parentId != null ? (byId.get(c.parentId)?.name ?? null) : null,
          isBrand: Boolean(c.isBrand),
        })),
    [options, leaves, byId],
  );
  const ranked = useMemo(() => rankCategoryMatches(rankable, query), [rankable, query]);

  const selectedSorted = useMemo(
    () => [...selected].sort((a, b) => a.localeCompare(b, "ar")),
    [selected],
  );

  /** How many of this branch's leaves are picked — the row shows it. */
  const selectedBelow = (id: number): number => {
    const kids = childrenOf.get(id) ?? [];
    if (kids.length === 0) return selectedSet.has(byId.get(id)?.name ?? "") ? 1 : 0;
    return kids.reduce((n, kid) => n + selectedBelow(kid.id), 0);
  };

  const isOpen = (id: number) => !closed.has(id) && (opened.has(id) || selectedBelow(id) > 0);

  const toggleBranch = (id: number) => {
    if (isOpen(id)) {
      setOpened((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      setClosed((prev) => new Set(prev).add(id));
      return;
    }
    setClosed((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
    setOpened((prev) => new Set(prev).add(id));
  };

  const renderLeaf = (c: PickerCategory, depth: number) => {
    const on = selectedSet.has(c.name);
    return (
      <li key={c.id}>
        <button
          type="button"
          role="option"
          aria-selected={on}
          onClick={() => onToggle(c.name)}
          className={cn(
            "flex w-full items-center gap-2.5 py-2 pe-3 text-start text-sm transition-colors hover:bg-muted/50",
            on && "bg-primary/5",
          )}
          style={{ paddingInlineStart: 12 + depth * 20 }}
        >
          <span
            aria-hidden
            className={cn(
              "flex size-4 shrink-0 items-center justify-center rounded border",
              on ? "border-primary bg-primary text-primary-foreground" : "border-border",
            )}
          >
            {on && <Check size={11} />}
          </span>
          <span className="min-w-0 flex-1 truncate text-foreground">{c.name}</span>
          {c.isBrand && (
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
              {t("sup.pick.brand")}
            </span>
          )}
        </button>
      </li>
    );
  };

  const renderNode = (c: PickerCategory, depth: number): React.ReactNode => {
    const kids = childrenOf.get(c.id) ?? [];
    if (kids.length === 0) return renderLeaf(c, depth);
    const open = isOpen(c.id);
    const picked = selectedBelow(c.id);
    return (
      <li key={c.id}>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => toggleBranch(c.id)}
          className="flex w-full items-center gap-2 py-2 pe-3 text-start transition-colors hover:bg-muted/40"
          style={{ paddingInlineStart: 8 + depth * 20 }}
        >
          <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">
            {open ? (
              <ChevronDown size={14} />
            ) : (
              <ChevronLeft size={14} className="rtl:rotate-180" />
            )}
          </span>
          <span
            className={cn(
              "min-w-0 flex-1 truncate text-sm font-medium",
              depth === 0 ? "text-foreground" : "text-foreground/90",
            )}
          >
            {c.name}
          </span>
          {picked > 0 && (
            <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary tabular-nums">
              {t("sup.pick.pickedHere", { n: picked })}
            </span>
          )}
        </button>
        {open && <ul role="group">{kids.map((kid) => renderNode(kid, depth + 1))}</ul>}
      </li>
    );
  };

  return (
    <div className="overflow-hidden rounded-lg border border-border bg-card">
      <div className="space-y-2 border-b border-border bg-muted/20 px-3 py-2.5">
        <p className="text-xs font-semibold text-foreground">
          {t("sup.pick.selected", { n: selected.length })}
        </p>
        {selectedSorted.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("sup.pick.none")}</p>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {selectedSorted.map((name) => (
              <span
                key={name}
                className="inline-flex items-center gap-1 rounded-full bg-primary/10 py-0.5 ps-2.5 pe-1 text-xs font-medium text-primary"
              >
                {name}
                <button
                  type="button"
                  onClick={() => onToggle(name)}
                  aria-label={t("sup.pick.remove", { name })}
                  className="flex size-4 items-center justify-center rounded-full hover:bg-primary/20"
                >
                  <X size={11} aria-hidden />
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="relative border-b border-border">
        <Search
          size={13}
          aria-hidden
          className="absolute top-1/2 start-2.5 -translate-y-1/2 text-muted-foreground"
        />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("sup.pick.search")}
          aria-label={t("sup.pick.search")}
          className="h-9 w-full bg-transparent ps-8 pe-3 text-sm text-foreground outline-none"
        />
      </div>

      <ul className="max-h-72 overflow-y-auto py-1">
        {query.trim() === ""
          ? roots.map((c) => renderNode(c, 0))
          : ranked.map((leaf) => {
              const row = byId.get(leaf.id);
              if (!row) return null;
              const on = selectedSet.has(row.name);
              return (
                <li key={row.id}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={on}
                    onClick={() => onToggle(row.name)}
                    className={cn(
                      "flex w-full items-center gap-2.5 py-2 pe-3 ps-3 text-start text-sm transition-colors hover:bg-muted/50",
                      on && "bg-primary/5",
                    )}
                  >
                    <span
                      aria-hidden
                      className={cn(
                        "flex size-4 shrink-0 items-center justify-center rounded border",
                        on ? "border-primary bg-primary text-primary-foreground" : "border-border",
                      )}
                    >
                      {on && <Check size={11} />}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-foreground">{row.name}</span>
                    {row.parentId != null && (
                      <span className="shrink-0 truncate text-[10px] text-muted-foreground">
                        {byId.get(row.parentId)?.name}
                      </span>
                    )}
                    {row.isBrand && (
                      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        {t("sup.pick.brand")}
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
        {(query.trim() === "" ? roots.length === 0 : ranked.length === 0) && (
          <li className="px-3 py-4 text-center text-xs text-muted-foreground">
            {t("sup.filter.noResults")}
          </li>
        )}
      </ul>
    </div>
  );
}
