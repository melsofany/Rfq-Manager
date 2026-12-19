/**
 * CategoryPath — «القطاع / العيلة / الفرع» في كل الشاشات.
 *
 * الخلية بتعرض آخر مستويين في سطر واحد مع «…»، والمسار الكامل في tooltip.
 * اسم القطاع بيتعرض بالعربي في السطر والاسم الرسمي الكامل في tooltip.
 */

/** أجزاء المسار كما هي مخزَّنة: «English — العربية» للقطاعات. */
function parts(path: string): string[] {
  return path.split(" / ");
}

/** نفس المسار بأسماء القطاعات بالعربي (للعرض في السطر). */
export function arabicPath(path: string | null | undefined): string | null {
  if (!path) return null;
  return parts(path)
    .map((p) => (p.includes(" — ") ? p.split(" — ").slice(-1)[0] : p))
    .join(" / ");
}

/** نفس المسار بالأسماء الرسمية بالإنجليزي (لـtooltip). */
export function officialPath(path: string | null | undefined): string | null {
  if (!path) return null;
  return parts(path)
    .map((p) => (p.includes(" — ") ? p.split(" — ")[0] : p))
    .join(" / ");
}

/** آخر `n` مستويات من المسار، بأسماء القطاعات بالعربي. */
export function shortPath(path: string | null | undefined, n = 2): string | null {
  if (!path) return null;
  const ar = parts(arabicPath(path) ?? path);
  return ar.length <= n ? ar.join(" / ") : ar.slice(-n).join(" / ");
}

/** الاسم العربي للقطاع من الاسم المخزَّن «English — العربية». */
export function segmentLabel(name: string): string {
  return name.includes(" — ") ? name.split(" — ").slice(-1)[0] : name;
}

/**
 * خلية التصنيف الموحّدة: آخر مستويين بالعربي، والمسار الكامل بالإنجليزي في tooltip.
 * `fallback` للاسم المخزَّن لما المسار مش متاح.
 */
export function CategoryPathCell({
  path,
  fallback = null,
  maxWidth = 240,
  extraTitle,
  className,
}: {
  path: string | null | undefined;
  fallback?: string | null;
  maxWidth?: number;
  extraTitle?: string | null;
  className?: string;
}) {
  const full = path ?? fallback ?? null;
  if (!full) {
    return <span className="text-amber-600 dark:text-amber-400">غير مصنّف</span>;
  }
  const title = [officialPath(path) ?? full, extraTitle].filter(Boolean).join(" — ");
  return (
    <span
      className={`block truncate text-foreground${className ? ` ${className}` : ""}`}
      style={{ maxWidth }}
      title={title}
    >
      {shortPath(path, 2) ?? segmentLabel(fallback ?? "")}
    </span>
  );
}

export default CategoryPathCell;
