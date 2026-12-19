/**
 * CategoryPath — «القطاع / العيلة / الفرع» في كل الشاشات.
 *
 * الخلية بتعرض آخر مستويين في سطر واحد مع «…»، والمسار الكامل في tooltip.
 * اسم القطاع بيتعرض بالعربي في السطر والاسم الرسمي الكامل في tooltip.
 */

/** آخر `n` مستويات من المسار. */
export function shortPath(path: string | null | undefined, n = 2): string | null {
  if (!path) return null;
  const parts = path.split(" / ");
  return parts.length <= n ? path : parts.slice(-n).join(" / ");
}

/** الاسم العربي للقطاع من الاسم المخزَّن «English — العربية». */
export function segmentLabel(name: string): string {
  return name.includes(" — ") ? name.split(" — ").slice(-1)[0] : name;
}

export function CategoryPathCell({
  path,
  fallback = null,
  maxWidth = 240,
}: {
  path: string | null | undefined;
  fallback?: string | null;
  maxWidth?: number;
}) {
  const full = path ?? fallback ?? null;
  if (!full) {
    return <span className="text-amber-600 dark:text-amber-400">غير مصنّف</span>;
  }
  return (
    <span className="block truncate text-foreground" style={{ maxWidth }} title={full}>
      {shortPath(path, 2) ?? fallback}
    </span>
  );
}

export default CategoryPathCell;
